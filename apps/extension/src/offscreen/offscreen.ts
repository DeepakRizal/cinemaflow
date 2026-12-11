import {
  MAX_AUDIO_BUFFER_FRAMES,
  MAX_AUDIO_FRAME_AGE_MS,
  MAX_RECONNECT_ATTEMPTS,
  ServerWsMessageSchema,
  encodeBinaryAudioFrame,
  type ClientWsMessage,
  type UsageLimits,
} from '@cinemaflow/shared';
import type { RuntimeMessage } from '../shared/chrome-messages.js';
import { SinglePathAudioGraphController } from './audio-graph.js';

interface QueuedBinaryFrame {
  captureTimestampMs: number;
  payload: ArrayBuffer;
}

interface CaptureSession {
  sessionId: string;
  serverUrl: string;
  pairingToken: string;
  sourceLanguage: string;
  targetLanguage: string;
  bilingualMode: boolean;
  preferLiveMode: boolean;
  syncMode: 'live' | 'precision';
  tabDomain: string;
  limits: UsageLimits;
  ws: WebSocket | null;
  authenticated: boolean;
  seq: number;
  generation: number;
  isPaused: boolean;
  consecutiveAudibleWhilePaused: number;
  mediaTimeMs: number | null;
  playbackRate: number;
  hadSpeechRecently: boolean;
  consecutiveSilentFrames: number;
  sentStreamEndForSilence: boolean;
  preSpeechRing: Array<{ buffer: ArrayBuffer; rmsEnergy: number; captureTimestampMs: number }>;
  frameQueue: QueuedBinaryFrame[];
  reconnectAttempts: number;
  reconnectTimer: number | null;
  stopping: boolean;
}

const audioGraph = new SinglePathAudioGraphController();
let activeSession: CaptureSession | null = null;
let lifecycleChain: Promise<void> = Promise.resolve();

function runLifecycleSerialized(fn: () => Promise<void>): Promise<void> {
  const next = lifecycleChain.then(fn, fn);
  lifecycleChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function notifyBackground(msg: RuntimeMessage): void {
  chrome.runtime.sendMessage(msg).catch(() => {
    // Service worker may be waking up
  });
}

let verificationCancel: (() => void) | null = null;

async function cleanupCaptureLocked(sendStop = true): Promise<void> {
  if (verificationCancel) {
    verificationCancel();
    verificationCancel = null;
  }
  const session = activeSession;
  if (session) {
    activeSession = null;
    session.stopping = true;

    if (session.reconnectTimer !== null) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }

    if (session.ws) {
      try {
        if (sendStop && session.ws.readyState === WebSocket.OPEN && session.authenticated) {
          sendControlWs(session.ws, {
            type: 'stop_session',
            sessionId: session.sessionId,
          });
        }
        session.ws.close(1000, 'Capture stopped');
      } catch {
        // ignore
      }
      session.ws = null;
    }
  }

  await audioGraph.dispose();
}

async function cleanupCapture(sendStop = true): Promise<void> {
  return runLifecycleSerialized(() => cleanupCaptureLocked(sendStop));
}

function sendControlWs(ws: WebSocket, msg: ClientWsMessage): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function sendBinaryWs(ws: WebSocket, payload: ArrayBuffer): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > 262144) return false;
  ws.send(payload);
  return true;
}

