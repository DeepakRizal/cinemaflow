import { test, expect, chromium } from '@playwright/test';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareIsolatedExtensionDir } from './ext-loader.js';
import type { TranscriptionProvider } from '../../apps/server/src/gemini/transcription-provider.js';

interface BuiltServerModule {
  buildCinemaFlowServer: (deps?: {
    config?: Record<string, unknown>;
    transcriptionProvider?: TranscriptionProvider;
    pairingToken?: string;
  }) => Promise<{
    app: {
      listen: (opts: { host: string; port: number }) => Promise<unknown>;
      close: () => Promise<void>;
    };
  }>;
}

interface BuiltConfigModule {
  loadServerConfig: (overrides?: { port?: number; allowTestOrigin?: boolean }) => {
    host: string;
    port: number;
  };
}

const nativeImport = new Function('specifier', 'return import(specifier);') as <T>(
  specifier: string
) => Promise<T>;

function makeDeterministicExtensionKey(): { keyBase64: string; extId: string } {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(der).digest();
  let extId = '';
  for (let i = 0; i < 16; i++) {
    const byte = digest[i]!;
    extId += String.fromCharCode(97 + ((byte >> 4) & 0xf));
    extId += String.fromCharCode(97 + (byte & 0xf));
  }
  return { keyBase64: der.toString('base64'), extId };
}

function buildTestWavBuffer(durationSeconds: number): Buffer {
  const sampleRate = 16000;
  const numSamples = Math.round(durationSeconds * sampleRate);
  const pcmBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmBytes, 40);
  // Subtle audible tone at 220Hz so media element decodes valid audio track
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 1800);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

