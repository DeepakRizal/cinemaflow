import { describe, expect, it, vi } from 'vitest';
import {
  SinglePathAudioGraphController,
  type AudioContextLike,
  type GainNodeLike,
  type MediaStreamAudioSourceLike,
  type WorkletNodeLike,
} from '../../apps/extension/src/offscreen/audio-graph.js';

function createFakeAudioEnv(options: { failAddModule?: boolean; failOnceOnFirstInit?: boolean } = {}) {
  let ctxCreated = 0;
  let tracksStopped = 0;
  const closedContexts: number[] = [];
  const connectedDestinations: Array<{ via: string; gainValue: number }> = [];
  let addModuleAttempt = 0;

  const env = {
    getTabMediaStream: vi.fn(async (_streamId: string) => {
      const track = {
        stop: () => {
          tracksStopped += 1;
        },
        onended: null as (() => void) | null,
      };
      return {
        getTracks: () => [track],
      } as unknown as MediaStream;
    }),
    createAudioContext: vi.fn((): AudioContextLike => {
      const idx = ++ctxCreated;
      const gainNodes: Array<{ gain: { value: number }; label: string }> = [];
      let state: AudioContextState = 'suspended';

      const ctx: AudioContextLike = {
        get state() {
          return state;
        },
        sampleRate: 48000,
        destination: { __isDestination: true, ctxIdx: idx },
        audioWorklet: {
          addModule: vi.fn(async () => {
            addModuleAttempt += 1;
            if (options.failAddModule || (options.failOnceOnFirstInit && addModuleAttempt === 1)) {
              throw new Error('Worklet load failed');
            }
          }),
        },
        resume: vi.fn(async () => {
          state = 'running';
        }),
        close: vi.fn(async () => {
          state = 'closed';
          closedContexts.push(idx);
        }),
        createMediaStreamSource: vi.fn((): MediaStreamAudioSourceLike => ({
          channelCount: 2,
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createGain: vi.fn((): GainNodeLike => {
          const entry = {
            gain: { value: 1 },
            label: gainNodes.length === 0 ? 'playback' : 'silent_sink',
            connect: vi.fn((dest: unknown) => {
              if (dest === ctx.destination) {
                connectedDestinations.push({
                  via: entry.label,
                  gainValue: entry.gain.value,
                });
              }
            }),
            disconnect: vi.fn(),
          };
          gainNodes.push(entry);
          return entry as unknown as GainNodeLike;
        }),
      };
      return ctx;
    }),
    createWorkletNode: vi.fn((): WorkletNodeLike => ({
      port: { onmessage: null },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
  };

  return {
    env,
    getStats: () => ({
      ctxCreated,
      tracksStopped,
      closedContexts,
      connectedDestinations,
    }),
  };
}

describe('SinglePathAudioGraphController lifecycle & echo prevention', () => {
  it('enforces exactly one unity-gain local playback branch and one zero-gain worklet branch', async () => {
    const fake = createFakeAudioEnv();
    const controller = new SinglePathAudioGraphController(fake.env);

    await controller.initialize({
      sessionId: 's1',
      streamId: 'stream-1',
      workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
      onWorkletFrame: () => {},
      onStreamEnded: () => {},
    });

    const diag = controller.getDiagnostics();
    expect(diag.activeCaptureSessions).toBe(1);
    expect(diag.activeAudioContexts).toBe(1);
    expect(diag.audibleOutputPaths).toBe(1);
    expect(diag.duplicateStreamsDetected).toBe(0);
    expect(diag.capturedSampleRate).toBe(48000);
    expect(diag.capturedChannelCount).toBe(2);

    const destConnections = fake.getStats().connectedDestinations;
    const audible = destConnections.filter((c) => c.gainValue > 0);
    const silent = destConnections.filter((c) => c.gainValue === 0);
    expect(audible).toHaveLength(1);
    expect(silent).toHaveLength(1);

    await controller.dispose();
    const afterDispose = controller.getDiagnostics();
    expect(afterDispose.activeCaptureSessions).toBe(0);
    expect(afterDispose.activeAudioContexts).toBe(0);
    expect(afterDispose.audibleOutputPaths).toBe(0);
    expect(fake.getStats().tracksStopped).toBe(1);
    expect(fake.getStats().closedContexts).toEqual([1]);
  });

  it('serializes racing concurrent initialize/dispose calls and leaves zero leaked contexts across 10 cycles', async () => {
    const fake = createFakeAudioEnv();
    const controller = new SinglePathAudioGraphController(fake.env);

    // Fire 3 overlapping initializations concurrently
    await Promise.all([
      controller.initialize({
        sessionId: 'race-1',
        streamId: 'st-1',
        workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
        onWorkletFrame: () => {},
        onStreamEnded: () => {},
      }),
      controller.initialize({
        sessionId: 'race-2',
        streamId: 'st-2',
        workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
        onWorkletFrame: () => {},
        onStreamEnded: () => {},
      }),
      controller.initialize({
        sessionId: 'race-3',
        streamId: 'st-3',
        workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
        onWorkletFrame: () => {},
        onStreamEnded: () => {},
      }),
    ]);

    expect(controller.getActiveSessionId()).toBe('race-3');
    expect(controller.getDiagnostics().activeAudioContexts).toBe(1);
    expect(controller.getDiagnostics().audibleOutputPaths).toBe(1);
    expect(fake.getStats().closedContexts).toEqual([1, 2]);
    expect(fake.getStats().tracksStopped).toBe(2);

    // Repeated start/stop cycles must always clean up symmetrically
    for (let i = 0; i < 7; i++) {
      await controller.dispose();
      await controller.initialize({
        sessionId: `cycle-${i}`,
        streamId: `st-c-${i}`,
        workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
        onWorkletFrame: () => {},
        onStreamEnded: () => {},
      });
    }
    await controller.dispose();

    const finalDiag = controller.getDiagnostics();
    expect(finalDiag.activeCaptureSessions).toBe(0);
    expect(finalDiag.activeAudioContexts).toBe(0);
    expect(finalDiag.audibleOutputPaths).toBe(0);
    expect(finalDiag.audioGraphInitCount).toBe(10);
    expect(finalDiag.audioCleanupCount).toBe(10);
    expect(fake.getStats().tracksStopped).toBe(10);
  });

  it('closes AudioContext and stops tracks cleanly if AudioWorklet setup throws mid-init', async () => {
    const fake = createFakeAudioEnv({ failOnceOnFirstInit: true });
    const controller = new SinglePathAudioGraphController(fake.env);

    await expect(
      controller.initialize({
        sessionId: 'fail-init',
        streamId: 'st-fail',
        workletModuleUrl: 'chrome-extension://ext/pcm-worklet.js',
        onWorkletFrame: () => {},
        onStreamEnded: () => {},
      })
    ).rejects.toThrow('Worklet load failed');

    expect(controller.getDiagnostics().activeAudioContexts).toBe(0);
    expect(controller.getDiagnostics().activeCaptureSessions).toBe(0);
    expect(fake.getStats().tracksStopped).toBe(1);
    expect(fake.getStats().closedContexts).toEqual([1]);
  });
});