function connectWebSocket(session: CaptureSession): void {
  if (session.stopping) return;

  notifyBackground({
    type: 'OFFSCREEN_STATUS_UPDATE',
    sessionId: session.sessionId,
    status: session.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
    message:
      session.reconnectAttempts > 0
        ? `Reconnecting to local backend (${session.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`
        : 'Connecting to local backend...',
  });

  const ws = new WebSocket(session.serverUrl);
  ws.binaryType = 'arraybuffer';
  session.ws = ws;
  session.authenticated = false;

  ws.onopen = () => {
    if (session.stopping) {
      ws.close();
      return;
    }
    sendControlWs(ws, {
      type: 'auth',
      token: session.pairingToken,
    });
  };

  ws.onmessage = (event) => {
    if (session.stopping || typeof event.data !== 'string') return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(event.data);
    } catch {
      return;
    }

    const parsed = ServerWsMessageSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    const msg = parsed.data;

    switch (msg.type) {
      case 'auth_ok': {
        session.authenticated = true;
        session.reconnectAttempts = 0;
        // Synchronize clocks immediately before starting the stream
        sendControlWs(ws, {
          type: 'clock_sync',
          clientSendMs: Date.now(),
        });
        sendControlWs(ws, {
          type: 'start_session',
          sessionId: session.sessionId,
          sourceLanguage: session.sourceLanguage,
          targetLanguage: session.targetLanguage,
          bilingualMode: session.bilingualMode,
          preferLiveMode: session.preferLiveMode,
          syncMode: session.syncMode,
          tabDomain: session.tabDomain,
          limits: session.limits,
        });
        flushAudioQueue(session);
        break;
      }
      case 'clock_sync_ack':
        break;
      case 'session_started': {
        notifyBackground({
          type: 'OFFSCREEN_STATUS_UPDATE',
          sessionId: msg.sessionId,
          status: 'listening',
          mode: msg.mode,
          model: msg.model,
        });
        break;
      }
      case 'status': {
        notifyBackground({
          type: 'OFFSCREEN_STATUS_UPDATE',
          sessionId: msg.sessionId,
          status: msg.status,
          message: msg.message,
          mode: msg.mode,
          model: msg.model,
        });
        break;
      }
      case 'subtitle': {
        notifyBackground({
          type: 'OFFSCREEN_SUBTITLE_EVENT',
          segment: msg.segment,
        });
        break;
      }
      case 'translation_update': {
        notifyBackground({
          type: 'OFFSCREEN_TRANSLATION_UPDATE',
          sessionId: msg.sessionId,
          segmentId: msg.segmentId,
          translatedText: msg.translatedText,
          targetLanguage: msg.targetLanguage,
        });
        break;
      }
      case 'usage': {
        notifyBackground({
          type: 'OFFSCREEN_USAGE_UPDATE',
          usage: msg.usage,
        });
        break;
      }
      case 'diagnostics': {
        notifyBackground({
          type: 'OFFSCREEN_DIAGNOSTICS_UPDATE',
          diagnostics: msg.diagnostics,
        });
        break;
      }
      case 'error': {
        notifyBackground({
          type: 'OFFSCREEN_ERROR_EVENT',
          sessionId: msg.sessionId,
          code: msg.code,
          message: msg.message,
          recoverable: msg.recoverable,
        });
        if (!msg.recoverable) {
          void cleanupCapture(false);
        }
        break;
      }
      case 'pong':
        break;
    }
  };

  ws.onerror = () => {
    // onclose handles reconnect
  };

  ws.onclose = (ev) => {
    if (session.stopping) return;
    session.ws = null;
    session.authenticated = false;

    if (ev.code === 4001) {
      notifyBackground({
        type: 'OFFSCREEN_ERROR_EVENT',
        sessionId: session.sessionId,
        code: 'UNAUTHORIZED',
        message: 'Local server pairing token was rejected. Re-pair in Settings.',
        recoverable: false,
      });
      void cleanupCapture(false);
      return;
    }

    if (session.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      notifyBackground({
        type: 'OFFSCREEN_STATUS_UPDATE',
        sessionId: session.sessionId,
        status: 'backend_unavailable',
        message: 'Unable to reach local CinemaFlow server after multiple attempts.',
      });
      void cleanupCapture(false);
      return;
    }

    session.reconnectAttempts += 1;
    const backoffMs = Math.min(8000, 500 * Math.pow(2, session.reconnectAttempts - 1));
    session.reconnectTimer = window.setTimeout(() => {
      connectWebSocket(session);
    }, backoffMs);
  };
}

