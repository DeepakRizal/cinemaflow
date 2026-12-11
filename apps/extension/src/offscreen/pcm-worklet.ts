declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, processorCtor: typeof AudioWorkletProcessor): void;
declare const sampleRate: number;

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 1600; // 100ms at 16 kHz

/**
 * AudioWorkletProcessor that downmixes tab audio to mono, resamples from
 * the AudioContext sampleRate to 16 kHz using continuous linear interpolation,
 * and emits 100ms PCM16 little-endian buffers with RMS energy.
 */
class CinemaFlowPcmProcessor extends AudioWorkletProcessor {
  private readonly outBuffer = new Float32Array(FRAME_SAMPLES);
  private outIndex = 0;
  private phase = 0;
  private prevSample = 0;
  private hasPrev = false;

  public override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // Branch B invariant: explicitly keep audio worklet outputs silent (never play duplicated audio)
    for (const outputBus of outputs) {
      for (const channelData of outputBus) {
        channelData.fill(0);
      }
    }

    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }

    const blockLen = ch0.length;
    const step = sampleRate / TARGET_SAMPLE_RATE;

    // Downmix current quantum to mono
    const mono = new Float32Array(blockLen);
    if (numChannels === 1) {
      mono.set(ch0);
    } else {
      for (let i = 0; i < blockLen; i++) {
        let sum = 0;
        for (let ch = 0; ch < numChannels; ch++) {
          sum += input[ch]?.[i] ?? 0;
        }
        mono[i] = sum / numChannels;
      }
    }

    if (!this.hasPrev) {
      this.prevSample = mono[0] ?? 0;
      this.hasPrev = true;
    }

    // Continuous fractional resampling across audio quanta
    while (this.phase < blockLen) {
      const idx = Math.floor(this.phase);
      const frac = this.phase - idx;
      const s0 = idx === 0 ? this.prevSample : (mono[idx - 1] ?? 0);
      const s1 = mono[idx] ?? s0;
      const sample = s0 + (s1 - s0) * frac;

      this.outBuffer[this.outIndex++] = sample;
      if (this.outIndex >= FRAME_SAMPLES) {
        this.emitFrame();
        this.outIndex = 0;
      }
      this.phase += step;
    }

    this.phase -= blockLen;
    this.prevSample = mono[blockLen - 1] ?? this.prevSample;
    return true;
  }

  private emitFrame(): void {
    const pcm16 = new Int16Array(FRAME_SAMPLES);
    let sumSq = 0;

    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const clamped = Math.max(-1, Math.min(1, this.outBuffer[i] ?? 0));
      sumSq += clamped * clamped;
      pcm16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }

    const rmsEnergy = Math.sqrt(sumSq / FRAME_SAMPLES);
    this.port.postMessage(
      {
        pcm16Buffer: pcm16.buffer,
        rmsEnergy,
      },
      [pcm16.buffer]
    );
  }
}

registerProcessor('cinemaflow-pcm-processor', CinemaFlowPcmProcessor);
