import { test, expect, chromium } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXTENSION_DIST,
  inspectExtensionErrors,
  prepareIsolatedExtensionDir,
} from './ext-loader.js';

function createTestMediaServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/movie.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head><title>CinemaFlow Test Theater</title></head>
            <body style="background:#111;color:#fff;">
              <nav id="site-nav"><a href="/movie.html">Home</a></nav>
              <div class="adsbygoogle" id="ad-banner-1" style="width:300px;height:100px;background:red;">AD BANNER</div>
              <div class="html5-video-player">
                <video id="movie-player" width="640" height="360" controls muted>
                  <source src="/sample.webm" type="video/webm" />
                </video>
              </div>
              <script src="https://doubleclick.net/fake-ad.js"></script>
              <img src="https://google-analytics.com/collect?v=1" alt="" />
              <div id="ad-status"></div>
              <script>
                window.__xssTriggered = false;
              </script>
            </body>
          </html>
        `);
        return;
      }
      res.writeHead(204);
      res.end();
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, port });
    });
  });
}

test.describe('CinemaFlow Chrome Extension E2E', () => {
  test('loads MV3 extension, blocks ads/trackers, protects video player, renders popup/options, and isolates XSS', async () => {
    expect(fs.existsSync(path.join(EXTENSION_DIST, 'manifest.json'))).toBe(true);

    // Security check: ensure no API key secret or assignment exists in extension bundle
    const distFiles = fs.readdirSync(EXTENSION_DIST, { recursive: true }) as string[];
    for (const rel of distFiles) {
      const full = path.join(EXTENSION_DIST, rel);
      if (fs.statSync(full).isFile() && /\.(js|html|json|css)$/.test(rel)) {
        const content = fs.readFileSync(full, 'utf8');
        expect(content).not.toMatch(/GEMINI_API_KEY\s*[:=]\s*["']?[A-Za-z0-9_-]{10,}/);
        expect(content).not.toMatch(/AIzaSy[0-9A-Za-z_-]{20,}/);
      }
    }

    const { server, port } = await createTestMediaServer();
    const userDataDir = fs.mkdtempSync(path.join(process.cwd(), '.pw-ext-profile-'));
    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);

    // Ensure dist contains no Chromium _metadata directory that could trigger Load Unpacked warnings
    expect(fs.existsSync(path.join(EXTENSION_DIST, '_metadata'))).toBe(false);

    const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIST, 'manifest.json'), 'utf8')) as {
      icons?: Record<string, string>;
      background?: { service_worker?: string };
      action?: { default_popup?: string };
      options_page?: string;
      declarative_net_request?: { rule_resources?: Array<{ path: string }> };
      content_scripts?: Array<{ js?: string[] }>;
    };
    const requiredPaths = [
      ...Object.values(manifest.icons ?? {}),
      manifest.background?.service_worker,
      manifest.action?.default_popup,
      manifest.options_page,
      ...(manifest.declarative_net_request?.rule_resources ?? []).map((r) => r.path),
      ...(manifest.content_scripts ?? []).flatMap((c) => c.js ?? []),
      'offscreen.html',
      'pcm-worklet.js',
    ].filter((p): p is string => Boolean(p));
    for (const relPath of requiredPaths) {
      expect(fs.existsSync(path.join(EXTENSION_DIST, relPath))).toBe(true);
    }

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${isolatedExtDir}`,
        `--load-extension=${isolatedExtDir}`,
      ],
    });

    try {
      // Wait for MV3 service worker
      let [serviceWorker] = context.serviceWorkers();
      if (!serviceWorker) {
        serviceWorker = await context.waitForEvent('serviceworker', { timeout: 15000 });
      }
      const extUrl = new URL(serviceWorker.url());
      const extensionId = extUrl.hostname;
      expect(extensionId).toMatch(/^[a-p]{32}$/);

      const extErrors = await inspectExtensionErrors(context, extensionId);
      expect(extErrors.found).toBe(true);
      expect(extErrors.state).toBe('ENABLED');
      expect(extErrors.manifestErrors).toEqual([]);
      expect(extErrors.runtimeErrors).toEqual([]);

      // 1. Open test movie page and verify ad blocking + cosmetic filtering
      const page = await context.newPage();
      const blockedExternalRequests: string[] = [];
      page.on('requestfailed', (req) => {
        if (req.url().includes('doubleclick.net') || req.url().includes('google-analytics.com')) {
          blockedExternalRequests.push(req.url());
        }
      });

      await page.goto(`http://127.0.0.1:${port}/movie.html`, { waitUntil: 'networkidle' });

      // DNR blocks external ad & tracker requests
      expect(blockedExternalRequests.some((u) => u.includes('doubleclick.net'))).toBe(true);
      expect(blockedExternalRequests.some((u) => u.includes('google-analytics.com'))).toBe(true);

      // Cosmetic filter hides .adsbygoogle while keeping <video> and <nav> visible
      await page.waitForTimeout(400);
      const adDisplay = await page.locator('#ad-banner-1').evaluate((el) => getComputedStyle(el).display);
      const videoDisplay = await page.locator('#movie-player').evaluate((el) => getComputedStyle(el).display);
      const navDisplay = await page.locator('#site-nav').evaluate((el) => getComputedStyle(el).display);

      expect(adDisplay).toBe('none');
      expect(videoDisplay).not.toBe('none');
      expect(navDisplay).not.toBe('none');

      // 1b. Verify untrusted subtitle payload renders safely as text inside Shadow DOM without XSS
      await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
          if (tab.id && tab.url?.includes('/movie.html')) {
            await chrome.tabs.sendMessage(tab.id, {
              type: 'CONTENT_SUBTITLE_EVENT',
              segment: {
                id: 'xss-test-1',
                sessionId: 'e2e-sess',
                seq: 0,
                generation: 0,
                text: '<img src=x onerror="window.__xssTriggered=true">Hello movie!',
                isFinal: true,
                startMs: 0,
                endMs: 4000,
                estimatedTiming: true,
                createdAt: Date.now(),
              },
            });
          }
        }
      });

      await page.waitForTimeout(300);
      const overlayText = await page.evaluate(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        const shadowText = host?.shadowRoot?.querySelector('.cf-primary')?.textContent ?? '';
        return {
          shadowText,
          xssTriggered: (window as unknown as { __xssTriggered?: boolean }).__xssTriggered ?? false,
        };
      });
      expect(overlayText.xssTriggered).toBe(false);
      expect(overlayText.shadowText.replace(/\s+/g, ' ')).toContain('<img src=x onerror=');
      expect(overlayText.shadowText).toContain('Hello movie!');

      // 2. Verify popup renders cleanly with interactive controls
      const popupPage = await context.newPage();
      const popupErrors: string[] = [];
      popupPage.on('pageerror', (err) => popupErrors.push(err.message));

      await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
      await expect(popupPage.getByText('CinemaFlow')).toBeVisible();
      await expect(popupPage.getByText('Ad protection')).toBeVisible();
      await expect(popupPage.getByText('AI subtitles')).toBeVisible();
      await expect(popupPage.getByRole('button', { name: 'Generate Subtitles' })).toBeVisible();
      expect(popupErrors).toEqual([]);

      // 3. Verify options page renders cleanly with all sections
      const optionsPage = await context.newPage();
      const optionsErrors: string[] = [];
      optionsPage.on('pageerror', (err) => optionsErrors.push(err.message));

      await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
      await expect(optionsPage.getByText('Settings & Transcripts')).toBeVisible();
      await optionsPage.getByRole('button', { name: 'Subtitle appearance' }).click();
      await expect(optionsPage.getByText('Live Appearance Preview')).toBeVisible();
      await optionsPage.getByRole('button', { name: 'Usage & costs' }).click();
      await expect(optionsPage.getByText('Gemini Subtitle Cost Estimator')).toBeVisible();
      await optionsPage.getByRole('button', { name: 'Transcript history' }).click();
      await expect(optionsPage.getByRole('heading', { name: 'Transcript history' })).toBeVisible();
      expect(optionsErrors).toEqual([]);
    } finally {
      await context.close();
      server.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});

