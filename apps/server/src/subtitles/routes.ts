import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  RawMediaMetadataSchema,
  SUBSYNC_ALGORITHM_VERSION,
  SubtitleCandidateSchema,
  SubtitleCueSchema,
  alignAudioVadWithSubtitlesFft,
  alignDialogueAnchors,
  alignWordsAndVadWithSubtitles,
  extractVadIntervalsFromPcm16,
  languagesMatch,
  normalizeMediaMetadata,
  parseSubtitleDocument,
  rankSubtitleCandidates,
  type DialogueSampleAnchor,
  type MatchedAnchorEvidence,
  type TimingTransform,
  type VadInterval,
  type WordTiming,
} from '@cinemaflow/shared';
import { z } from 'zod';
import type { PairingManager } from '../auth/pairing.js';
import type { ServerConfig } from '../config.js';
import type { TranscriptionProvider } from '../gemini/transcription-provider.js';
import type { TranslationProvider } from '../gemini/translation-provider.js';
import type { UsageTracker } from '../usage/usage-tracker.js';
import type { MediaIdentifier } from './media-identifier.js';
import { SubtitleProviderError, type SubtitleProvider } from './provider.js';

const FindAndSyncRequestSchema = z.object({
  metadata: RawMediaMetadataSchema,
  userConfirmedTitle: z.string().trim().min(1).max(300).optional(),
  userConfirmedYear: z.number().int().min(1888).max(2100).optional(),
  userConfirmedSeason: z.number().int().min(0).max(100).optional(),
  userConfirmedEpisode: z.number().int().min(0).max(5000).optional(),
  subtitleLanguage: z.string().min(2).max(16).default('en'),
  preferHearingImpaired: z.boolean().default(false),
  candidateIndex: z.number().int().min(0).max(15).default(0),
  mediaKey: z.string().min(1).max(512).default('subsync'),
});

const DownloadCandidateRequestSchema = z.object({
  candidate: SubtitleCandidateSchema,
  mediaKey: z.string().min(1).max(512).default('subsync'),
});

const ImportSubtitleRequestSchema = z.object({
  rawText: z.string().max(2_200_000).optional(),
  rawBase64: z.string().max(3_000_000).optional(),
  fileName: z.string().max(400).optional(),
  language: z.string().max(32).default('en'),
  mediaKey: z.string().min(1).max(512).default('imported'),
});

const VerifyAlignmentRequestSchema = z.object({
  cues: z.array(SubtitleCueSchema).min(1).max(12_000),
  mediaDurationMs: z.number().nonnegative().optional(),
  windows: z
    .array(
      z.object({
        windowStartMs: z.number().nonnegative(),
        durationMs: z.number().positive().max(45_000),
        pcm16Base64: z.string().min(1).max(3_000_000),
      })
    )
    .min(1)
    .max(6),
  allowGeminiSemantic: z.boolean().default(true),
  subtitleLanguage: z.string().max(32).default('en'),
  audioLanguageHint: z.string().max(32).default('auto'),
  evaluateFramerateDrift: z.boolean().default(true),
  previousMatches: z
    .array(
      z.object({
        cueId: z.string().max(128),
        cueStartMs: z.number().nonnegative(),
        observedStartMs: z.number().nonnegative(),
        residualMs: z.number(),
        similarity: z.number().min(0).max(1),
      })
    )
    .max(30)
    .default([]),
});

function createInitialTransform(verifiedExact: boolean): TimingTransform {
  return {
    kind: 'none',
    offsetMs: 0,
    scale: 1,
    sections: [],
    confidence: verifiedExact ? 0.92 : 0.4,
    residualErrorMs: null,
    verifiedSamples: 0,
    verified: verifiedExact,
    method: verifiedExact ? 'provider_exact' : 'unverified',
    version: SUBSYNC_ALGORITHM_VERSION,
  };
}

function decodePcm16Base64(base64: string): Int16Array {
  const buf = Buffer.from(base64, 'base64');
  const sampleCount = Math.floor(buf.byteLength / 2);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = buf.readInt16LE(i * 2);
  }
  return out;
}

