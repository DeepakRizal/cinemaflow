import { MAX_SUBTITLE_QUEUE_LENGTH } from '../constants.js';
import type { SubtitleCue, SubtitleSegment, SubtitleSourceKind } from '../schemas.js';
import {
  estimateSubtitleReadingMs,
  paginateSubtitleText,
  sanitizeSubtitleText,
  windowLiveSubtitleText,
} from './format.js';

export type SubtitlePresentationMode = 'fast' | 'balanced' | 'smooth';

export interface ActiveSubtitleCue {
  id: string;
  text: string;
  translatedText?: string;
  speakerLabel?: string;
  isFinal: boolean;
  shownAtMs: number;
  expiresAtMs: number;
  mediaStartMs: number;
  mediaEndMs: number;
  estimatedTiming: boolean;
  generation: number;
  lines?: string[];
  source?: SubtitleSourceKind;
}

export interface PlaybackSnapshot {
  isPlaying: boolean;
  mediaTimeMs: number | null;
  playbackRate: number;
  generation: number;
}

export interface SyncEngineOptions {
  timingOffsetMs?: number;
  minDisplayMs?: number;
  maxDisplayMs?: number;
  bilingualMode?: boolean;
  syncMode?: 'live' | 'precision';
  presentationMode?: SubtitlePresentationMode;
  maxLines?: number;
  maxCharsPerLine?: number;
}

export interface SubtitleStabilityMetrics {
  stabilizationDelayMs: number | null;
  captionUpdatesCount: number;
  textRevisionCount: number;
  previouslyVisibleWordsReplaced: number;
  unexpectedDisappearances: number;
}

const PRESENTATION_HOLD_MS: Record<SubtitlePresentationMode, number> = {
  fast: 0,
  balanced: 75,
  smooth: 140,
};

