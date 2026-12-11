import crypto from 'node:crypto';
import {
  AUDIO_FRAME_DURATION_MS,
  DEFAULT_USAGE_LIMITS,
  LatencyDiagnosticsTracker,
  MAX_AUDIO_FRAME_AGE_MS,
  decodeBinaryAudioFrame,
  languagesMatch,
  type ClientWsMessage,
  type ServerWsMessage,
  type SubtitleSegment,
  type UsageLimits,
} from '@cinemaflow/shared';
import type {
  TranscriptionProvider,
  TranscriptionStreamHandle,
  TranscriptEventPayload,
} from '../gemini/transcription-provider.js';
import type { TranslationProvider } from '../gemini/translation-provider.js';
import type { UsageTracker } from '../usage/usage-tracker.js';

export type SendWsFn = (msg: ServerWsMessage) => void;

interface ActiveSession {
  sessionId: string;
  sourceLanguage: string;
  targetLanguage: string;
  bilingualMode: boolean;
  syncMode: 'live' | 'precision';
  limits: UsageLimits;
  streamHandle: TranscriptionStreamHandle;
  startedAtMs: number;
  lastCaptureTimestampMs: number;
  lastMediaTimeMs: number | null;
  playbackPaused: boolean;
  generation: number;
  seqCounter: number;
  segmentStartMs: number | null;
  utteranceOnsetRecvMs: number | null;
  firstInterimRecorded: boolean;
  noSpeechTimer: ReturnType<typeof setTimeout> | null;
  usageTimer: ReturnType<typeof setInterval> | null;
  activeModel: string;
  closed: boolean;
}

export class SessionManager {
  private readonly transcriptionProvider: TranscriptionProvider;
  private readonly translationProvider: TranslationProvider;
  private readonly usageTracker: UsageTracker;
  private readonly diagnostics = new LatencyDiagnosticsTracker();
  private readonly defaultTranscriptionModel: string;
  private readonly translationModel: string;
  private readonly translationCache = new Map<string, string>();

  private activeSession: ActiveSession | null = null;
  private clientClockOffsetMs: number | null = null;
  private framesInCurrentSecond = 0;
  private currentSecondWindow = 0;

  constructor(params: {
    transcriptionProvider: TranscriptionProvider;
    translationProvider: TranslationProvider;
    usageTracker: UsageTracker;
    defaultTranscriptionModel: string;
    translationModel: string;
  }) {
    this.transcriptionProvider = params.transcriptionProvider;
    this.translationProvider = params.translationProvider;
    this.usageTracker = params.usageTracker;
    this.defaultTranscriptionModel = params.defaultTranscriptionModel;
    this.translationModel = params.translationModel;
  }

  public async handleBinaryFrame(rawBytes: Uint8Array, send: SendWsFn): Promise<void> {
    const active = this.activeSession;
    if (!active || active.closed) {
      return;
    }

    const frame = decodeBinaryAudioFrame(rawBytes);
    if (!frame) {
      return;
    }

    // Discard frames belonging to an earlier playback generation (e.g. before seek)
    if (frame.generation < active.generation) {
      return;
    }

    if (active.playbackPaused) {
      if (!frame.isSilent && frame.speechActive) {
        active.playbackPaused = false;
        send({ type: 'status', sessionId: active.sessionId, status: 'listening' });
      } else {
        return;
      }
    }

    const nowMs = Date.now();
    await this.processAudioFrame(
      active,
      {
        captureTimestampMs: frame.captureTimestampMs,
        mediaTimeMs: frame.mediaTimeMs,
        isSilent: frame.isSilent,
        speechActive: frame.speechActive,
        audioStreamEnd: frame.audioStreamEnd,
        pcm: Buffer.from(frame.pcm16.buffer, frame.pcm16.byteOffset, frame.pcm16.byteLength),
        recvMs: nowMs,
      },
      send
    );
  }

