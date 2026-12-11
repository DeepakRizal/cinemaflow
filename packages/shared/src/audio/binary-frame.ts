export const BINARY_FRAME_MAGIC_0 = 0x43; // 'C'
export const BINARY_FRAME_MAGIC_1 = 0x46; // 'F'
export const BINARY_FRAME_VERSION = 1;
export const BINARY_FRAME_HEADER_BYTES = 36;

export const BINARY_FLAG_IS_SILENT = 1 << 0;
export const BINARY_FLAG_SPEECH_ACTIVE = 1 << 1;
export const BINARY_FLAG_AUDIO_STREAM_END = 1 << 2;

export interface BinaryAudioFrameHeader {
  flags: number;
  isSilent: boolean;
  speechActive: boolean;
  audioStreamEnd: boolean;
  seq: number;
  captureTimestampMs: number;
  mediaTimeMs: number | null;
  playbackRate: number;
  rmsEnergy: number;
  generation: number;
  pcmByteLength: number;
}

export interface BinaryAudioFrame extends BinaryAudioFrameHeader {
  pcm16: Uint8Array;
}

/**
 * Encodes a 16kHz mono PCM16 audio frame with compact 36-byte metadata header
 * into a single ArrayBuffer for zero-base64 local WebSocket binary transport.
 *
 * Layout (little-endian):
 *  0..1: magic 'CF'
 *  2: version (1)
 *  3: flags (bit0=isSilent, bit1=speechActive, bit2=audioStreamEnd)
 *  4..7: seq (uint32)
 *  8..15: captureTimestampMs (float64)
 *  16..23: mediaTimeMs (float64, -1 when null)
 *  24..27: playbackRate (float32)
 *  28..31: rmsEnergy (float32)
 *  32..35: generation (uint32)
 *  36..: raw PCM16 little-endian bytes
 */
export function encodeBinaryAudioFrame(
  meta: {
    isSilent: boolean;
    speechActive: boolean;
    audioStreamEnd: boolean;
    seq: number;
    captureTimestampMs: number;
    mediaTimeMs: number | null;
    playbackRate: number;
    rmsEnergy: number;
    generation: number;
  },
  pcm16Buffer: ArrayBuffer
): ArrayBuffer {
  const pcmBytes = new Uint8Array(pcm16Buffer);
  const out = new ArrayBuffer(BINARY_FRAME_HEADER_BYTES + pcmBytes.byteLength);
  const view = new DataView(out);

  let flags = 0;
  if (meta.isSilent) flags |= BINARY_FLAG_IS_SILENT;
  if (meta.speechActive) flags |= BINARY_FLAG_SPEECH_ACTIVE;
  if (meta.audioStreamEnd) flags |= BINARY_FLAG_AUDIO_STREAM_END;

  view.setUint8(0, BINARY_FRAME_MAGIC_0);
  view.setUint8(1, BINARY_FRAME_MAGIC_1);
  view.setUint8(2, BINARY_FRAME_VERSION);
  view.setUint8(3, flags);
  view.setUint32(4, meta.seq >>> 0, true);
  view.setFloat64(8, meta.captureTimestampMs, true);
  view.setFloat64(16, meta.mediaTimeMs === null ? -1 : meta.mediaTimeMs, true);
  view.setFloat32(24, meta.playbackRate, true);
  view.setFloat32(28, meta.rmsEnergy, true);
  view.setUint32(32, meta.generation >>> 0, true);

  new Uint8Array(out, BINARY_FRAME_HEADER_BYTES).set(pcmBytes);
  return out;
}

export function decodeBinaryAudioFrame(buffer: Uint8Array): BinaryAudioFrame | null {
  if (buffer.byteLength < BINARY_FRAME_HEADER_BYTES) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (
    view.getUint8(0) !== BINARY_FRAME_MAGIC_0 ||
    view.getUint8(1) !== BINARY_FRAME_MAGIC_1 ||
    view.getUint8(2) !== BINARY_FRAME_VERSION
  ) {
    return null;
  }

  const flags = view.getUint8(3);
  const seq = view.getUint32(4, true);
  const captureTimestampMs = view.getFloat64(8, true);
  const rawMediaTime = view.getFloat64(16, true);
  const playbackRate = view.getFloat32(24, true);
  const rmsEnergy = view.getFloat32(28, true);
  const generation = view.getUint32(32, true);
  const pcm16 = buffer.subarray(BINARY_FRAME_HEADER_BYTES);

  return {
    flags,
    isSilent: Boolean(flags & BINARY_FLAG_IS_SILENT),
    speechActive: Boolean(flags & BINARY_FLAG_SPEECH_ACTIVE),
    audioStreamEnd: Boolean(flags & BINARY_FLAG_AUDIO_STREAM_END),
    seq,
    captureTimestampMs,
    mediaTimeMs: rawMediaTime < 0 ? null : rawMediaTime,
    playbackRate: Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1,
    rmsEnergy: Number.isFinite(rmsEnergy) ? rmsEnergy : 0,
    generation,
    pcmByteLength: pcm16.byteLength,
    pcm16,
  };
}

