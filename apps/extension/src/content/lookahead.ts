import {
  DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
  GEMINI_LIVE_SAMPLE_RATE,
  LOOKAHEAD_CHUNK_OVERLAP_MS,
  LOOKAHEAD_MAX_SECONDS,
  LOOKAHEAD_MIN_SECONDS,
  LOOKAHEAD_TARGET_SECONDS,
  buildMediaIdentityKey,
  buildNetflixTimedCues,
  languagesMatch,
  mergeCoveredRanges,
  mergeOverlappingWords,
  type SubtitleCue,
  type SubtitleSourceKind,
  type SubtitleStatus,
  type WordTiming,
} from '@cinemaflow/shared';
import type { RuntimeMessage } from '../shared/chrome-messages.js';
import { getActiveAudioTrackId, probeAheadMediaEligibility } from './media-source.js';

export interface LookaheadEligibility {
  eligible: boolean;
  reason?: string;
}

/**
 * Legacy helper retained for compatibility: validates whether a <video> element permits
 * authorized browser-side lookahead audio extraction without violating DRM or CORS.
 */
export function checkLookaheadEligibility(video: HTMLVideoElement | null): LookaheadEligibility {
  if (!video) return { eligible: false, reason: 'No HTML5 video element detected.' };
  if (video.mediaKeys) return { eligible: false, reason: 'Protected EME/DRM stream; using live mode.' };
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    return { eligible: false, reason: 'Live or unknown duration stream; using live mode.' };
  }
  const src = video.currentSrc || video.src;
  if (!src || src.startsWith('mediasource:')) {
    return { eligible: false, reason: 'Opaque MediaSource stream; using live mode.' };
  }
  if (src.startsWith('blob:')) {
    return { eligible: true };
  }
  try {
    const parsed = new URL(src, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return { eligible: false, reason: 'Unsupported media URL protocol; using live mode.' };
    }
  } catch {
    return { eligible: false, reason: 'Invalid media source URL.' };
  }
  return { eligible: true };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isRangeCovered(
  coveredRanges: ReadonlyArray<readonly [number, number]>,
  startMs: number,
  endMs: number
): boolean {
  return coveredRanges.some(([s, e]) => s <= startMs + 400 && e >= endMs - 400);
}

/**
 * Adaptive ahead-of-playback media processor & cue scheduler for Priority A/B/C:
 * - Decodes authorized progressive or unencrypted HLS media silently into 16kHz PCM16 windows
 * - Sends bounded overlapping chunks to `gemini-3.5-transcribe` for word-level timestamps
 * - Deduplicates seam overlaps and builds Netflix-timed immutable cues ahead of playback
 * - Adapts lookahead depth (15s / 30s / 60s / 120s) based on measured RTF
 * - Saves cues & covered intervals to the local cache and translates ahead of playback
 */
export class PrerecordedLookaheadWorker {
  private decodedBuffer: AudioBuffer | null = null;
  private decodedSrc = '';
  private sessionId = '';
  private mediaKey = '';
  private audioTrackId = 'default';
  private durationMs = 0;
  private sourceLanguage = 'auto';
  private targetLanguage = 'none';
  private maxLines = 2;
  private sourceKind: SubtitleSourceKind = 'gemini_transcribe';
  private activeModel = DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL;

  private coveredRanges: Array<[number, number]> = [];
  private committedWords: WordTiming[] = [];
  private inFlightRanges = new Set<string>();
  private cancelled = false;
  private unavailable = false;
  private activeEpoch = 0;
  private rollingRtf = 0.25;
  private targetLookaheadSec = LOOKAHEAD_TARGET_SECONDS;
  private lastStatusEmitMs = 0;

  public reset(clearDecoded = false): void {
    this.activeEpoch += 1;
    this.inFlightRanges.clear();
    if (clearDecoded) {
      this.decodedBuffer = null;
      this.decodedSrc = '';
      this.coveredRanges = [];
      this.committedWords = [];
      this.unavailable = false;
      this.sessionId = '';
    }
  }

  public configureSession(params: {
    sessionId: string;
    mediaKey: string;
    durationMs: number;
    audioTrackId: string;
    sourceKind: SubtitleSourceKind;
    coveredRanges: Array<[number, number]>;
    sourceLanguage: string;
    targetLanguage: string;
    maxLines: number;
    needsTranscription: boolean;
  }): void {
    this.sessionId = params.sessionId;
    this.mediaKey = params.mediaKey;
    this.durationMs = params.durationMs;
    this.audioTrackId = params.audioTrackId;
    this.sourceKind = params.sourceKind;
    this.coveredRanges = mergeCoveredRanges(params.coveredRanges);
    this.sourceLanguage = params.sourceLanguage;
    this.targetLanguage = params.targetLanguage;
    this.maxLines = params.maxLines;
    this.unavailable = !params.needsTranscription;
    this.cancelled = false;
    this.inFlightRanges.clear();
    this.activeEpoch += 1;
  }

