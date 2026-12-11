import { test, expect, chromium } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { prepareIsolatedExtensionDir } from './ext-loader.js';

function startFixtureServers(): Promise<{
  movieServer: http.Server;
  iframeServer: http.Server;
  adServer: http.Server;
  moviePort: number;
  iframePort: number;
  adPort: number;
}> {
  return new Promise((resolve) => {
    let moviePort = 0;
    let iframePort = 0;
    let adPort = 0;

    const adServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Ad Landing</title></head><body><h1>Ad Landing ${req.url}</h1></body></html>`);
    });

    const iframeServer = http.createServer((req, res) => {
      if (req.url === '/embed.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <body style="margin:0;background:#000;color:#fff;">
              <button id="iframe-play" style="width:100%;height:100px;">Iframe Play</button>
              <script>
                document.getElementById('iframe-play').addEventListener('click', () => {
                  window.open('http://127.0.0.1:${adPort}/iframe-ad', '_blank');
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
      if (req.url === '/watch') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <title>Movie Theater</title>
              <script>
                // Scenario 8: cache native window.open reference before user clicks
                window.__cachedOpen = window.open;
                window.__playClicks = 0;
              </script>
            </head>
            <body style="background:#111;color:#fff;">
              <div id="player-wrap" class="html5-video-player" style="position:relative;width:640px;height:360px;">
                <video id="movie-video" width="640" height="360" controls muted>
                  <source src="/clip.webm" type="video/webm" />
                </video>
                <!-- Scenario 4: transparent click-intercepting overlay over video -->
                <a id="transparent-ad-overlay" href="http://127.0.0.1:${adPort}/overlay-ad" target="_blank"
                   style="position:absolute;inset:0;opacity:0;z-index:9999;display:block;"></a>
              </div>

              <button id="btn-window-open">Play (window.open)</button>
              <button id="btn-dynamic-anchor">Dynamic Anchor Popup</button>
              <button id="btn-about-blank">about:blank Redirect</button>
              <button id="btn-timer-popup">Delayed Timer Popup</button>
              <button id="btn-cached-open">Cached window.open</button>
              <button id="btn-replace-video">Replace Video Player</button>
              <a id="legit-external-link" href="http://127.0.0.1:${adPort}/legit-info" target="_blank">Movie Info</a>

              <iframe id="player-iframe" src="http://127.0.0.1:${iframePort}/embed.html" width="320" height="120"></iframe>

              <script>
                const vid = document.getElementById('movie-video');
                vid.addEventListener('click', () => {
                  window.__playClicks += 1;
                });

                document.getElementById('btn-window-open').addEventListener('click', () => {
                  window.open('http://127.0.0.1:${adPort}/click-ad-' + Date.now(), '_blank');
                });

                document.getElementById('btn-dynamic-anchor').addEventListener('click', () => {
                  const a = document.createElement('a');
                  a.href = 'http://127.0.0.1:${adPort}/dynamic-anchor-ad';
                  a.target = '_blank';
                  document.body.appendChild(a);
                  a.click();
                });

                document.getElementById('btn-about-blank').addEventListener('click', () => {
                  const w = window.open('about:blank', '_blank');
                  if (w) {
                    setTimeout(() => {
                      try { w.location = 'http://127.0.0.1:${adPort}/delayed-blank-redirect'; } catch {}
                    }, 30);
                  }
                });

                document.getElementById('btn-timer-popup').addEventListener('click', () => {
                  setTimeout(() => {
                    window.open('http://127.0.0.1:${adPort}/timer-ad', '_blank');
                  }, 40);
                });

                document.getElementById('btn-cached-open').addEventListener('click', () => {
                  window.__cachedOpen('http://127.0.0.1:${adPort}/cached-ref-ad', '_blank');
                });

                document.getElementById('btn-replace-video').addEventListener('click', () => {
                  const wrap = document.getElementById('player-wrap');
                  const oldV = document.getElementById('movie-video');
                  oldV.remove();
                  const newV = document.createElement('video');
                  newV.id = 'movie-video-2';
                  newV.width = 640;
                  newV.height = 360;
                  newV.controls = true;
                  wrap.prepend(newV);
                });
              </script>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/other-tab') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Other Legit Tab</title></head><body><h1>Existing Legit Tab</h1></body></html>');
        return;
      }

      res.writeHead(204);
      res.end();
    });

    adServer.listen(0, '127.0.0.1', () => {
      const a = adServer.address();
      adPort = typeof a === 'object' && a ? a.port : 0;
      iframeServer.listen(0, '127.0.0.1', () => {
        const i = iframeServer.address();
        iframePort = typeof i === 'object' && i ? i.port : 0;
        movieServer.listen(0, '127.0.0.1', () => {
          const m = movieServer.address();
          moviePort = typeof m === 'object' && m ? m.port : 0;
          resolve({ movieServer, iframeServer, adServer, moviePort, iframePort, adPort });
        });
      });
    });
  });
}

test.describe('CinemaFlow Click-Triggered Popup & Focus Protection (16 Scenarios)', () => {
  test('prevents page-level popups, closes escaped SW tabs, restores focus, and preserves legitimate browsing', async () => {
    const servers = await startFixtureServers();
    const userDataDir = fs.mkdtempSync(path.join(process.cwd(), '.pw-popup-profile-'));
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
      let [sw] = context.serviceWorkers();
      if (!sw) {
        sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
      }
      const extId = new URL(sw.url()).hostname;
      const extOrigin = `chrome-extension://${extId}`;

      // Enable Strict Popup Protection for localhost (movieServer runs on http://localhost:<moviePort>,
      // while adServer & iframeServer run on http://127.0.0.1:<port> so cross-origin behavior is genuine!)
      const optionsPage = await context.newPage();
      await optionsPage.goto(`${extOrigin}/options.html`);
      await optionsPage.evaluate(async () => {
        await chrome.runtime.sendMessage({
          type: 'TOGGLE_SITE_STRICT_POPUPS',
          domain: 'localhost',
          enabled: true,
        });
        await chrome.runtime.sendMessage({
          type: 'UPDATE_SETTINGS',
          patch: {
            adblock: {
              globalEnabled: true,
              trackerBlockingEnabled: true,
              popupProtectionEnabled: true,
              cosmeticFilteringEnabled: true,
              allowlistedDomains: [],
              strictPopupDomains: ['localhost'],
              popupAllowedDestinations: [],
              popupDiagnosticsEnabled: true,
              customFilterRules: [],
            },
          },
        });
      });
      await optionsPage.close();

      // Open movie page on http://localhost:<moviePort>/watch
      const moviePage = await context.newPage();
      await moviePage.goto(`http://localhost:${servers.moviePort}/watch`, {
        waitUntil: 'networkidle',
      });
      // Give document_start bridge + cosmetic filter ~200ms to settle
      await moviePage.waitForTimeout(250);

      // Scenario 1: Clicking button executes window.open() -> prevented before tab creation
      await moviePage.click('#btn-window-open');
      await moviePage.waitForTimeout(150);
      expect(context.pages().filter((p) => p.url().includes('/click-ad'))).toHaveLength(0);

      // Scenario 2: Three consecutive clicks -> all 3 prevented
      await moviePage.click('#btn-window-open');
      await moviePage.click('#btn-window-open');
      await moviePage.click('#btn-window-open');
      await moviePage.waitForTimeout(150);
      expect(context.pages().filter((p) => p.url().includes('/click-ad'))).toHaveLength(0);

      // Scenario 3: Cross-origin iframe opens an advertising tab -> prevented
      const iframeLocator = moviePage.frameLocator('#player-iframe');
      await iframeLocator.locator('#iframe-play').click();
      await moviePage.waitForTimeout(150);
      expect(context.pages().filter((p) => p.url().includes('/iframe-ad'))).toHaveLength(0);

      // Scenario 4: Transparent overlay over video is neutralized so click reaches <video>
      const overlayPE = await moviePage
        .locator('#transparent-ad-overlay')
        .evaluate((el) => getComputedStyle(el).pointerEvents);
      expect(overlayPE).toBe('none');
      await moviePage.locator('#movie-video').click({ position: { x: 100, y: 100 } });
      const playClicks = await moviePage.evaluate(
        () => (window as unknown as { __playClicks: number }).__playClicks
      );
      expect(playClicks).toBeGreaterThanOrEqual(1);
      expect(context.pages().filter((p) => p.url().includes('/overlay-ad'))).toHaveLength(0);

      // Scenario 5: Dynamically generated anchor .click() -> prevented
      await moviePage.click('#btn-dynamic-anchor');
      await moviePage.waitForTimeout(150);
      expect(context.pages().filter((p) => p.url().includes('/dynamic-anchor-ad'))).toHaveLength(0);

      // Scenario 6: about:blank + delayed redirect -> prevented
      await moviePage.click('#btn-about-blank');
      await moviePage.waitForTimeout(200);
      expect(context.pages().filter((p) => p.url().includes('/delayed-blank-redirect'))).toHaveLength(0);

      // Scenario 7: Delayed timer popup after click -> prevented
      await moviePage.click('#btn-timer-popup');
      await moviePage.waitForTimeout(200);
      expect(context.pages().filter((p) => p.url().includes('/timer-ad'))).toHaveLength(0);

      // Scenario 8: Cached window.open reference -> prevented
      await moviePage.click('#btn-cached-open');
      await moviePage.waitForTimeout(150);
      expect(context.pages().filter((p) => p.url().includes('/cached-ref-ad'))).toHaveLength(0);

      // Scenario 9: Unwanted tab bypassing MAIN guard (simulated via chrome.tabs.create with openerTabId & active:true)
      // Must be closed by SW fallback AND focus restored to movie tab without reloading movie tab!
      await moviePage.evaluate(() => {
        (window as unknown as { __didNotReload: boolean }).__didNotReload = true;
      });
      const escapedStart = Date.now();
      await sw.evaluate(async (adUrl) => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        const movieTab = tabs[0];
        if (!movieTab?.id) throw new Error('Movie tab missing');
        await chrome.tabs.create({
          openerTabId: movieTab.id,
          url: adUrl,
          active: true,
        });
      }, `http://127.0.0.1:${servers.adPort}/escaped-tab-ad`);

      await moviePage.waitForTimeout(350);
      expect(context.pages().filter((p) => p.url().includes('/escaped-tab-ad'))).toHaveLength(0);
      const swDiag = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ active: true });
        return { activeUrl: tabs[0]?.url ?? '' };
      });
      expect(swDiag.activeUrl).toContain(`localhost:${servers.moviePort}/watch`);
      const stillAlive = await moviePage.evaluate(
        () => (window as unknown as { __didNotReload?: boolean }).__didNotReload
      );
      expect(stillAlive).toBe(true);
      const escapedDuration = Date.now() - escapedStart;
      expect(escapedDuration).toBeLessThan(2000);

      // Scenario 10: Advertising popup opens in a separate browser window -> closed & original window/tab active
      await sw.evaluate(async (adUrl) => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        const movieTab = tabs[0];
        if (!movieTab?.id) throw new Error('Movie tab missing');
        const created = await chrome.tabs.create({
          openerTabId: movieTab.id,
          url: adUrl,
          active: true,
        });
        if (created.id) {
          await chrome.windows.create({ tabId: created.id, type: 'popup', focused: true }).catch(() => {});
        }
      }, `http://127.0.0.1:${servers.adPort}/separate-window-ad`);

      await moviePage.waitForTimeout(700);
      expect(context.pages().filter((p) => p.url().includes('/separate-window-ad'))).toHaveLength(0);
      const afterWinPopup = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ active: true });
        return tabs.map((t) => t.url ?? '');
      });
      expect(afterWinPopup.some((u) => u.includes(`localhost:${servers.moviePort}/watch`))).toBe(true);

      // Scenario 11: User intentionally clicks a legitimate visible <a target="_blank"> link -> allowed
      const [legitPopup] = await Promise.all([
        context.waitForEvent('page', { timeout: 5000 }),
        moviePage.click('#legit-external-link'),
      ]);
      await legitPopup.waitForLoadState('domcontentloaded');
      expect(legitPopup.url()).toContain('/legit-info');
      await moviePage.waitForTimeout(200);
      expect(legitPopup.isClosed()).toBe(false);
      await legitPopup.close();

      // Scenario 12: User manually creates a new browser tab (no openerTabId) -> NOT closed
      const manualTab = await context.newPage();
      await manualTab.goto(`http://127.0.0.1:${servers.adPort}/manual-tab`);
      await manualTab.waitForTimeout(200);
      expect(manualTab.isClosed()).toBe(false);
      await manualTab.close();

      // Scenario 13: User intentionally switches to another existing tab -> CinemaFlow does NOT steal focus back
      const otherTab = await context.newPage();
      await otherTab.goto(`http://localhost:${servers.moviePort}/other-tab`);
      await otherTab.bringToFront();
      await otherTab.waitForTimeout(200);
      const activeAfterSwitch = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ active: true });
        return tabs[0]?.url ?? '';
      });
      expect(activeAfterSwitch).toContain('/other-tab');
      await otherTab.close();
      await moviePage.bringToFront();

      // Scenario 16: Website dynamically replaces its video player -> new video stays functional
      await moviePage.click('#btn-replace-video');
      await moviePage.waitForTimeout(150);
      await expect(moviePage.locator('#movie-video-2')).toBeVisible();

      // Scenario 15: Verify service worker listener correlation works cleanly across simulated restart/re-evaluation
      await sw.evaluate(async (adUrl) => {
        const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
        const movieTab = tabs[0];
        if (!movieTab?.id) return;
        await chrome.tabs.create({
          openerTabId: movieTab.id,
          url: adUrl,
          active: true,
        });
      }, `http://127.0.0.1:${servers.adPort}/post-check-ad`);
      await moviePage.waitForTimeout(300);
      expect(context.pages().filter((p) => p.url().includes('/post-check-ad'))).toHaveLength(0);

      // Scenario 14: User disables Strict Protection -> non-ad cross-origin window.open is allowed
      await sw.evaluate(async () => {
        await chrome.storage.local.set({
          cinemaflow_settings: {
            ...(await chrome.storage.local.get('cinemaflow_settings')).cinemaflow_settings,
            adblock: {
              ...(await chrome.storage.local.get('cinemaflow_settings')).cinemaflow_settings.adblock,
              strictPopupDomains: [],
            },
          },
        });
      });
      await moviePage.waitForTimeout(250);
      const [allowedAfterDisable] = await Promise.all([
        context.waitForEvent('page', { timeout: 5000 }),
        moviePage.click('#btn-window-open'),
      ]);
      await allowedAfterDisable.waitForLoadState('domcontentloaded');
      expect(allowedAfterDisable.url()).toContain('/click-ad');
      await allowedAfterDisable.close();
    } finally {
      await context.close();
      servers.movieServer.close();
      servers.iframeServer.close();
      servers.adServer.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});