function normalizeWordToken(word: string): string {
  return word.toLowerCase().replace(/^["'(\u201c\u2018[]+|["').,;:!?\u201d\u2019\]]+$/g, '');
}

function countCommonPrefixWords(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && normalizeWordToken(a[i]!) === normalizeWordToken(b[i]!)) {
    i += 1;
  }
  return i;
}

/**
 * Computes word-level stable-prefix incremental text so interim hypotheses update smoothly
 * without duplicating words or jumping backwards unnecessarily.
 */
export function stabilizeInterimText(previous: string, incoming: string): string {
  const cleanNext = sanitizeSubtitleText(incoming);
  if (!cleanNext) return previous;
  if (!previous) return cleanNext;

  const prevLower = previous.toLowerCase();
  const nextLower = cleanNext.toLowerCase();

  if (nextLower.startsWith(prevLower)) {
    return cleanNext;
  }

  // Resist tiny transient ASR character-level truncation on the tail word
  if (prevLower.startsWith(nextLower) && previous.length - cleanNext.length <= 4) {
    return previous;
  }

  const prevWords = previous.split(/\s+/).filter(Boolean);
  const nextWords = cleanNext.split(/\s+/).filter(Boolean);
  const lcp = countCommonPrefixWords(prevWords, nextWords);

  // If normalized words match cleanly except minor punctuation/casing jitter on unchanged length,
  // keep incoming punctuation improvements while avoiding shrinking flicker
  if (lcp === prevWords.length && nextWords.length >= prevWords.length) {
    return cleanNext;
  }

  // If incoming shrunk by 1 trailing speculative token briefly, hold previous until confirmed or extended
  if (
    lcp >= Math.max(2, prevWords.length - 1) &&
    nextWords.length < prevWords.length &&
    prevWords.length - nextWords.length <= 1 &&
    previous.length - cleanNext.length <= 8
  ) {
    return previous;
  }

  return cleanNext;
}

/**
 * Media-clock subtitle synchronization engine supporting:
 * - Mode A (live): Word-level stable-prefix captioning with Fast / Balanced / Smooth presentation modes,
 *   linguistic multi-page segmentation, and non-blocking finalized transitions.
 * - Mode B (precision): Bounded media-timestamped cue buffer aligned to video currentTime + offset.
 */
export class SubtitleSyncEngine {
  private sessionId: string | null = null;
  private generation = 0;
  private lastSeq = -1;
  private isPlaying = true;
  private mediaTimeMs: number | null = null;
  private playbackRate = 1;
  private timingOffsetMs: number;
  private readonly minDisplayMs: number;
  private readonly maxDisplayMs: number;
  private bilingualMode: boolean;
  private syncMode: 'live' | 'precision';
  private presentationMode: SubtitlePresentationMode;
  private maxLines: number;
  private readonly maxCharsPerLine: number;

  private activeCue: ActiveSubtitleCue | null = null;
  private scheduledPages: ActiveSubtitleCue[] = [];
  private interimCue: ActiveSubtitleCue | null = null;
  private pendingInterimHold: { cue: ActiveSubtitleCue; releaseAtMs: number; queuedAtMs: number } | null = null;
  private bufferedCues: ActiveSubtitleCue[] = [];
  private recentFinalTexts: Array<{ text: string; timestampMs: number }> = [];
  private estimatedLatencyMs = 0;

  // Word-level stabilization state for the current interim utterance
  private lastHypothesisNormWords: string[] = [];
  private wordAgreementCounts: number[] = [];
  private lastVisibleText = '';
  private lastVisibleWords: string[] = [];
  private lastVisibleWasFinal = false;

  // Stability telemetry
  private captionUpdatesCount = 0;
  private textRevisionCount = 0;
  private previouslyVisibleWordsReplaced = 0;
  private unexpectedDisappearances = 0;
  private lastStabilizationDelayMs: number | null = null;

  constructor(options: SyncEngineOptions = {}) {
    this.timingOffsetMs = options.timingOffsetMs ?? 0;
    this.minDisplayMs = options.minDisplayMs ?? 1400;
    this.maxDisplayMs = options.maxDisplayMs ?? 5200;
    this.bilingualMode = options.bilingualMode ?? false;
    this.syncMode = options.syncMode ?? 'live';
    this.presentationMode = options.presentationMode ?? 'balanced';
    this.maxLines = Math.max(1, Math.min(4, options.maxLines ?? 2));
    this.maxCharsPerLine = Math.max(24, Math.min(64, options.maxCharsPerLine ?? 42));
  }

  public startSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.generation = 0;
    this.lastSeq = -1;
    this.resetActiveCaptions();
    this.bufferedCues = [];
    this.recentFinalTexts = [];
    this.estimatedLatencyMs = 0;
    this.captionUpdatesCount = 0;
    this.textRevisionCount = 0;
    this.previouslyVisibleWordsReplaced = 0;
    this.unexpectedDisappearances = 0;
    this.lastStabilizationDelayMs = null;
  }

  public stopSession(): void {
    this.sessionId = null;
    this.lastSeq = -1;
    this.resetActiveCaptions();
    this.bufferedCues = [];
    this.recentFinalTexts = [];
  }

  public setTimingOffsetMs(offsetMs: number): void {
    this.timingOffsetMs = Math.max(-10000, Math.min(10000, offsetMs));
  }

  public setBilingualMode(bilingualMode: boolean): void {
    this.bilingualMode = bilingualMode;
  }

  public setSyncMode(syncMode: 'live' | 'precision'): void {
    this.syncMode = syncMode;
  }

  public setPresentationMode(mode: SubtitlePresentationMode): void {
    this.presentationMode = mode;
    // Flush any pending hold if switching to fast mode
    if (mode === 'fast' && this.pendingInterimHold) {
      this.interimCue = this.pendingInterimHold.cue;
      this.pendingInterimHold = null;
    }
  }

  public setMaxLines(maxLines: number): void {
    this.maxLines = Math.max(1, Math.min(4, Math.round(maxLines)));
  }

  public updatePlayback(snapshot: PlaybackSnapshot, nowMs = Date.now()): void {
    if (snapshot.generation !== this.generation) {
      this.generation = snapshot.generation;
      this.resetActiveCaptions();
      if (this.syncMode !== 'precision') {
        this.bufferedCues = [];
      }
      this.recentFinalTexts = [];
      this.mediaTimeMs = snapshot.mediaTimeMs;
      this.playbackRate = Math.max(0.25, Math.min(4, snapshot.playbackRate));
      this.isPlaying = snapshot.isPlaying;
      return;
    }

    const wasPlaying = this.isPlaying;
    this.isPlaying = snapshot.isPlaying;
    this.mediaTimeMs = snapshot.mediaTimeMs;
    this.playbackRate = Math.max(0.25, Math.min(4, snapshot.playbackRate));

    if (wasPlaying && !this.isPlaying) {
      if (this.activeCue) {
        const remaining = Math.max(1200, this.activeCue.expiresAtMs - nowMs);
        this.activeCue.expiresAtMs = nowMs + remaining;
      }
      this.interimCue = null;
      this.pendingInterimHold = null;
    }
  }

  public onSeek(newMediaTimeMs: number | null, preserveBufferedLookahead = false): void {
    this.generation += 1;
    this.mediaTimeMs = newMediaTimeMs;
    this.resetActiveCaptions();
    this.recentFinalTexts = [];
    if (!preserveBufferedLookahead) {
      this.bufferedCues = [];
    }
  }

  public ingestLookaheadCues(segments: readonly SubtitleSegment[]): void {
    for (const seg of segments) {
      const cleanText = sanitizeSubtitleText(seg.text);
      if (!cleanText) continue;

      const existingIdx = this.bufferedCues.findIndex(
        (c) => Math.abs(c.mediaStartMs - seg.startMs) < 150 && c.text === cleanText
      );
      if (existingIdx >= 0) continue;

      this.bufferedCues.push({
        id: seg.id,
        text: cleanText,
        translatedText: seg.translatedText ? sanitizeSubtitleText(seg.translatedText) : undefined,
        speakerLabel: seg.speakerLabel,
        isFinal: true,
        shownAtMs: 0,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        mediaStartMs: seg.startMs,
        mediaEndMs: Math.max(seg.startMs + 600, seg.endMs),
        estimatedTiming: seg.estimatedTiming,
        generation: this.generation,
        source: seg.source,
      });
    }

    this.bufferedCues.sort((a, b) => a.mediaStartMs - b.mediaStartMs);
    if (this.bufferedCues.length > MAX_SUBTITLE_QUEUE_LENGTH) {
      this.bufferedCues.splice(0, this.bufferedCues.length - MAX_SUBTITLE_QUEUE_LENGTH);
    }
  }

  public ingestPrecisionCues(cues: readonly SubtitleCue[]): void {
    for (const cue of cues) {
      const cleanText = sanitizeSubtitleText(cue.text);
      if (!cleanText) continue;

      const existingIdx = this.bufferedCues.findIndex(
        (c) =>
          c.id === cue.id ||
          (Math.abs(c.mediaStartMs - cue.startMs) < 200 && c.text === cleanText)
      );
      const nextCue: ActiveSubtitleCue = {
        id: cue.id,
        text: cleanText,
        translatedText: cue.translatedText ? sanitizeSubtitleText(cue.translatedText) : undefined,
        speakerLabel: cue.speaker,
        isFinal: true,
        shownAtMs: 0,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        mediaStartMs: Math.max(0, cue.startMs),
        mediaEndMs: Math.max(cue.startMs + 250, cue.endMs),
        estimatedTiming: cue.estimatedTiming,
        generation: this.generation,
        lines: cue.lines,
        source: cue.source,
      };
      if (existingIdx >= 0) {
        this.bufferedCues[existingIdx] = nextCue;
      } else {
        this.bufferedCues.push(nextCue);
      }
    }

    this.bufferedCues.sort((a, b) => a.mediaStartMs - b.mediaStartMs);
    if (this.bufferedCues.length > MAX_SUBTITLE_QUEUE_LENGTH * 30) {
      this.bufferedCues.splice(0, this.bufferedCues.length - MAX_SUBTITLE_QUEUE_LENGTH * 30);
    }
  }

  public replacePrecisionCues(cues: readonly SubtitleCue[]): void {
    this.bufferedCues = [];
    this.resetActiveCaptions();
    const limit = MAX_SUBTITLE_QUEUE_LENGTH * 30;
    for (let i = 0; i < cues.length && this.bufferedCues.length < limit; i++) {
      const cue = cues[i]!;
      const cleanText = sanitizeSubtitleText(cue.text);
      if (!cleanText) continue;
      this.bufferedCues.push({
        id: cue.id,
        text: cleanText,
        translatedText: cue.translatedText ? sanitizeSubtitleText(cue.translatedText) : undefined,
        speakerLabel: cue.speaker,
        isFinal: true,
        shownAtMs: 0,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        mediaStartMs: Math.max(0, cue.startMs),
        mediaEndMs: Math.max(cue.startMs + 250, cue.endMs),
        estimatedTiming: cue.estimatedTiming,
        generation: this.generation,
        lines: cue.lines,
        source: cue.source,
      });
    }
    this.bufferedCues.sort((a, b) => a.mediaStartMs - b.mediaStartMs);
  }

  public getPrecisionCueCount(): number {
    return this.bufferedCues.length;
  }

  public getCoveredAheadMs(currentMs: number): number {
    if (this.bufferedCues.length === 0) return 0;
    const last = this.bufferedCues[this.bufferedCues.length - 1]!;
    return Math.max(0, last.mediaEndMs - currentMs);
  }

  private findBufferedCueAt(targetTimeMs: number): ActiveSubtitleCue | null {
    const arr = this.bufferedCues;
    let lo = 0;
    let hi = arr.length - 1;
    let candidateIdx = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid]!.mediaStartMs <= targetTimeMs) {
        candidateIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (candidateIdx >= 0) {
      const c = arr[candidateIdx]!;
      if (targetTimeMs >= c.mediaStartMs && targetTimeMs <= c.mediaEndMs) {
        return c;
      }
    }
    return null;
  }

  public ingestSegment(segment: SubtitleSegment, nowMs = Date.now()): ActiveSubtitleCue | null {
    if (this.sessionId && segment.sessionId !== this.sessionId) {
      return this.getVisibleCue(nowMs);
    }

    if (typeof segment.generation === 'number' && segment.generation < this.generation) {
      return this.getVisibleCue(nowMs);
    }

    if (segment.seq < this.lastSeq && !segment.isFinal) {
      return this.getVisibleCue(nowMs);
    }

    const cleanText = sanitizeSubtitleText(segment.text);
    if (!cleanText) {
      return this.getVisibleCue(nowMs);
    }

    if (typeof segment.latencyMs === 'number' && Number.isFinite(segment.latencyMs)) {
      this.estimatedLatencyMs =
        this.estimatedLatencyMs === 0
          ? segment.latencyMs
          : Math.round(this.estimatedLatencyMs * 0.7 + segment.latencyMs * 0.3);
    }

    // Mode B scheduled future cue
    if (
      this.syncMode === 'precision' &&
      segment.isFinal &&
      !segment.estimatedTiming &&
      this.mediaTimeMs !== null &&
      segment.startMs > this.mediaTimeMs + 250
    ) {
      this.ingestLookaheadCues([segment]);
      return this.getVisibleCue(nowMs);
    }

    if (!segment.isFinal) {
      this.lastSeq = Math.max(this.lastSeq, segment.seq);
      if (!this.isPlaying) {
        return this.getVisibleCue(nowMs);
      }

      const previousText = this.pendingInterimHold?.cue.text ?? this.interimCue?.text ?? '';
      const rawInterim = stabilizeInterimText(previousText, cleanText);
      const windowedInterim = windowLiveSubtitleText(rawInterim, this.maxLines, this.maxCharsPerLine);
      const nextWords = windowedInterim.split(/\s+/).filter(Boolean);
      const nextNorm = nextWords.map(normalizeWordToken);

      // Update per-word agreement counts along longest common normalized prefix
      let lcp = 0;
      const limit = Math.min(this.lastHypothesisNormWords.length, nextNorm.length);
      while (lcp < limit && this.lastHypothesisNormWords[lcp] === nextNorm[lcp]) {
        this.wordAgreementCounts[lcp] = (this.wordAgreementCounts[lcp] ?? 0) + 1;
        lcp += 1;
      }
      this.wordAgreementCounts.length = nextNorm.length;
      for (let i = lcp; i < nextNorm.length; i++) {
        this.wordAgreementCounts[i] = 1;
      }
      this.lastHypothesisNormWords = nextNorm;

      // In Smooth mode, suppress single-character or 2-char unstable dangling fragment on growing phrase
      let displayText = windowedInterim;
      if (this.presentationMode === 'smooth' && nextWords.length >= 4) {
        const tailWord = nextWords[nextWords.length - 1] ?? '';
        const tailCount = this.wordAgreementCounts[nextWords.length - 1] ?? 1;
        if (tailCount < 2 && tailWord.length <= 2 && !/[.?!]$/.test(tailWord)) {
          displayText = nextWords.slice(0, -1).join(' ');
        }
      }

      // Immediately clear previous speaker/sentence finalized caption when new speech begins
      this.activeCue = null;
      this.scheduledPages = [];

      const candidateCue: ActiveSubtitleCue = {
        id: segment.id,
        text: displayText,
        translatedText: segment.translatedText
          ? sanitizeSubtitleText(segment.translatedText)
          : undefined,
        speakerLabel: segment.speakerLabel,
        isFinal: false,
        shownAtMs: nowMs,
        expiresAtMs: nowMs + 4200,
        mediaStartMs: segment.startMs,
        mediaEndMs: segment.endMs,
        estimatedTiming: segment.estimatedTiming,
        generation: this.generation,
      };

      const holdWindowMs = PRESENTATION_HOLD_MS[this.presentationMode];
      const prevNormPrefixLen = this.interimCue
        ? countCommonPrefixWords(
            this.interimCue.text.split(/\s+/).filter(Boolean),
            displayText.split(/\s+/).filter(Boolean)
          )
        : 0;
      const prevWordCount = this.interimCue
        ? this.interimCue.text.split(/\s+/).filter(Boolean).length
        : 0;

      // Defer non-extending speculative tail rewrites briefly in Balanced/Smooth modes;
      // new speech onset or monotonic forward extensions always display immediately.
      const isTrailingRewrite =
        this.interimCue !== null &&
        holdWindowMs > 0 &&
        prevWordCount > 0 &&
        prevNormPrefixLen < prevWordCount &&
        nextWords.length <= prevWordCount + 1;

      if (isTrailingRewrite) {
        this.pendingInterimHold = {
          cue: candidateCue,
          releaseAtMs: nowMs + holdWindowMs,
          queuedAtMs: nowMs,
        };
      } else {
        this.pendingInterimHold = null;
        this.lastStabilizationDelayMs = 0;
        this.recordVisibleTransition(candidateCue.text, false);
        this.interimCue = candidateCue;
      }

      return this.getVisibleCue(nowMs);
    }

    // Finalized segment: deduplicate echoes and reset interim hypothesis state
    this.pruneRecentFinals(nowMs);
    const normalizedKey = cleanText.toLowerCase();
    const isDuplicate = this.recentFinalTexts.some(
      (item) => item.text === normalizedKey && nowMs - item.timestampMs < 8000
    );
    if (isDuplicate) {
      this.interimCue = null;
      this.pendingInterimHold = null;
      this.resetInterimTracker();
      return this.getVisibleCue(nowMs);
    }

    this.recentFinalTexts.push({ text: normalizedKey, timestampMs: nowMs });
    this.lastSeq = Math.max(this.lastSeq, segment.seq);
    this.interimCue = null;
    this.pendingInterimHold = null;
    this.resetInterimTracker();

    const delayAdjustmentMs = this.timingOffsetMs > 0 ? Math.min(2500, this.timingOffsetMs) : 0;
    const baseStartMs = nowMs + delayAdjustmentMs;
    const translatedClean = segment.translatedText
      ? sanitizeSubtitleText(segment.translatedText)
      : undefined;

    const pages = paginateSubtitleText(cleanText, this.maxLines, this.maxCharsPerLine);
    if (pages.length <= 1) {
      const readingMs = estimateSubtitleReadingMs(
        cleanText,
        this.minDisplayMs,
        this.maxDisplayMs,
        this.playbackRate
      );
      this.scheduledPages = [];
      this.activeCue = {
        id: segment.id,
        text: cleanText,
        translatedText: translatedClean,
        speakerLabel: segment.speakerLabel,
        isFinal: true,
        shownAtMs: baseStartMs,
        expiresAtMs: baseStartMs + readingMs,
        mediaStartMs: segment.startMs,
        mediaEndMs: segment.endMs,
        estimatedTiming: segment.estimatedTiming,
        generation: this.generation,
      };
      this.recordVisibleTransition(cleanText, true);
    } else {
      // Multi-page finalized utterance: split smoothly across non-overlapping readable windows
      const totalChars = pages.reduce((sum, p) => sum + p.length, 0) || 1;
      const totalReadingMs = Math.min(
        this.maxDisplayMs * 2,
        Math.max(
          this.minDisplayMs * pages.length,
          estimateSubtitleReadingMs(cleanText, this.minDisplayMs, this.maxDisplayMs * 2, this.playbackRate)
        )
      );
      let cursorMs = baseStartMs;
      const builtPages: ActiveSubtitleCue[] = pages.map((pageText, idx) => {
        const shareMs = Math.max(
          950,
          Math.round((pageText.length / totalChars) * totalReadingMs)
        );
        const start = cursorMs;
        const end = start + shareMs;
        cursorMs = end;
        return {
          id: `${segment.id}:p${idx}`,
          text: pageText,
          translatedText: idx === pages.length - 1 ? translatedClean : undefined,
          speakerLabel: segment.speakerLabel,
          isFinal: true,
          shownAtMs: start,
          expiresAtMs: end,
          mediaStartMs: segment.startMs,
          mediaEndMs: segment.endMs,
          estimatedTiming: segment.estimatedTiming,
          generation: this.generation,
        };
      });
      this.activeCue = builtPages[0] ?? null;
      this.scheduledPages = builtPages.slice(1);
      if (this.activeCue) {
        this.recordVisibleTransition(this.activeCue.text, true);
      }
    }

    return this.getVisibleCue(nowMs);
  }

  public applyTranslation(segmentId: string, translatedText: string): void {
    const clean = sanitizeSubtitleText(translatedText);
    if (!clean) return;
    if (this.activeCue && (this.activeCue.id === segmentId || this.activeCue.id.startsWith(`${segmentId}:`))) {
      this.activeCue = { ...this.activeCue, translatedText: clean };
    }
    for (let i = 0; i < this.scheduledPages.length; i++) {
      const p = this.scheduledPages[i];
      if (p && p.id.startsWith(`${segmentId}:`)) {
        this.scheduledPages[i] = { ...p, translatedText: clean };
      }
    }
    if (this.interimCue && this.interimCue.id === segmentId) {
      this.interimCue = { ...this.interimCue, translatedText: clean };
    }
    if (this.pendingInterimHold && this.pendingInterimHold.cue.id === segmentId) {
      this.pendingInterimHold = {
        ...this.pendingInterimHold,
        cue: { ...this.pendingInterimHold.cue, translatedText: clean },
      };
    }
    const buffered = this.bufferedCues.find((c) => c.id === segmentId);
    if (buffered) {
      buffered.translatedText = clean;
    }
  }

  public getNextWakeupMs(nowMs = Date.now()): number | null {
    const candidates: number[] = [];
    if (this.pendingInterimHold) {
      candidates.push(this.pendingInterimHold.releaseAtMs);
    }
    if (this.interimCue && Number.isFinite(this.interimCue.expiresAtMs)) {
      candidates.push(this.interimCue.expiresAtMs);
    }
    if (this.activeCue && Number.isFinite(this.activeCue.expiresAtMs)) {
      candidates.push(this.activeCue.expiresAtMs);
    }
    const valid = candidates.filter((t) => t > nowMs && t < Number.MAX_SAFE_INTEGER);
    if (valid.length === 0) return null;
    return Math.min(...valid);
  }

  public getVisibleCue(nowMs = Date.now()): ActiveSubtitleCue | null {
    // Release stabilized pending interim update once its bounded hold window elapses
    if (this.pendingInterimHold && nowMs >= this.pendingInterimHold.releaseAtMs) {
      const { cue, queuedAtMs } = this.pendingInterimHold;
      this.pendingInterimHold = null;
      this.lastStabilizationDelayMs = Math.max(0, nowMs - queuedAtMs);
      this.recordVisibleTransition(cue.text, false);
      this.interimCue = cue;
    }

    if (this.syncMode === 'precision' && this.mediaTimeMs !== null && this.bufferedCues.length > 0) {
      const targetTimeMs = this.mediaTimeMs + this.timingOffsetMs;
      const matched = this.findBufferedCueAt(targetTimeMs);
      if (matched) {
        return this.formatCueForDisplay(matched);
      }
      // If we are inside an interval already covered by precision cues with intentional silence,
      // stay blank rather than bleeding live interim captions over silent dialogue gaps.
      const lastPrecisionEnd = this.bufferedCues[this.bufferedCues.length - 1]?.mediaEndMs ?? 0;
      const firstPrecisionStart = this.bufferedCues[0]?.mediaStartMs ?? Number.MAX_SAFE_INTEGER;
      if (targetTimeMs >= Math.max(0, firstPrecisionStart - 1500) && targetTimeMs <= lastPrecisionEnd) {
        return null;
      }
    }

    if (this.interimCue && this.isPlaying && nowMs <= this.interimCue.expiresAtMs) {
      return this.formatCueForDisplay(this.interimCue);
    }
    if (this.interimCue && nowMs > this.interimCue.expiresAtMs) {
      this.interimCue = null;
      if (this.lastVisibleText) {
        this.unexpectedDisappearances += 1;
        this.lastVisibleText = '';
        this.lastVisibleWords = [];
      }
    }

    if (this.activeCue) {
      if (this.isPlaying && nowMs > this.activeCue.expiresAtMs) {
        if (this.scheduledPages.length > 0) {
          this.activeCue = this.scheduledPages.shift() ?? null;
          if (this.activeCue) {
            this.recordVisibleTransition(this.activeCue.text, true);
          }
        } else {
          this.activeCue = null;
          this.lastVisibleText = '';
          this.lastVisibleWords = [];
          return null;
        }
      }
      if (this.activeCue && nowMs >= this.activeCue.shownAtMs) {
        return this.formatCueForDisplay(this.activeCue);
      }
    }

    return null;
  }

  public getStabilityMetrics(): SubtitleStabilityMetrics {
    return {
      stabilizationDelayMs: this.lastStabilizationDelayMs,
      captionUpdatesCount: this.captionUpdatesCount,
      textRevisionCount: this.textRevisionCount,
      previouslyVisibleWordsReplaced: this.previouslyVisibleWordsReplaced,
      unexpectedDisappearances: this.unexpectedDisappearances,
    };
  }

  public getSubtitleQueueLength(): number {
    return (
      this.bufferedCues.length +
      this.scheduledPages.length +
      (this.activeCue ? 1 : 0) +
      (this.interimCue ? 1 : 0)
    );
  }

  public getBufferedCueEndMs(): number {
    if (this.bufferedCues.length === 0) return 0;
    return this.bufferedCues[this.bufferedCues.length - 1]?.mediaEndMs ?? 0;
  }

  public getEstimatedLatencyMs(): number {
    return this.estimatedLatencyMs;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public getMediaTimeMs(): number | null {
    return this.mediaTimeMs;
  }

  private resetActiveCaptions(): void {
    this.activeCue = null;
    this.scheduledPages = [];
    this.interimCue = null;
    this.pendingInterimHold = null;
    this.resetInterimTracker();
    this.lastVisibleText = '';
    this.lastVisibleWords = [];
    this.lastVisibleWasFinal = false;
  }

  private resetInterimTracker(): void {
    this.lastHypothesisNormWords = [];
    this.wordAgreementCounts = [];
  }

  private recordVisibleTransition(nextText: string, isFinal: boolean): void {
    if (nextText === this.lastVisibleText) return;
    this.captionUpdatesCount += 1;

    // Count previously displayed prefix words replaced when mutating an active non-final caption
    if (this.lastVisibleText && !this.lastVisibleWasFinal && !isFinal) {
      const nextWords = nextText.split(/\s+/).filter(Boolean);
      const lcp = countCommonPrefixWords(this.lastVisibleWords, nextWords);
      if (lcp < this.lastVisibleWords.length) {
        this.textRevisionCount += 1;
        this.previouslyVisibleWordsReplaced += this.lastVisibleWords.length - lcp;
      }
    }

    this.lastVisibleText = nextText;
    this.lastVisibleWords = nextText.split(/\s+/).filter(Boolean);
    this.lastVisibleWasFinal = isFinal;
  }

  private formatCueForDisplay(cue: ActiveSubtitleCue): ActiveSubtitleCue {
    if (!this.bilingualMode && cue.translatedText) {
      return {
        ...cue,
        text: cue.translatedText,
        translatedText: undefined,
      };
    }
    return cue;
  }

  private pruneRecentFinals(nowMs: number): void {
    this.recentFinalTexts = this.recentFinalTexts.filter(
      (item) => nowMs - item.timestampMs < 15000
    );
  }
}
