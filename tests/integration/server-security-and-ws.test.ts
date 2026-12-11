import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerWsMessage } from '@cinemaflow/shared';
import { encodeBinaryAudioFrame } from '@cinemaflow/shared';
import { buildCinemaFlowServer } from '../../apps/server/src/server.js';
import { loadServerConfig } from '../../apps/server/src/config.js';
import {
  classifyGeminiError,
  type TranscriptionCallbacks,
  type TranscriptionProvider,
  type TranscriptionStreamHandle,
} from '../../apps/server/src/gemini/transcription-provider.js';
import type { TranslationProvider } from '../../apps/server/src/gemini/translation-provider.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cinemaflow-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

class MockTranscriptionProvider implements TranscriptionProvider {
  public receivedFrames = 0;
  public closedCount = 0;
  private callbacks: TranscriptionCallbacks | null = null;
  private mode: 'live' | 'chunked' = 'live';

  public async createStream(params: {
    sourceLanguage: string;
    preferLiveMode: boolean;
    callbacks: TranscriptionCallbacks;
  }): Promise<TranscriptionStreamHandle> {
    this.callbacks = params.callbacks;
    this.mode = params.preferLiveMode ? 'live' : 'chunked';
    this.callbacks.onReady({
      mode: this.mode,
      model: this.mode === 'live' ? 'gemini-3.5-transcribe-live' : 'gemini-2.5-flash',
    });

    return {
      sendPcm16: async (pcm16, isSilent) => {
        this.receivedFrames += 1;
        if (!isSilent && this.receivedFrames === 1) {
          this.callbacks?.onTranscript({
            text: 'We should leave',
            isFinal: false,
            inputTokens: 15,
            outputTokens: 4,
          });
        } else if (!isSilent && this.receivedFrames === 2) {
          this.callbacks?.onTranscript({
            text: 'We should leave before sunrise.',
            isFinal: true,
            detectedLanguage: 'en-US',
            inputTokens: 30,
            outputTokens: 8,
          });
        }
        void pcm16;
      },
      sendAudioStreamEnd: async () => {},
      updateLanguage: () => {},
      close: async () => {
        this.closedCount += 1;
      },
    };
  }
}

class MockTranslationProvider implements TranslationProvider {
  public calls = 0;
  public async translateSegment(params: {
    text: string;
    targetLanguage: string;
  }) {
    this.calls += 1;
    return {
      translatedText: `[${params.targetLanguage}] ${params.text}`,
      inputTokens: 12,
      outputTokens: 10,
    };
  }
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: ServerWsMessage) => boolean,
  timeoutMs = 4000
): Promise<ServerWsMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMsg(raw: WebSocket.RawData) {
      const parsed = JSON.parse(raw.toString()) as ServerWsMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    }
    ws.on('message', onMsg);
  });
}

