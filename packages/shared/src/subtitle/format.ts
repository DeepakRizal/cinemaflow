import type { TranscriptEntry } from '../schemas.js';

/**
 * Strips potentially unsafe control characters and normalizes whitespace
 * while preserving natural punctuation and spoken dialogue.
 * Never returns HTML — consumers must still render via textContent.
 */
export function sanitizeSubtitleText(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // Keep printable characters, tab (9), newline (10), carriage return (13); drop other ASCII control chars
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      out += raw[i];
    }
  }
  return out
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const BREAK_AFTER_PUNCTUATION_RE = /[,;:\u2014\-–.?!]$/;
const CLAUSE_BOUNDARY_WORDS = new Set([
  'and',
  'but',
  'or',
  'so',
  'yet',
  'because',
  'since',
  'when',
  'while',
  'where',
  'if',
  'unless',
  'though',
  'although',
  'that',
  'which',
  'who',
  'before',
  'after',
  'until',
  'than',
  'to',
  'for',
  'with',
  'from',
  'in',
  'on',
  'at',
  'of',
  'by',
  'as',
]);
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_BREAK_AFTER_RE = /[、。！？，；：]/;

function splitCjkText(clean: string, maxLines: number, maxCharsPerLine: number): string[] {
  const cjkLineLimit = Math.max(10, Math.round(maxCharsPerLine * 0.58));
  if (clean.length <= cjkLineLimit || maxLines <= 1) {
    return [clean];
  }

  if (maxLines === 2 && clean.length <= cjkLineLimit * 2 + 2) {
    let bestIdx = Math.ceil(clean.length / 2);
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = Math.max(2, clean.length - cjkLineLimit); i <= Math.min(cjkLineLimit, clean.length - 2); i++) {
      let score = Math.abs(i - (clean.length - i));
      if (CJK_BREAK_AFTER_RE.test(clean[i - 1] ?? '')) {
        score -= 12;
      }
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return [clean.slice(0, bestIdx).trim(), clean.slice(bestIdx).trim()].filter(Boolean);
  }

  const lines: string[] = [];
  let cursor = 0;
  while (cursor < clean.length && lines.length < maxLines) {
    if (lines.length === maxLines - 1) {
      lines.push(clean.slice(cursor).trim());
      break;
    }
    const end = Math.min(clean.length, cursor + cjkLineLimit);
    let breakAt = end;
    for (let k = end; k > cursor + Math.floor(cjkLineLimit * 0.55); k--) {
      if (CJK_BREAK_AFTER_RE.test(clean[k - 1] ?? '')) {
        breakAt = k;
        break;
      }
    }
    lines.push(clean.slice(cursor, breakAt).trim());
    cursor = breakAt;
  }
  return lines.filter(Boolean);
}

/**
 * Computes comfortable reading duration in milliseconds based on script density,
 * character/word count, and playback rate.
 */
export function estimateSubtitleReadingMs(
  text: string,
  minMs = 1400,
  maxMs = 5200,
  playbackRate = 1
): number {
  const clean = sanitizeSubtitleText(text);
  if (!clean) return minMs;
  const safeRate = Math.max(0.25, Math.min(4, playbackRate || 1));
  const msPerChar = CJK_CHAR_RE.test(clean) ? 95 : 58;
  const rawMs = 850 + clean.length * msPerChar;
  return Math.min(maxMs, Math.max(minMs, Math.round(rawMs / safeRate)));
}

/**
 * Breaks subtitle text into balanced, linguistically natural lines (default max 2 lines, ~40 chars/line)
 * avoiding word duplication, mid-word splits, and 1-word orphans.
 */
