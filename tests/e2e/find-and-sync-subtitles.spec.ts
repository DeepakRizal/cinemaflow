import { test, expect, chromium } from '@playwright/test';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareIsolatedExtensionDir } from './ext-loader.js';
import type { TranscriptionProvider } from '../../apps/server/src/gemini/transcription-provider.js';
import type { SubtitleProvider } from '../../apps/server/src/subtitles/provider.js';
import type { SubtitleCandidate, SubtitleCue } from '@cinemaflow/shared';

interface BuiltServerModule {
  buildCinemaFlowServer: (deps?: {
    config?: Record<string, unknown>;
    transcriptionProvider?: TranscriptionProvider;
    subtitleProvider?: SubtitleProvider;
    pairingToken?: string;
  }) => Promise<{
    app: {
      listen: (opts: { host: string; port: number }) => Promise<unknown>;
      close: () => Promise<void>;
    };
  }>;
}

interface BuiltConfigModule {
  loadServerConfig: (overrides?: {
    port?: number;
    geminiApiKey?: string;
    allowTestOrigin?: boolean;
  }) => {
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

function buildSpeechBurstWavBuffer(
  intervalsMs: ReadonlyArray<{ startMs: number; endMs: number }>,
  durationSeconds: number
): Buffer {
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

  for (let i = 0; i < numSamples; i++) {
    const tMs = (i / sampleRate) * 1000;
    const isSpeech = intervalsMs.some((iv) => tMs >= iv.startMs && tMs <= iv.endMs);
    const sample = isSpeech
      ? Math.round(
          (0.4 * Math.sin((2 * Math.PI * 240 * i) / sampleRate) +
            0.25 * Math.sin((2 * Math.PI * 530 * i) / sampleRate)) *
            22000
        )
      : Math.round(Math.sin((2 * Math.PI * 60 * i) / sampleRate) * 60);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

test.describe('CinemaFlow Find & Sync Subtitles E2E', () => {
  test('auto-identifies movie, downloads shifted SRT, calibrates timing with zero echo, preserves fullscreen, reuses cache, and imports SRT', async () => {
    const speechWindows = [
      { startMs: 4000, endMs: 6500 },
      { startMs: 9000, endMs: 11800 },
      { startMs: 14200, endMs: 15300 },
      { startMs: 20400, endMs: 24800 },
      { startMs: 27900, endMs: 29100 },
      { startMs: 33200, endMs: 37900 },
      { startMs: 39600, endMs: 41000 },
    ];
    const wavBuf = buildSpeechBurstWavBuffer(speechWindows, 42);

    // Subtitle cues start 2400ms TOO EARLY compared to real movie speech windows above
    const shiftedCues: SubtitleCue[] = [
      {
        id: 'os-1',
        mediaKey: 'demo',
        audioTrackId: 'en',
        startMs: 1600,
        endMs: 4100,
        text: 'First calibrated line.',
        lines: ['First calibrated line.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: 'v1-fft-semantic-subsync',
      },
      {
        id: 'os-2',
        mediaKey: 'demo',
        audioTrackId: 'en',
        startMs: 6600,
        endMs: 9400,
        text: 'Second calibrated line.',
        lines: ['Second calibrated line.'],
        estimatedTiming: false,
        source: 'downloaded_subtitle',
        algorithmVersion: 'v1-fft-semantic-subsync',
      },
      ...speechWindows.slice(2).map((iv, idx) => ({
        id: `os-${idx + 3}`,
        mediaKey: 'demo',
        audioTrackId: 'en',
        startMs: iv.startMs - 2400,
        endMs: iv.endMs - 2400,
        text: `Follow-up line ${idx + 3}.`,
        lines: [`Follow-up line ${idx + 3}.`],
        estimatedTiming: false,
        source: 'downloaded_subtitle' as const,
        algorithmVersion: 'v1-fft-semantic-subsync',
      })),
    ];

    const wrongCandidate: SubtitleCandidate = {
      id: 'cand-wrong',
      provider: 'opensubtitles',
      fileId: 1001,
      fileName: 'Demo.Film.2024.WRONG.srt',
      language: 'en',
      title: 'Demo Film',
      year: 2024,
      mediaType: 'movie',
      imdbId: 'tt9876543',
      releaseName: 'Demo.Film.2024.HDTS-BAD',
      rating: 4.5,
      downloadCount: 9000,
      fromTrusted: false,
      hearingImpaired: false,
      foreignPartsOnly: false,
      machineTranslated: false,
      aiTranslated: false,
      moviehashMatch: false,
      score: 0.9,
      confidence: 0.9,
      matchReasons: [],
    };

    const goodCandidate: SubtitleCandidate = {
      id: 'cand-good',
      provider: 'opensubtitles',
      fileId: 1002,
      fileName: 'Demo.Film.2024.1080p.BluRay.srt',
      language: 'en',
      title: 'Demo Film',
      year: 2024,
      mediaType: 'movie',
      imdbId: 'tt9876543',
      releaseName: 'Demo.Film.2024.1080p.BluRay-SPARKS',
      rating: 9.4,
      downloadCount: 2400,
      fromTrusted: true,
      hearingImpaired: false,
      foreignPartsOnly: false,
      machineTranslated: false,
      aiTranslated: false,
      moviehashMatch: false,
      score: 0.85,
      confidence: 0.85,
      matchReasons: [],
    };

    let osSearchCount = 0;
    let osDownloadCount = 0;
    let emptySearchMode = false;

    const mockSubtitleProvider: SubtitleProvider = {
      name: 'opensubtitles',
      async getStatus() {
        return {
          provider: 'opensubtitles',
          configured: true,
          authenticated: true,
          username: 'demo-user',
          remainingDownloads: 18,
          allowedDownloads: 20,
          resetTimeUtc: null,
          rateLimitedUntilMs: null,
          lastError: null,
        };
      },
      async search() {
        osSearchCount += 1;
        if (emptySearchMode) {
          return { candidates: [], totalCount: 0, cached: false };
        }
        return {
          candidates: [goodCandidate, wrongCandidate],
          totalCount: 2,
          cached: false,
        };
      },
      async download({ fileId }) {
        osDownloadCount += 1;
        return {
          provider: 'opensubtitles',
          fileId,
          fileName: goodCandidate.fileName,
          format: 'srt',
          language: 'en',
          cues: shiftedCues,
          warnings: [],
          remainingDownloads: 18 - osDownloadCount,
          cached: false,
        };
      },
    };

    const mockTranscriptionProvider: TranscriptionProvider = {
      async createStream({ callbacks }) {
        setTimeout(() => callbacks.onReady({ mode: 'live', model: 'gemini-3.5-transcribe-live' }), 15);
        return {
          async sendPcm16() {},
          async sendAudioStreamEnd() {},
          updateLanguage() {},
          async close() {},
        };
      },
      async transcribePrerecordedAudio({ durationMs }) {
        return {
          model: 'gemini-3.5-transcribe',
          estimatedTiming: false,
          inputTokens: Math.round((durationMs / 1000) * 20),
          outputTokens: 20,
          processingMs: 80,
          text: 'First calibrated line. Second calibrated line.',
          words: [
            { text: 'First', startMs: 4000, endMs: 4500 },
            { text: 'calibrated', startMs: 4500, endMs: 5300 },
            { text: 'line.', startMs: 5300, endMs: 6300 },
            { text: 'Second', startMs: 9000, endMs: 9500 },
            { text: 'calibrated', startMs: 9500, endMs: 10300 },
            { text: 'line.', startMs: 10300, endMs: 11400 },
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
    const cfg = loadServerConfig({ port: 47896, geminiApiKey: 'mock-gem-key', allowTestOrigin: true });
    const { app } = await buildCinemaFlowServer({
      config: cfg,
      transcriptionProvider: mockTranscriptionProvider,
      subtitleProvider: mockSubtitleProvider,
      pairingToken: 'subsync-e2e-token-9999',
    });
    await app.listen({ host: cfg.host, port: cfg.port });

    const mediaServer = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');

      if (req.url === '/movie.wav') {
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          const start = Number(match?.[1] ?? 0);
          const end = match?.[2] ? Number(match[2]) : wavBuf.length - 1;
          const slice = wavBuf.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'audio/wav',
            'Content-Length': slice.length,
            'Content-Range': `bytes ${start}-${end}/${wavBuf.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': wavBuf.length,
          'Accept-Ranges': 'bytes',
        });
        res.end(wavBuf);
        return;
      }

      if (req.url === '/movie.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head>
          <title>Watch Demo Film (2024) 1080p BluRay Free HD - StreamSite</title>
          <meta property="og:title" content="Demo Film" />
          <meta property="imdb:id" content="tt9876543" />
        </head><body style="margin:0;background:#000;">
          <div id="player" style="width:640px;height:360px;position:relative;background:#111;">
            <video id="vid" src="/movie.wav" width="640" height="360" style="width:640px;height:360px;display:block;" muted playsinline loop controls></video>
            <button id="fs-btn" onclick="document.getElementById('player').requestFullscreen()">FS</button>
          </div>
          <script>
            document.getElementById('vid').play().catch(() => {});
          </script>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mediaServer.listen(0, '127.0.0.1', () => resolve()));
    const mediaPort = (mediaServer.address() as { port: number }).port;

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-subsync-'));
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
            serverHost: '127.0.0.1',
            serverPort: port,
            pairingToken: 'subsync-e2e-token-9999',
            subtitles: {
              ...curSubs,
              googleAudioConsentAccepted: true,
              targetLanguage: 'en',
              sourceLanguage: 'en',
              syncMode: 'precision',
            },
          },
        });
      }, cfg.port);

      const moviePage = await context.newPage();
      await moviePage.goto(`http://127.0.0.1:${mediaPort}/movie.html`, {
        waitUntil: 'domcontentloaded',
      });
      await moviePage.waitForFunction(
        () => (document.getElementById('vid') as HTMLVideoElement).duration > 20
      );
      await moviePage.waitForTimeout(400);

      const movieTabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        return tabs.find((t) => t.url?.includes('/movie.html'))?.id ?? null;
      });
      expect(movieTabId).not.toBeNull();

      // Open Popup UI -> check primary & secondary CTAs and trigger Find & Sync for movieTabId
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'domcontentloaded' });
      await expect(popup.getByRole('button', { name: /Find & Sync Subtitles/i })).toBeVisible({
        timeout: 5000,
      });
      await expect(popup.getByRole('button', { name: 'Generate Subtitles' })).toBeVisible();
      await expect(popup.getByRole('button', { name: /Import Subtitle File/i })).toBeVisible();

      const findRes = await popup.evaluate(
        (id) => chrome.runtime.sendMessage({ type: 'FIND_AND_SYNC_SUBTITLES', tabId: id }),
        movieTabId!
      );
      expect(findRes).toMatchObject({ ok: true });

      // Wait until auto audio verification completes and UI displays Timing verified + Verify Sync + Export SRT
      await expect(popup.getByText(/Timing verified/i).first()).toBeVisible({ timeout: 15000 });
      await expect(popup.getByRole('button', { name: /Export SRT/i })).toBeVisible();
      expect(osSearchCount).toBe(1);
      expect(osDownloadCount).toBe(1);

      // Verify Mode A did not spawn any offscreen audio captureContexts (zero audio echo!)
      const audioDiagRes = await sw.evaluate(async () => {
        const contexts = await chrome.runtime.getContexts({
          contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        });
        return contexts.length;
      });
      expect(audioDiagRes).toBe(0);

      // Close popup to confirm subtitles keep running independently
      await popup.close();
      await moviePage.bringToFront();

      // Seek to t = 4.5s (actual first spoken phrase after +2400ms auto alignment!)
      await moviePage.evaluate(() => {
        const v = document.getElementById('vid') as HTMLVideoElement;
        v.currentTime = 4.5;
        v.dispatchEvent(new Event('timeupdate'));
      });
      await expect
        .poll(
          () =>
            moviePage.evaluate(
              () =>
                document
                  .getElementById('cinemaflow-subtitle-host')
                  ?.shadowRoot?.querySelector('.cf-primary')
                  ?.textContent?.trim() ?? ''
            ),
          { timeout: 5000 }
        )
        .toContain('First calibrated line.');

      // Seek to t = 9.8s -> second phrase appears cleanly
      await moviePage.evaluate(() => {
        const v = document.getElementById('vid') as HTMLVideoElement;
        v.currentTime = 9.8;
        v.dispatchEvent(new Event('timeupdate'));
      });
      await expect
        .poll(
          () =>
            moviePage.evaluate(
              () =>
                document
                  .getElementById('cinemaflow-subtitle-host')
                  ?.shadowRoot?.querySelector('.cf-primary')
                  ?.textContent?.trim() ?? ''
            ),
          { timeout: 5000 }
        )
        .toContain('Second calibrated line.');

      // Verify native fullscreen keeps calibrated subtitle overlay visible
      await moviePage.click('#fs-btn');
      await moviePage.waitForTimeout(300);
      const fsInfo = await moviePage.evaluate(() => {
        const player = document.getElementById('player');
        const host = document.getElementById('cinemaflow-subtitle-host');
        return {
          inFs: document.fullscreenElement === player,
          insideFs: player?.contains(host) ?? false,
          text: host?.shadowRoot?.querySelector('.cf-primary')?.textContent?.trim() ?? '',
        };
      });
      expect(fsInfo.inFs).toBe(true);
      expect(fsInfo.insideFs).toBe(true);
      expect(fsInfo.text).toContain('Second calibrated line.');

      await moviePage.evaluate(() => document.exitFullscreen());
      await moviePage.waitForTimeout(200);

      // Re-open popup, stop subtitles, then run Find & Sync again -> must hit local cache (0 provider calls)
      const popup2 = await context.newPage();
      await popup2.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'domcontentloaded' });
      await popup2.getByRole('button', { name: /Stop subtitles/i }).click();
      await expect(popup2.getByRole('button', { name: /Find & Sync Subtitles/i })).toBeVisible({
        timeout: 5000,
      });

      const prevSearch = osSearchCount;
      const prevDl = osDownloadCount;
      const cachedRes = await popup2.evaluate(
        (id) => chrome.runtime.sendMessage({ type: 'FIND_AND_SYNC_SUBTITLES', tabId: id }),
        movieTabId!
      );
      expect(cachedRes).toMatchObject({ ok: true });
      await expect(popup2.getByText(/cached/i).first()).toBeVisible({ timeout: 8000 });
      expect(osSearchCount).toBe(prevSearch);
      expect(osDownloadCount).toBe(prevDl);

      // Test Import Subtitle File (.srt) directly
      await popup2.getByRole('button', { name: /Stop subtitles/i }).click();
      const manualSrtBase64 = Buffer.from(
        '1\n00:00:09,000 --> 00:00:13,000\nImported manual subtitle test.\n',
        'utf8'
      ).toString('base64');
      const importRes = await popup2.evaluate(
        ({ id, b64 }) =>
          chrome.runtime.sendMessage({
            type: 'IMPORT_SUBTITLE_FILE',
            tabId: id,
            fileName: 'manual-import.srt',
            rawBase64: b64,
            language: 'en',
          }),
        { id: movieTabId!, b64: manualSrtBase64 }
      );
      expect(importRes).toMatchObject({ ok: true, cueCount: 1 });
      await expect(popup2.getByText(/Imported File/i).first()).toBeVisible({ timeout: 5000 });

      await moviePage.bringToFront();
      await moviePage.evaluate(() => {
        const v = document.getElementById('vid') as HTMLVideoElement;
        v.pause();
        v.currentTime = 10.0;
        v.dispatchEvent(new Event('timeupdate'));
      });
      await expect
        .poll(
          () =>
            moviePage.evaluate(
              () =>
                document
                  .getElementById('cinemaflow-subtitle-host')
                  ?.shadowRoot?.querySelector('.cf-primary')
                  ?.textContent?.trim() ?? ''
            ),
          { timeout: 5000 }
        )
        .toContain('Imported manual subtitle test.');

      // Verify Export SRT & AI Fallback availability when OpenSubtitles finds nothing
      const exportResult = await popup2.evaluate(async () => {
        return chrome.runtime.sendMessage({ type: 'EXPORT_ACTIVE_SUBTITLES', format: 'srt' });
      });
      expect((exportResult as { ok?: boolean; content?: string }).ok).toBe(true);
      expect((exportResult as { content?: string }).content).toContain('Imported manual subtitle test.');

      emptySearchMode = true;
      await popup2.evaluate(async () => {
        await chrome.runtime.sendMessage({ type: 'CLEAR_SYNCED_SUBTITLE_CACHE' });
      });
      await popup2.getByRole('button', { name: /Stop subtitles/i }).click();
      const emptyRes = await popup2.evaluate(
        (id) => chrome.runtime.sendMessage({ type: 'FIND_AND_SYNC_SUBTITLES', tabId: id }),
        movieTabId!
      );
      expect(emptyRes).toMatchObject({ ok: false, noSubtitlesFound: true });
      await expect(popup2.getByText(/No suitable subtitles found/i).first()).toBeVisible({ timeout: 6000 });
      await expect(popup2.getByRole('button', { name: 'Generate Subtitles' })).toBeVisible();
    } finally {
      await context.close();
      await app.close();
      await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