function flushAudioQueue(session: CaptureSession): void {
  if (!session.ws || session.ws.readyState !== WebSocket.OPEN || !session.authenticated) {
    return;
  }
  const now = Date.now();
  while (session.frameQueue.length > 0) {
    const frame = session.frameQueue.shift();
    if (!frame) break;
    // Drop stale audio frames (>3s old) so caption delay never accumulates
    if (now - frame.captureTimestampMs > MAX_AUDIO_FRAME_AGE_MS) {
      continue;
    }
    const sent = sendBinaryWs(session.ws, frame.payload);
    if (!sent) {
      session.frameQueue.unshift(frame);
      break;
    }
  }
}

function enqueueBinaryFrame(
  session: CaptureSession,
  params: {
    pcm16Buffer: ArrayBuffer;
    rmsEnergy: number;
    captureTimestampMs: number;
    isSilent: boolean;
    speechActive: boolean;
    audioStreamEnd: boolean;
  }
): void {
  const payload = encodeBinaryAudioFrame(
    {
      isSilent: params.isSilent,
      speechActive: params.speechActive,
      audioStreamEnd: params.audioStreamEnd,
      seq: session.seq++,
      captureTimestampMs: params.captureTimestampMs,
      mediaTimeMs: session.mediaTimeMs,
      playbackRate: session.playbackRate,
      rmsEnergy: params.rmsEnergy,
      generation: session.generation,
    },
    params.pcm16Buffer
  );

  if (session.frameQueue.length >= MAX_AUDIO_BUFFER_FRAMES) {
    session.frameQueue.shift();
  }
  session.frameQueue.push({
    captureTimestampMs: params.captureTimestampMs,
    payload,
  });
}