export function splitSubtitleLines(
  text: string,
  maxLines = 2,
  maxCharsPerLine = 42
): string[] {
  const clean = sanitizeSubtitleText(text);
  if (!clean) return [];
  if (maxLines <= 1) return [clean];

  if (!clean.includes(' ') && CJK_CHAR_RE.test(clean)) {
    return splitCjkText(clean, maxLines, maxCharsPerLine);
  }

  if (clean.length <= maxCharsPerLine) {
    return [clean];
  }

  const words = clean.split(' ');
  if (words.length <= 1) {
    return [clean];
  }

  // Optimal balanced 2-line linguistic split when text fits within two readable lines
  if (maxLines === 2 && clean.length <= maxCharsPerLine * 2 + 4) {
    let bestSplit = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 1; i < words.length; i++) {
      const line1 = words.slice(0, i).join(' ');
      const line2 = words.slice(i).join(' ');
      if (line1.length > maxCharsPerLine + 2 || line2.length > maxCharsPerLine + 4) {
        continue;
      }

      const prevWord = words[i - 1] ?? '';
      const nextWord = (words[i] ?? '').toLowerCase().replace(/^["'(]+/, '');
      let score = Math.abs(line1.length - line2.length);

      // Slight bottom-heavy cinema subtitle balance preference
      if (line2.length >= line1.length) {
        score -= 2;
      }

      // Strongly prefer breaking after clause/sentence punctuation
      if (BREAK_AFTER_PUNCTUATION_RE.test(prevWord)) {
        score -= 18;
      }

      // Prefer breaking before conjunctions / prepositions
      if (CLAUSE_BOUNDARY_WORDS.has(nextWord)) {
        score -= 9;
      }

      // Avoid 1-word short orphans on line 2
      if (words.length - i === 1 && line2.length <= 7) {
        score += 20;
      }

      if (score < bestScore) {
        bestScore = score;
        bestSplit = i;
      }
    }

    if (bestSplit > 0) {
      return [words.slice(0, bestSplit).join(' '), words.slice(bestSplit).join(' ')];
    }
  }

  // Greedy multi-line fallback using exact loop index (never indexOf) to avoid word duplication
  const lines: string[] = [];
  let currentLine = '';

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const candidate = currentLine ? `${currentLine} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      currentLine = candidate;
    } else {
      if (currentLine) {
        lines.push(currentLine);
      }
      if (lines.length >= maxLines - 1) {
        lines.push(words.slice(i).join(' '));
        currentLine = '';
        break;
      }
      currentLine = word;
    }
  }

  if (currentLine) {
    lines.push(currentLine);
  }

  return lines.slice(0, maxLines);
}

/**
 * Splits long multi-clause utterances into readable 1-to-2 line caption pages
 * at sentence and clause boundaries so large paragraphs never overwhelm the screen.
 */
export function paginateSubtitleText(
  text: string,
  maxLines = 2,
  maxCharsPerLine = 42
): string[] {
  const clean = sanitizeSubtitleText(text);
  if (!clean) return [];
  const pageCharBudget = Math.max(24, maxLines * maxCharsPerLine);
  if (clean.length <= pageCharBudget + 6) {
    return [clean];
  }

  // First group natural sentence chunks (. ? !)
  const clauses = clean
    .split(/(?<=[.?!;—])\s+/)
    .map((c) => c.trim())
    .filter(Boolean);

  const pages: string[] = [];
  let currentPage = '';

  const flushPage = () => {
    if (currentPage) {
      pages.push(currentPage);
      currentPage = '';
    }
  };

  for (const clause of clauses) {
    if (clause.length <= pageCharBudget) {
      const joined = currentPage ? `${currentPage} ${clause}` : clause;
      if (joined.length <= pageCharBudget) {
        currentPage = joined;
      } else {
        flushPage();
        currentPage = clause;
      }
      continue;
    }

    flushPage();
    // Split oversized clause along word boundaries preferring commas/conjunctions
    const words = clause.split(' ');
    let startIdx = 0;
    while (startIdx < words.length) {
      let endIdx = startIdx;
      let acc = '';
      let lastGoodBreak = -1;
      while (endIdx < words.length) {
        const nextWord = words[endIdx]!;
        const candidate = acc ? `${acc} ${nextWord}` : nextWord;
        if (candidate.length > pageCharBudget && endIdx > startIdx) {
          break;
        }
        acc = candidate;
        endIdx += 1;
        if (BREAK_AFTER_PUNCTUATION_RE.test(nextWord)) {
          lastGoodBreak = endIdx;
        } else if (
          endIdx < words.length &&
          CLAUSE_BOUNDARY_WORDS.has((words[endIdx] ?? '').toLowerCase()) &&
          acc.length >= pageCharBudget * 0.45
        ) {
          lastGoodBreak = endIdx;
        }
      }

      if (endIdx < words.length && lastGoodBreak > startIdx && lastGoodBreak - startIdx >= 2) {
        endIdx = lastGoodBreak;
      }
      pages.push(words.slice(startIdx, endIdx).join(' '));
      startIdx = endIdx;
    }
  }

  flushPage();
  return pages.length > 0 ? pages : [clean];
}

/**
 * Keeps streaming interim captions within a comfortable 1-2 line viewport by advancing to the active
 * trailing phrase page as a continuous monologue grows, preventing vertical box bloat or height jumps.
 */
export function windowLiveSubtitleText(
  text: string,
  maxLines = 2,
  maxCharsPerLine = 42
): string {
  const pages = paginateSubtitleText(text, maxLines, maxCharsPerLine);
  return pages[pages.length - 1] ?? sanitizeSubtitleText(text);
}

export function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const minutes = Math.floor((safe % 3600000) / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
}

export function formatVttTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const minutes = Math.floor((safe % 3600000) / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function formatCueText(entry: TranscriptEntry, includeTranslation: boolean): string {
  const primary = sanitizeSubtitleText(entry.text);
  if (includeTranslation && entry.translatedText) {
    const translated = sanitizeSubtitleText(entry.translatedText);
    if (translated && translated !== primary) {
      return `${primary}\n${translated}`;
    }
  }
  return primary;
}

export function exportTranscriptToSrt(
  entries: readonly TranscriptEntry[],
  options: { includeTranslation?: boolean; includeEstimatedNotice?: boolean } = {}
): string {
  const includeTranslation = options.includeTranslation ?? true;
  const normalized = normalizeEntriesTiming(entries);
  const blocks: string[] = [];

  normalized.forEach((entry, idx) => {
    const start = formatSrtTimestamp(entry.startMs);
    const end = formatSrtTimestamp(Math.max(entry.endMs, entry.startMs + 800));
    const text = formatCueText(entry, includeTranslation);
    blocks.push(`${idx + 1}\n${start} --> ${end}\n${text}`);
  });

  if (options.includeEstimatedNotice && entries.some((e) => e.estimatedTiming)) {
    // SRT does not have a standard header comment, so keep valid SRT cues only.
  }

  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

export function exportTranscriptToVtt(
  entries: readonly TranscriptEntry[],
  options: { includeTranslation?: boolean } = {}
): string {
  const includeTranslation = options.includeTranslation ?? true;
  const normalized = normalizeEntriesTiming(entries);
  const hasEstimated = entries.some((e) => e.estimatedTiming);
  const headerLines = ['WEBVTT'];
  if (hasEstimated) {
    headerLines.push(
      'NOTE Generated by CinemaFlow. Timestamps are estimated from live audio capture and may not be frame-accurate.'
    );
  }

  const cues = normalized.map((entry, idx) => {
    const start = formatVttTimestamp(entry.startMs);
    const end = formatVttTimestamp(Math.max(entry.endMs, entry.startMs + 800));
    const text = formatCueText(entry, includeTranslation);
    return `${idx + 1}\n${start} --> ${end}\n${text}`;
  });

  return [headerLines.join('\n\n'), ...cues].join('\n\n') + '\n';
}

export function exportTranscriptToTxt(
  entries: readonly TranscriptEntry[],
  options: { includeTimestamps?: boolean; includeTranslation?: boolean } = {}
): string {
  const includeTimestamps = options.includeTimestamps ?? true;
  const includeTranslation = options.includeTranslation ?? true;
  const hasEstimated = entries.some((e) => e.estimatedTiming);

  const lines = entries.map((entry) => {
    const text = formatCueText(entry, includeTranslation).replace(/\n/g, ' | ');
    if (!includeTimestamps) return text;
    return `[${formatVttTimestamp(entry.startMs)}] ${text}`;
  });

  const header = hasEstimated
    ? '# CinemaFlow Transcript (Timestamps are estimated from live playback/capture)\n\n'
    : '';
  return header + lines.join('\n') + (lines.length > 0 ? '\n' : '');
}

function normalizeEntriesTiming(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  if (entries.length === 0) return [];
  const baseStart = entries[0]?.startMs ?? 0;
  // If timestamps look like epoch timestamps or large capture offsets relative to session start, normalize safely
  const shouldNormalizeEpoch = baseStart > 1_000_000_000_000;
  return entries.map((entry) => ({
    ...entry,
    startMs: shouldNormalizeEpoch ? Math.max(0, entry.startMs - baseStart) : entry.startMs,
    endMs: shouldNormalizeEpoch ? Math.max(0, entry.endMs - baseStart) : entry.endMs,
  }));
}

