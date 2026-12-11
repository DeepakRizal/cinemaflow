import type { SubtitleCue, SubtitleSourceKind, WordTiming } from '../schemas.js';
import { sanitizeSubtitleText, splitSubtitleLines } from './format.js';

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const TERMINAL_PUNCT_RE = /[.?!。？！]$/;
const CLAUSE_PUNCT_RE = /[,;:\u2014\-–，；：、]$/;

export const NETFLIX_MIN_DURATION_MS = 833; // ~5/6s minimum caption exposure
export const NETFLIX_MAX_DURATION_MS = 7000; // 7s maximum caption exposure
export const NETFLIX_MIN_GAP_MS = 80; // ~2 frames at 24fps between adjacent cues
export const NETFLIX_ENGLISH_CPS = 20;
export const NETFLIX_CJK_CPS = 13;

export function parseGeminiOffsetMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^([0-9]+(?:\.[0-9]+)?)s$/i.exec(raw.trim());
  if (!match) return null;
  const secs = Number.parseFloat(match[1] ?? '');
  return Number.isFinite(secs) ? Math.max(0, Math.round(secs * 1000)) : null;
}

function normalizeWordForOverlap(word: string): string {
  return word
    .toLowerCase()
    .replace(/^["'(\u201c\u2018[]+|["').,;:!?\u201d\u2019\]]+$/g, '');
}

/**
 * Deduplicates overlapping leading words emitted by a chunk processed with overlap padding
 * against the trailing tail of previously committed words.
 */
export function mergeOverlappingWords(
  existingWords: readonly WordTiming[],
  incomingWords: readonly WordTiming[],
  overlapStartMs: number,
  overlapToleranceMs = 650
): WordTiming[] {
  if (incomingWords.length === 0) return [...existingWords];
  if (existingWords.length === 0) return [...incomingWords];

  const firstIncomingMs = incomingWords[0]!.startMs;
  const tailWindowStart = Math.max(0, Math.min(overlapStartMs, firstIncomingMs) - 800);
  const tailIndices: number[] = [];
  for (let i = Math.max(0, existingWords.length - 24); i < existingWords.length; i++) {
    const w = existingWords[i]!;
    if (w.endMs >= tailWindowStart) {
      tailIndices.push(i);
    }
  }

  if (tailIndices.length === 0) {
    return [...existingWords, ...incomingWords];
  }

  const tailTokens = tailIndices.map((idx) => normalizeWordForOverlap(existingWords[idx]!.text));
  const incomingTokens = incomingWords
    .slice(0, 24)
    .map((w) => normalizeWordForOverlap(w.text));

  let bestMatchLen = 0;
  let bestTailOffset = tailTokens.length;

  // Match suffix of tailTokens against prefix of incomingTokens with timestamp alignment check
  const maxCheck = Math.min(tailTokens.length, incomingTokens.length);
  for (let len = maxCheck; len >= 1; len--) {
    const tailStart = tailTokens.length - len;
    let allMatch = true;
    for (let k = 0; k < len; k++) {
      const aTok = tailTokens[tailStart + k];
      const bTok = incomingTokens[k];
      if (!aTok || aTok !== bTok) {
        allMatch = false;
        break;
      }
      const existingW = existingWords[tailIndices[tailStart + k]!]!;
      const incomingW = incomingWords[k]!;
      if (Math.abs(existingW.startMs - incomingW.startMs) > overlapToleranceMs) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      bestMatchLen = len;
      bestTailOffset = tailStart;
      break;
    }
  }

  if (bestMatchLen > 0) {
    return [...existingWords, ...incomingWords.slice(bestMatchLen)];
  }

  // Secondary guard: drop incoming words whose timestamps fall strictly before last committed word end
  const lastEndMs = existingWords[existingWords.length - 1]!.endMs;
  const firstNonOverlappingIdx = incomingWords.findIndex(
    (w, i) => i >= bestTailOffset || w.startMs >= lastEndMs - 80
  );
  if (firstNonOverlappingIdx <= 0) {
    return firstNonOverlappingIdx === 0
      ? [...existingWords, ...incomingWords]
      : [...existingWords];
  }
  return [...existingWords, ...incomingWords.slice(firstNonOverlappingIdx)];
}

export interface BuildCuesOptions {
  words: readonly WordTiming[];
  mediaKey: string;
  audioTrackId?: string;
  mediaDurationMs: number;
  language?: string;
  source?: SubtitleSourceKind;
  maxLines?: number;
  maxCharsPerLine?: number;
}

function sanitizeNormalizedWords(
  words: readonly WordTiming[],
  mediaDurationMs: number
): WordTiming[] {
  const maxBound = mediaDurationMs > 0 ? Math.round(mediaDurationMs) : Number.MAX_SAFE_INTEGER;
  const out: WordTiming[] = [];
  let cursorMs = 0;

  for (const w of words) {
    const clean = sanitizeSubtitleText(w.text);
    if (!clean) continue;
    const rawStart = Math.max(0, Math.min(maxBound, Math.round(w.startMs)));
    const startMs = Math.max(cursorMs > rawStart + 40 ? cursorMs : rawStart, 0);
    const endMs = Math.min(maxBound, Math.max(startMs + 40, Math.round(w.endMs)));
    out.push({
      text: clean,
      startMs,
      endMs,
      speaker: w.speaker,
      confidence: w.confidence,
    });
    cursorMs = Math.max(cursorMs, endMs - 20);
  }

  return out;
}

/**
 * Converts verbatim word-level timing annotations into professionally segmented,
 * immutable movie subtitle cues adhering to Netflix Timed Text timing & readability rules:
 * - Natural linguistic phrase/punctuation and speaker-turn segmentation
 * - Maximum 2 lines (~42 chars/line English, ~22 chars/line CJK)
 * - Minimum 833ms exposure, maximum 7000ms exposure, reading-speed aware (~20 CPS Latin / ~13 CPS CJK)
 * - Strictly non-overlapping consecutive cues (>= 80ms gap) within [0, mediaDurationMs]
 */
export function buildNetflixTimedCues(options: BuildCuesOptions): SubtitleCue[] {
  const maxLines = Math.max(1, Math.min(4, options.maxLines ?? 2));
  const rawMaxChars = Math.max(24, Math.min(64, options.maxCharsPerLine ?? 42));
  const audioTrackId = options.audioTrackId || 'default';
  const language = options.language || 'und';
  const source: SubtitleSourceKind = options.source ?? 'gemini_transcribe';
  const words = sanitizeNormalizedWords(options.words, options.mediaDurationMs);

  if (words.length === 0) return [];

  const groups: WordTiming[][] = [];
  let current: WordTiming[] = [];
  let currentChars = 0;

  const flushGroup = () => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      currentChars = 0;
    }
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const prev = current[current.length - 1];
    const next = words[i + 1];
    const isCjk = CJK_CHAR_RE.test(word.text);
    const effectiveMaxLine = isCjk ? Math.max(12, Math.round(rawMaxChars * 0.54)) : rawMaxChars;
    const maxCueChars = maxLines * effectiveMaxLine;

    if (prev) {
      const gapFromPrev = word.startMs - prev.endMs;
      const speakerChanged =
        Boolean(word.speaker && prev.speaker) && word.speaker !== prev.speaker;
      const spanWithWordMs = word.endMs - current[0]!.startMs;
      const candidateChars = currentChars + (isCjk ? word.text.length : word.text.length + 1);

      if (speakerChanged || gapFromPrev >= 550 || candidateChars > maxCueChars || spanWithWordMs > 6200) {
        flushGroup();
      }
    }

    current.push(word);
    currentChars += current.length === 1 ? word.text.length : isCjk ? word.text.length : word.text.length + 1;

    const currentSpanMs = word.endMs - current[0]!.startMs;
    const nextGapMs = next ? next.startMs - word.endMs : Number.POSITIVE_INFINITY;
    const isTerminalPunct = TERMINAL_PUNCT_RE.test(word.text);
    const isClausePunct = CLAUSE_PUNCT_RE.test(word.text);

    const remainingTotalChars = next
      ? words.slice(i + 1, i + 4).reduce((s, w) => s + w.text.length + 1, 0)
      : 0;
    const avoidOrphanTail = next && words.length - (i + 1) === 1 && remainingTotalChars <= 8;

    if (isTerminalPunct && (!avoidOrphanTail || nextGapMs > 250 || currentChars >= effectiveMaxLine)) {
      flushGroup();
    } else if (
      isClausePunct &&
      currentChars >= Math.round(effectiveMaxLine * 0.8) &&
      nextGapMs >= 160
    ) {
      flushGroup();
    } else if (currentSpanMs >= 5200 && next && !avoidOrphanTail) {
      flushGroup();
    }
  }

  flushGroup();

  const maxMediaEnd =
    options.mediaDurationMs > 0 ? Math.round(options.mediaDurationMs) : Number.MAX_SAFE_INTEGER;

  // Apply reading-speed exposure and strict non-overlap gap timing
  const cues: SubtitleCue[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    const nextGroup = groups[i + 1];
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const rawText = group.map((w) => w.text).join(' ').replace(/\s+([,.?!;:])/g, '$1');
    const text = sanitizeSubtitleText(rawText);
    if (!text) continue;

    const isCjk = CJK_CHAR_RE.test(text);
    const cps = isCjk ? NETFLIX_CJK_CPS : NETFLIX_ENGLISH_CPS;
    const readingNeededMs = Math.round((text.length / cps) * 1000);
    const startMs = Math.max(0, Math.min(maxMediaEnd - 250, first.startMs));
    const spokenEndMs = Math.max(startMs + 250, last.endMs);
    const idealEndMs = Math.max(
      spokenEndMs + 180,
      startMs + Math.max(NETFLIX_MIN_DURATION_MS, readingNeededMs)
    );

    const hardMaxEndMs = nextGroup
      ? Math.max(startMs + 250, nextGroup[0]!.startMs - NETFLIX_MIN_GAP_MS)
      : maxMediaEnd;

    const endMs = Math.min(
      maxMediaEnd,
      hardMaxEndMs,
      startMs + NETFLIX_MAX_DURATION_MS,
      idealEndMs
    );

    const finalStartMs =
      cues.length > 0 ? Math.max(startMs, cues[cues.length - 1]!.endMs + NETFLIX_MIN_GAP_MS) : startMs;
    const finalEndMs = Math.max(finalStartMs + 250, endMs);

    if (finalStartMs >= maxMediaEnd) continue;

    const effectiveLineWidth = isCjk ? Math.max(12, Math.round(rawMaxChars * 0.54)) : rawMaxChars;
    const lines = splitSubtitleLines(text, maxLines, effectiveLineWidth);

    cues.push({
      id: `cue-${Math.round(finalStartMs)}-${i}`,
      mediaKey: options.mediaKey,
      audioTrackId,
      startMs: finalStartMs,
      endMs: Math.min(maxMediaEnd, finalEndMs),
      text,
      lines: lines.length > 0 ? lines : [text],
      language,
      speaker: first.speaker,
      estimatedTiming: false,
      source,
    });
  }

  return cues;
}