  public async handleMessage(msg: ClientWsMessage, send: SendWsFn): Promise<void> {
    switch (msg.type) {
      case 'clock_sync': {
        const recvMs = Date.now();
        // Estimate offset: serverMs - clientMs (half-RTT adjustment occurs client-side too)
        this.clientClockOffsetMs = recvMs - msg.clientSendMs;
        send({
          type: 'clock_sync_ack',
          clientSendMs: msg.clientSendMs,
          serverRecvMs: recvMs,
          serverSendMs: Date.now(),
        });
        break;
      }

      case 'start_session': {
        await this.stopSession();
        const limits = msg.limits ?? DEFAULT_USAGE_LIMITS;
        const syncMode = msg.syncMode ?? 'live';

        this.diagnostics.reset(this.defaultTranscriptionModel, syncMode, AUDIO_FRAME_DURATION_MS);
        this.usageTracker.startSession({
          sessionId: msg.sessionId,
          activeModel: this.defaultTranscriptionModel,
          translationModel: this.translationModel,
          limits,
        });

        const preCheck = this.usageTracker.getSnapshot();
        if (preCheck.limitExceeded) {
          this.usageTracker.endSession();
          send({
            type: 'error',
            sessionId: msg.sessionId,
            code: 'USAGE_LIMIT_REACHED',
            message: preCheck.limitReason ?? 'Configured usage limit reached.',
            recoverable: false,
          });
          return;
        }

        const placeholderHandle: TranscriptionStreamHandle = {
          sendPcm16: async () => {},
          sendAudioStreamEnd: async () => {},
          updateLanguage: () => {},
          close: async () => {},
        };

        const active: ActiveSession = {
          sessionId: msg.sessionId,
          sourceLanguage: msg.sourceLanguage,
          targetLanguage: msg.targetLanguage,
          bilingualMode: msg.bilingualMode,
          syncMode,
          limits,
          streamHandle: placeholderHandle,
          startedAtMs: Date.now(),
          lastCaptureTimestampMs: Date.now(),
          lastMediaTimeMs: null,
          playbackPaused: false,
          generation: 0,
          seqCounter: 0,
          segmentStartMs: null,
          utteranceOnsetRecvMs: null,
          firstInterimRecorded: false,
          noSpeechTimer: null,
          usageTimer: null,
          activeModel: this.defaultTranscriptionModel,
          closed: false,
        };
        this.activeSession = active;

        let streamHandle: TranscriptionStreamHandle;
        try {
          streamHandle = await this.transcriptionProvider.createStream({
            sourceLanguage: msg.sourceLanguage,
            preferLiveMode: msg.preferLiveMode,
            callbacks: {
              onReady: ({ mode, model }) => {
                if (active.closed) return;
                active.activeModel = model;
                this.diagnostics.setModel(model);
                this.usageTracker.setActiveModel(model);
                send({
                  type: 'session_started',
                  sessionId: msg.sessionId,
                  mode,
                  model,
                });
              },
              onTranscript: (ev) => {
                if (active.closed || active.playbackPaused) return;
                this.handleTranscriptEvent(active, ev, send);
              },
              onError: (err) => {
                if (active.closed) return;
                send({
                  type: 'error',
                  sessionId: msg.sessionId,
                  code: err.code,
                  message: err.message,
                  recoverable: err.recoverable,
                });
                if (!err.recoverable) {
                  void this.stopSession();
                }
              },
              onClosed: (reason) => {
                if (active.closed) return;
                this.diagnostics.incrementReconnects();
                send({
                  type: 'status',
                  sessionId: msg.sessionId,
                  status: 'reconnecting',
                  message: reason,
                });
              },
            },
          });
        } catch {
          active.closed = true;
          if (this.activeSession === active) {
            this.activeSession = null;
          }
          this.usageTracker.endSession();
          return;
        }

        if (active.closed || this.activeSession !== active) {
          try {
            await streamHandle.close();
          } catch {
            // ignore
          }
          return;
        }

        active.streamHandle = streamHandle;

        active.usageTimer = setInterval(() => {
          if (active.closed) return;
          const usage = this.usageTracker.getSnapshot();
          send({ type: 'usage', usage });
          send({ type: 'diagnostics', diagnostics: this.diagnostics.getSnapshot() });
          if (usage.limitExceeded) {
            send({
              type: 'error',
              sessionId: active.sessionId,
              code: 'USAGE_LIMIT_REACHED',
              message: usage.limitReason ?? 'Configured usage limit reached.',
              recoverable: false,
            });
            void this.stopSession();
          }
        }, 2000);

        this.resetNoSpeechTimer(active, send);
        break;
      }

      case 'audio_chunk': {
        const active = this.activeSession;
        if (!active || active.sessionId !== msg.sessionId || active.closed || active.playbackPaused) {
          return;
        }

        const pcm = Buffer.from(msg.pcm16Base64, 'base64');
        await this.processAudioFrame(
          active,
          {
            captureTimestampMs: msg.captureTimestampMs,
            mediaTimeMs: msg.mediaTimeMs,
            isSilent: msg.isSilent,
            speechActive: !msg.isSilent,
            audioStreamEnd: false,
            pcm,
            recvMs: Date.now(),
          },
          send
        );
        break;
      }

      case 'playback_event': {
        const active = this.activeSession;
        if (!active || active.sessionId !== msg.sessionId || active.closed) return;
        active.lastMediaTimeMs = msg.mediaTimeMs;
        active.generation = Math.max(active.generation, msg.generation);

        if (msg.event === 'pause') {
          active.playbackPaused = true;
          active.utteranceOnsetRecvMs = null;
          active.firstInterimRecorded = false;
          void active.streamHandle.sendAudioStreamEnd();
          send({ type: 'status', sessionId: active.sessionId, status: 'paused' });
        } else if (msg.event === 'play') {
          active.playbackPaused = false;
          send({ type: 'status', sessionId: active.sessionId, status: 'listening' });
        } else if (msg.event === 'seek' || msg.event === 'video_switch') {
          active.segmentStartMs = msg.mediaTimeMs;
          active.utteranceOnsetRecvMs = null;
          active.firstInterimRecorded = false;
          // Signal stream end so Gemini finalizes/flushes any pre-seek speech rather than bleeding into post-seek dialogue
          void active.streamHandle.sendAudioStreamEnd();
        }
        break;
      }

      case 'update_languages': {
        const active = this.activeSession;
        if (!active || active.sessionId !== msg.sessionId || active.closed) return;
        active.sourceLanguage = msg.sourceLanguage;
        active.targetLanguage = msg.targetLanguage;
        active.bilingualMode = msg.bilingualMode;
        active.streamHandle.updateLanguage(msg.sourceLanguage);
        break;
      }

      case 'stop_session': {
        if (this.activeSession?.sessionId === msg.sessionId) {
          await this.stopSession();
          send({
            type: 'status',
            sessionId: msg.sessionId,
            status: 'ready',
            message: 'Subtitles stopped.',
          });
        }
        break;
      }

      case 'ping': {
        send({ type: 'pong', ts: msg.ts, serverTs: Date.now() });
        break;
      }
    }
  }

