import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import {
  ClientWsMessageSchema,
  MAX_WS_MESSAGE_BYTES,
  buildNetflixTimedCues,
  languagesMatch,
  type ServerHealthStatus,
  type ServerWsMessage,
} from '@cinemaflow/shared';
import { z } from 'zod';
import { PairingManager } from './auth/pairing.js';
import { loadServerConfig, type ServerConfig } from './config.js';
import {
  GeminiTranscriptionProvider,
  type TranscriptionProvider,
} from './gemini/transcription-provider.js';
import {
  GeminiTranslationProvider,
  type TranslationProvider,
} from './gemini/translation-provider.js';
import { SessionManager } from './session/session-manager.js';
import { UsageTracker } from './usage/usage-tracker.js';
import { HybridMediaIdentifier, type MediaIdentifier } from './subtitles/media-identifier.js';
import { OpenSubtitlesProvider } from './subtitles/opensubtitles.js';
import type { SubtitleProvider } from './subtitles/provider.js';
import { registerSubtitleSyncRoutes } from './subtitles/routes.js';

export interface ServerDependencies {
  config?: ServerConfig;
  transcriptionProvider?: TranscriptionProvider;
  translationProvider?: TranslationProvider;
  subtitleProvider?: SubtitleProvider;
  mediaIdentifier?: MediaIdentifier;
  pairingToken?: string;
}