/**
 * Merges and coalesces sorted half-open time intervals `[startMs, endMs]`.
 */
export function mergeCoveredRanges(
  ranges: ReadonlyArray<readonly [number, number]>,
  addRange?: readonly [number, number]
): Array<[number, number]> {
  const all: Array<[number, number]> = ranges
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [Math.max(0, Math.round(s)), Math.round(e)]);

  if (addRange && addRange[1] > addRange[0]) {
    all.push([Math.max(0, Math.round(addRange[0])), Math.round(addRange[1])]);
  }

  if (all.length === 0) return [];
  all.sort((a, b) => a[0] - b[0]);

  const merged: Array<[number, number]> = [all[0]!];
  for (let i = 1; i < all.length; i++) {
    const [s, e] = all[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1] + 50) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

const EPHEMERAL_QUERY_PARAMS = new Set([
  'token',
  'sig',
  'signature',
  'expires',
  'exp',
  'hdnts',
  'policy',
  'key-pair-id',
  'auth',
  'hash',
  'timestamp',
  'ts',
  't',
]);

/**
 * Computes a deterministic media identity string combining normalized resource URI
 * (with ephemeral CDN signing query tokens stripped), exact duration, and active audio track.
 */
export function buildMediaIdentityKey(params: {
  src: string;
  durationMs: number;
  audioTrackId?: string;
}): string {
  const cleanDur = Math.round(Math.max(0, params.durationMs) / 100) * 100;
  const track = (params.audioTrackId || 'default').trim().toLowerCase();

  let canonicalUri = params.src.trim();
  try {
    const parsed = new URL(canonicalUri);
    const kept = new URLSearchParams();
    parsed.searchParams.forEach((value, key) => {
      if (!EPHEMERAL_QUERY_PARAMS.has(key.toLowerCase())) {
        kept.append(key, value);
      }
    });
    const qs = kept.toString();
    canonicalUri = `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    // Keep non-standard URI as-is
  }

  return `${canonicalUri}#dur=${cleanDur}&track=${track}`;
}
