import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_SERVER_HOST, DEFAULT_SERVER_PORT } from '@cinemaflow/shared';

export const NATIVE_HOST_NAME = 'com.cinemaflow.host';

export const NativeHostRequestSchema = z.object({
  action: z.enum(['status', 'start_server', 'stop_server']),
  serverPort: z.number().int().min(1024).max(65535).optional(),
});

export type NativeHostRequest = z.infer<typeof NativeHostRequestSchema>;

export interface NativeHostResponse {
  ok: boolean;
  action: NativeHostRequest['action'];
  online: boolean;
  pid?: number | null;
  alreadyRunning?: boolean;
  configured?: boolean;
  error?: string;
}

export function encodeNativeMessage(payload: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(jsonBuf.byteLength, 0);
  return Buffer.concat([header, jsonBuf]);
}

export function decodeNativeMessages(chunk: Buffer, carry: Buffer = Buffer.alloc(0)): {
  messages: unknown[];
  remainder: Buffer;
} {
  let buf = carry.byteLength > 0 ? Buffer.concat([carry, chunk]) : chunk;
  const messages: unknown[] = [];

  while (buf.byteLength >= 4) {
    const len = buf.readUInt32LE(0);
    if (len === 0 || len > 1024 * 1024) {
      throw new Error(`Invalid native message frame length: ${len}`);
    }
    if (buf.byteLength < 4 + len) {
      break;
    }
    const jsonText = buf.subarray(4, 4 + len).toString('utf8');
    messages.push(JSON.parse(jsonText));
    buf = buf.subarray(4 + len);
  }

  return { messages, remainder: buf };
}

export function getPidFilePath(dataDir: string): string {
  return path.join(dataDir, 'cinemaflow-server.pid');
}

export function readTrackedPid(dataDir: string): number | null {
  try {
    const raw = fs.readFileSync(getPidFilePath(dataDir), 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function probeBackendHealth(
  port = DEFAULT_SERVER_PORT,
  timeoutMs = 800
): Promise<{ online: boolean; configured: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${DEFAULT_SERVER_HOST}:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return { online: false, configured: false };
    const data = (await res.json()) as { online?: boolean; configured?: boolean };
    return {
      online: Boolean(data.online),
      configured: Boolean(data.configured),
    };
  } catch {
    return { online: false, configured: false };
  } finally {
    clearTimeout(timer);
  }
}

function readTailLog(logPath: string): string {
  try {
    const text = fs.readFileSync(logPath, 'utf8').trim();
    const lines = text.split(/\r?\n/);
    return lines.slice(-6).join(' | ').slice(0, 300);
  } catch {
    return '';
  }
}

export async function startDetachedBackend(params: {
  serverEntryPath: string;
  repoRoot: string;
  dataDir: string;
  port?: number;
  nodeExecutable?: string;
}): Promise<NativeHostResponse> {
  const port = params.port ?? DEFAULT_SERVER_PORT;
  const existingHealth = await probeBackendHealth(port, 700);
  const trackedPid = readTrackedPid(params.dataDir);

  if (existingHealth.online) {
    return {
      ok: true,
      action: 'start_server',
      online: true,
      configured: existingHealth.configured,
      alreadyRunning: true,
      pid: trackedPid && isProcessAlive(trackedPid) ? trackedPid : null,
    };
  }

  if (!fs.existsSync(params.serverEntryPath)) {
    return {
      ok: false,
      action: 'start_server',
      online: false,
      error: `Built backend entry not found at ${params.serverEntryPath}. Run npm run build first.`,
    };
  }

  fs.mkdirSync(params.dataDir, { recursive: true });
  const logPath = path.join(params.dataDir, 'server.log');
  try {
    const stat = fs.statSync(logPath);
    if (stat.size > 1024 * 1024) {
      fs.truncateSync(logPath, 0);
    }
  } catch {
    // No existing log yet
  }

  let childPid: number | undefined;
  let exitedEarly = false;

  // Strictly use stdio: 'ignore' so detached child NEVER inherits Chrome Native Messaging stdio pipes on Windows
  const child = spawn(params.nodeExecutable ?? process.execPath, [params.serverEntryPath], {
    cwd: params.repoRoot,
    env: {
      ...process.env,
      HOST: DEFAULT_SERVER_HOST,
      PORT: String(port),
      CINEMAFLOW_LOG_FILE: logPath,
    },
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  childPid = child.pid;
  child.on('exit', () => {
    exitedEarly = true;
  });
  child.unref();

  if (childPid) {
    fs.writeFileSync(getPidFilePath(params.dataDir), String(childPid), 'utf8');
  }

  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    const h = await probeBackendHealth(port, 500);
    if (h.online) {
      return {
        ok: true,
        action: 'start_server',
        online: true,
        configured: h.configured,
        alreadyRunning: false,
        pid: childPid ?? null,
      };
    }
    if (exitedEarly) {
      const logTail = readTailLog(logPath);
      return {
        ok: false,
        action: 'start_server',
        online: false,
        error: logTail
          ? `Server exited during startup: ${logTail}`
          : 'CinemaFlow server exited unexpectedly during startup.',
      };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  return {
    ok: false,
    action: 'start_server',
    online: false,
    error: 'Timed out waiting for CinemaFlow server health check on 127.0.0.1:' + port,
  };
}

export async function stopManagedBackend(params: {
  dataDir: string;
  port?: number;
}): Promise<NativeHostResponse> {
  const port = params.port ?? DEFAULT_SERVER_PORT;
  const pid = readTrackedPid(params.dataDir);
  const pidFile = getPidFilePath(params.dataDir);

  if (pid && isProcessAlive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // Process may already have exited
    }
  }

  try {
    fs.rmSync(pidFile, { force: true });
  } catch {
    // Ignore cleanup errors
  }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const h = await probeBackendHealth(port, 400);
    if (!h.online) {
      return {
        ok: true,
        action: 'stop_server',
        online: false,
        pid: null,
      };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  const stillUp = await probeBackendHealth(port, 400);
  return {
    ok: !stillUp.online,
    action: 'stop_server',
    online: stillUp.online,
    error: stillUp.online
      ? 'External server process not launched by Chrome is still running on port ' + port
      : undefined,
  };
}