async function startCapture(msg: Extract<RuntimeMessage, { type: 'OFFSCREEN_START_CAPTURE' }>): Promise<void> {
  return runLifecycleSerialized(async () => {
    await cleanupCaptureLocked(true);

    const session: CaptureSession = {
      sessionId: msg.sessionId,
      serverUrl: msg.serverUrl,
      pairingToken: msg.pairingToken,
      sourceLanguage: msg.sourceLanguage,
      targetLanguage: msg.targetLanguage,
      bilingualMode: msg.bilingualMode,
      preferLiveMode: msg.preferLiveMode,
      syncMode: msg.syncMode,
      tabDomain: msg.tabDomain,
      limits: msg.limits,
      ws: null,
      authenticated: false,
      seq: 0,
      generation: 0,
      isPaused: false,
      consecutiveAudibleWhilePaused: 0,
      mediaTimeMs: null,
      playbackRate: 1,
      hadSpeechRecently: false,
      consecutiveSilentFrames: 0,
      sentStreamEndForSilence: false,
      preSpeechRing: [],
      frameQueue: [],
      reconnectAttempts: 0,
      reconnectTimer: null,
      stopping: false,
    };

    try {
      await audioGraph.initialize({
        sessionId: msg.sessionId,
        streamId: msg.streamId,
        workletModuleUrl: chrome.runtime.getURL('pcm-worklet.js'),
        onStreamEnded: () => {
          if (activeSession?.sessionId === session.sessionId) {
            notifyBackground({
              type: 'OFFSCREEN_STATUS_UPDATE',
              sessionId: session.sessionId,
              status: 'ready',
              message: 'Tab audio ended.',
            });
            void cleanupCapture(true);
          }
        },
        onWorkletFrame: ({ pcm16Buffer, rmsEnergy }) => {
          if (session.stopping) {
            return;
          }

          // Auto-recover if a stray DOM video pause left capture paused while real audible audio continues
          if (session.isPaused) {
            if (rmsEnergy >= 0.004) {
              session.consecutiveAudibleWhilePaused += 1;
              if (session.consecutiveAudibleWhilePaused >= 5) {
                session.isPaused = false;
                session.consecutiveAudibleWhilePaused = 0;
                if (session.ws && session.authenticated) {
                  sendControlWs(session.ws, {
                    type: 'playback_event',
                    sessionId: session.sessionId,
                    event: 'play',
                    mediaTimeMs: session.mediaTimeMs,
                    playbackRate: session.playbackRate,
                    generation: session.generation,
                  });
                }
                notifyBackground({
                  type: 'OFFSCREEN_STATUS_UPDATE',
                  sessionId: session.sessionId,
                  status: 'listening',
                });
              } else {
                return;
              }
            } else {
              session.consecutiveAudibleWhilePaused = 0;
              return;
            }
          }

          const captureTimestampMs = Date.now();
          // Sensitive threshold (-68 dBFS) so quiet movie dialogue is preserved while pure digital silence is detected
          const isSilent = rmsEnergy < 0.0004;

          if (!isSilent) {
            // Flush up to 200ms pre-speech ring buffer on speech onset so first syllable is never lost
            if (!session.hadSpeechRecently && session.preSpeechRing.length > 0) {
              while (session.preSpeechRing.length > 0) {
                const pre = session.preSpeechRing.shift();
                if (pre) {
                  enqueueBinaryFrame(session, {
                    pcm16Buffer: pre.buffer,
                    rmsEnergy: pre.rmsEnergy,
                    captureTimestampMs: pre.captureTimestampMs,
                    isSilent: true,
                    speechActive: false,
                    audioStreamEnd: false,
                  });
                }
              }
            }
            session.hadSpeechRecently = true;
            session.consecutiveSilentFrames = 0;
            session.sentStreamEndForSilence = false;

            enqueueBinaryFrame(session, {
              pcm16Buffer,
              rmsEnergy,
              captureTimestampMs,
              isSilent: false,
              speechActive: true,
              audioStreamEnd: false,
            });
            flushAudioQueue(session);
            return;
          }

          // Silent frame handling (Hybrid VAD):
          // Keep 350ms (4 frames) trailing silence after speech, emit audioStreamEnd on frame 4,
          // then hold a 2-frame (200ms) pre-speech ring while suppressing pure silence frames.
          session.consecutiveSilentFrames += 1;

          if (session.hadSpeechRecently && session.consecutiveSilentFrames <= 4) {
            const triggerEnd =
              session.consecutiveSilentFrames === 4 && !session.sentStreamEndForSilence;
            if (triggerEnd) {
              session.sentStreamEndForSilence = true;
              session.hadSpeechRecently = false;
            }
            enqueueBinaryFrame(session, {
              pcm16Buffer,
              rmsEnergy,
              captureTimestampMs,
              isSilent: true,
              speechActive: false,
              audioStreamEnd: triggerEnd,
            });
            flushAudioQueue(session);
            return;
          }

          // Pure silence: maintain 200ms rolling pre-speech buffer without wasting API bandwidth
          if (session.preSpeechRing.length >= 2) {
            session.preSpeechRing.shift();
          }
          session.preSpeechRing.push({
            buffer: pcm16Buffer,
            rmsEnergy,
            captureTimestampMs,
          });
        },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Tab audio capture failed.';
      notifyBackground({
        type: 'OFFSCREEN_ERROR_EVENT',
        sessionId: msg.sessionId,
        code: 'SESSION_ERROR',
        message: `Could not capture tab audio: ${detail}`,
        recoverable: false,
      });
      return;
    }

    activeSession = session;
    connectWebSocket(session);
  });
}

function uint8ChunksToBase64(chunks: readonly Uint8Array[], totalBytes: number): string {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < merged.length; i += step) {
    binary += String.fromCharCode(...merged.subarray(i, i + step));
  }
  return btoa(binary);
}

async function recordVerificationSample(
  msg: Extract<RuntimeMessage, { type: 'OFFSCREEN_RECORD_VERIFICATION_SAMPLE' }>
): Promise<void> {
  return runLifecycleSerialized(async () => {
    await cleanupCaptureLocked(false);

    const targetBytes = Math.max(
      3200,
      Math.round((msg.durationMs / 1000) * 16000) * 2
    );
    const chunks: Uint8Array[] = [];
    let collectedBytes = 0;
    let settled = false;

    await new Promise<void>((resolve) => {
      let timer: number | null = null;
      const finish = (errMsg?: string) => {
        if (settled) return;
        settled = true;
        verificationCancel = null;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        void audioGraph.dispose().finally(() => {
          const pcm16Base64 =
            collectedBytes > 0 ? uint8ChunksToBase64(chunks, collectedBytes) : '';
          const actualDurMs = Math.round((collectedBytes / 2 / 16000) * 1000);
          notifyBackground({
            type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY',
            sessionId: msg.sessionId,
            windowStartMs: msg.sampleStartMediaMs,
            durationMs: actualDurMs,
            pcm16Base64,
            error: errMsg,
          });
          resolve();
        });
      };

      verificationCancel = () => finish('Verification sampling cancelled.');
      timer = self.setTimeout(() => finish(), msg.durationMs + 1500);

      void audioGraph
        .initialize({
          sessionId: msg.sessionId,
          streamId: msg.streamId,
          workletModuleUrl: chrome.runtime.getURL('pcm-worklet.js'),
          onStreamEnded: () => finish(),
          onWorkletFrame: ({ pcm16Buffer }) => {
            if (settled) return;
            const view = new Uint8Array(pcm16Buffer);
            chunks.push(view);
            collectedBytes += view.byteLength;
            if (collectedBytes >= targetBytes) {
              finish();
            }
          },
        })
        .catch((err) => {
          finish(err instanceof Error ? err.message : 'Unable to initialize audio verification.');
        });
    });
  });
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  switch (message.type) {
    case 'OFFSCREEN_START_CAPTURE': {
      void startCapture(message).then(() => sendResponse({ ok: true }));
      return true;
    }
    case 'OFFSCREEN_STOP_CAPTURE': {
      void cleanupCapture(true).then(() => sendResponse({ ok: true }));
      return true;
    }
    case 'OFFSCREEN_RECORD_VERIFICATION_SAMPLE': {
      void recordVerificationSample(message).then(() => sendResponse({ ok: true }));
      return true;
    }
    case 'OFFSCREEN_GET_AUDIO_DIAGNOSTICS': {
      sendResponse({ ok: true, audioDiagnostics: audioGraph.getDiagnostics() });
      return false;
    }
    case 'OFFSCREEN_UPDATE_LANGUAGES': {
      if (activeSession && activeSession.sessionId === message.sessionId) {
        activeSession.sourceLanguage = message.sourceLanguage;
        activeSession.targetLanguage = message.targetLanguage;
        activeSession.bilingualMode = message.bilingualMode;
        if (activeSession.ws && activeSession.authenticated) {
          sendControlWs(activeSession.ws, {
            type: 'update_languages',
            sessionId: message.sessionId,
            sourceLanguage: message.sourceLanguage,
            targetLanguage: message.targetLanguage,
            bilingualMode: message.bilingualMode,
          });
        }
      }
      sendResponse({ ok: true });
      return false;
    }
    case 'OFFSCREEN_PLAYBACK_EVENT': {
      if (activeSession && activeSession.sessionId === message.sessionId) {
        activeSession.mediaTimeMs = message.mediaTimeMs;
        activeSession.playbackRate = message.playbackRate;
        activeSession.generation = Math.max(activeSession.generation, message.generation);

        if (message.event === 'pause') {
          activeSession.isPaused = true;
          activeSession.consecutiveAudibleWhilePaused = 0;
          activeSession.frameQueue = [];
          activeSession.preSpeechRing = [];
        } else if (message.event === 'play') {
          activeSession.isPaused = false;
          activeSession.consecutiveAudibleWhilePaused = 0;
        } else if (message.event === 'seek' || message.event === 'video_switch') {
          activeSession.frameQueue = [];
          activeSession.preSpeechRing = [];
          activeSession.hadSpeechRecently = false;
        }
        if (activeSession.ws && activeSession.authenticated) {
          sendControlWs(activeSession.ws, {
            type: 'playback_event',
            sessionId: message.sessionId,
            event: message.event,
            mediaTimeMs: message.mediaTimeMs,
            playbackRate: message.playbackRate,
            generation: message.generation,
          });
        }
      }
      sendResponse({ ok: true });
      return false;
    }
    default:
      return false;
  }
});
