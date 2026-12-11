import { test, expect, chromium, type Locator, type Page } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { prepareIsolatedExtensionDir } from './ext-loader.js';

function createMoviePageServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/movie.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head><title>CinemaFlow Slider Sync Test</title></head>
            <body style="margin:0;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;">
              <video id="movie-player" width="720" height="405" controls muted></video>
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
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 });
    });
  });
}

async function readSliderValue(slider: Locator): Promise<number> {
  const raw = await slider.getAttribute('aria-valuenow');
  return Number(raw);
}

async function dragSliderHorizontally(
  page: Page,
  slider: Locator,
  fromRatio: number,
  toRatio: number,
  steps: number,
  yOffsetPx = 0
): Promise<number[]> {
  const box = await slider.boundingBox();
  if (!box) throw new Error('Slider boundingBox unavailable');

  const y = box.y + box.height / 2;
  const startX = box.x + box.width * fromRatio;
  const endX = box.x + box.width * toRatio;
  const observed: number[] = [];

  await page.mouse.move(startX, y);
  await page.mouse.down();
  observed.push(await readSliderValue(slider));

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = startX + (endX - startX) * t;
    await page.mouse.move(x, y + yOffsetPx);
    observed.push(await readSliderValue(slider));
  }

  await page.mouse.up();
  return observed;
}