function groupWordsIntoAnchors(
  words: readonly WordTiming[],
  windowStartMs: number
): DialogueSampleAnchor[] {
  if (words.length === 0) return [];
  const anchors: DialogueSampleAnchor[] = [];
  let bucket: WordTiming[] = [];

  const flush = () => {
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    if (!first || !last) return;
    const text = bucket.map((w) => w.text).join(' ').trim();
    if (text.length >= 4) {
      anchors.push({
        observedStartMs: Math.round(windowStartMs + first.startMs),
        observedEndMs: Math.round(windowStartMs + last.endMs),
        text,
      });
    }
    bucket = [];
  };

  for (const w of words) {
    const prev = bucket[bucket.length - 1];
    if (prev && (w.startMs - prev.endMs >= 450 || bucket.length >= 9)) {
      flush();
    }
    bucket.push(w);
  }
  flush();
  return anchors;
}

function sendProviderError(reply: FastifyReply, err: unknown) {
  if (err instanceof SubtitleProviderError) {
    const statusCode =
      err.code === 'NOT_CONFIGURED'
        ? 503
        : err.code === 'AUTH_FAILED'
          ? 401
          : err.code === 'RATE_LIMITED' || err.code === 'QUOTA_EXCEEDED'
            ? 429
            : err.code === 'NOT_FOUND'
              ? 404
              : err.code === 'INVALID_DOWNLOAD_URL' || err.code === 'UNSUPPORTED_FORMAT'
                ? 422
                : 502;
    return reply.code(statusCode).send({
      ok: false,
      code: err.code,
      error: err.message,
      recoverable: err.recoverable,
      retryAfterMs: err.retryAfterMs ?? null,
    });
  }
  const message = err instanceof Error ? err.message : 'Subtitle provider failure.';
  return reply.code(500).send({ ok: false, code: 'INTERNAL_ERROR', error: message });
}