export async function buildCinemaFlowServer(deps: ServerDependencies = {}): Promise<{
  app: FastifyInstance;
  config: ServerConfig;
  pairingManager: PairingManager;
  usageTracker: UsageTracker;
}> {
  const config = deps.config ?? loadServerConfig();
  const pairingManager = new PairingManager(config.dataDir, config.tokenFilePath, deps.pairingToken);
  const usageTracker = new UsageTracker(config.dataDir);

  const transcriptionProvider =
    deps.transcriptionProvider ??
    new GeminiTranscriptionProvider({
      apiKey: config.geminiApiKey,
      liveModel: config.transcriptionModel,
      prerecordedModel: config.prerecordedTranscriptionModel,
      fallbackModel: config.fallbackTranscriptionModel,
    });

  const translationProvider =
    deps.translationProvider ??
    new GeminiTranslationProvider({
      apiKey: config.geminiApiKey,
      model: config.translationModel,
    });

  const subtitleProvider =
    deps.subtitleProvider ??
    new OpenSubtitlesProvider({
      apiKey: config.openSubtitlesApiKey,
      username: config.openSubtitlesUsername,
      password: config.openSubtitlesPassword,
      userAgent: config.openSubtitlesUserAgent,
    });

  const mediaIdentifier =
    deps.mediaIdentifier ??
    new HybridMediaIdentifier({
      apiKey: config.geminiApiKey,
      model: config.translationModel,
    });

  const app = Fastify({
    logger: false,
    bodyLimit: MAX_WS_MESSAGE_BYTES,
  });

  await app.register(websocket, {
    options: {
      maxPayload: MAX_WS_MESSAGE_BYTES,
    },
  });

  // Strict origin validation: only chrome-extension:// origins (and explicit test origin in tests)
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !pairingManager.isAllowedExtensionOrigin(origin, config.allowTestOrigin)) {
      reply.code(403).send({ error: 'Forbidden origin' });
      return reply;
    }
    if (origin) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      reply.header('Vary', 'Origin');
    }
    if (request.method === 'OPTIONS') {
      reply.code(204).send();
      return reply;
    }
  });

  // Never expose GEMINI_API_KEY in any endpoint
  app.get('/api/health', async (): Promise<ServerHealthStatus> => {
    return {
      online: true,
      configured: Boolean(config.geminiApiKey),
      openSubtitlesConfigured: Boolean(config.openSubtitlesApiKey),
      paired: pairingManager.isPaired(),
      version: '1.0.0',
      transcriptionModel: config.transcriptionModel,
      fallbackModel: config.fallbackTranscriptionModel,
      translationModel: config.translationModel,
      liveApiSupported: config.transcriptionModel.includes('live'),
    };
  });

  app.post('/api/pair', async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin || !pairingManager.isAllowedExtensionOrigin(origin, config.allowTestOrigin)) {
      return reply.code(403).send({ error: 'Pairing requires a valid chrome-extension origin.' });
    }
    const { token } = pairingManager.registerExtensionOrigin(origin);
    return { ok: true, token };
  });

  app.post('/api/pair/rotate', async (request, reply) => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const nextToken = pairingManager.rotateToken();
    return { ok: true, token: nextToken };
  });

  app.get('/api/usage', async (request, reply) => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    return { ok: true, usage: usageTracker.getSnapshot() };
  });

  const LookaheadRequestSchema = z.object({
    mediaStartMs: z.number().nonnegative(),
    durationMs: z.number().positive().max(65000),
    sourceLanguage: z.string().min(2).max(16).default('auto'),
    targetLanguage: z.string().min(2).max(16).default('none'),
    pcm16Base64: z.string().min(1).max(3_200_000),
  });

  const TranscribeSegmentRequestSchema = z.object({
    chunkStartMs: z.number().nonnegative(),
    durationMs: z.number().positive().max(65000),
    mediaDurationMs: z.number().nonnegative().default(0),
    mediaKey: z.string().min(1).max(512).default('media'),
    audioTrackId: z.string().min(1).max(128).default('default'),
    sourceLanguage: z.string().min(2).max(16).default('auto'),
    targetLanguage: z.string().min(2).max(16).default('none'),
    maxLines: z.number().int().min(1).max(4).default(2),
    pcm16Base64: z.string().min(1).max(3_200_000),
  });

  const TranslateCuesRequestSchema = z.object({
    cues: z
      .array(
        z.object({
          id: z.string().min(1).max(128),
          text: z.string().min(1).max(2000),
          language: z.string().max(32).optional(),
        })
      )
      .max(60),
    sourceLanguage: z.string().min(2).max(16).default('auto'),
    targetLanguage: z.string().min(2).max(16),
  });

  app.post('/api/transcribe-segment', { bodyLimit: 4_500_000 }, async (request, reply) => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    if (!config.geminiApiKey) {
      return reply.code(503).send({ error: 'GEMINI_API_KEY is not configured.' });
    }
    const parsed = TranscribeSegmentRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid transcribe-segment payload.' });
    }

    const pcm16 = Buffer.from(parsed.data.pcm16Base64, 'base64');
    const abortController = new AbortController();
    request.raw.on('close', () => {
      if (!request.raw.complete) {
        abortController.abort();
      }
    });

    let words: Array<{ text: string; startMs: number; endMs: number; speaker?: string }> = [];
    let fullText = '';
    let modelUsed = config.prerecordedTranscriptionModel;
    let estimatedTiming = false;
    let processingMs = 0;

    if (transcriptionProvider.transcribePrerecordedAudio) {
      const result = await transcriptionProvider.transcribePrerecordedAudio({
        pcm16,
        sourceLanguage: parsed.data.sourceLanguage,
        durationMs: parsed.data.durationMs,
        signal: abortController.signal,
      });
      usageTracker.setActiveModel(result.model);
      usageTracker.recordAudioSeconds(parsed.data.durationMs / 1000);
      usageTracker.recordApiRequest(result.inputTokens, result.outputTokens);
      words = result.words.map((w) => ({
        text: w.text,
        startMs: Math.round(parsed.data.chunkStartMs + w.startMs),
        endMs: Math.round(parsed.data.chunkStartMs + w.endMs),
        speaker: w.speaker,
      }));
      fullText = result.text;
      modelUsed = result.model;
      estimatedTiming = result.estimatedTiming;
      processingMs = result.processingMs;
    } else if (transcriptionProvider.transcribeLookaheadSegment) {
      const t0 = Date.now();
      const result = await transcriptionProvider.transcribeLookaheadSegment({
        pcm16,
        sourceLanguage: parsed.data.sourceLanguage,
        durationMs: parsed.data.durationMs,
      });
      usageTracker.recordAudioSeconds(parsed.data.durationMs / 1000);
      usageTracker.recordApiRequest(result.inputTokens, result.outputTokens);
      for (const seg of result.segments) {
        const tokens = seg.text.split(/\s+/).filter(Boolean);
        const span = Math.max(200, seg.endOffsetMs - seg.startOffsetMs);
        tokens.forEach((tok, idx) => {
          const s = Math.round(parsed.data.chunkStartMs + seg.startOffsetMs + (idx / Math.max(1, tokens.length)) * span);
          const e = Math.round(parsed.data.chunkStartMs + seg.startOffsetMs + ((idx + 1) / Math.max(1, tokens.length)) * span);
          words.push({ text: tok, startMs: s, endMs: Math.max(s + 40, e) });
        });
      }
      fullText = result.segments.map((s) => s.text).join(' ');
      estimatedTiming = true;
      processingMs = Date.now() - t0;
    } else {
      return reply.code(501).send({ error: 'Prerecorded transcription unavailable.' });
    }

    const totalDur =
      parsed.data.mediaDurationMs > 0
        ? parsed.data.mediaDurationMs
        : parsed.data.chunkStartMs + parsed.data.durationMs;

    const cues = buildNetflixTimedCues({
      words,
      mediaKey: parsed.data.mediaKey,
      audioTrackId: parsed.data.audioTrackId,
      mediaDurationMs: totalDur,
      language: parsed.data.sourceLanguage === 'auto' ? 'und' : parsed.data.sourceLanguage,
      source: 'gemini_transcribe',
      maxLines: parsed.data.maxLines,
    });

    return {
      ok: true,
      model: modelUsed,
      estimatedTiming,
      processingMs,
      rtf:
        parsed.data.durationMs > 0
          ? Number((processingMs / parsed.data.durationMs).toFixed(3))
          : 0,
      text: fullText,
      words,
      cues,
      usage: usageTracker.getSnapshot(),
    };
  });

  app.post('/api/translate-cues', { bodyLimit: 1_000_000 }, async (request, reply) => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    if (!config.geminiApiKey) {
      return reply.code(503).send({ error: 'GEMINI_API_KEY is not configured.' });
    }
    const parsed = TranslateCuesRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid translate-cues payload.' });
    }

    const { cues, sourceLanguage, targetLanguage } = parsed.data;
    if (targetLanguage === 'none' || languagesMatch(targetLanguage, sourceLanguage)) {
      return {
        ok: true,
        translations: cues.map((c) => ({ id: c.id, translatedText: c.text })),
      };
    }

    const translations = await Promise.all(
      cues.map(async (c) => {
        if (languagesMatch(targetLanguage, c.language)) {
          return { id: c.id, translatedText: c.text };
        }
        const tr = await translationProvider.translateSegment({
          text: c.text,
          targetLanguage,
          sourceLanguage: c.language ?? sourceLanguage,
        });
        if (tr) {
          usageTracker.recordTranslation(tr.inputTokens, tr.outputTokens);
          return { id: c.id, translatedText: tr.translatedText };
        }
        return { id: c.id, translatedText: undefined };
      })
    );

    return { ok: true, translations };
  });

  app.post('/api/lookahead', { bodyLimit: 4_500_000 }, async (request, reply) => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!pairingManager.verifyToken(token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    if (!config.geminiApiKey) {
      return reply.code(503).send({ error: 'GEMINI_API_KEY is not configured.' });
    }
    const parsed = LookaheadRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid lookahead payload.' });
    }
    const pcm16 = Buffer.from(parsed.data.pcm16Base64, 'base64');

    if (transcriptionProvider.transcribePrerecordedAudio) {
      const res = await transcriptionProvider.transcribePrerecordedAudio({
        pcm16,
        sourceLanguage: parsed.data.sourceLanguage,
        durationMs: parsed.data.durationMs,
      });
      usageTracker.setActiveModel(res.model);
      usageTracker.recordAudioSeconds(parsed.data.durationMs / 1000);
      usageTracker.recordApiRequest(res.inputTokens, res.outputTokens);

      const cues = buildNetflixTimedCues({
        words: res.words,
        mediaKey: 'lookahead',
        mediaDurationMs: parsed.data.durationMs,
        language: parsed.data.sourceLanguage,
        source: 'gemini_transcribe',
      });

      const segments = await Promise.all(
        cues.map(async (cue, idx) => {
          let translatedText: string | undefined;
          const shouldTranslate =
            parsed.data.targetLanguage !== 'none' &&
            !languagesMatch(parsed.data.targetLanguage, parsed.data.sourceLanguage);
          if (shouldTranslate) {
            const tr = await translationProvider.translateSegment({
              text: cue.text,
              targetLanguage: parsed.data.targetLanguage,
              sourceLanguage: parsed.data.sourceLanguage,
            });
            if (tr) {
              translatedText = tr.translatedText;
              usageTracker.recordTranslation(tr.inputTokens, tr.outputTokens);
            }
          }
          return {
            id: `lookahead-${Math.round(parsed.data.mediaStartMs)}-${idx}`,
            startMs: Math.round(parsed.data.mediaStartMs + cue.startMs),
            endMs: Math.round(parsed.data.mediaStartMs + cue.endMs),
            text: cue.text,
            translatedText,
            detectedLanguage: cue.language,
          };
        })
      );
      return { ok: true, segments };
    }

    if (!transcriptionProvider.transcribeLookaheadSegment) {
      return reply.code(501).send({ error: 'Lookahead transcription unavailable.' });
    }

    const result = await transcriptionProvider.transcribeLookaheadSegment({
      pcm16,
      sourceLanguage: parsed.data.sourceLanguage,
      durationMs: parsed.data.durationMs,
    });
    usageTracker.recordApiRequest(result.inputTokens, result.outputTokens);

    const segments = await Promise.all(
      result.segments.map(async (seg, idx) => {
        let translatedText: string | undefined;
        const shouldTranslate =
          parsed.data.targetLanguage !== 'none' &&
          !languagesMatch(parsed.data.targetLanguage, parsed.data.sourceLanguage) &&
          !languagesMatch(parsed.data.targetLanguage, seg.detectedLanguage);

        if (shouldTranslate) {
          const tr = await translationProvider.translateSegment({
            text: seg.text,
            targetLanguage: parsed.data.targetLanguage,
            sourceLanguage: seg.detectedLanguage ?? parsed.data.sourceLanguage,
          });
          if (tr) {
            translatedText = tr.translatedText;
            usageTracker.recordTranslation(tr.inputTokens, tr.outputTokens);
          }
        }

        return {
          id: `lookahead-${Math.round(parsed.data.mediaStartMs)}-${idx}`,
          startMs: Math.round(parsed.data.mediaStartMs + seg.startOffsetMs),
          endMs: Math.round(parsed.data.mediaStartMs + seg.endOffsetMs),
          text: seg.text,
          translatedText,
          detectedLanguage: seg.detectedLanguage,
        };
      })
    );

    return { ok: true, segments };
  });

  app.get('/ws/subtitles', { websocket: true }, (socket, request) => {
    const origin = request.headers.origin;
    if (!pairingManager.isAllowedExtensionOrigin(origin, config.allowTestOrigin)) {
      socket.close(4003, 'Forbidden origin');
      return;
    }

    let authenticated = false;
    const sessionManager = new SessionManager({
      transcriptionProvider,
      translationProvider,
      usageTracker,
      defaultTranscriptionModel: config.transcriptionModel,
      translationModel: config.translationModel,
    });

    const send = (msg: ServerWsMessage) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(msg));
      }
    };

    const authTimeout = setTimeout(() => {
      if (!authenticated) {
        send({
          type: 'error',
          sessionId: null,
          code: 'UNAUTHORIZED',
          message: 'Authentication timeout.',
          recoverable: false,
        });
        socket.close(4001, 'Authentication timeout');
      }
    }, 5000);

    socket.on('message', (rawData: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) {
        if (!authenticated) {
          socket.close(4001, 'Unauthorized binary frame');
          return;
        }
        const bytes = Buffer.isBuffer(rawData)
          ? rawData
          : Array.isArray(rawData)
            ? Buffer.concat(rawData)
            : Buffer.from(rawData);
        if (bytes.byteLength > MAX_WS_MESSAGE_BYTES) {
          socket.close(1009, 'Binary frame too large');
          return;
        }
        void sessionManager.handleBinaryFrame(bytes, send);
        return;
      }

      let text: string;
      if (Buffer.isBuffer(rawData)) {
        if (rawData.byteLength > MAX_WS_MESSAGE_BYTES) {
          socket.close(1009, 'Message too large');
          return;
        }
        text = rawData.toString('utf8');
      } else {
        text = Buffer.from(rawData as ArrayBuffer).toString('utf8');
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        send({
          type: 'error',
          sessionId: null,
          code: 'INVALID_MESSAGE',
          message: 'Malformed JSON payload.',
          recoverable: true,
        });
        return;
      }

      const parsed = ClientWsMessageSchema.safeParse(json);
      if (!parsed.success) {
        send({
          type: 'error',
          sessionId: null,
          code: 'INVALID_MESSAGE',
          message: 'Invalid WebSocket message schema.',
          recoverable: true,
        });
        return;
      }

      const msg = parsed.data;
      if (!authenticated) {
        if (msg.type !== 'auth' || !pairingManager.verifyToken(msg.token)) {
          send({
            type: 'error',
            sessionId: null,
            code: 'UNAUTHORIZED',
            message: 'Invalid local pairing token.',
            recoverable: false,
          });
          socket.close(4001, 'Unauthorized');
          return;
        }
        authenticated = true;
        clearTimeout(authTimeout);
        send({
          type: 'auth_ok',
          serverVersion: '1.0.0',
          configured: Boolean(config.geminiApiKey),
          transcriptionModel: config.transcriptionModel,
          fallbackModel: config.fallbackTranscriptionModel,
          translationModel: config.translationModel,
        });
        return;
      }

      void sessionManager.handleMessage(msg, send);
    });

    socket.on('close', () => {
      clearTimeout(authTimeout);
      void sessionManager.stopSession();
    });

    socket.on('error', () => {
      clearTimeout(authTimeout);
      void sessionManager.stopSession();
    });
  });

  registerSubtitleSyncRoutes({
    app,
    config,
    pairingManager,
    usageTracker,
    subtitleProvider,
    mediaIdentifier,
    transcriptionProvider,
    translationProvider,
  });

  return { app, config, pairingManager, usageTracker };
}