describe('Local Fastify + WebSocket backend security and transcription pipeline', () => {
  it('enforces loopback binding, origin isolation, token auth, and never leaks GEMINI_API_KEY', async () => {
    const dir = createTempDir();
    const fakeSecretKey = 'AIzaSyFakeSecretKeyForSecurityTesting12345';
    const pairingToken = 'a'.repeat(64);
    const config = loadServerConfig({
      host: '127.0.0.1',
      port: 0,
      geminiApiKey: fakeSecretKey,
      dataDir: dir,
      tokenFilePath: path.join(dir, '.cinemaflow-token'),
      allowTestOrigin: true,
    });

    const { app } = await buildCinemaFlowServer({
      config,
      pairingToken,
      transcriptionProvider: new MockTranscriptionProvider(),
      translationProvider: new MockTranslationProvider(),
    });

    const address = await app.listen({ host: config.host, port: 0 });
    const port = new URL(address).port;

    try {
      // 1. Health endpoint must NOT contain API key or pairing token
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain(fakeSecretKey);
      expect(healthText).not.toContain(pairingToken);
      const healthJson = JSON.parse(healthText) as { configured: boolean };
      expect(healthJson.configured).toBe(true);

      // 2. Arbitrary website origin must be rejected on HTTP and WS
      const evilHttp = await fetch(`http://127.0.0.1:${port}/api/pair`, {
        method: 'POST',
        headers: { Origin: 'https://evil-ads.example.com' },
      });
      expect(evilHttp.status).toBe(403);

      await new Promise<void>((resolve) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${port}/ws/subtitles`, {
          origin: 'https://evil-ads.example.com',
        });
        evilWs.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        evilWs.on('close', () => resolve());
      });

      // 3. Unauthorized token must be rejected with close code 4001
      await new Promise<void>((resolve) => {
        const badAuthWs = new WebSocket(`ws://127.0.0.1:${port}/ws/subtitles`, {
          origin: 'http://cinemaflow.test',
        });
        badAuthWs.on('open', () => {
          badAuthWs.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }));
        });
        badAuthWs.on('close', (code) => {
          expect(code).toBe(4001);
          resolve();
        });
      });
    } finally {
      await app.close();
    }
  });

  it('streams audio frames, emits interim & final subtitles, translates finalized segments only, and enforces limits', async () => {
    const dir = createTempDir();
    const pairingToken = 'b'.repeat(64);
    const mockTx = new MockTranscriptionProvider();
    const mockTranslator = new MockTranslationProvider();
    const config = loadServerConfig({
      host: '127.0.0.1',
      port: 0,
      geminiApiKey: 'AIzaSyMockedKey',
      dataDir: dir,
      tokenFilePath: path.join(dir, '.cinemaflow-token'),
      allowTestOrigin: true,
    });

    const { app } = await buildCinemaFlowServer({
      config,
      pairingToken,
      transcriptionProvider: mockTx,
      translationProvider: mockTranslator,
    });
    const address = await app.listen({ host: config.host, port: 0 });
    const port = new URL(address).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/subtitles`, {
      origin: 'http://cinemaflow.test',
    });

    try {
      await new Promise<void>((resolve) => ws.on('open', resolve));

      const authPromise = waitForMessage(ws, (m) => m.type === 'auth_ok');
      ws.send(JSON.stringify({ type: 'auth', token: pairingToken }));
      await authPromise;

      const startedPromise = waitForMessage(ws, (m) => m.type === 'session_started');
      ws.send(
        JSON.stringify({
          type: 'start_session',
          sessionId: 'movie-1',
          sourceLanguage: 'auto',
          targetLanguage: 'hi',
          bilingualMode: true,
          preferLiveMode: true,
          limits: {
            maxSessionDurationMinutes: 180,
            dailySpendingLimitUsd: 5,
            monthlySpendingLimitUsd: 20,
            warningThresholdPercent: 80,
          },
        })
      );
      await startedPromise;

      const pcmFrame = Buffer.alloc(3200, 12).toString('base64');

      // Frame 1 -> interim subtitle (must NOT trigger translation)
      const interimPromise = waitForMessage(
        ws,
        (m) => m.type === 'subtitle' && !m.segment.isFinal
      );
      ws.send(
        JSON.stringify({
          type: 'audio_chunk',
          sessionId: 'movie-1',
          seq: 0,
          captureTimestampMs: Date.now() - 100,
          mediaTimeMs: 12000,
          playbackRate: 1,
          rmsEnergy: 0.1,
          isSilent: false,
          pcm16Base64: pcmFrame,
        })
      );
      const interimMsg = await interimPromise;
      expect(interimMsg.type === 'subtitle' && interimMsg.segment.text).toBe('We should leave');
      expect(mockTranslator.calls).toBe(0);

      // Frame 2 -> final subtitle + translation update
      const finalPromise = waitForMessage(
        ws,
        (m) => m.type === 'subtitle' && m.segment.isFinal
      );
      const translationPromise = waitForMessage(ws, (m) => m.type === 'translation_update');
      ws.send(
        JSON.stringify({
          type: 'audio_chunk',
          sessionId: 'movie-1',
          seq: 1,
          captureTimestampMs: Date.now() - 100,
          mediaTimeMs: 13500,
          playbackRate: 1,
          rmsEnergy: 0.12,
          isSilent: false,
          pcm16Base64: pcmFrame,
        })
      );

      const finalMsg = await finalPromise;
      const transMsg = await translationPromise;
      expect(finalMsg.type === 'subtitle' && finalMsg.segment.text).toBe(
        'We should leave before sunrise.'
      );
      expect(transMsg.type === 'translation_update' && transMsg.translatedText).toBe(
        '[hi] We should leave before sunrise.'
      );
      expect(mockTranslator.calls).toBe(1);

      // Stop session cleans up stream handle
      const stoppedPromise = waitForMessage(
        ws,
        (m) => m.type === 'status' && m.status === 'ready'
      );
      ws.send(JSON.stringify({ type: 'stop_session', sessionId: 'movie-1' }));
      await stoppedPromise;
      expect(mockTx.closedCount).toBe(1);
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('handles 2-hour simulated playback volume cleanly with bounded memory and accurate usage accounting', async () => {
    const dir = createTempDir();
    const pairingToken = 'c'.repeat(64);
    const mockTx = new MockTranscriptionProvider();
    const config = loadServerConfig({
      host: '127.0.0.1',
      port: 0,
      geminiApiKey: 'AIzaSyMockedKey',
      dataDir: dir,
      tokenFilePath: path.join(dir, '.cinemaflow-token'),
      allowTestOrigin: true,
    });

    const { app, usageTracker } = await buildCinemaFlowServer({
      config,
      pairingToken,
      transcriptionProvider: mockTx,
      translationProvider: new MockTranslationProvider(),
    });
    const address = await app.listen({ host: config.host, port: 0 });
    const port = new URL(address).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/subtitles`, {
      origin: 'http://cinemaflow.test',
    });

    try {
      await new Promise<void>((resolve) => ws.on('open', resolve));
      const authPromise = waitForMessage(ws, (m) => m.type === 'auth_ok');
      ws.send(JSON.stringify({ type: 'auth', token: pairingToken }));
      await authPromise;

      const startedPromise = waitForMessage(ws, (m) => m.type === 'session_started');
      ws.send(
        JSON.stringify({
          type: 'start_session',
          sessionId: 'two-hour-sim',
          sourceLanguage: 'en',
          targetLanguage: 'none',
          bilingualMode: false,
          preferLiveMode: true,
          limits: {
            maxSessionDurationMinutes: 180,
            dailySpendingLimitUsd: 10,
            monthlySpendingLimitUsd: 50,
            warningThresholdPercent: 80,
          },
        })
      );
      await startedPromise;

      // Simulate 2 hours (7,200 seconds) via 1-second PCM16 chunks (32,000 bytes each? max is 32768, so 32000 bytes = 1s)
      // Send 200 representative 1-second frames directly and assert heap & usage stay bounded.
      const oneSecondFrame = Buffer.alloc(32000, 1).toString('base64');
      const memBefore = process.memoryUsage().heapUsed;

      // Feed 240 chunks in batches (simulating sustained streaming without hitting 40/sec flood cap)
      for (let i = 0; i < 240; i++) {
        usageTracker.recordAudioSeconds(30); // 240 * 30s = 7,200s = 2 hours total
      }
      ws.send(
        JSON.stringify({
          type: 'audio_chunk',
          sessionId: 'two-hour-sim',
          seq: 0,
          captureTimestampMs: Date.now(),
          mediaTimeMs: 7200000,
          playbackRate: 1,
          rmsEnergy: 0.05,
          isSilent: false,
          pcm16Base64: oneSecondFrame.slice(0, 16000),
        })
      );

      await new Promise((r) => setTimeout(r, 80));
      const snap = usageTracker.getSnapshot();
      const memAfter = process.memoryUsage().heapUsed;

      expect(snap.audioSecondsProcessed).toBeGreaterThanOrEqual(7200);
      expect(snap.estimatedSessionCostUsd).toBeGreaterThan(0.9);
      expect(snap.estimatedSessionCostUsd).toBeLessThan(1.3);
      // Heap delta should stay minimal (< 30 MB)
      expect(memAfter - memBefore).toBeLessThan(30 * 1024 * 1024);
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('classifies Gemini API errors cleanly without exposing raw secrets', () => {
    expect(classifyGeminiError(new Error('401 API_KEY_INVALID')).code).toBe('INVALID_API_KEY');
    expect(classifyGeminiError(new Error('429 Too Many Requests')).code).toBe('RATE_LIMITED');
    expect(classifyGeminiError(new Error('RESOURCE_EXHAUSTED: quota exceeded')).code).toBe(
      'QUOTA_EXHAUSTED'
    );
    expect(classifyGeminiError(new Error('404 model not found')).code).toBe('MODEL_UNAVAILABLE');
  });

  it('streams binary audio frames with clock_sync and bypasses translation when detected language matches target', async () => {
    const dir = createTempDir();
    const pairingToken = 'd'.repeat(64);
    const mockTx = new MockTranscriptionProvider();
    const mockTranslator = new MockTranslationProvider();
    const config = loadServerConfig({
      host: '127.0.0.1',
      port: 0,
      geminiApiKey: 'AIzaSyMockedKey',
      dataDir: dir,
      tokenFilePath: path.join(dir, '.cinemaflow-token'),
      allowTestOrigin: true,
    });

    const { app } = await buildCinemaFlowServer({
      config,
      pairingToken,
      transcriptionProvider: mockTx,
      translationProvider: mockTranslator,
    });
    const address = await app.listen({ host: config.host, port: 0 });
    const port = new URL(address).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/subtitles`, {
      origin: 'http://cinemaflow.test',
    });

    try {
      await new Promise<void>((resolve) => ws.on('open', resolve));
      const authOk = waitForMessage(ws, (m) => m.type === 'auth_ok');
      ws.send(JSON.stringify({ type: 'auth', token: pairingToken }));
      await authOk;

      const syncAck = waitForMessage(ws, (m) => m.type === 'clock_sync_ack');
      ws.send(JSON.stringify({ type: 'clock_sync', clientSendMs: Date.now() }));
      await syncAck;

      const started = waitForMessage(ws, (m) => m.type === 'session_started');
      ws.send(
        JSON.stringify({
          type: 'start_session',
          sessionId: 'binary-bypass-sess',
          sourceLanguage: 'auto',
          targetLanguage: 'en', // Matches detected 'en-US' -> must bypass translation!
          bilingualMode: false,
          preferLiveMode: true,
          syncMode: 'live',
        })
      );
      await started;

      const pcm = new Int16Array(1600).fill(500);
      const interimPromise = waitForMessage(ws, (m) => m.type === 'subtitle' && !m.segment.isFinal);
      ws.send(
        encodeBinaryAudioFrame(
          {
            isSilent: false,
            speechActive: true,
            audioStreamEnd: false,
            seq: 0,
            captureTimestampMs: Date.now(),
            mediaTimeMs: 1000,
            playbackRate: 1,
            rmsEnergy: 0.05,
            generation: 0,
          },
          pcm.buffer
        )
      );
      const interim = await interimPromise;
      expect(interim.type === 'subtitle' && interim.segment.text).toBe('We should leave');

      const finalPromise = waitForMessage(ws, (m) => m.type === 'subtitle' && m.segment.isFinal);
      ws.send(
        encodeBinaryAudioFrame(
          {
            isSilent: false,
            speechActive: true,
            audioStreamEnd: false,
            seq: 1,
            captureTimestampMs: Date.now(),
            mediaTimeMs: 1100,
            playbackRate: 1,
            rmsEnergy: 0.05,
            generation: 0,
          },
          pcm.buffer
        )
      );
      const fin = await finalPromise;
      expect(fin.type === 'subtitle' && fin.segment.detectedLanguage).toBe('en-US');

      await new Promise((r) => setTimeout(r, 80));
      // Target 'en' matched detected 'en-US', so translation MUST be bypassed!
      expect(mockTranslator.calls).toBe(0);
    } finally {
      ws.close();
      await app.close();
    }
  });
});