  public isUnavailable(): boolean {
    return this.unavailable;
  }

  public getAdaptiveTargetSeconds(): number {
    return this.targetLookaheadSec;
  }

  private adaptLookaheadWindow(rtf: number): void {
    this.rollingRtf = this.rollingRtf * 0.5 + rtf * 0.5;
    if (this.rollingRtf <= 0.25) {
      this.targetLookaheadSec = Math.min(LOOKAHEAD_MAX_SECONDS, 60);
    } else if (this.rollingRtf <= 0.55) {
      this.targetLookaheadSec = LOOKAHEAD_TARGET_SECONDS;
    } else {
      this.targetLookaheadSec = LOOKAHEAD_MIN_SECONDS;
    }
  }

  public async translateNativeCuesIfNeeded(params: {
    sessionId: string;
    cues: SubtitleCue[];
    sourceLanguage: string;
    targetLanguage: string;
    onTranslatedBatch: (updates: Map<string, string>) => void;
  }): Promise<void> {
    if (
      params.targetLanguage === 'none' ||
      languagesMatch(params.targetLanguage, params.sourceLanguage)
    ) {
      return;
    }
    const batchSize = 40;
    const merged = new Map<string, string>();
    for (let i = 0; i < params.cues.length; i += batchSize) {
      if (this.cancelled || this.sessionId !== params.sessionId) return;
      const slice = params.cues.slice(i, i + batchSize);
      const res = (await chrome.runtime.sendMessage({
        type: 'PRECISION_TRANSLATE_CUES',
        sessionId: params.sessionId,
        cues: slice.map((c) => ({ id: c.id, text: c.text, language: c.language })),
        sourceLanguage: params.sourceLanguage,
        targetLanguage: params.targetLanguage,
      } satisfies RuntimeMessage)) as {
        ok?: boolean;
        translations?: Array<{ id: string; translatedText?: string }>;
      };
      if (res?.ok && Array.isArray(res.translations)) {
        for (const t of res.translations) {
          if (t.translatedText) merged.set(t.id, t.translatedText);
        }
        params.onTranslatedBatch(merged);
      }
    }
  }

  private async ensureDecodedAudioBuffer(video: HTMLVideoElement): Promise<AudioBuffer> {
    const src = video.currentSrc || video.src;
    if (this.decodedBuffer && this.decodedSrc === src) {
      return this.decodedBuffer;
    }

    const eligibility = await probeAheadMediaEligibility(video);
    if (!eligibility.supported) {
      throw new Error(eligibility.reason);
    }

    let arrayBuf: ArrayBuffer;
    if (eligibility.kind === 'hls_cors' && eligibility.hlsSegments?.length) {
      // Fetch first segments sequentially or full small unencrypted HLS audio buffer
      const buffers: Uint8Array[] = [];
      let totalLen = 0;
      for (const seg of eligibility.hlsSegments) {
        const segRes = await fetch(seg.url, { mode: 'cors' });
        if (!segRes.ok) {
          throw new Error(`HLS segment HTTP ${segRes.status}`);
        }
        const bytes = new Uint8Array(await segRes.arrayBuffer());
        totalLen += bytes.byteLength;
        if (totalLen > 180 * 1024 * 1024) {
          throw new Error('HLS media exceeds safe memory limit.');
        }
        buffers.push(bytes);
      }
      const joined = new Uint8Array(totalLen);
      let off = 0;
      for (const b of buffers) {
        joined.set(b, off);
        off += b.byteLength;
      }
      arrayBuf = joined.buffer;
    } else {
      const res = await fetch(src, src.startsWith('blob:') ? undefined : { mode: 'cors' });
      if (!res.ok) {
        throw new Error(`Media fetch HTTP ${res.status}`);
      }
      arrayBuf = await res.arrayBuffer();
    }

    const audioCtx = new AudioContext();
    try {
      this.decodedBuffer = await audioCtx.decodeAudioData(arrayBuf);
      this.decodedSrc = src;
      this.durationMs = Math.round(this.decodedBuffer.duration * 1000);
      this.audioTrackId = getActiveAudioTrackId(video);
      this.mediaKey =
        this.mediaKey ||
        buildMediaIdentityKey({ src, durationMs: this.durationMs, audioTrackId: this.audioTrackId });
      return this.decodedBuffer;
    } finally {
      await audioCtx.close().catch(() => {});
    }
  }

