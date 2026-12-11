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

function startFullscreenFixtureServers(): Promise<{
  movieServer: http.Server;
  embedServer: http.Server;
  adServer: http.Server;
  moviePort: number;
  embedPort: number;
  adPort: number;
}> {
  return new Promise((resolve) => {
    let moviePort = 0;
    let embedPort = 0;
    let adPort = 0;

    const adServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Ad Popup Page</h1></body></html>');
    });

    const embedServer = http.createServer((req, res) => {
      if (req.url === '/embed-player.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <style>
                html, body { margin: 0; width: 100%; height: 100%; background: #000; color: #fff; }
                #embed-wrap { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: #000; }
                #embed-video { width: 100%; height: 100%; object-fit: contain; }
                #embed-fs-btn { position: absolute; right: 12px; bottom: 12px; z-index: 20; padding: 6px 10px; }
              </style>
            </head>
            <body>
              <div id="embed-wrap" class="custom-player-wrap">
                <video id="embed-video" muted playsinline></video>
                <button id="embed-fs-btn" aria-label="Toggle fullscreen">Embed FS</button>
              </div>
              <script>
                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                const ctx = canvas.getContext('2d');
                let frame = 0;
                setInterval(() => {
                  frame += 1;
                  ctx.fillStyle = frame % 2 === 0 ? '#182230' : '#1b2838';
                  ctx.fillRect(0, 0, 640, 360);
                }, 80);
                const v = document.getElementById('embed-video');
                v.srcObject = canvas.captureStream(15);
                v.play().catch(() => {});

                document.getElementById('embed-fs-btn').addEventListener('click', () => {
                  const wrap = document.getElementById('embed-wrap');
                  if (!document.fullscreenElement) {
                    wrap.requestFullscreen().catch(() => {});
                  } else {
                    document.exitFullscreen().catch(() => {});
                  }
                });
              </script>
            </body>
          </html>
        `);
        return;
      }
      res.writeHead(204);
      res.end();
    });

    const movieServer = http.createServer((req, res) => {
      if (req.url === '/embed-only.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <title>CinemaFlow Fullscreen Iframe Embed Host</title>
            </head>
            <body style="margin:0;background:#0c0d11;color:#fff;">
              <iframe id="embed-frame" src="http://127.0.0.1:${embedPort}/embed-player.html" width="640" height="360" allow="fullscreen" allowfullscreen></iframe>
            </body>
          </html>
        `);
        return;
      }
      if (req.url === '/theater.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <title>CinemaFlow Fullscreen Theater</title>
              <style>
                body { margin: 0; background: #0c0d11; color: #fff; font-family: system-ui, sans-serif; }
                #player-container { position: relative; width: 640px; height: 360px; display: flex; align-items: center; justify-content: center; background: #000; }
                /* Intentionally aggressive rule targeting child <div> inside player-container to verify extension host isolation */
                #player-container > div.surface-test { border: 6px solid red !important; position: relative !important; }
                #gesture-layer { position: absolute; inset: 0; background: transparent; z-index: 5; cursor: pointer; }
                #main-video { width: 100%; height: 100%; object-fit: contain; }
                #controls-bar { position: absolute; left: 0; right: 0; bottom: 0; z-index: 10; display: flex; gap: 8px; padding: 8px 12px; background: rgba(0,0,0,0.65); }
                #fs-link-btn { display: inline-block; width: 24px; height: 24px; background: rgba(255,255,255,0.2); }
              </style>
            </head>
            <body>
              <div id="player-container">
                <video id="main-video" muted playsinline></video>
                <div id="gesture-layer" title="Double-click for fullscreen"></div>
                <div id="controls-bar">
                  <button id="fs-btn" type="button" class="player-fullscreen-btn" aria-label="Fullscreen">Fullscreen</button>
                  <a id="fs-link-btn" href="javascript:void(0)" class="fs-icon-link" aria-label="Fullscreen link"></a>
                  <button id="fs-with-ad-btn" type="button">Fullscreen + Ad Script</button>
                  <button id="vol-btn" type="button">Volume 0.4</button>
                  <button id="seek-btn" type="button">Seek</button>
                  <button id="native-vid-fs-btn" type="button">Native Video FS</button>
                </div>
              </div>

              <div style="margin-top:16px;">
                <iframe id="embed-frame" src="http://127.0.0.1:${embedPort}/embed-player.html" width="480" height="270" allow="fullscreen" allowfullscreen></iframe>
              </div>

              <script>
                window.__gestureDblClicks = 0;
                window.__escapeEvents = 0;
                window.__adTabAttempts = 0;

                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                const ctx = canvas.getContext('2d');
                let tick = 0;
                setInterval(() => {
                  tick += 1;
                  ctx.fillStyle = tick % 2 === 0 ? '#111827' : '#1f2937';
                  ctx.fillRect(0, 0, 640, 360);
                }, 60);

                const video = document.getElementById('main-video');
                const container = document.getElementById('player-container');
                video.srcObject = canvas.captureStream(20);
                video.play().catch(() => {});

                function toggleContainerFs() {
                  if (!document.fullscreenElement) {
                    container.requestFullscreen().catch(() => {});
                  } else {
                    document.exitFullscreen().catch(() => {});
                  }
                }

                document.getElementById('fs-btn').addEventListener('click', toggleContainerFs);
                document.getElementById('fs-link-btn').addEventListener('click', toggleContainerFs);
                document.getElementById('gesture-layer').addEventListener('dblclick', () => {
                  window.__gestureDblClicks += 1;
                  toggleContainerFs();
                });

                document.getElementById('fs-with-ad-btn').addEventListener('click', () => {
                  toggleContainerFs();
                  window.__adTabAttempts += 1;
                  window.open('http://127.0.0.1:${adPort}/fullscreen-click-ad', '_blank');
                });

                document.getElementById('vol-btn').addEventListener('click', () => {
                  video.volume = 0.4;
                });

                document.getElementById('seek-btn').addEventListener('click', () => {
                  video.currentTime = 2;
                });

                document.getElementById('native-vid-fs-btn').addEventListener('click', () => {
                  if (!document.fullscreenElement) {
                    video.requestFullscreen().catch(() => {});
                  } else {
                    document.exitFullscreen().catch(() => {});
                  }
                });

                window.addEventListener('keydown', (e) => {
                  if (e.key === 'Escape' && !e.defaultPrevented) {
                    window.__escapeEvents += 1;
                    if (document.fullscreenElement) {
                      document.exitFullscreen().catch(() => {});
                    }
                  }
                });
              </script>
            </body>
          </html>
        `);
        return;
      }
      res.writeHead(204);
      res.end();
    });

    adServer.listen(0, '127.0.0.1', () => {
      const a = adServer.address();
      adPort = typeof a === 'object' && a ? a.port : 0;
      embedServer.listen(0, '127.0.0.1', () => {
        const em = embedServer.address();
        embedPort = typeof em === 'object' && em ? em.port : 0;
        movieServer.listen(0, '127.0.0.1', () => {
          const m = movieServer.address();
          moviePort = typeof m === 'object' && m ? m.port : 0;
          resolve({ movieServer, embedServer, adServer, moviePort, embedPort, adPort });
        });
      });
    });
  });
}

test.describe('CinemaFlow Fullscreen Video Playback Compatibility', () => {
  test('preserves native fullscreen behavior, subtitles, controls, and popup blocking across containers, video element, and cross-origin iframe', async () => {
    const { movieServer, embedServer, adServer, moviePort, adPort } =
      await startFullscreenFixtureServers();
    const userDataDir = fs.mkdtempSync(path.join(process.cwd(), '.pw-fs-profile-'));

    // Baseline check WITHOUT extension to compare fullscreen video geometry & playback behavior
    const baselineBrowser = await chromium.launch({ channel: 'chromium', headless: true });
    let baselineFsVideoRect: { width: number; height: number } = { width: 0, height: 0 };
    try {
      const bPage = await baselineBrowser.newPage({ viewport: { width: 1280, height: 720 } });
      await bPage.goto(`http://localhost:${moviePort}/theater.html`, { waitUntil: 'domcontentloaded' });
      await bPage.waitForFunction(() => {
        const v = document.getElementById('main-video') as HTMLVideoElement;
        return v && v.videoWidth > 0 && !v.paused;
      });
      await bPage.click('#fs-btn');
      await bPage.waitForFunction(() => document.fullscreenElement?.id === 'player-container');
      baselineFsVideoRect = await bPage.evaluate(() => {
        const r = document.getElementById('main-video')!.getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      });
      await bPage.keyboard.press('Escape');
      await bPage.waitForFunction(() => !document.fullscreenElement);
    } finally {
      await baselineBrowser.close();
    }

    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${isolatedExtDir}`,
        `--load-extension=${isolatedExtDir}`,
      ],
    });

    try {
      let [serviceWorker] = context.serviceWorkers();
      if (!serviceWorker) {
        serviceWorker = await context.waitForEvent('serviceworker', { timeout: 15000 });
      }
      const extensionId = new URL(serviceWorker.url()).hostname;

      // Enable all features: adblock, cosmetic filtering, popup protection + Strict Popup Protection for localhost
      await serviceWorker.evaluate(async () => {
        const res = await chrome.storage.local.get('cinemaflow_settings');
        const current = (res.cinemaflow_settings as Record<string, unknown>) ?? {};
        const adblock = (current.adblock as Record<string, unknown>) ?? {};
        await chrome.storage.local.set({
          cinemaflow_settings: {
            ...current,
            adblock: {
              ...adblock,
              globalEnabled: true,
              trackerBlockingEnabled: true,
              popupProtectionEnabled: true,
              cosmeticFilteringEnabled: true,
              strictPopupDomains: ['localhost'],
            },
          },
        });
      });

      const page = await context.newPage({ viewport: { width: 1280, height: 720 } });
      await page.setViewportSize({ width: 1280, height: 720 });
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`http://localhost:${moviePort}/theater.html`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const v = document.getElementById('main-video') as HTMLVideoElement;
        return v && v.videoWidth > 0 && !v.paused;
      });
      await page.waitForTimeout(250);

      // Scenario 1 + 3 + 4: Fullscreen with subtitles disabled + adblock + Strict Popup Protection enabled
      await page.click('#fs-btn');
      await page.waitForFunction(() => document.fullscreenElement?.id === 'player-container', null, {
        timeout: 5000,
      });

      const extFsNoSubRect = await page.evaluate(() => {
        const r = document.getElementById('main-video')!.getBoundingClientRect();
        return {
          width: Math.round(r.width),
          height: Math.round(r.height),
          paused: (document.getElementById('main-video') as HTMLVideoElement).paused,
          gesturePe: getComputedStyle(document.getElementById('gesture-layer')!).pointerEvents,
        };
      });
      expect(extFsNoSubRect.width).toBe(baselineFsVideoRect.width);
      expect(extFsNoSubRect.height).toBe(baselineFsVideoRect.height);
      expect(extFsNoSubRect.paused).toBe(false);
      // Legitimate transparent gesture layer must NOT have pointer-events disabled
      expect(extFsNoSubRect.gesturePe).toBe('auto');

      // Scenario 7: Exit via Escape key (key must not be swallowed)
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.fullscreenElement);
      expect(await page.evaluate(() => (window as unknown as { __escapeEvents: number }).__escapeEvents)).toBe(1);

      // Test icon pseudo-link fullscreen control (<a href="javascript:void(0)">) works under Strict Mode
      await page.click('#fs-link-btn');
      await page.waitForFunction(() => document.fullscreenElement?.id === 'player-container', null, {
        timeout: 5000,
      });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });

      // Test double-click on transparent player gesture layer still toggles fullscreen!
      await page.dblclick('#gesture-layer', { position: { x: 200, y: 150 } });
      await page.waitForFunction(() => document.fullscreenElement?.id === 'player-container', null, {
        timeout: 5000,
      });
      expect(await page.evaluate(() => (window as unknown as { __gestureDblClicks: number }).__gestureDblClicks)).toBe(1);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });

      // Scenario 11: Clicking fullscreen when an ad script tries to open a tab -> fullscreen works AND popup blocked!
      await page.click('#fs-with-ad-btn');
      await page.waitForFunction(() => document.fullscreenElement?.id === 'player-container', null, {
        timeout: 5000,
      });
      await page.waitForTimeout(150);
      expect(
        context.pages().filter((p) => p.url().includes(`:${adPort}/fullscreen-click-ad`))
      ).toHaveLength(0);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });

      // Scenario 2 + 5 + 6 + 9 + 12: Enable active subtitles and push cue, then transition repeatedly & verify controls
      await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        for (const t of tabs) {
          if (t.id) {
            await chrome.tabs.sendMessage(
              t.id,
              {
                type: 'CONTENT_SUBTITLE_EVENT',
                segment: {
                  id: 'fs-seg-1',
                  sessionId: 'fs-session-1',
                  seq: 1,
                  generation: 0,
                  text: 'Fullscreen synchronized subtitle test.',
                  isFinal: true,
                  startMs: 0,
                  endMs: 120000,
                  estimatedTiming: true,
                  createdAt: Date.now(),
                },
              },
              { frameId: 0 }
            );
          }
        }
      });

      await page.waitForFunction(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        return Boolean(host?.shadowRoot?.querySelector('.cf-wrapper.cf-visible'));
      });

      const timeBeforeFs = await page.evaluate(
        () => (document.getElementById('main-video') as HTMLVideoElement).currentTime
      );

      for (let cycle = 0; cycle < 3; cycle++) {
        await page.click('#fs-btn');
        await page.waitForFunction(() => document.fullscreenElement?.id === 'player-container');
        await page.waitForFunction(() => {
          const host = document.getElementById('cinemaflow-subtitle-host');
          const box = host?.shadowRoot?.querySelector('.cf-box') as HTMLElement | null;
          if (!host || !box || host.parentElement?.id !== 'player-container') return false;
          const r = box.getBoundingClientRect();
          return r.width > 50 && r.height > 15 && r.bottom <= window.innerHeight;
        });

        const fsMetrics = await page.evaluate(() => {
          const video = document.getElementById('main-video') as HTMLVideoElement;
          const host = document.getElementById('cinemaflow-subtitle-host')!;
          const box = host.shadowRoot!.querySelector('.cf-box') as HTMLElement;
          const vRect = video.getBoundingClientRect();
          const bRect = box.getBoundingClientRect();
          return {
            tagName: host.tagName.toLowerCase(),
            hostPointerEvents: getComputedStyle(host).pointerEvents,
            videoPaused: video.paused,
            videoWidth: Math.round(vRect.width),
            videoHeight: Math.round(vRect.height),
            subText: box.textContent?.trim(),
            subBottom: bRect.bottom,
            subLeft: bRect.left,
            subRight: bRect.right,
          };
        });

        expect(fsMetrics.tagName).toBe('cinemaflow-subtitles');
        expect(fsMetrics.hostPointerEvents).toBe('none');
        expect(fsMetrics.videoPaused).toBe(false);
        expect(fsMetrics.videoWidth).toBe(baselineFsVideoRect.width);
        expect(fsMetrics.videoHeight).toBe(baselineFsVideoRect.height);
        expect(fsMetrics.subText).toContain('Fullscreen synchronized subtitle test.');
        expect(fsMetrics.subLeft).toBeGreaterThanOrEqual(0);
        expect(fsMetrics.subRight).toBeLessThanOrEqual(1280);

        if (cycle === 0) {
          // Scenario 9: Volume adjustment works cleanly inside fullscreen without interruption
          await page.click('#vol-btn');
          expect(
            await page.evaluate(() => (document.getElementById('main-video') as HTMLVideoElement).volume)
          ).toBeCloseTo(0.4, 2);
        }

        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.fullscreenElement);
        await page.waitForFunction(() => {
          const host = document.getElementById('cinemaflow-subtitle-host');
          return host?.parentElement === document.body;
        });
      }

      const timeAfterCycles = await page.evaluate(
        () => (document.getElementById('main-video') as HTMLVideoElement).currentTime
      );
      expect(timeAfterCycles).toBeGreaterThanOrEqual(timeBeforeFs);

      // Scenario 4b: Native <video>.requestFullscreen() projects cue into native TextTrack cleanly and cleans up on exit
      await page.click('#native-vid-fs-btn');
      await page.waitForFunction(() => document.fullscreenElement?.id === 'main-video', null, {
        timeout: 5000,
      });
      await page.waitForFunction(
        () => {
          const v = document.getElementById('main-video') as HTMLVideoElement;
          const tracks = Array.from(v.textTracks);
          return tracks.some(
            (t) =>
              t.label === 'CinemaFlow AI' &&
              t.mode === 'showing' &&
              Boolean(t.cues && t.cues.length > 0)
          );
        },
        null,
        { timeout: 5000 }
      );
      // Host element must NOT be inside <video> and must stay hidden while native track displays
      expect(
        await page.evaluate(() => {
          const host = document.getElementById('cinemaflow-subtitle-host')!;
          return {
            inVideo: host.parentElement?.tagName === 'VIDEO',
            display: getComputedStyle(host).display,
          };
        })
      ).toEqual({ inVideo: false, display: 'none' });

      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.fullscreenElement);
      await page.waitForFunction(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        const v = document.getElementById('main-video') as HTMLVideoElement;
        const track = Array.from(v.textTracks).find((t) => t.label === 'CinemaFlow AI');
        return (
          host &&
          getComputedStyle(host).display === 'block' &&
          (!track || track.mode === 'disabled')
        );
      });

      // Scenario 10: Changing subtitle appearance via Options updates active preview cleanly before & after fullscreen
      const optionsPage = await context.newPage();
      await optionsPage.goto(`chrome-extension://${extensionId}/options.html#appearance`);
      const fontSlider = optionsPage.getByTestId('slider-font-size');
      await fontSlider.focus();
      await optionsPage.keyboard.press('End'); // 56px
      await optionsPage.close();

      await page.waitForFunction(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        const wrap = host?.shadowRoot?.querySelector('.cf-wrapper') as HTMLElement | null;
        return wrap?.style.getPropertyValue('--cf-font-size') !== '';
      });

      // Scenario 8: Fullscreen inside cross-origin embedded iframe works properly (with subtitle routing into iframe!)
      const embedOnlyPage = await context.newPage({ viewport: { width: 1280, height: 720 } });
      embedOnlyPage.on('pageerror', (err) => pageErrors.push(err.message));
      await embedOnlyPage.goto(`http://localhost:${moviePort}/embed-only.html`, {
        waitUntil: 'domcontentloaded',
      });
      await embedOnlyPage.waitForTimeout(300);

      await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        for (const t of tabs) {
          if (t.id && (t.url?.includes('/embed-only.html') ?? false)) {
            await chrome.tabs.sendMessage(t.id, {
              type: 'CONTENT_SUBTITLE_EVENT',
              segment: {
                id: 'iframe-fs-seg-1',
                sessionId: 'iframe-fs-sess',
                seq: 1,
                generation: 0,
                text: 'Iframe fullscreen subtitle cue.',
                isFinal: true,
                startMs: 0,
                endMs: 120000,
                estimatedTiming: true,
                createdAt: Date.now(),
              },
            });
          }
        }
      });

      const iframeEl = embedOnlyPage.frameLocator('#embed-frame');
      await expect(iframeEl.locator('#embed-fs-btn')).toBeVisible();
      await iframeEl.locator('#embed-fs-btn').click();
      await embedOnlyPage.waitForFunction(
        () => document.fullscreenElement?.id === 'embed-frame',
        null,
        { timeout: 5000 }
      );
      await expect(iframeEl.locator('#cinemaflow-subtitle-host')).toBeAttached();
      await embedOnlyPage.evaluate(() => document.exitFullscreen());
      await embedOnlyPage.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
      await embedOnlyPage.close();

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      movieServer.close();
      embedServer.close();
      adServer.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('promotes captured tab window to OS fullscreen when Generate Subtitles is active and restores cleanly on exit or stop', async () => {
    const mockProvider: TranscriptionProvider = {
      async createStream({ callbacks }) {
        setTimeout(() => {
          callbacks.onReady({ mode: 'live', model: 'mock-live' });
          setTimeout(() => {
            callbacks.onTranscript({
              text: 'Fullscreen synchronized subtitle cue.',
              isFinal: true,
            });
          }, 250);
        }, 20);
        return {
          async sendPcm16() {},
          async sendAudioStreamEnd() {},
          updateLanguage() {},
          async close() {},
        };
      },
    };

    const { buildCinemaFlowServer } = await nativeImport<BuiltServerModule>(
      pathToFileURL(path.resolve(process.cwd(), 'apps/server/dist/server.js')).href
    );
    const { loadServerConfig } = await nativeImport<BuiltConfigModule>(
      pathToFileURL(path.resolve(process.cwd(), 'apps/server/dist/config.js')).href
    );

    const cfg = loadServerConfig({ port: 47897, allowTestOrigin: true });
    const { app } = await buildCinemaFlowServer({
      config: cfg,
      transcriptionProvider: mockProvider,
      pairingToken: 'fs-regression-token-1234567890',
    });
    await app.listen({ host: cfg.host, port: cfg.port });

    const { movieServer, embedServer, adServer, moviePort, embedPort } =
      await startFullscreenFixtureServers();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fs-cap-'));
    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);

    const { keyBase64, extId } = makeDeterministicExtensionKey();
    const manifestPath = path.join(isolatedExtDir, 'manifest.json');
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifestJson.key = keyBase64;
    fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2));

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      viewport: null,
      args: [
        '--autoplay-policy=no-user-gesture-required',
        `--allowlisted-extension-id=${extId}`,
        `--whitelisted-extension-id=${extId}`,
        `--disable-extensions-except=${isolatedExtDir}`,
        `--load-extension=${isolatedExtDir}`,
      ],
    });

    try {
      let [serviceWorker] = context.serviceWorkers();
      if (!serviceWorker) {
        serviceWorker = await context.waitForEvent('serviceworker', { timeout: 15000 });
      }

      await serviceWorker.evaluate(async (port) => {
        const stored = await chrome.storage.local.get('cinemaflow_settings');
        const cur = (stored.cinemaflow_settings as Record<string, unknown>) || {};
        const curSubs = (cur.subtitles as Record<string, unknown>) || {};
        await chrome.storage.local.set({
          cinemaflow_settings: {
            ...cur,
            serverPort: port,
            pairingToken: 'fs-regression-token-1234567890',
            subtitles: {
              ...curSubs,
              googleAudioConsentAccepted: true,
              subtitlesVisible: true,
            },
          },
        });
      }, cfg.port);

      const page = await context.newPage();
      await page.goto(`http://localhost:${moviePort}/embed-only.html`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(300);

      // Start real tabCapture subtitle session
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${extId}/popup.html`);
      const targetTabId = await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        return tabs.find((t) => t.url?.includes('/embed-only.html'))?.id ?? null;
      });
      expect(targetTabId).not.toBeNull();
      const startRes = await popup.evaluate(
        (id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }),
        targetTabId!
      );
      expect(startRes).toMatchObject({ ok: true });
      await popup.close();
      await page.bringToFront();

      const initialWin = await serviceWorker.evaluate(async (id) => {
        const t = await chrome.tabs.get(id);
        return chrome.windows.get(t.windowId);
      }, targetTabId!);
      expect(initialWin.state).not.toBe('fullscreen');

      // Enter fullscreen inside cross-origin iframe while tabCapture is active
      await page.frameLocator('#embed-frame').locator('#embed-fs-btn').click();
      await page.waitForFunction(() => document.fullscreenElement?.id === 'embed-frame', null, {
        timeout: 5000,
      });

      // Wait for tabCapture.onStatusChanged -> windows.update('fullscreen') promotion
      await expect
        .poll(
          async () => {
            const win = await serviceWorker.evaluate((id) => chrome.windows.get(id), initialWin.id!);
            const dims = await page.evaluate(() => ({
              w: window.innerWidth,
              h: window.innerHeight,
              sw: window.screen.width,
              sh: window.screen.height,
            }));
            return { winState: win.state, fullDims: dims.w === dims.sw && dims.h === dims.sh };
          },
          { timeout: 5000 }
        )
        .toEqual({ winState: 'fullscreen', fullDims: true });

      // Subtitles must remain visible & non-zero inside the fullscreen embedded frame
      const embedFrame = page.frame({ url: `http://127.0.0.1:${embedPort}/embed-player.html` });
      expect(embedFrame).not.toBeNull();
      await expect
        .poll(
          async () =>
            embedFrame!.evaluate(() => {
              const host = document.getElementById('cinemaflow-subtitle-host');
              const wrap = host?.shadowRoot?.querySelector('.cf-wrapper') as HTMLElement | null;
              const box = host?.shadowRoot?.querySelector('.cf-box') as HTMLElement | null;
              const primary = host?.shadowRoot?.querySelector('.cf-primary');
              const r = box?.getBoundingClientRect();
              return {
                attachedToFs: host?.parentElement?.id === 'embed-wrap',
                text: primary?.textContent?.trim() ?? '',
                opacity: wrap ? getComputedStyle(wrap).opacity : '0',
                visibleBox: Boolean(r && r.width > 0 && r.height > 0),
              };
            }),
          { timeout: 5000 }
        )
        .toEqual({
          attachedToFs: true,
          text: 'Fullscreen synchronized subtitle cue.',
          opacity: '1',
          visibleBox: true,
        });

      // Exit fullscreen via player control -> browser window automatically restores prior state
      await page.frameLocator('#embed-frame').locator('#embed-fs-btn').click();
      await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
      await expect
        .poll(
          async () => {
            const win = await serviceWorker.evaluate((id) => chrome.windows.get(id), initialWin.id!);
            return win.state;
          },
          { timeout: 5000 }
        )
        .toBe(initialWin.state);

      // Re-enter fullscreen and trigger STOP_SUBTITLES -> window must also restore cleanly
      await page.frameLocator('#embed-frame').locator('#embed-fs-btn').click();
      await page.waitForFunction(() => document.fullscreenElement?.id === 'embed-frame', null, {
        timeout: 5000,
      });
      await expect
        .poll(
          async () =>
            (await serviceWorker.evaluate((id) => chrome.windows.get(id), initialWin.id!)).state,
          { timeout: 5000 }
        )
        .toBe('fullscreen');

      const stopPopup = await context.newPage();
      await stopPopup.goto(`chrome-extension://${extId}/popup.html`);
      await stopPopup.evaluate(() => chrome.runtime.sendMessage({ type: 'STOP_SUBTITLES' }));
      await stopPopup.close();

      await expect
        .poll(
          async () =>
            (await serviceWorker.evaluate((id) => chrome.windows.get(id), initialWin.id!)).state,
          { timeout: 5000 }
        )
        .toBe(initialWin.state);
    } finally {
      await context.close().catch(() => {});
      movieServer.close();
      embedServer.close();
      adServer.close();
      await app.close().catch(() => {});
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Ignore transient Windows lock on Chromium profile cleanup
      }
    }
  });
});