export function registerSubtitleSyncRoutes(params: {
  app: FastifyInstance;
  config: ServerConfig;
  pairingManager: PairingManager;
  usageTracker: UsageTracker;
  subtitleProvider: SubtitleProvider;
  mediaIdentifier: MediaIdentifier;
  transcriptionProvider: TranscriptionProvider;
  translationProvider: TranslationProvider;
}): void {
  const {
    app,
    config,
    pairingManager,
    usageTracker,
    subtitleProvider,
    mediaIdentifier,
    transcriptionProvider,
    translationProvider,
  } = params;

  const requireAuth = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      void reply.code(401).send({ ok: false, error: 'Unauthorized' });
      return false;
    }
    return true;
  };

  app.get('/api/subtitles/provider-status', async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const status = await subtitleProvider.getStatus();
    return { ok: true, status };
  });

  app.post('/api/subtitles/find-and-sync', async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const parsed = FindAndSyncRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'Invalid find-and-sync payload.' });
    }

    const {
      metadata,
      userConfirmedTitle,
      userConfirmedYear,
      userConfirmedSeason,
      userConfirmedEpisode,
      subtitleLanguage,
      preferHearingImpaired,
      candidateIndex,
      mediaKey,
    } = parsed.data;

    let identity = await mediaIdentifier.identify(metadata);
    if (userConfirmedTitle) {
      // Parse cleanly from what the user typed so stale/wrong site year or IDs never block manual search
      const userParsed = normalizeMediaMetadata({ tabTitle: userConfirmedTitle });
      identity = {
        ...identity,
        title: userParsed.title !== 'Unknown Video' ? userParsed.title : userConfirmedTitle,
        year: userConfirmedYear ?? userParsed.year,
        season: userConfirmedSeason ?? userParsed.season,
        episode: userConfirmedEpisode ?? userParsed.episode,
        imdbId: undefined,
        tmdbId: undefined,
        mediaType:
          userConfirmedSeason !== undefined ||
          userConfirmedEpisode !== undefined ||
          userParsed.mediaType === 'episode'
            ? 'episode'
            : 'movie',
        confidence: Math.max(identity.confidence, 0.85),
        needsUserConfirmation: false,
        sourceEvidence: ['user_confirmed_title'],
      };
    }

    if (identity.needsUserConfirmation) {
      return {
        ok: true,
        status: 'needs_confirmation' as const,
        identity,
        candidates: [],
        message: 'Could not identify the movie/episode with high confidence. Please confirm the title.',
      };
    }

    try {
      const targetLanguages = [
        subtitleLanguage === 'auto' || subtitleLanguage === 'none' ? 'en' : subtitleLanguage,
      ];

      const searchRes = await subtitleProvider.search({
        query: identity.title,
        imdbId: identity.imdbId,
        tmdbId: identity.tmdbId,
        year: identity.year,
        season: identity.season,
        episode: identity.episode,
        languages: targetLanguages,
        moviehash: identity.moviehash,
        hearingImpaired: preferHearingImpaired ? 'include' : 'exclude',
      });

      let ranked = rankSubtitleCandidates(searchRes.candidates, identity, {
        targetLanguage: subtitleLanguage,
        preferHearingImpaired,
      });

      let eligible = ranked.filter((c) => c.confidence >= 0.35);

      // Broaden automatically if strict site year/IDs/HI filter prevented finding matching titles
      if (
        eligible.length === 0 &&
        (identity.year !== undefined ||
          identity.imdbId !== undefined ||
          identity.tmdbId !== undefined ||
          !preferHearingImpaired)
      ) {
        const relaxedSearch = await subtitleProvider.search({
          query: identity.title,
          season: identity.season,
          episode: identity.episode,
          languages: targetLanguages,
          hearingImpaired: 'include',
        });
        const relaxedIdentity = {
          ...identity,
          year: userConfirmedYear,
          imdbId: undefined,
          tmdbId: undefined,
        };
        const relaxedRanked = rankSubtitleCandidates(relaxedSearch.candidates, relaxedIdentity, {
          targetLanguage: subtitleLanguage,
          preferHearingImpaired: true,
        });
        if (relaxedRanked.length > 0 && relaxedRanked[0]!.confidence >= 0.35) {
          ranked = relaxedRanked;
          eligible = relaxedRanked.filter((c) => c.confidence >= 0.35);
        }
      }

      // Guard AI disambiguation against uncorroborated OpenSubtitles matches
      if (
        !userConfirmedTitle &&
        identity.sourceEvidence.includes('gemini_disambiguation') &&
        (eligible[0]?.confidence ?? 0) < 0.55
      ) {
        return {
          ok: true,
          status: 'needs_confirmation' as const,
          identity: { ...identity, needsUserConfirmation: true },
          candidates: ranked.slice(0, 6),
          message: 'Ambiguous movie match. Please confirm or refine the title before loading subtitles.',
        };
      }

      if (eligible.length === 0) {
        return {
          ok: true,
          status: 'no_subtitles_found' as const,
          identity,
          candidates: ranked.slice(0, 6),
          message: 'No matching subtitles found for this release and language.',
        };
      }

      const chosen = eligible[Math.min(candidateIndex, eligible.length - 1)];
      if (!chosen) {
        return {
          ok: true,
          status: 'no_subtitles_found' as const,
          identity,
          candidates: ranked.slice(0, 6),
          message: 'No matching subtitles found for this release and language.',
        };
      }
      const downloaded = await subtitleProvider.download({
        fileId: chosen.fileId,
        language: chosen.language,
        fileName: chosen.fileName,
        mediaKey,
      });

      return {
        ok: true,
        status: 'downloaded' as const,
        identity,
        candidates: eligible.slice(0, 10),
        selectedCandidate: chosen,
        downloaded: {
          fileId: downloaded.fileId,
          fileName: downloaded.fileName,
          format: downloaded.format,
          language: downloaded.language,
          warnings: downloaded.warnings,
          remainingDownloads: downloaded.remainingDownloads,
          cached: downloaded.cached,
        },
        cues: downloaded.cues,
        timingTransform: createInitialTransform(chosen.moviehashMatch),
      };
    } catch (err) {
      return sendProviderError(reply, err);
    }
  });

  app.post('/api/subtitles/download-candidate', async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const parsed = DownloadCandidateRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'Invalid candidate payload.' });
    }
    try {
      const { candidate, mediaKey } = parsed.data;
      const downloaded = await subtitleProvider.download({
        fileId: candidate.fileId,
        language: candidate.language,
        fileName: candidate.fileName,
        mediaKey,
      });
      return {
        ok: true,
        selectedCandidate: candidate,
        downloaded: {
          fileId: downloaded.fileId,
          fileName: downloaded.fileName,
          format: downloaded.format,
          language: downloaded.language,
          warnings: downloaded.warnings,
          remainingDownloads: downloaded.remainingDownloads,
          cached: downloaded.cached,
        },
        cues: downloaded.cues,
        timingTransform: createInitialTransform(candidate.moviehashMatch),
      };
    } catch (err) {
      return sendProviderError(reply, err);
    }
  });

  app.post('/api/subtitles/import', { bodyLimit: 3_500_000 }, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const parsed = ImportSubtitleRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'Invalid subtitle import payload.' });
    }

    const { rawText, rawBase64, fileName, language, mediaKey } = parsed.data;
    if (!rawText && !rawBase64) {
      return reply.code(400).send({ ok: false, error: 'Either rawText or rawBase64 is required.' });
    }

    const input: string | Uint8Array = rawBase64
      ? new Uint8Array(Buffer.from(rawBase64, 'base64'))
      : (rawText ?? '');

    const lowerName = (fileName ?? '').toLowerCase();
    const hintFormat = lowerName.endsWith('.vtt')
      ? 'vtt'
      : lowerName.endsWith('.ass') || lowerName.endsWith('.ssa')
        ? 'ass'
        : lowerName.endsWith('.srt')
          ? 'srt'
          : undefined;

    const result = parseSubtitleDocument(input, {
      mediaKey,
      language,
      source: 'imported_subtitle',
      hintFormat,
    });

    if (result.cues.length === 0) {
      return reply.code(422).send({
        ok: false,
        error: 'No valid timed subtitle cues found in the imported file.',
        warnings: result.warnings,
      });
    }

    return {
      ok: true,
      format: result.format,
      cues: result.cues,
      warnings: result.warnings,
      originalCueCount: result.originalCueCount,
      timingTransform: createInitialTransform(false),
    };
  });

  app.post('/api/subtitles/verify-alignment', { bodyLimit: 4_500_000 }, async (request, reply) => {
    if (!requireAuth(request, reply)) return;
    const parsed = VerifyAlignmentRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'Invalid verify-alignment payload.' });
    }

    const {
      cues,
      windows,
      allowGeminiSemantic,
      subtitleLanguage,
      audioLanguageHint,
      evaluateFramerateDrift,
      previousMatches,
    } = parsed.data;

    const allVad: VadInterval[] = [];
    const windowVads = windows.map((w) => {
      const pcm16 = decodePcm16Base64(w.pcm16Base64);
      const vads = extractVadIntervalsFromPcm16(pcm16, w.windowStartMs);
      allVad.push(...vads);
      return { window: w, vads, buffer: Buffer.from(w.pcm16Base64, 'base64') };
    });

    if (allVad.length === 0) {
      return {
        ok: true,
        transform: createInitialTransform(false),
        candidateMismatch: false,
        reason: 'Sampled audio contained silence or music without clear dialogue.',
        audioVadCount: 0,
        matchedAnchorsCount: 0,
        methodUsed: 'unverified' as const,
      };
    }

    const fftTransform = alignAudioVadWithSubtitlesFft({
      audioVad: allVad,
      cues,
      evaluateFramerateDrift,
    });

    let finalTransform: TimingTransform = {
      ...fftTransform,
      verifiedSamples: Math.max(fftTransform.verifiedSamples, windows.length),
    };
    let candidateMismatch = false;
    let reason =
      fftTransform.verified
        ? `Audio-subtitle FFT correlation verified (${fftTransform.kind}, offset ${Math.round(fftTransform.offsetMs)}ms).`
        : 'FFT timing alignment needs semantic speech confirmation.';
    let matchedAnchorsCount = 0;
    let matchedAnchorsOut: MatchedAnchorEvidence[] = [...previousMatches];

    // Run bounded Gemini dialogue verification when confidence is inconclusive, multiple windows are sampled, or semantic verification is requested
    const spokenWindows = windowVads
      .filter((entry) => entry.vads.length > 0 && entry.window.durationMs >= 2000)
      .slice(0, 3);

    const shouldRunSemantic =
      allowGeminiSemantic &&
      Boolean(config.geminiApiKey) &&
      Boolean(transcriptionProvider.transcribePrerecordedAudio) &&
      spokenWindows.length > 0 &&
      (previousMatches.length < 3 || fftTransform.confidence < 0.92 || spokenWindows.length >= 2);

    if (shouldRunSemantic && transcriptionProvider.transcribePrerecordedAudio) {
      const anchors: DialogueSampleAnchor[] = [];
      const observedWordsAll: Array<{ text: string; startMs: number; endMs: number }> = [];

      for (const item of spokenWindows) {
        try {
          const transcription = await transcriptionProvider.transcribePrerecordedAudio({
            pcm16: item.buffer,
            sourceLanguage: audioLanguageHint,
            durationMs: item.window.durationMs,
          });
          usageTracker.setActiveModel(transcription.model);
          usageTracker.recordAudioSeconds(item.window.durationMs / 1000);
          usageTracker.recordApiRequest(transcription.inputTokens, transcription.outputTokens);

          const isCrossLanguage =
            subtitleLanguage &&
            subtitleLanguage !== 'none' &&
            audioLanguageHint !== 'auto' &&
            !languagesMatch(audioLanguageHint, subtitleLanguage);

          if (!isCrossLanguage) {
            if (transcription.words.length > 0) {
              for (const w of transcription.words) {
                observedWordsAll.push({
                  text: w.text,
                  startMs: Math.round(item.window.windowStartMs + w.startMs),
                  endMs: Math.round(item.window.windowStartMs + w.endMs),
                });
              }
            } else if (transcription.text.trim().length >= 6 && item.vads.length > 0) {
              const tokens = transcription.text.trim().split(/\s+/).filter(Boolean);
              const totalVadDur = item.vads.reduce(
                (acc, v) => acc + Math.max(100, v.endMs - v.startMs),
                0
              );
              let cursor = 0;
              for (const vad of item.vads) {
                const segDur = Math.max(100, vad.endMs - vad.startMs);
                const share = Math.max(1, Math.round((segDur / totalVadDur) * tokens.length));
                const slice = tokens.slice(cursor, cursor + share);
                cursor += slice.length;
                slice.forEach((tok, idx) => {
                  const s = Math.round(vad.startMs + (idx / slice.length) * segDur);
                  const e = Math.round(vad.startMs + ((idx + 1) / slice.length) * segDur);
                  observedWordsAll.push({ text: tok, startMs: s, endMs: Math.max(s + 50, e) });
                });
                if (cursor >= tokens.length) break;
              }
            }
          }

          const rawAnchors = groupWordsIntoAnchors(
            transcription.words,
            item.window.windowStartMs
          );
          if (rawAnchors.length === 0 && transcription.text.trim().length >= 8 && item.vads.length > 0) {
            rawAnchors.push({
              observedStartMs: item.vads[0]!.startMs,
              observedEndMs: item.vads[item.vads.length - 1]!.endMs,
              text: transcription.text.trim(),
            });
          }
          for (const anchor of rawAnchors) {
            if (isCrossLanguage) {
              const tr = await translationProvider.translateSegment({
                text: anchor.text,
                targetLanguage: subtitleLanguage,
                sourceLanguage: audioLanguageHint,
              });
              if (tr) {
                anchor.translatedHint = tr.translatedText;
                usageTracker.recordTranslation(tr.inputTokens, tr.outputTokens);
              }
            }
            anchors.push(anchor);
          }
        } catch {
          // Keep FFT alignment intact if Gemini semantic check fails temporarily
        }
      }

      // Priority 1: Smith-Waterman Word-Level DP + Acoustic VAD Onset Snapping
      const wordDpResult =
        observedWordsAll.length >= 3
          ? alignWordsAndVadWithSubtitles({
              observedWords: observedWordsAll,
              audioVad: allVad,
              cues,
              previousMatches,
            })
          : null;

      if (wordDpResult?.transform.verified) {
        matchedAnchorsOut = wordDpResult.matchedAnchors;
        matchedAnchorsCount = wordDpResult.matchedAnchors.length;
        candidateMismatch = false;
        finalTransform = {
          ...wordDpResult.transform,
          method: fftTransform.verified ? 'hybrid_fft_dialogue' : 'dialogue_anchor',
        };
        reason = wordDpResult.reason;
      } else if (anchors.length > 0) {
        const semantic = alignDialogueAnchors({ anchors, cues });
        matchedAnchorsOut = semantic.matchedAnchors;
        matchedAnchorsCount = semantic.matchedAnchors.length;
        candidateMismatch =
          semantic.candidateMismatch || Boolean(wordDpResult?.candidateMismatch);

        if (semantic.candidateMismatch) {
          finalTransform = semantic.transform;
          reason = semantic.reason;
        } else if (
          semantic.transform.verified &&
          (!fftTransform.verified ||
            semantic.transform.kind === 'piecewise' ||
            semantic.transform.kind === 'linear' ||
            semantic.transform.confidence >= fftTransform.confidence - 0.08)
        ) {
          finalTransform = {
            ...semantic.transform,
            verifiedSamples: Math.max(semantic.transform.verifiedSamples, windows.length),
            method: fftTransform.verified ? 'hybrid_fft_dialogue' : 'dialogue_anchor',
          };
          reason = semantic.reason;
        }
      } else if (wordDpResult?.candidateMismatch) {
        candidateMismatch = true;
        finalTransform = wordDpResult.transform;
        reason = wordDpResult.reason;
      }
    }

    return {
      ok: true,
      transform: finalTransform,
      candidateMismatch,
      reason,
      audioVadCount: allVad.length,
      matchedAnchorsCount,
      matchedAnchors: matchedAnchorsOut,
      methodUsed: finalTransform.method,
    };
  });
}
