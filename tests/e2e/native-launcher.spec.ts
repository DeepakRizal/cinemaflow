import { test, expect, chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { prepareIsolatedExtensionDir } from './ext-loader.js';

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

function readExistingRegistryValue(regKey: string): string | null {
  try {
    const out = execFileSync('reg', ['query', regKey, '/ve'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /REG_SZ\s+(.+)$/m.exec(out);
    return m?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function setRegistryValue(regKey: string, val: string): void {
  execFileSync('reg', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', val, '/f'], {
    stdio: 'ignore',
  });
}

function deleteRegistryKey(regKey: string): void {
  try {
    execFileSync('reg', ['delete', regKey, '/f'], { stdio: 'ignore' });
  } catch {
    // ignore
  }
}

test.describe('CinemaFlow One-Click Local Subtitle Engine Launcher E2E', () => {
  test('surfaces setup guidance when unregistered, then starts/stops detached backend in 1 click via Chromium Native Messaging', async () => {
    const { keyBase64, extId } = makeDeterministicExtensionKey();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-native-launch-'));
    const isolatedExtDir = prepareIsolatedExtensionDir(userDataDir);
    const manifestPath = path.join(isolatedExtDir, 'manifest.json');
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifestJson.key = keyBase64;
    fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2));

    const regKeys = [
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.cinemaflow.host',
      'HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.cinemaflow.host',
    ];
    const priorRegValues = new Map<string, string | null>();
    for (const rk of regKeys) {
      priorRegValues.set(rk, readExistingRegistryValue(rk));
      deleteRegistryKey(rk);
    }

    const tempHostDir = path.join(userDataDir, 'native-host');
    fs.mkdirSync(tempHostDir, { recursive: true });
    const testServerPort = 47893;

    const movieServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><video id="v" muted></video></body></html>');
    });
    await new Promise<void>((r) => movieServer.listen(0, '127.0.0.1', () => r()));
    const moviePort = (movieServer.address() as { port: number }).port;

    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        `--allowlisted-extension-id=${extId}`,
        `--whitelisted-extension-id=${extId}`,
        `--disable-extensions-except=${isolatedExtDir}`,
        `--load-extension=${isolatedExtDir}`,
      ],
    });

    let sw: Awaited<ReturnType<typeof context.serviceWorkers>[number]> | undefined;

    try {
      [sw] = context.serviceWorkers();
      if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });

      await sw.evaluate(async (port) => {
        const stored = await chrome.storage.local.get('cinemaflow_settings');
        const cur = (stored.cinemaflow_settings as Record<string, unknown>) || {};
        const curSubs = (cur.subtitles as Record<string, unknown>) || {};
        await chrome.storage.local.set({
          cinemaflow_settings: {
            ...cur,
            serverPort: port,
            pairingToken: '',
            subtitles: { ...curSubs, googleAudioConsentAccepted: true },
          },
        });
      }, testServerPort);

      // 1. Before Native Messaging host registration: clicking Start Engine shows clear setup hint
      const popup1 = await context.newPage();
      await popup1.goto(`chrome-extension://${extId}/popup.html`);
      await expect(popup1.getByTestId('start-engine-btn')).toBeVisible();
      await popup1.getByTestId('start-engine-btn').click();
      await expect(popup1.getByTestId('native-host-setup-hint')).toBeVisible();
      await expect(popup1.getByTestId('native-host-setup-hint')).toContainText(extId);
      await popup1.close();

      // 2. Register Native Messaging host pointing to real built native-host.js with isolated test dataDir
      const testDataDir = path.join(tempHostDir, 'server-data');
      const nativeHostJs = path.resolve(process.cwd(), 'apps/server/dist/native-host.js');
      const cmdPath = path.join(tempHostDir, 'cinemaflow-native-host.cmd');
      fs.writeFileSync(
        cmdPath,
        `@echo off\r\nset "CINEMAFLOW_DATA_DIR=${testDataDir}"\r\n"${process.execPath}" "${nativeHostJs}" %*\r\n`,
        'ascii'
      );
      const hostManifestPath = path.join(tempHostDir, 'com.cinemaflow.host.json');
      fs.writeFileSync(
        hostManifestPath,
        JSON.stringify(
          {
            name: 'com.cinemaflow.host',
            description: 'CinemaFlow Local Subtitle Engine Test Host',
            path: cmdPath,
            type: 'stdio',
            allowed_origins: [`chrome-extension://${extId}/`],
          },
          null,
          2
        ),
        'utf8'
      );
      for (const rk of regKeys) {
        setRegistryValue(rk, hostManifestPath);
      }

      // 3. Click Start Engine inside real Chrome extension popup -> launches detached backend & auto-pairs
      const popup2 = await context.newPage();
      await popup2.goto(`chrome-extension://${extId}/popup.html`);
      await expect(popup2.getByTestId('start-engine-btn')).toBeVisible();
      await popup2.getByTestId('start-engine-btn').click();

      await expect(popup2.getByTestId('stop-engine-btn')).toBeVisible({ timeout: 15000 });
      await expect(popup2.locator('body')).toContainText('Subtitle engine: Running');

      // Closing popup keeps backend alive
      await popup2.close();
      const healthRes = await fetch(`http://127.0.0.1:${testServerPort}/api/health`);
      expect(healthRes.status).toBe(200);

      // Reopen popup -> Stop shuts backend cleanly
      const popup3 = await context.newPage();
      await popup3.goto(`chrome-extension://${extId}/popup.html`);
      await expect(popup3.getByTestId('stop-engine-btn')).toBeVisible();
      await popup3.getByTestId('stop-engine-btn').click();
      await expect(popup3.getByTestId('start-engine-btn')).toBeVisible({ timeout: 10000 });
      await expect(popup3.locator('body')).toContainText('Subtitle engine: Offline');
      await popup3.close();

      // 4. Auto-launch when clicking Generate Subtitles directly while engine is offline!
      const moviePage = await context.newPage();
      await moviePage.goto(`http://127.0.0.1:${moviePort}/`, { waitUntil: 'domcontentloaded' });
      await moviePage.waitForTimeout(200);
      const tabId = await sw.evaluate(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
        return tabs[0]?.id ?? null;
      });
      const triggerPage = await context.newPage();
      await triggerPage.goto(`chrome-extension://${extId}/popup.html`);
      const startRes = await triggerPage.evaluate(
        (id) => chrome.runtime.sendMessage({ type: 'START_SUBTITLES', tabId: id }),
        tabId!
      );
      expect(startRes).toMatchObject({ ok: true });
      await triggerPage.evaluate(() => chrome.runtime.sendMessage({ type: 'STOP_BACKEND_ENGINE' }));
      await triggerPage.close();
      await moviePage.close();
    } finally {
      if (sw) {
        await sw
          .evaluate(
            (port) =>
              chrome.runtime.sendNativeMessage('com.cinemaflow.host', {
                action: 'stop_server',
                serverPort: port,
              }),
            testServerPort
          )
          .catch(() => {});
      }
      await context.close().catch(() => {});
      movieServer.close();
      for (const rk of regKeys) {
        const prior = priorRegValues.get(rk);
        if (prior) {
          setRegistryValue(rk, prior);
        } else {
          deleteRegistryKey(rk);
        }
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Ignore transient Windows lock
      }
    }
  });
});
