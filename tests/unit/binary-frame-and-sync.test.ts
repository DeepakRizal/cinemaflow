import { describe, expect, it } from 'vitest';
import {
  LatencyDiagnosticsTracker,
  MAX_SUBTITLE_QUEUE_LENGTH,
  SubtitleSyncEngine,
  decodeBinaryAudioFrame,
  encodeBinaryAudioFrame,
  languagesMatch,
  stabilizeInterimText,
  type SubtitleSegment,
} from '@cinemaflow/shared';

function makeSeg(overrides: Partial<SubtitleSegment> = {}): SubtitleSegment {
  return {
    id: 'seg-1',
    sessionId: 'sess-1',
    seq: 0,
    generation: 0,
    text: 'I never',
    isFinal: false,
    startMs: 1000,
    endMs: 2500,
    estimatedTiming: true,
    createdAt: 1000,
    ...overrides,
  };
}

describe('Binary audio frame codec, diagnostics, language matching, and media-clock sync', () => {
  it('encodes and decodes binary PCM16 frames without base64 or JSON overhead', () => {
    const pcm = new Int16Array([0, 1200, -1200, 32767, -32768]);
    const encoded = encodeBinaryAudioFrame(
      {
        isSilent: false,
        speechActive: true,
        audioStreamEnd: false,
        seq: 42,
        captureTimestampMs: 1700000000123,
        mediaTimeMs: 14560,
        playbackRate: 1.25,
        rmsEnergy: 0.125,
        generation: 3,
      },
      pcm.buffer
    );

    expect(encoded.byteLength).toBe(36 + pcm.byteLength);
    const decoded = decodeBinaryAudioFrame(new Uint8Array(encoded));
    expect(decoded).not.toBeNull();
    expect(decoded?.seq).toBe(42);
    expect(decoded?.isSilent).toBe(false);
    expect(decoded?.speechActive).toBe(true);
    expect(decoded?.audioStreamEnd).toBe(false);
    expect(decoded?.mediaTimeMs).toBe(14560);
    expect(decoded?.playbackRate).toBeCloseTo(1.25, 3);
    expect(decoded?.rmsEnergy).toBeCloseTo(0.125, 3);
    expect(decoded?.generation).toBe(3);
    expect(decoded?.pcmByteLength).toBe(pcm.byteLength);
  });

  it('stabilizes incremental interim captions without duplicating words', () => {
    let text = stabilizeInterimText('', 'I never');
    expect(text).toBe('I never');
    text = stabilizeInterimText(text, 'I never thought');
    expect(text).toBe('I never thought');
    text = stabilizeInterimText(text, 'I never thought you would');
    expect(text).toBe('I never thought you would');
    // Minor ASR jitter drop of 2 chars should hold steady rather than flicker
    text = stabilizeInterimText(text, 'I never thought you woul');
    expect(text).toBe('I never thought you would');
  });

  it('discards stale older-generation segments after seek and clears expired cues cleanly', () => {
    const engine = new SubtitleSyncEngine({ syncMode: 'live' });
    engine.startSession('sess-1');

    engine.ingestSegment(makeSeg({ id: 'i1', seq: 0, generation: 0, text: 'Old scene dialogue', isFinal: true }), 1000);
    expect(engine.getVisibleCue(1200)?.text).toBe('Old scene dialogue');

    // User seeks forward -> generation increments to 1
    engine.onSeek(90000);
    expect(engine.getVisibleCue(1300)).toBeNull();

    // Late async transcription from generation 0 arrives after seek -> must be discarded!
    engine.ingestSegment(
      makeSeg({ id: 'stale-gen0', seq: 1, generation: 0, text: 'Delayed pre-seek caption', isFinal: true }),
      1400
    );
    expect(engine.getVisibleCue(1500)).toBeNull();

    // New generation 1 interim arrives -> displays immediately
    engine.ingestSegment(
      makeSeg({ id: 'new-gen1', seq: 2, generation: 1, text: 'Welcome back', isFinal: false }),
      1600
    );
    expect(engine.getVisibleCue(1700)?.text).toBe('Welcome back');
  });

  it('schedules Mode B precision lookahead cues aligned to video currentTime + offset within bounded queue', () => {
    const engine = new SubtitleSyncEngine({ syncMode: 'precision', timingOffsetMs: 0 });
    engine.startSession('sess-prec');

    const cues: SubtitleSegment[] = Array.from({ length: MAX_SUBTITLE_QUEUE_LENGTH + 15 }, (_, i) => ({
      id: `look-${i}`,
      sessionId: 'sess-prec',
      seq: i,
      generation: 0,
      text: `Cue number ${i}`,
      isFinal: true,
      startMs: i * 2000,
      endMs: i * 2000 + 1500,
      estimatedTiming: false,
      createdAt: 1000,
    }));

    engine.ingestLookaheadCues(cues);
    expect(engine.getSubtitleQueueLength()).toBeLessThanOrEqual(MAX_SUBTITLE_QUEUE_LENGTH);

    // Latest 120 cues kept (starting at index 15 -> 30000ms)
    engine.updatePlayback({ isPlaying: true, mediaTimeMs: 30500, playbackRate: 1, generation: 0 }, 2000);
    expect(engine.getVisibleCue(2000)?.text).toBe('Cue number 15');

    // Seek forward inside buffered window preserves cues
    engine.onSeek(34500, true);
    engine.updatePlayback({ isPlaying: true, mediaTimeMs: 34500, playbackRate: 1, generation: 1 }, 2100);
    expect(engine.getVisibleCue(2100)?.text).toBe('Cue number 17');

    // Manual negative offset (-500ms) shifts lookup accurately in precision mode
    engine.setTimingOffsetMs(-500);
    engine.updatePlayback({ isPlaying: true, mediaTimeMs: 34100, playbackRate: 1, generation: 1 }, 2200);
    // 34100 - 500 = 33600 -> falls inside Cue 16 [32000, 33500]? No, gap -> null
    expect(engine.getVisibleCue(2200)).toBeNull();
  });

  it('computes accurate rolling median/p95 diagnostics and matches language codes', () => {
    expect(languagesMatch('en-US', 'en')).toBe(true);
    expect(languagesMatch('hi-IN', 'hi')).toBe(true);
    expect(languagesMatch('es-ES', 'en')).toBe(false);
    expect(languagesMatch('auto', 'en')).toBe(false);

    const tracker = new LatencyDiagnosticsTracker();
    tracker.reset('gemini-3.5-transcribe-live', 'live', 100);
    for (let i = 1; i <= 20; i++) {
      tracker.recordFirstInterimMs(i * 50); // 50..1000
    }
    const snap = tracker.getSnapshot();
    expect(snap.firstInterimMedianMs).toBe(550);
    expect(snap.firstInterimP95Ms).toBe(1000);
  });
});