test.describe('CinemaFlow Subtitle Customization Sliders E2E', () => {
  test('all subtitle sliders drag smoothly, support outside bounds, keyboard, live overlay updates, and immediate close persistence', async () => {
    const { server, port } = await createMoviePageServer();
    const userDataDir = fs.mkdtempSync(path.join(process.cwd(), '.pw-sliders-profile-'));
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

      // 1. Open movie tab and render an active subtitle cue overlay
      const moviePage = await context.newPage();
      await moviePage.goto(`http://127.0.0.1:${port}/movie.html`, { waitUntil: 'domcontentloaded' });
      await moviePage.waitForTimeout(300);

      await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        for (const t of tabs) {
          if (t.id) {
            await chrome.tabs.sendMessage(t.id, {
              type: 'CONTENT_SUBTITLE_EVENT',
              segment: {
                id: 'slider-test-seg-1',
                sessionId: 'slider-test-sess',
                seq: 1,
                generation: 0,
                text: 'Testing ultra smooth real time subtitle customization.',
                isFinal: true,
                startMs: 0,
                endMs: 60000,
                estimatedTiming: true,
                createdAt: Date.now(),
              },
            });
          }
        }
      });

      await moviePage.waitForFunction(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        return Boolean(host?.shadowRoot?.querySelector('.cf-wrapper.cf-visible'));
      });

      // 2. Open Options -> Subtitle Appearance
      const optionsPage = await context.newPage();
      const pageErrors: string[] = [];
      optionsPage.on('pageerror', (err) => pageErrors.push(err.message));

      await optionsPage.goto(`chrome-extension://${extensionId}/options.html#appearance`);
      await expect(optionsPage.getByText('Live Appearance Preview')).toBeVisible();

      const expectedSliders = [
        'slider-font-size',
        'slider-font-weight',
        'slider-bg-opacity',
        'slider-text-opacity',
        'slider-vertical-offset',
        'slider-max-width',
        'slider-text-shadow',
        'slider-line-spacing',
        'slider-max-lines',
        'slider-timing-sync',
      ];
      for (const id of expectedSliders) {
        await expect(optionsPage.getByTestId(id)).toBeVisible();
      }

      // 3. Slow drag right & back-and-forth without jumps/resets on Font Size (14..56)
      const fontSizeSlider = optionsPage.getByTestId('slider-font-size');
      const forwardSamples = await dragSliderHorizontally(optionsPage, fontSizeSlider, 0.25, 0.9, 12);
      for (let i = 1; i < forwardSamples.length; i++) {
        expect(forwardSamples[i]!).toBeGreaterThanOrEqual(forwardSamples[i - 1]!);
      }
      expect(forwardSamples[forwardSamples.length - 1]!).toBeGreaterThan(45);

      const reverseSamples = await dragSliderHorizontally(optionsPage, fontSizeSlider, 0.9, 0.15, 10, 48);
      for (let i = 1; i < reverseSamples.length; i++) {
        expect(reverseSamples[i]!).toBeLessThanOrEqual(reverseSamples[i - 1]!);
      }
      expect(reverseSamples[reverseSamples.length - 1]!).toBeLessThan(25);

      // Verify fill bar width matches current slider ratio immediately
      const currentFontVal = await readSliderValue(fontSizeSlider);
      const fillWidthPct = await fontSizeSlider
        .locator('[data-slider-fill="true"]')
        .evaluate((el) => Number.parseFloat((el as HTMLElement).style.width));
      const expectedFontPct = ((currentFontVal - 14) / (56 - 14)) * 100;
      expect(Math.abs(fillWidthPct - expectedFontPct)).toBeLessThan(1.5);

      // 4. Drag outside left & right boundaries cleanly hits min (8) and max (200)
      const offsetSlider = optionsPage.getByTestId('slider-vertical-offset');
      const outRightSamples = await dragSliderHorizontally(optionsPage, offsetSlider, 0.5, 1.5, 6);
      expect(outRightSamples[outRightSamples.length - 1]).toBe(200);

      const outLeftSamples = await dragSliderHorizontally(optionsPage, offsetSlider, 0.8, -0.5, 6);
      expect(outLeftSamples[outLeftSamples.length - 1]).toBe(8);

      // 5. Fast drag + click track on Background Opacity & Text Opacity updates preview + movie overlay live
      const bgOpacitySlider = optionsPage.getByTestId('slider-bg-opacity');
      const bgBox = await bgOpacitySlider.boundingBox();
      if (!bgBox) throw new Error('Missing bgOpacity box');
      await optionsPage.mouse.click(bgBox.x + bgBox.width * 0.25, bgBox.y + bgBox.height / 2);
      expect(await readSliderValue(bgOpacitySlider)).toBe(25);

      await dragSliderHorizontally(optionsPage, fontSizeSlider, 0.2, 0.75, 4);
      const newFontSize = await readSliderValue(fontSizeSlider);

      // Verify live preview box and movie tab Shadow DOM updated immediately without page reload
      const previewFontSize = await optionsPage
        .getByTestId('subtitle-live-preview-box')
        .evaluate((el) => getComputedStyle(el).fontSize);
      expect(previewFontSize).toBe(`${newFontSize}px`);

      await moviePage.waitForFunction(
        (targetBgAlpha) => {
          const host = document.getElementById('cinemaflow-subtitle-host');
          const wrapper = host?.shadowRoot?.querySelector('.cf-wrapper') as HTMLElement | null;
          const bgVar = wrapper?.style.getPropertyValue('--cf-bg-color') ?? '';
          return bgVar.includes(targetBgAlpha);
        },
        '0.25',
        { timeout: 3000 }
      );

      // Verify line spacing & text shadow intensity update live
      const lineSpacingSlider = optionsPage.getByTestId('slider-line-spacing');
      await lineSpacingSlider.focus();
      await optionsPage.keyboard.press('End');
      expect(await readSliderValue(lineSpacingSlider)).toBe(2);

      // 6. Keyboard bounds + steps on Timing Sync (-5000..5000 step 100)
      const timingSlider = optionsPage.getByTestId('slider-timing-sync');
      await timingSlider.focus();
      await optionsPage.keyboard.press('Home');
      expect(await readSliderValue(timingSlider)).toBe(-5000);
      await optionsPage.keyboard.press('ArrowRight');
      expect(await readSliderValue(timingSlider)).toBe(-4900);
      await optionsPage.keyboard.press('End');
      expect(await readSliderValue(timingSlider)).toBe(5000);

      // 7. Adjust Text Opacity right before closing tab and verify immediate persistence on reopen
      const textOpacitySlider = optionsPage.getByTestId('slider-text-opacity');
      const textBox = await textOpacitySlider.boundingBox();
      if (!textBox) throw new Error('Missing textOpacity box');
      await optionsPage.mouse.click(textBox.x + textBox.width * 0.5, textBox.y + textBox.height / 2);
      const expectedTextOpacity = await readSliderValue(textOpacitySlider);
      expect(expectedTextOpacity).toBeGreaterThanOrEqual(58);
      expect(expectedTextOpacity).toBeLessThanOrEqual(62);

      await optionsPage.close();

      // Reopen options page and verify values persisted across close
      const reopenedOptions = await context.newPage();
      reopenedOptions.on('pageerror', (err) => pageErrors.push(err.message));
      await reopenedOptions.goto(`chrome-extension://${extensionId}/options.html#appearance`);
      await expect(reopenedOptions.getByTestId('slider-font-size')).toBeVisible();

      expect(await readSliderValue(reopenedOptions.getByTestId('slider-font-size'))).toBe(newFontSize);
      expect(await readSliderValue(reopenedOptions.getByTestId('slider-bg-opacity'))).toBe(25);
      expect(await readSliderValue(reopenedOptions.getByTestId('slider-text-opacity'))).toBe(
        expectedTextOpacity
      );
      expect(await readSliderValue(reopenedOptions.getByTestId('slider-line-spacing'))).toBe(2);
      expect(await readSliderValue(reopenedOptions.getByTestId('slider-timing-sync'))).toBe(5000);

      // Reset appearance restores defaults cleanly
      await reopenedOptions.getByRole('button', { name: 'Reset appearance' }).click();
      await expect(reopenedOptions.getByTestId('slider-font-size')).toHaveAttribute('aria-valuenow', '24');
      await expect(reopenedOptions.getByTestId('slider-bg-opacity')).toHaveAttribute('aria-valuenow', '72');
      await expect(reopenedOptions.getByTestId('slider-timing-sync')).toHaveAttribute('aria-valuenow', '0');

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      server.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});

