import type { AudioPipelineDiagnostics } from '@cinemaflow/shared';

export interface WorkletFramePayload {
  pcm16Buffer: ArrayBuffer;
  rmsEnergy: number;
}

export interface AudioNodeLike {
  connect(destination: unknown): void;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  gain: { value: number };
}

export interface WorkletNodeLike extends AudioNodeLike {
  port: {
    onmessage: ((event: MessageEvent<WorkletFramePayload>) => void) | null;
  };
}

export interface MediaStreamAudioSourceLike extends AudioNodeLike {
  channelCount?: number;
}

export interface AudioContextLike {
  state: AudioContextState;
  sampleRate: number;
  destination: unknown;
  audioWorklet: {
    addModule(moduleURL: string): Promise<void>;
  };
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: MediaStream): MediaStreamAudioSourceLike;
  createGain(): GainNodeLike;
}

export interface AudioGraphEnvironment {
  getTabMediaStream(streamId: string): Promise<MediaStream>;
  createAudioContext(): AudioContextLike;
  createWorkletNode(ctx: AudioContextLike, name: string): WorkletNodeLike;
}

interface ActiveGraph {
  sessionId: string;
  stream: MediaStream;
  audioContext: AudioContextLike;
  sourceNode: MediaStreamAudioSourceLike;
  playbackGainNode: GainNodeLike;
  workletNode: WorkletNodeLike;
  silentSinkGainNode: GainNodeLike;
}

function createDefaultEnvironment(): AudioGraphEnvironment {
  return {
    getTabMediaStream: (streamId: string) =>
      navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        } as MediaTrackConstraints,
        video: false,
      }),
    createAudioContext: () =>
      new AudioContext({ latencyHint: 'interactive' }) as unknown as AudioContextLike,
    createWorkletNode: (ctx: AudioContextLike, name: string) =>
      new AudioWorkletNode(ctx as unknown as BaseAudioContext, name, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      }) as unknown as WorkletNodeLike,
  };
}

/**
 * Manages a strictly singleton, idempotent two-branch Web Audio graph for captured tab audio:
 * - Branch A (Local Playback): sourceNode -> playbackGainNode (1.0, native stereo) -> destination.
 * - Branch B (Silent Transcription): sourceNode -> AudioWorkletNode (zeroed outputs) -> silentSinkGainNode (0.0) -> destination.
 *
 * Guarantees serialized start/stop transitions, zero leaked AudioContexts, zero duplicate audible
 * output connections, and isolation from Gemini WebSocket reconnects.
 */
export class SinglePathAudioGraphController {
  private readonly env: AudioGraphEnvironment;
  private transitionQueue: Promise<void> = Promise.resolve();
  private activeGraph: ActiveGraph | null = null;
  private readonly trackedContexts = new Set<AudioContextLike>();
  private readonly trackedStreams = new Set<MediaStream>();

  private audioGraphInitCount = 0;
  private audioCleanupCount = 0;
  private duplicateStreamsDetected = 0;
  private audioWorkletFramesEmitted = 0;

  constructor(env?: AudioGraphEnvironment) {
    this.env = env ?? createDefaultEnvironment();
  }

  public getDiagnostics(): AudioPipelineDiagnostics {
    const hasGraph = this.activeGraph !== null;
    return {
      activeCaptureSessions: hasGraph ? 1 : 0,
      activeAudioContexts: this.trackedContexts.size,
      audibleOutputPaths:
        hasGraph && this.activeGraph!.playbackGainNode.gain.value > 0 ? 1 : 0,
      audioGraphInitCount: this.audioGraphInitCount,
      audioCleanupCount: this.audioCleanupCount,
      duplicateStreamsDetected: this.duplicateStreamsDetected,
      capturedSampleRate: this.activeGraph?.audioContext.sampleRate ?? null,
      capturedChannelCount: this.activeGraph?.sourceNode.channelCount ?? null,
      audioWorkletFramesEmitted: this.audioWorkletFramesEmitted,
    };
  }

  public getActiveSessionId(): string | null {
    return this.activeGraph?.sessionId ?? null;
  }