  private async processAudioFrame(
    active: ActiveSession,
    frame: {
      captureTimestampMs: number;
      mediaTimeMs: number | null;
      isSilent: boolean;
      speechActive: boolean;
      audioStreamEnd: boolean;
      pcm: Buffer;
      recvMs: number;
    },
    send: SendWsFn
  ): Promise<void> {
    // Rate limit: max 60 frames/sec
    const sec = Math.floor(frame.recvMs / 1000);
    if (sec !== this.currentSecondWindow) {
      this.currentSecondWindow = sec;
      this.framesInCurrentSecond = 0;
    }
    this.framesInCurrentSecond += 1;
    if (this.framesInCurrentSecond > 60) {
      return;
    }

    if (frame.pcm.length === 0 || frame.pcm.length > 32768) {
      return;
    }

    // Synchronized browser-to-backend transport latency using clock_sync offset
    if (this.clientClockOffsetMs !== null) {
      const synchronizedCaptureMs = frame.captureTimestampMs + this.clientClockOffsetMs;
      const transportMs = Math.max(0, Math.min(10000, frame.recvMs - synchronizedCaptureMs));
      this.diagnostics.recordTransportMs(transportMs);

      // Guard against stale backlog buildup: drop frames older than 3000ms
      if (transportMs > MAX_AUDIO_FRAME_AGE_MS) {
        this.diagnostics.incrementDroppedGaps(1);
        return;
      }
    }

    active.lastCaptureTimestampMs = frame.captureTimestampMs;
    if (frame.mediaTimeMs !== null) {
      active.lastMediaTimeMs = frame.mediaTimeMs;
    }

    if (frame.speechActive && active.utteranceOnsetRecvMs === null) {
      active.utteranceOnsetRecvMs = frame.recvMs;
      active.firstInterimRecorded = false;
    }

    if (active.segmentStartMs === null && !frame.isSilent) {
      active.segmentStartMs =
        frame.mediaTimeMs ?? Math.max(0, frame.captureTimestampMs - active.startedAtMs);
    }

    const frameSeconds = frame.pcm.length / (16000 * 2);
    this.usageTracker.recordAudioSeconds(
      frameSeconds > 0 ? frameSeconds : AUDIO_FRAME_DURATION_MS / 1000
    );

    const usageCheck = this.usageTracker.getSnapshot();
    if (usageCheck.limitExceeded) {
      send({ type: 'usage', usage: usageCheck });
      send({
        type: 'error',
        sessionId: active.sessionId,
        code: 'USAGE_LIMIT_REACHED',
        message: usageCheck.limitReason ?? 'Configured usage limit reached.',
        recoverable: false,
      });
      await this.stopSession();
      return;
    }

    const beforeSendMs = Date.now();
    await active.streamHandle.sendPcm16(frame.pcm, frame.isSilent);
    this.diagnostics.recordBackendQueueMs(Date.now() - beforeSendMs);

    if (frame.audioStreamEnd) {
      await active.streamHandle.sendAudioStreamEnd();
    }
  }

