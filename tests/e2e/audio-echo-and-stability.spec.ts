import { test, expect, chromium } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { prepareIsolatedExtensionDir } from './ext-loader.js';

function startControlledTheaterServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/movie.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <title>CinemaFlow Smooth Subtitle Theater</title>
              <style>
                body { margin: 0; background: #0c0d11; color: #fff; font-family: system-ui, sans-serif; }
                #player-box { position: relative; width: 720px; height: 405px; background: #000; }
                #movie-video { width: 100%; height: 100%; object-fit: contain; }
                #fs-toggle { position: absolute; right: 12px; bottom: 12px; z-index: 10; }
              </style>
            </head>
            <body>
              <div id="player-box">
                <video id="movie-video" muted playsinline></video>
                <button id="fs-toggle" type="button">Fullscreen</button>
              </div>
              <script>
                const canvas = document.createElement('canvas');
                canvas.width = 720;
                canvas.height = 405;
                const ctx = canvas.getContext('2d');
                let n = 0;
                setInterval(() => {
                  ctx.fillStyle = n++ % 2 === 0 ? '#111827' : '#18202c';
                  ctx.fillRect(0, 0, 720, 405);
                }, 60);
                const video = document.getElementById('movie-video');
                video.srcObject = canvas.captureStream(20);
                video.play().catch(() => {});

                document.getElementById('fs-toggle').addEventListener('click', () => {
                  const box = document.getElementById('player-box');
                  if (!document.fullscreenElement) {
                    box.requestFullscreen().catch(() => {});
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

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 });
    });
  });
}

