import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NativeHostRequestSchema,
  decodeNativeMessages,
  encodeNativeMessage,
  probeBackendHealth,
  type NativeHostResponse,
} from '../../apps/server/src/native-launcher.js';

function invokeNativeHostStdio(
  nativeHostJsPath: string,
  payload: unknown
): Promise<NativeHostResponse> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [nativeHostJsPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutCarry: Buffer = Buffer.alloc(0);
    let stderr = '';
    const responses: NativeHostResponse[] = [];

    child.stdout.on('data', (chunk: Buffer) => {
      const { messages, remainder } = decodeNativeMessages(chunk, stdoutCarry);
      stdoutCarry = remainder;
      for (const m of messages) {
        responses.push(m as NativeHostResponse);
      }
    });

    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (responses.length > 0) {
        resolve(responses[0]!);
      } else {
        reject(new Error(`Native host exited (${code}) with no response. stderr=${stderr}`));
      }
    });

    child.stdin.write(encodeNativeMessage(payload));
    child.stdin.end();
  });
}

describe('CinemaFlow Native Messaging Protocol & Process Launcher', () => {
  it('encodes and decodes Chrome 4-byte length-prefixed JSON messages across split chunks', () => {
    const m1 = encodeNativeMessage({ action: 'status', serverPort: 47831 });
    const m2 = encodeNativeMessage({ action: 'start_server', serverPort: 47831 });
    const combined = Buffer.concat([m1, m2]);

    const part1 = decodeNativeMessages(combined.subarray(0, 7));
    expect(part1.messages).toEqual([]);
    const part2 = decodeNativeMessages(combined.subarray(7), part1.remainder);
    expect(part2.messages).toEqual([
      { action: 'status', serverPort: 47831 },
      { action: 'start_server', serverPort: 47831 },
    ]);
    expect(part2.remainder.byteLength).toBe(0);

    const badFrame = Buffer.alloc(4);
    badFrame.writeUInt32LE(2 * 1024 * 1024, 0);
    expect(() => decodeNativeMessages(badFrame)).toThrow(/Invalid native message frame length/);
  });

  it('validates allowed commands strictly via zod schema', () => {
    expect(NativeHostRequestSchema.safeParse({ action: 'start_server', serverPort: 47831 }).success).toBe(true);
    expect(NativeHostRequestSchema.safeParse({ action: 'exec_shell' }).success).toBe(false);
    expect(NativeHostRequestSchema.safeParse({ action: 'start_server', serverPort: 80 }).success).toBe(false);
  });

  it('starts, idempotently reuses, reports status, and cleanly stops the detached backend via stdio framing', async () => {
    const nativeHostJs = path.resolve(process.cwd(), 'apps/server/dist/native-host.js');
    const port = 47892;

    try {
      const start1 = await invokeNativeHostStdio(nativeHostJs, {
        action: 'start_server',
        serverPort: port,
      });
      expect(start1.ok).toBe(true);
      expect(start1.online).toBe(true);
      expect(start1.alreadyRunning).toBe(false);
      expect(typeof start1.pid).toBe('number');

      const health = await probeBackendHealth(port, 1000);
      expect(health.online).toBe(true);

      // Idempotent duplicate start must not spawn a second server
      const start2 = await invokeNativeHostStdio(nativeHostJs, {
        action: 'start_server',
        serverPort: port,
      });
      expect(start2.ok).toBe(true);
      expect(start2.alreadyRunning).toBe(true);
      expect(start2.pid).toBe(start1.pid);

      const status = await invokeNativeHostStdio(nativeHostJs, {
        action: 'status',
        serverPort: port,
      });
      expect(status.ok).toBe(true);
      expect(status.online).toBe(true);
    } finally {
      const stopped = await invokeNativeHostStdio(nativeHostJs, {
        action: 'stop_server',
        serverPort: port,
      });
      expect(stopped.ok).toBe(true);
      expect(stopped.online).toBe(false);
    }
  }, 20000);
});