  private async renderPcm16Slice(
    buffer: AudioBuffer,
    startSec: number,
    endSec: number
  ): Promise<Int16Array> {
    const safeDur = Math.max(0.25, endSec - startSec);
    const targetFrames = Math.ceil(safeDur * GEMINI_LIVE_SAMPLE_RATE);
    const offline = new OfflineAudioContext(1, targetFrames, GEMINI_LIVE_SAMPLE_RATE);
    const srcNode = offline.createBufferSource();
    srcNode.buffer = buffer;
    srcNode.connect(offline.destination);
    srcNode.start(0, startSec, safeDur);
    const rendered = await offline.startRendering();
    const ch0 = rendered.getChannelData(0);

    const pcm16 = new Int16Array(ch0.length);
    for (let i = 0; i < ch0.length; i++) {
      const clamped = Math.max(-1, Math.min(1, ch0[i] ?? 0));
      pcm16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return pcm16;
  }

  private findNextUncoveredWindow(
    currentMs: number,
    durationMs: number,
    windowMs: number
  ): [number, number] | null {
    const horizonMs = Math.min(durationMs, currentMs + this.targetLookaheadSec * 1000);
    let cursorMs = Math.max(0, Math.floor(currentMs / 1000) * 1000);

    while (cursorMs < horizonMs) {
      const endMs = Math.min(durationMs, cursorMs + windowMs);
      const rangeKey = `${cursorMs}-${endMs}`;
      if (!isRangeCovered(this.coveredRanges, cursorMs, endMs) && !this.inFlightRanges.has(rangeKey)) {
        return [cursorMs, endMs];
      }
      cursorMs += Math.min(windowMs, 15000);
    }
    return null;
  }

  public async maybeProcessWindow(params: {
    video: HTMLVideoElement;
    sessionId: string;
    generation: number;
    onCuesReady: (cues: SubtitleCue[], generation: number) => void;
    onStatus?: (status: SubtitleStatus, message: string, bufferLeadSec: number, model: string) => void;
    onFallbackToLive: (reason: string) => void;
  }): Promise<void> {
    if (this.cancelled || this.unavailable) return;
    if (this.inFlightRanges.size >= 2) return; // Bounded concurrency cap = 2

    const eligibility = checkLookaheadEligibility(params.video);
    if (!eligibility.eligible) {
      this.unavailable = true;
      params.onFallbackToLive(eligibility.reason ?? 'Lookahead unavailable; using live mode.');
      return;
    }

    const epochAtStart = this.activeEpoch;
    const currentMs = Math.max(0, Math.round((params.video.currentTime || 0) * 1000));

    let buffer: AudioBuffer;
    try {
      buffer = await this.ensureDecodedAudioBuffer(params.video);
    } catch (err) {
      if (epochAtStart !== this.activeEpoch || this.cancelled) return;
      this.unavailable = true;
      params.onFallbackToLive(
        err instanceof Error
          ? err.message
          : 'Live subtitles — upcoming audio is not browser-accessible.'
      );
      return;
    }

    if (epochAtStart !== this.activeEpoch || this.cancelled) return;

    const totalDurMs = Math.round(buffer.duration * 1000);
    const chunkSpanMs = Math.max(LOOKAHEAD_MIN_SECONDS, Math.min(30, this.targetLookaheadSec)) * 1000;
    const nextWindow = this.findNextUncoveredWindow(currentMs, totalDurMs, chunkSpanMs);
    if (!nextWindow) {
      return;
    }

    const [nominalStartMs, nominalEndMs] = nextWindow;
    const rangeKey = `${nominalStartMs}-${nominalEndMs}`;
    this.inFlightRanges.add(rangeKey);

    try {
      // Include 1.5s leading overlap padding when continuing past 0ms so phrases straddling chunks don't clip
      const overlapPadMs = nominalStartMs > 0 ? Math.min(LOOKAHEAD_CHUNK_OVERLAP_MS, nominalStartMs) : 0;
      const chunkStartMs = nominalStartMs - overlapPadMs;
      const chunkEndMs = nominalEndMs;
      const chunkDurationMs = chunkEndMs - chunkStartMs;

      if (chunkDurationMs < 500) {
        this.coveredRanges = mergeCoveredRanges(this.coveredRanges, [nominalStartMs, nominalEndMs]);
        return;
      }

      const leadBefore = this.computeCoveredLeadSec(currentMs);
      if (leadBefore < 2 && Date.now() - this.lastStatusEmitMs > 1000) {
        this.lastStatusEmitMs = Date.now();
        params.onStatus?.('connecting', 'Preparing synchronized subtitles...', leadBefore, this.activeModel);
      }

      const pcm16 = await this.renderPcm16Slice(buffer, chunkStartMs / 1000, chunkEndMs / 1000);
      if (epochAtStart !== this.activeEpoch || this.cancelled) return;

      const res = (await chrome.runtime.sendMessage({
        type: 'PRECISION_TRANSCRIBE_SEGMENT',
        sessionId: params.sessionId,
        chunkStartMs,
        durationMs: chunkDurationMs,
        mediaDurationMs: totalDurMs,
        mediaKey: this.mediaKey,
        audioTrackId: this.audioTrackId,
        pcm16Base64: arrayBufferToBase64(pcm16.buffer as ArrayBuffer),
      } satisfies RuntimeMessage)) as {
        ok?: boolean;
        model?: string;
        rtf?: number;
        words?: WordTiming[];
        cues?: SubtitleCue[];
        error?: string;
      };

      if (epochAtStart !== this.activeEpoch || this.cancelled) return;

      if (!res?.ok) {
        throw new Error(res?.error || 'Backend transcription request failed.');
      }

      if (res.model) this.activeModel = res.model;
      if (typeof res.rtf === 'number' && Number.isFinite(res.rtf) && res.rtf > 0) {
        this.adaptLookaheadWindow(res.rtf);
      }

      const incomingWords = Array.isArray(res.words) ? res.words : [];
      if (incomingWords.length > 0) {
        this.committedWords = mergeOverlappingWords(this.committedWords, incomingWords, nominalStartMs);
      }

      // Rebuild Netflix-compliant cues cleanly across committed timeline
      let builtCues =
        this.committedWords.length > 0
          ? buildNetflixTimedCues({
              words: this.committedWords,
              mediaKey: this.mediaKey,
              audioTrackId: this.audioTrackId,
              mediaDurationMs: totalDurMs,
              language: this.sourceLanguage === 'auto' ? 'und' : this.sourceLanguage,
              source: 'gemini_transcribe',
              maxLines: this.maxLines,
            })
          : (res.cues ?? []);

      // Translate completed precision cues BEFORE playback reaches them when needed
      if (
        builtCues.length > 0 &&
        this.targetLanguage !== 'none' &&
        !languagesMatch(this.targetLanguage, this.sourceLanguage)
      ) {
        const chunkCues = builtCues.filter((c) => c.endMs >= chunkStartMs - 500);
        if (chunkCues.length > 0) {
          const trRes = (await chrome.runtime.sendMessage({
            type: 'PRECISION_TRANSLATE_CUES',
            sessionId: params.sessionId,
            cues: chunkCues.map((c) => ({ id: c.id, text: c.text, language: c.language })),
            sourceLanguage: this.sourceLanguage,
            targetLanguage: this.targetLanguage,
          } satisfies RuntimeMessage)) as {
            ok?: boolean;
            translations?: Array<{ id: string; translatedText?: string }>;
          };

          if (trRes?.ok && Array.isArray(trRes.translations)) {
            const trMap = new Map(
              trRes.translations
                .filter((t) => Boolean(t.translatedText))
                .map((t) => [t.id, t.translatedText!])
            );
            builtCues = builtCues.map((c) =>
              trMap.has(c.id) ? { ...c, translatedText: trMap.get(c.id) } : c
            );
          }
        }
      }

      if (epochAtStart !== this.activeEpoch || this.cancelled) return;

      this.coveredRanges = mergeCoveredRanges(this.coveredRanges, [nominalStartMs, nominalEndMs]);
      const leadAfter = this.computeCoveredLeadSec(Math.round((params.video.currentTime || 0) * 1000));

      params.onCuesReady(builtCues, params.generation);
      params.onStatus?.(
        'generating',
        `Synchronized subtitles ready (+${Math.round(leadAfter)}s buffered)`,
        leadAfter,
        this.activeModel
      );

      // Persist completed precision cues & covered range to local cache (no raw audio saved)
      chrome.runtime
        .sendMessage({
          type: 'PRECISION_SAVE_CUES_CACHE',
          sessionId: params.sessionId,
          mediaKey: this.mediaKey,
          durationMs: totalDurMs,
          audioTrackId: this.audioTrackId,
          model: this.activeModel,
          cues: builtCues,
          coveredRange: [nominalStartMs, nominalEndMs],
        } satisfies RuntimeMessage)
        .catch(() => {});
    } catch (err) {
      if (epochAtStart !== this.activeEpoch || this.cancelled) return;
      this.unavailable = true;
      params.onFallbackToLive(
        err instanceof Error ? err.message : 'Precision lookahead failed; falling back to live mode.'
      );
    } finally {
      this.inFlightRanges.delete(rangeKey);
    }
  }

  private computeCoveredLeadSec(currentMs: number): number {
    for (const [s, e] of this.coveredRanges) {
      if (currentMs >= s - 1000 && currentMs <= e) {
        return Math.max(0, (e - currentMs) / 1000);
      }
    }
    return 0;
  }

  public destroy(): void {
    this.cancelled = true;
    this.activeEpoch += 1;
    this.inFlightRanges.clear();
    this.decodedBuffer = null;
  }
}