  private handleTranscriptEvent(
    active: ActiveSession,
    ev: TranscriptEventPayload,
    send: SendWsFn
  ): void {
    this.resetNoSpeechTimer(active, send);
    this.usageTracker.recordApiRequest(ev.inputTokens, ev.outputTokens);

    const now = Date.now();
    const generationAtEvent = active.generation;

    let firstInterimMs: number | undefined;
    let finalizationMs: number | undefined;

    if (active.utteranceOnsetRecvMs !== null) {
      const elapsedFromOnset = Math.max(0, now - active.utteranceOnsetRecvMs);
      if (!ev.isFinal && !active.firstInterimRecorded) {
        active.firstInterimRecorded = true;
        firstInterimMs = elapsedFromOnset;
        this.diagnostics.recordFirstInterimMs(elapsedFromOnset);
      } else if (ev.isFinal) {
        finalizationMs = elapsedFromOnset;
        this.diagnostics.recordFinalizationMs(elapsedFromOnset);
      }
    }

    const frameLatencyMs =
      this.clientClockOffsetMs !== null
        ? Math.max(
            0,
            Math.min(30000, now - (active.lastCaptureTimestampMs + this.clientClockOffsetMs))
          )
        : Math.max(0, Math.min(30000, now - active.lastCaptureTimestampMs));

    const reportedLatencyMs = firstInterimMs ?? finalizationMs ?? frameLatencyMs;
    this.diagnostics.recordEndToEndMs(reportedLatencyMs);

    const endMs = active.lastMediaTimeMs ?? Math.max(0, now - active.startedAtMs);
    const startMs = active.segmentStartMs ?? Math.max(0, endMs - 1200);
    const segmentId = crypto.randomUUID();

    const segment: SubtitleSegment = {
      id: segmentId,
      sessionId: active.sessionId,
      seq: active.seqCounter++,
      generation: generationAtEvent,
      text: ev.text,
      detectedLanguage: ev.detectedLanguage,
      speakerLabel: ev.speakerLabel,
      isFinal: ev.isFinal,
      startMs,
      endMs: Math.max(startMs + 400, endMs),
      estimatedTiming: true,
      latencyMs: reportedLatencyMs,
      firstInterimMs,
      finalizationMs,
      createdAt: now,
    };

    // Emit transcription IMMEDIATELY without waiting for translation
    send({ type: 'subtitle', segment });

    if (ev.isFinal) {
      active.segmentStartMs = null;
      active.utteranceOnsetRecvMs = null;
      active.firstInterimRecorded = false;
      send({ type: 'usage', usage: this.usageTracker.getSnapshot() });

      // Bypass translation completely when target matches source or detected language
      const bypassTranslation =
        active.targetLanguage === 'none' ||
        languagesMatch(active.targetLanguage, active.sourceLanguage) ||
        languagesMatch(active.targetLanguage, ev.detectedLanguage);

      if (!bypassTranslation) {
        const cacheKey = `${active.targetLanguage}::${ev.text.toLowerCase()}`;
        const cached = this.translationCache.get(cacheKey);
        if (cached) {
          send({
            type: 'translation_update',
            sessionId: active.sessionId,
            segmentId,
            translatedText: cached,
            targetLanguage: active.targetLanguage,
          });
          return;
        }

        const translateStart = Date.now();
        void this.translationProvider
          .translateSegment({
            text: ev.text,
            targetLanguage: active.targetLanguage,
            sourceLanguage: ev.detectedLanguage ?? active.sourceLanguage,
          })
          .then((res) => {
            // Discard stale translations after stop or seek/video switch
            if (!res || active.closed || active.generation !== generationAtEvent) return;
            this.diagnostics.recordTranslationMs(Date.now() - translateStart);
            this.usageTracker.recordTranslation(res.inputTokens, res.outputTokens);

            if (this.translationCache.size >= 200) {
              const firstKey = this.translationCache.keys().next().value;
              if (firstKey) this.translationCache.delete(firstKey);
            }
            this.translationCache.set(cacheKey, res.translatedText);

            send({
              type: 'translation_update',
              sessionId: active.sessionId,
              segmentId,
              translatedText: res.translatedText,
              targetLanguage: active.targetLanguage,
            });
          });
      }
    }
  }

  private resetNoSpeechTimer(active: ActiveSession, send: SendWsFn): void {
    if (active.noSpeechTimer) {
      clearTimeout(active.noSpeechTimer);
    }
    active.noSpeechTimer = setTimeout(() => {
      if (!active.closed && !active.playbackPaused) {
        send({
          type: 'status',
          sessionId: active.sessionId,
          status: 'no_speech',
          message: 'Listening — no spoken dialogue detected recently.',
        });
      }
    }, 12000);
  }

  public async stopSession(): Promise<void> {
    const active = this.activeSession;
    if (!active) return;
    this.activeSession = null;
    active.closed = true;

    if (active.noSpeechTimer) {
      clearTimeout(active.noSpeechTimer);
      active.noSpeechTimer = null;
    }
    if (active.usageTimer) {
      clearInterval(active.usageTimer);
      active.usageTimer = null;
    }

    try {
      await active.streamHandle.close();
    } catch {
      // ignore
    }
    this.usageTracker.endSession();
  }
}
