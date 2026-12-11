import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SERVER_PORT } from '@cinemaflow/shared';
import { REPO_ROOT, SERVER_ROOT, loadServerConfig } from './config.js';
import { PairingManager } from './auth/pairing.js';
import {
  NativeHostRequestSchema,
  decodeNativeMessages,
  encodeNativeMessage,
  isProcessAlive,
  probeBackendHealth,
  readTrackedPid,
  startDetachedBackend,
  stopManagedBackend,
  type NativeHostResponse,
} from './native-launcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY_PATH = path.resolve(__dirname, 'index.js');
const DATA_DIR = process.env.CINEMAFLOW_DATA_DIR?.trim() || path.join(SERVER_ROOT, 'data');

/**
 * Chrome passes the verified calling extension origin (`chrome-extension://<id>/`) as argv[2].
 * Registering it cleanly avoids stale 403 pairing rejections if the extension was reloaded
 * or registered across another browser profile, while rejecting arbitrary web origins.
 */
function registerVerifiedNativeCallerOrigin(): void {
  const rawArg = process.argv[2]?.trim() ?? '';
  const match = /^(chrome-extension:\/\/[a-p]{32})\/?$/.exec(rawArg);
  if (!match) return;
  try {
    const cfg = loadServerConfig({ dataDir: DATA_DIR });
    const pm = new PairingManager(DATA_DIR, cfg.tokenFilePath);
    pm.registerExtensionOrigin(match[1]!);
  } catch {
    // Non-fatal
  }
}

async function handleRequest(raw: unknown): Promise<NativeHostResponse> {
  const parsed = NativeHostRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      action: 'status',
      online: false,
      error: 'Invalid native host command.',
    };
  }

  const port = parsed.data.serverPort ?? DEFAULT_SERVER_PORT;

  switch (parsed.data.action) {
    case 'status': {
      const h = await probeBackendHealth(port, 600);
      const pid = readTrackedPid(DATA_DIR);
      return {
        ok: true,
        action: 'status',
        online: h.online,
        configured: h.configured,
        pid: pid && isProcessAlive(pid) ? pid : null,
      };
    }
    case 'start_server': {
      registerVerifiedNativeCallerOrigin();
      return startDetachedBackend({
        serverEntryPath: SERVER_ENTRY_PATH,
        repoRoot: REPO_ROOT,
        dataDir: DATA_DIR,
        port,
      });
    }
    case 'stop_server': {
      return stopManagedBackend({
        dataDir: DATA_DIR,
        port,
      });
    }
  }
}

let carry: Buffer = Buffer.alloc(0);
let chain: Promise<void> = Promise.resolve();

process.stdin.on('data', (chunk: Buffer) => {
  try {
    const decoded = decodeNativeMessages(chunk, carry);
    carry = decoded.remainder;
    for (const msg of decoded.messages) {
      chain = chain
        .then(async () => {
          const resp = await handleRequest(msg);
          process.stdout.write(encodeNativeMessage(resp));
        })
        .catch((err) => {
          const errResp: NativeHostResponse = {
            ok: false,
            action: 'status',
            online: false,
            error: err instanceof Error ? err.message : 'Native host failure',
          };
          process.stdout.write(encodeNativeMessage(errResp));
        });
    }
  } catch (err) {
    const errResp: NativeHostResponse = {
      ok: false,
      action: 'status',
      online: false,
      error: err instanceof Error ? err.message : 'Malformed native framing',
    };
    process.stdout.write(encodeNativeMessage(errResp));
    process.exitCode = 1;
  }
});

process.stdin.on('end', () => {
  void chain.finally(() => process.exit(0));
});
