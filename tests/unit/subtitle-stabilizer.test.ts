import { describe, expect, it } from 'vitest';
import {
  SubtitleSyncEngine,
  estimateSubtitleReadingMs,
  paginateSubtitleText,
  splitSubtitleLines,
  windowLiveSubtitleText,
  type SubtitleSegment,
} from '@cinemaflow/shared';

function makeSeg(seq: number, text: string, isFinal: boolean, overrides: Partial<SubtitleSegment> = {}): SubtitleSegment {
  return {
    id: `seg-${seq}`,
    sessionId: 'sess-bench',
    seq,
    generation: 0,
    text,
    isFinal,
    startMs: seq * 300,
    endMs: seq * 300 + 800,
    estimatedTiming: true,
    createdAt: 1000 + seq * 120,
    ...overrides,
  };
}

describe('Linguistic segmentation, bug fixes, and subtitle presentation modes', () => {
  it('never duplicates repeated words when wrapping lines and prefers clause boundaries', () => {
    const repeated = 'We need to go to the harbor to warn them tonight.';
    const lines = splitSubtitleLines(repeated, 2, 26);
    expect(lines).toHaveLength(2);
    expect(lines.join(' ')).toBe(repeated);

    const punctuated = 'Stay inside the shelter, because the bridge is flooding fast.';
    const split = splitSubtitleLines(punctuated, 2, 42);
    expect(split[0]).toBe('Stay inside the shelter,');
    expect(split[1]).toBe('because the bridge is flooding fast.');
  });

  it('paginates long sentences into balanced 2-line caption pages and windows live interims', () => {
    const monologue =
      'I told the captain yesterday that we should not wait for midnight because the northern pass will close before the ferry arrives.';
    const pages = paginateSubtitleText(monologue, 2, 40);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const p of pages) {
      expect(p.length).toBeLessThanOrEqual(86);
    }

    const liveWindow = windowLiveSubtitleText(monologue, 2, 40);
    expect(liveWindow).toBe(pages[pages.length - 1]);
  });

  it('reduces distracting trailing word revisions in Balanced and Smooth modes without blocking extensions', () => {
    const noisyStream: Array<{ dtMs: number; text: string; isFinal: boolean }> = [
      { dtMs: 0, text: 'We have', isFinal: false },
      { dtMs: 40, text: 'We half', isFinal: false }, // Speculative trailing flip
      { dtMs: 80, text: 'We have', isFinal: false }, // Flip back within 75ms
      { dtMs: 160, text: 'We have to get', isFinal: false },
      { dtMs: 200, text: 'We have too get', isFinal: false }, // Noise on non-extending rewrite
      { dtMs: 235, text: 'We have to get', isFinal: false },
      { dtMs: 320, text: 'We have to get out', isFinal: false },
      { dtMs: 360, text: 'We have to get in', isFinal: false }, // Trailing speculation
      { dtMs: 390, text: 'We have to get out', isFinal: false },
      { dtMs: 500, text: 'We have to get out before midnight.', isFinal: true },
    ];

    const results: Record<'fast' | 'balanced' | 'smooth', ReturnType<SubtitleSyncEngine['getStabilityMetrics']>> = {
      fast: {
        stabilizationDelayMs: null,
        captionUpdatesCount: 0,
        textRevisionCount: 0,
        previouslyVisibleWordsReplaced: 0,
        unexpectedDisappearances: 0,
      },
      balanced: {
        stabilizationDelayMs: null,
        captionUpdatesCount: 0,
        textRevisionCount: 0,
        previouslyVisibleWordsReplaced: 0,
        unexpectedDisappearances: 0,
      },
      smooth: {
        stabilizationDelayMs: null,
        captionUpdatesCount: 0,
        textRevisionCount: 0,
        previouslyVisibleWordsReplaced: 0,
        unexpectedDisappearances: 0,
      },
    };

    for (const mode of ['fast', 'balanced', 'smooth'] as const) {
      const engine = new SubtitleSyncEngine({ presentationMode: mode });
      engine.startSession('sess-bench');
      noisyStream.forEach((ev, idx) => {
        const cue = engine.ingestSegment(makeSeg(idx + 1, ev.text, ev.isFinal), 10000 + ev.dtMs);
        // Immediate speech onset must never be blocked in any mode
        if (idx === 0) {
          expect(cue?.text).toBe('We have');
        }
        if (ev.isFinal) {
          expect(cue?.text).toBe('We have to get out before midnight.');
          expect(cue?.isFinal).toBe(true);
        }
      });
      results[mode] = engine.getStabilityMetrics();
    }

    expect(results.balanced.textRevisionCount).toBeLessThan(results.fast.textRevisionCount);
    expect(results.smooth.textRevisionCount).toBeLessThanOrEqual(results.balanced.textRevisionCount);
    expect(results.balanced.unexpectedDisappearances).toBe(0);
    expect(results.smooth.unexpectedDisappearances).toBe(0);
  });

  it('schedules readable multi-page finalized utterances and respects language-aware duration', () => {
    expect(estimateSubtitleReadingMs('短い字幕です', 1400, 5200, 1)).toBeGreaterThanOrEqual(1400);
    const engine = new SubtitleSyncEngine({ maxLines: 2, maxCharsPerLine: 36 });
    engine.startSession('sess-bench');

    const longSentence =
      'First we cross the northern bridge before dawn, and then we wait at the station until the last train leaves the valley.';
    const firstPage = engine.ingestSegment(makeSeg(1, longSentence, true), 1000);
    expect(firstPage).not.toBeNull();
    expect(firstPage!.text.length).toBeLessThan(longSentence.length);

    // Advance clock past first page expiration -> second page appears cleanly without gap
    const secondPage = engine.getVisibleCue(firstPage!.expiresAtMs + 20);
    expect(secondPage).not.toBeNull();
    expect(secondPage!.text).not.toBe(firstPage!.text);

    // New speaker arrives -> immediately replaces remaining pages
    const nextSpeaker = engine.ingestSegment(
      makeSeg(2, 'Let us move now.', false, { speakerLabel: 'S2' }),
      firstPage!.expiresAtMs + 40
    );
    expect(nextSpeaker?.text).toBe('Let us move now.');
  });
});