test.describe('CinemaFlow Automatic Precision Subtitle Engine E2E', () => {
  test('selects Priority A (native track), Priority C (ahead-of-playback gemini-3.5-transcribe), Priority B (cache reuse), and Priority D (live fallback)', async () => {
    let prerecordedCalls = 0;
    const mockProvider: TranscriptionProvider = {
      async createStream({ callbacks }) {
        setTimeout(() => callbacks.onReady({ mode: 'live', model: 'gemini-3.5-transcribe-live' }), 20);
        return {
          async sendPcm16() {},
          async sendAudioStreamEnd() {},
          updateLanguage() {},
          async close() {},
        };
      },
      async transcribePrerecordedAudio({ durationMs }) {
        prerecordedCalls += 1;
        return {
          model: 'gemini-3.5-transcribe',
          estimatedTiming: false,
          inputTokens: Math.round((durationMs / 1000) * 25),
          outputTokens: 16,
          processingMs: 180,
          text: 'First synchronized phrase. Second later phrase.',
          words: [
            { text: 'First', startMs: 1200, endMs: 1500, speaker: 'spk:0' },
            { text: 'synchronized', startMs: 1500, endMs: 2100, speaker: 'spk:0' },
            { text: 'phrase.', startMs: 2100, endMs: 2600, speaker: 'spk:0' },
            { text: 'Second', startMs: 6500, endMs: 6900, speaker: 'spk:1' },
            { text: 'later', startMs: 6900, endMs: 7300, speaker: 'spk:1' },
            { text: 'phrase.', startMs: 7300, endMs: 7900, speaker: 'spk:1' },
          ],
        };
      },
    };

    const { buildCinemaFlowServer } = await nativeImport<BuiltServerModule>(
      pathToFileURL(path.resolve(process.cwd(), 'apps/server/dist/server.js')).href
    );
    const { loadServerConfig } = await nativeImport<BuiltConfigModule>(
      pathToFileURL(path.resolve(process.cwd(), 'apps/server/dist/config.js')).href
    );
    const cfg = loadServerConfig({ port: 47895, allowTestOrigin: true });
    const { app } = await buildCinemaFlowServer({
      config: cfg,
      transcriptionProvider: mockProvider,
      pairingToken: 'prec-e2e-token-1234567890abcd',
    });
    await app.listen({ host: cfg.host, port: cfg.port });

    const wav40 = buildTestWavBuffer(22);

    const mediaServer = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');

      if (req.url === '/movie.wav') {
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          const start = Number(match?.[1] ?? 0);
          const end = match?.[2] ? Number(match[2]) : wav40.length - 1;
          const slice = wav40.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'audio/wav',
            'Content-Length': slice.length,
            'Content-Range': `bytes ${start}-${end}/${wav40.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': wav40.length,
          'Accept-Ranges': 'bytes',
        });
        res.end(wav40);
        return;
      }

      if (req.url === '/subs.vtt') {
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(`WEBVTT\n\n00:00:00.200 --> 00:00:08.000\nNative track cue already timed accurately.\n`);
        return;
      }

      if (req.url === '/native-track.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;background:#000;">
          <div id="wrap" style="width:640px;height:360px;position:relative;background:#111;">
            <video id="vid" src="/movie.wav" width="640" height="360" style="width:640px;height:360px;display:block;" muted playsinline>
              <track kind="subtitles" srclang="en" label="English CC" src="/subs.vtt" default>
            </video>
            <button id="fs" type="button">FS</button>
          </div>
          <script>
            document.getElementById('fs').onclick = () => document.getElementById('wrap').requestFullscreen();
          </script>
        </body></html>`);
        return;
      }

      if (req.url === '/cors-movie.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;background:#000;">
          <div id="wrap" style="width:640px;height:360px;position:relative;background:#111;">
            <video id="vid" src="/movie.wav" crossorigin="anonymous" width="640" height="360" style="width:640px;height:360px;display:block;" muted playsinline></video>
            <button id="fs" type="button">FS</button>
          </div>
          <script>
            document.getElementById('fs').onclick = () => {
              if (!document.fullscreenElement) document.getElementById('wrap').requestFullscreen();
              else document.exitFullscreen();
            };
          </script>
        </body></html>`);
        return;
      }

      if (req.url === '/mse-live.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;background:#000;">
          <div id="wrap" style="width:640px;height:360px;background:#111;">
            <video id="vid" width="640" height="360" style="width:640px;height:360px;display:block;" muted playsinline></video>
          </div>
          <script>
            const canvas = document.createElement('canvas');
            canvas.width = 640; canvas.height = 360;
            const ctx = canvas.getContext('2d');
            setInterval(() => { ctx.fillStyle = '#111827'; ctx.fillRect(0, 0, 640, 360); }, 80);
            const v = document.getElementById('vid');
            v.srcObject = canvas.captureStream(15);
            v.play().catch(() => {});
          </script>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mediaServer.listen(0, '127.0.0.1', () => r()));
    const mediaPort = (mediaServer.address() as { port: number }).port;

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-prec-'));
    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);
    const { keyBase64, extId } = makeDeterministicExtensionKey();
    const manifestPath = path.join(isolatedExtDir, 'manifest.json');
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifestJson.key = keyBase64;
    fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2));

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        '--autoplay-policy=no-user-gesture-required',
        `--allowlisted-extension-id=${extId}`,
        `--whitelisted-extension-id=${extId}`,
        `--disable-extensions-except=${isolatedExtDir}`,
        `--load-extension=${isolatedExtDir}`,
      ],
    });

    try {
      let [sw] = context.serviceWorkers();
      if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });

      await sw.evaluate(async (port) => {
        const stored = await chrome.storage.local.get('cinemaflow_settings');
        const cur = (stored.cinemaflow_settings as Record<string, unknown>) || {};
        const curSubs = (cur.subtitles as Record<string, unknown>) || {};
        await chrome.storage.local.set({
          cinemaflow_settings: {
            ...cur,
            serverPort: port,
            pairingToken: 'prec-e2e-token-1234567890abcd',
            subtitles: {
              ...curSubs,
              googleAudioConsentAccepted: true,
              subtitlesVisible: true,
              syncMode: 'precision',
              sourceLanguage: 'en',
              targetLanguage: 'none',
            },
          },
        });
      }, cfg.port);

      // --- TEST 1: Priority A (Existing accurately timed subtitle track) ---
      const nativePage = await context.newPage();
      await nativePage.goto(`http://127.0.0.1:${mediaPort}/native-track.html`, { waitUntil: 'domcontentloaded' });
      await nativePage.waitForFunction(() => (document.getElementById('vid') as HTMLVideoElement).duration > 10);
      await nativePage.evaluate(() => {
        const v = document.getElementById('vid') as HTMLVideoElement;
        v.currentTime = 1.0;
      });
      await nativePage.waitForTimeout(350);

      const p1 = await context.newPage();
      await p1.goto(`chrome-extension://${extId}/popup.html`);
      const nativeTabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        return tabs.find((t) => t.url?.includes('/native-track.html'))?.id ?? null;
      });
      const resNative = await p1.evaluate((id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }), nativeTabId!);
      expect(resNative).toMatchObject({ ok: true });
      await p1.close();

      await expect
        .poll(async () =>
          nativePage.evaluate(() => ({
            text: document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? '',
            nativeTrackMode: (document.getElementById('vid') as HTMLVideoElement).textTracks[0]?.mode,
          }))
        )
        .toEqual({ text: 'Native track cue already timed accurately.', nativeTrackMode: 'disabled' });

      // Native track required ZERO transcription calls & ZERO tabCapture!
      expect(prerecordedCalls).toBe(0);
      const nativeSess = await sw.evaluate(async () => (await chrome.storage.session.get('cinemaflow_active_session')).cinemaflow_active_session);
      expect(nativeSess.sourceKind).toBe('native_track');
      await nativePage.close();

      // --- TEST 2: Priority C (Ahead-of-playback gemini-3.5-transcribe) + Seek + Fullscreen ---
      const corsPage = await context.newPage();
      await corsPage.goto(`http://127.0.0.1:${mediaPort}/cors-movie.html`, { waitUntil: 'domcontentloaded' });
      await corsPage.waitForFunction(() => (document.getElementById('vid') as HTMLVideoElement).duration > 15);
      await corsPage.waitForTimeout(300);

      const p2 = await context.newPage();
      await p2.goto(`chrome-extension://${extId}/popup.html`);
      const corsTabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        return tabs.find((t) => t.url?.includes('/cors-movie.html'))?.id ?? null;
      });
      const resCors = await p2.evaluate((id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }), corsTabId!);
      expect(resCors).toMatchObject({ ok: true });
      await p2.close();

      // Wait until lookahead chunk completes while video is STILL at t = 0 (before 1.2s dialogue!)
      await expect
        .poll(async () => {
          const s = await sw.evaluate(async () => (await chrome.storage.session.get('cinemaflow_active_session')).cinemaflow_active_session);
          return { status: s.status, sourceKind: s.sourceKind, model: s.model, calls: prerecordedCalls };
        }, { timeout: 8000 })
        .toMatchObject({ status: 'generating', sourceKind: 'gemini_transcribe', model: 'gemini-3.5-transcribe' });

      const callsAfterInitial = prerecordedCalls;
      expect(callsAfterInitial).toBeGreaterThanOrEqual(1);

      // Before cue 1 onset (t = 0.4s): overlay must NOT show future cue prematurely
      await corsPage.evaluate(() => {
        (document.getElementById('vid') as HTMLVideoElement).currentTime = 0.4;
      });
      await corsPage.waitForTimeout(150);
      const beforeCueText = await corsPage.evaluate(
        () => document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? ''
      );
      expect(beforeCueText).toBe('');

      // Seek to cue 1 (t = 1.6s) -> appears immediately with immutable full phrase
      await corsPage.evaluate(() => {
        (document.getElementById('vid') as HTMLVideoElement).currentTime = 1.6;
      });
      await expect
        .poll(async () =>
          corsPage.evaluate(
            () => document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? ''
          )
        )
        .toBe('First synchronized phrase.');

      // Enter fullscreen -> synchronized subtitle stays mounted cleanly over fullscreen wrap
      await corsPage.click('#fs');
      await corsPage.waitForFunction(() => document.fullscreenElement?.id === 'wrap');
      await expect
        .poll(async () =>
          corsPage.evaluate(() => {
            const host = document.getElementById('cinemaflow-subtitle-host');
            return {
              parentId: host?.parentElement?.id,
              text: host?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? '',
            };
          })
        )
        .toEqual({ parentId: 'wrap', text: 'First synchronized phrase.' });
      await corsPage.evaluate(() => document.exitFullscreen());

      // Seek backward to silent gap (t = 4.5s) -> clears cleanly; then seek forward to cue 2 (t = 7.0s)
      await corsPage.evaluate(() => {
        (document.getElementById('vid') as HTMLVideoElement).currentTime = 4.5;
      });
      await expect
        .poll(async () =>
          corsPage.evaluate(
            () => document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? ''
          )
        )
        .toBe('');

      await corsPage.evaluate(() => {
        (document.getElementById('vid') as HTMLVideoElement).currentTime = 7.0;
      });
      await expect
        .poll(async () =>
          corsPage.evaluate(
            () => document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? ''
          )
        )
        .toBe('Second later phrase.');

      // --- TEST 3: Priority B (Cached subtitles reused with ZERO additional Gemini requests) ---
      const pStop = await context.newPage();
      await pStop.goto(`chrome-extension://${extId}/popup.html`);
      await pStop.evaluate(() => chrome.runtime.sendMessage({ type: 'STOP_SUBTITLES' }));
      await pStop.close();
      await corsPage.reload({ waitUntil: 'domcontentloaded' });
      await corsPage.waitForFunction(() => (document.getElementById('vid') as HTMLVideoElement).duration > 15);
      await corsPage.waitForTimeout(300);

      const callsBeforeCacheReplay = prerecordedCalls;
      const p3 = await context.newPage();
      await p3.goto(`chrome-extension://${extId}/popup.html`);
      await p3.evaluate((id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }), corsTabId!);
      await p3.close();

      await expect
        .poll(async () => (await sw.evaluate(async () => (await chrome.storage.session.get('cinemaflow_active_session')).cinemaflow_active_session)).sourceKind)
        .toBe('cache');
      await corsPage.evaluate(() => {
        (document.getElementById('vid') as HTMLVideoElement).currentTime = 7.0;
      });
      await expect
        .poll(async () =>
          corsPage.evaluate(
            () => document.getElementById('cinemaflow-subtitle-host')?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? ''
          )
        )
        .toBe('Second later phrase.');
      // Re-watching cached movie made ZERO new Gemini transcription API calls
      expect(prerecordedCalls).toBe(callsBeforeCacheReplay);
      await corsPage.close();

      // --- TEST 4: Priority D (Live fallback on opaque MediaSource/captureStream video) ---
      const livePage = await context.newPage();
      await livePage.goto(`http://127.0.0.1:${mediaPort}/mse-live.html`, { waitUntil: 'domcontentloaded' });
      await livePage.waitForTimeout(300);
      const p4 = await context.newPage();
      await p4.goto(`chrome-extension://${extId}/popup.html`);
      const liveTabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        return tabs.find((t) => t.url?.includes('/mse-live.html'))?.id ?? null;
      });
      await p4.evaluate((id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }), liveTabId!);
      await p4.close();

      await expect
        .poll(async () => {
          const s = await sw.evaluate(async () => (await chrome.storage.session.get('cinemaflow_active_session')).cinemaflow_active_session);
          return { sourceKind: s.sourceKind, mode: s.mode };
        }, { timeout: 6000 })
        .toEqual({ sourceKind: 'gemini_live', mode: 'live' });
      await livePage.close();
    } finally {
      await context.close().catch(() => {});
      mediaServer.close();
      await app.close().catch(() => {});
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Ignore transient Windows lock
      }
    }
  });
});