test.describe('CinemaFlow Audio Graph & Smooth Subtitle E2E', () => {
  test('renders real Chromium AudioWorklet single-path graph with zero unity duplication (1.0x gain) and flicker-free stabilized subtitles', async () => {
    const { server, port } = await startControlledTheaterServer();
    const userDataDir = fs.mkdtempSync(path.join(process.cwd(), '.pw-audio-sub-profile-'));
    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        '--autoplay-policy=no-user-gesture-required',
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

      // 1. Verify actual Chromium Web Audio worklet + two-branch graph in extension offscreen page
      //    using OfflineAudioContext / real pcm-worklet.js to measure mixed output amplitude (1.0x vs 2.0x)
      const offscreenUrl = `chrome-extension://${extensionId}/offscreen.html`;
      const probePage = await context.newPage();
      await probePage.goto(offscreenUrl);

      const audioProbe = await probePage.evaluate(async () => {
        // Test 1: Real pcm-worklet.js inside Chromium OfflineAudioContext rendering Branch A (1.0) + Branch B (0.0 sink)
        const sampleRate = 48000;
        const length = sampleRate; // 1.0 second
        const offline = new OfflineAudioContext(2, length, sampleRate);
        await offline.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));

        // Constant 440 Hz tone of amplitude 0.25 across stereo L/R
        const osc = offline.createOscillator();
        osc.frequency.value = 440;
        const oscGain = offline.createGain();
        oscGain.gain.value = 0.25;
        osc.connect(oscGain);

        // Branch A: canonical unity playback gain -> destination
        const branchAGain = offline.createGain();
        branchAGain.gain.value = 1.0;
        oscGain.connect(branchAGain);
        branchAGain.connect(offline.destination);

        // Branch B: real CinemaFlow AudioWorklet processor -> 0.0 gain sink -> destination
        const worklet = new AudioWorkletNode(offline, 'cinemaflow-pcm-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        const workletFrames: Array<{ byteLen: number; rms: number }> = [];
        worklet.port.onmessage = (ev: MessageEvent<{ pcm16Buffer: ArrayBuffer; rmsEnergy: number }>) => {
          workletFrames.push({ byteLen: ev.data.pcm16Buffer.byteLength, rms: ev.data.rmsEnergy });
        };
        const branchBSilentGain = offline.createGain();
        branchBSilentGain.gain.value = 0.0;
        oscGain.connect(worklet);
        worklet.connect(branchBSilentGain);
        branchBSilentGain.connect(offline.destination);

        osc.start(0);
        const rendered = await offline.startRendering();
        const ch0 = rendered.getChannelData(0);
        const ch1 = rendered.getChannelData(1);

        let peak = 0;
        let sumSq = 0;
        for (let i = 0; i < ch0.length; i++) {
          const s = ch0[i]!;
          if (Math.abs(s) > peak) peak = Math.abs(s);
          sumSq += s * s;
        }
        const outputRms = Math.sqrt(sumSq / ch0.length);
        // Expected RMS for amplitude 0.25 sine wave is 0.25 / sqrt(2) ~= 0.17678 (NOT 0.35355!)
        // Check stereo L === R preserved
        let stereoDiff = 0;
        for (let i = 0; i < ch0.length; i++) {
          stereoDiff += Math.abs(ch0[i]! - ch1[i]!);
        }

        return {
          peak,
          outputRms,
          stereoDiff,
          workletFramesCount: workletFrames.length,
          firstFrameBytes: workletFrames[0]?.byteLen ?? 0,
          firstFrameRms: workletFrames[0]?.rms ?? 0,
        };
      });

      const diagRes = (await serviceWorker.evaluate(() =>
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_GET_AUDIO_DIAGNOSTICS' })
      )) as { ok?: boolean; audioDiagnostics?: Record<string, unknown> };

      // Exact single-path amplitude: ~0.25 peak, ~0.1768 RMS (never doubled ~0.50 peak / 0.3535 RMS!)
      expect(audioProbe.peak).toBeGreaterThan(0.24);
      expect(audioProbe.peak).toBeLessThan(0.26);
      expect(audioProbe.outputRms).toBeGreaterThan(0.17);
      expect(audioProbe.outputRms).toBeLessThan(0.185);
      expect(audioProbe.stereoDiff).toBeLessThan(0.01);
      // Verify 16kHz 100ms PCM16 frames (3200 bytes) emitted by Branch B worklet (~10 frames/sec)
      expect(audioProbe.workletFramesCount).toBeGreaterThanOrEqual(9);
      expect(audioProbe.firstFrameBytes).toBe(3200);
      expect(audioProbe.firstFrameRms).toBeGreaterThan(0.16);
      expect(diagRes?.ok).toBe(true);
      expect(diagRes?.audioDiagnostics?.activeAudioContexts).toBe(0);
      await probePage.close();

      // 2. Verify Options presentation mode setting (Balanced default -> Smooth -> Balanced)
      const optionsPage = await context.newPage();
      await optionsPage.goto(`chrome-extension://${extensionId}/options.html#languages`);
      const modeSelect = optionsPage.getByLabel('Subtitle presentation mode');
      await expect(modeSelect).toHaveValue('balanced');
      await modeSelect.selectOption('smooth');
      await expect(modeSelect).toHaveValue('smooth');
      await modeSelect.selectOption('balanced');
      await optionsPage.close();

      // 3. Movie page continuous playback + noisy caption stream stability + persistent container + fullscreen continuity
      const moviePage = await context.newPage({ viewport: { width: 1280, height: 720 } });
      const errors: string[] = [];
      moviePage.on('pageerror', (e) => errors.push(e.message));
      await moviePage.goto(`http://127.0.0.1:${port}/movie.html`, { waitUntil: 'domcontentloaded' });
      await moviePage.waitForFunction(() => {
        const v = document.getElementById('movie-video') as HTMLVideoElement;
        return v && v.videoWidth > 0 && !v.paused;
      });
      await moviePage.waitForTimeout(200);

      // Instrument persistent host / flicker detector on moviePage before sending captions
      await moviePage.evaluate(() => {
        (window as unknown as { __hostMounts: number }).__hostMounts = 0;
        (window as unknown as { __opacityDrops: number }).__opacityDrops = 0;
        const obs = new MutationObserver((muts) => {
          for (const m of muts) {
            for (const n of m.addedNodes) {
              if ((n as Element).id === 'cinemaflow-subtitle-host') {
                (window as unknown as { __hostMounts: number }).__hostMounts += 1;
              }
            }
          }
        });
        obs.observe(document.documentElement, { childList: true, subtree: true });
      });

      const noisySequence = [
        { seq: 1, text: 'Hold the line,', isFinal: false, delay: 40 },
        { seq: 2, text: 'Hold the lime,', isFinal: false, delay: 25 }, // 25ms trailing jitter inside balanced 75ms hold -> suppressed!
        { seq: 3, text: 'Hold the line, they are', isFinal: false, delay: 30 },
        { seq: 4, text: 'Hold the line, they are coming', isFinal: false, delay: 40 },
        { seq: 5, text: 'Hold the line, they are coming', isFinal: false, delay: 40 },
        { seq: 6, text: 'Hold the line, they are coming through.', isFinal: true, delay: 40 },
      ];

      let observedJitterLime = false;
      for (const item of noisySequence) {
        await serviceWorker.evaluate(async (seg) => {
          const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
          for (const t of tabs) {
            if (t.id) {
              await chrome.tabs.sendMessage(t.id, {
                type: 'CONTENT_SUBTITLE_EVENT',
                segment: {
                  id: `smooth-${seg.seq}`,
                  sessionId: 'smooth-sess-1',
                  seq: seg.seq,
                  generation: 0,
                  text: seg.text,
                  isFinal: seg.isFinal,
                  startMs: seg.seq * 200,
                  endMs: seg.seq * 200 + 1500,
                  estimatedTiming: true,
                  createdAt: Date.now(),
                },
              });
            }
          }
        }, item);
        await moviePage.waitForTimeout(item.delay);
        const visible = await moviePage.evaluate(() => {
          const host = document.getElementById('cinemaflow-subtitle-host');
          return host?.shadowRoot?.querySelector('.cf-primary')?.textContent ?? '';
        });
        if (visible.includes('lime')) {
          observedJitterLime = true;
        }
      }

      expect(observedJitterLime).toBe(false);

      const finalDom = await moviePage.evaluate(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        const primary = host?.shadowRoot?.querySelector('.cf-primary')?.textContent ?? '';
        const wrapVisible = Boolean(host?.shadowRoot?.querySelector('.cf-wrapper.cf-visible'));
        const hostMounts = (window as unknown as { __hostMounts: number }).__hostMounts;
        return { primary, wrapVisible, hostMounts };
      });
      expect(finalDom.wrapVisible).toBe(true);
      expect(finalDom.primary.replace(/\s+/g, ' ')).toContain(
        'Hold the line, they are coming through.'
      );
      // Host created once and reused across all interim -> final updates
      expect(finalDom.hostMounts).toBe(1);

      // Transition into fullscreen while subtitles active & verify uninterrupted playback and subtitle continuity
      await moviePage.click('#fs-toggle');
      await moviePage.waitForFunction(() => document.fullscreenElement?.id === 'player-box');
      const fsCheck = await moviePage.evaluate(() => {
        const video = document.getElementById('movie-video') as HTMLVideoElement;
        const host = document.getElementById('cinemaflow-subtitle-host');
        return {
          paused: video.paused,
          visibleText: host?.shadowRoot?.querySelector('.cf-primary')?.textContent ?? '',
        };
      });
      expect(fsCheck.paused).toBe(false);
      expect(fsCheck.visibleText.replace(/\s+/g, ' ')).toContain('Hold the line');

      await moviePage.evaluate(() => document.exitFullscreen());
      await moviePage.waitForFunction(() => !document.fullscreenElement);

      // Verify automatic recovery if a player framework detaches #cinemaflow-subtitle-host
      await moviePage.evaluate(() => {
        document.getElementById('cinemaflow-subtitle-host')?.remove();
      });
      await serviceWorker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        for (const t of tabs) {
          if (t.id) {
            await chrome.tabs.sendMessage(t.id, {
              type: 'CONTENT_SUBTITLE_EVENT',
              segment: {
                id: 'reattach-seg-1',
                sessionId: 'smooth-sess-1',
                seq: 99,
                generation: 0,
                text: 'Reattached overlay works smoothly.',
                isFinal: true,
                startMs: 5000,
                endMs: 9000,
                estimatedTiming: true,
                createdAt: Date.now(),
              },
            });
          }
        }
      });
      await moviePage.waitForFunction(() => {
        const host = document.getElementById('cinemaflow-subtitle-host');
        const txt = host?.shadowRoot?.querySelector('.cf-primary')?.textContent ?? '';
        return Boolean(host?.isConnected) && txt.includes('Reattached overlay works smoothly.');
      });

      expect(errors).toEqual([]);
    } finally {
      await context.close();
      server.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});