  public async initialize(params: {
    sessionId: string;
    streamId: string;
    workletModuleUrl: string;
    onWorkletFrame: (payload: WorkletFramePayload) => void;
    onStreamEnded: () => void;
  }): Promise<void> {
    return this.runSerialized(async () => {
      if (this.activeGraph || this.trackedContexts.size > 0 || this.trackedStreams.size > 0) {
        if (this.trackedContexts.size > 1 || this.trackedStreams.size > 1) {
          this.duplicateStreamsDetected += 1;
        }
        await this.cleanupLocked();
      }

      const stream = await this.env.getTabMediaStream(params.streamId);
      this.trackedStreams.add(stream);

      let audioContext: AudioContextLike | null = null;
      let sourceNode: MediaStreamAudioSourceLike | null = null;
      let playbackGainNode: GainNodeLike | null = null;
      let workletNode: WorkletNodeLike | null = null;
      let silentSinkGainNode: GainNodeLike | null = null;

      try {
        audioContext = this.env.createAudioContext();
        this.trackedContexts.add(audioContext);

        if (audioContext.state === 'suspended') {
          await audioContext.resume();
        }

        await audioContext.audioWorklet.addModule(params.workletModuleUrl);

        sourceNode = audioContext.createMediaStreamSource(stream);

        // Branch A: canonical single local movie playback path (native stereo, full quality)
        playbackGainNode = audioContext.createGain();
        playbackGainNode.gain.value = 1.0;
        sourceNode.connect(playbackGainNode);
        playbackGainNode.connect(audioContext.destination);

        // Branch B: silent transcription branch (AudioWorklet zeroes outputs + 0.0 gain sink)
        workletNode = this.env.createWorkletNode(audioContext, 'cinemaflow-pcm-processor');
        silentSinkGainNode = audioContext.createGain();
        silentSinkGainNode.gain.value = 0.0;
        sourceNode.connect(workletNode);
        workletNode.connect(silentSinkGainNode);
        silentSinkGainNode.connect(audioContext.destination);

        const graph: ActiveGraph = {
          sessionId: params.sessionId,
          stream,
          audioContext,
          sourceNode,
          playbackGainNode,
          workletNode,
          silentSinkGainNode,
        };
        this.activeGraph = graph;
        this.audioGraphInitCount += 1;

        workletNode.port.onmessage = (event: MessageEvent<WorkletFramePayload>) => {
          if (this.activeGraph !== graph) return;
          this.audioWorkletFramesEmitted += 1;
          params.onWorkletFrame(event.data);
        };

        for (const track of stream.getTracks()) {
          track.onended = () => {
            if (this.activeGraph === graph) {
              params.onStreamEnded();
            }
          };
        }
      } catch (err) {
        // Ensure zero leaked nodes, tracks, or AudioContexts if setup fails mid-way
        try {
          if (workletNode) {
            workletNode.port.onmessage = null;
          }
          workletNode?.disconnect();
          silentSinkGainNode?.disconnect();
          playbackGainNode?.disconnect();
          sourceNode?.disconnect();
        } catch {
          // ignore cleanup errors
        }
        this.stopAndUntrackStream(stream);
        if (audioContext) {
          await this.closeAndUntrackContext(audioContext);
        }
        throw err;
      }
    });
  }

  public async dispose(): Promise<void> {
    return this.runSerialized(() => this.cleanupLocked());
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.transitionQueue.then(task, task);
    this.transitionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async cleanupLocked(): Promise<void> {
    const graph = this.activeGraph;
    this.activeGraph = null;

    if (graph) {
      this.audioCleanupCount += 1;
      try {
        graph.workletNode.port.onmessage = null;
        graph.workletNode.disconnect();
      } catch {
        // ignore
      }
      try {
        graph.silentSinkGainNode.disconnect();
      } catch {
        // ignore
      }
      try {
        graph.playbackGainNode.disconnect();
      } catch {
        // ignore
      }
      try {
        graph.sourceNode.disconnect();
      } catch {
        // ignore
      }
    }

    for (const stream of Array.from(this.trackedStreams)) {
      this.stopAndUntrackStream(stream);
    }
    for (const ctx of Array.from(this.trackedContexts)) {
      await this.closeAndUntrackContext(ctx);
    }
  }

  private stopAndUntrackStream(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      try {
        track.onended = null;
        track.stop();
      } catch {
        // ignore
      }
    }
    this.trackedStreams.delete(stream);
  }

  private async closeAndUntrackContext(ctx: AudioContextLike): Promise<void> {
    try {
      if (ctx.state !== 'closed') {
        await ctx.close();
      }
    } catch {
      // ignore
    } finally {
      this.trackedContexts.delete(ctx);
    }
  }
}

