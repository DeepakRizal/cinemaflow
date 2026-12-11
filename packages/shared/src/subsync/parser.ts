import type { SubtitleCue, SubtitleSourceKind } from '../schemas.js';
import { formatSrtTimestamp, formatVttTimestamp, sanitizeSubtitleText } from '../subtitle/format.js';

export type SubtitleFileFormat = 'srt' | 'vtt' | 'ass';

export interface ParsedSubtitleResult {
  format: SubtitleFileFormat;
  cues: SubtitleCue[];
  warnings: string[];
  originalCueCount: number;
}

const MAX_SUBTITLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MB DoS safety limit

/**
 * Safely decodes raw subtitle file bytes supporting UTF-8 (with/without BOM),
 * UTF-16LE, UTF-16BE, and legacy Windows-1252/Latin-1 encodings.
 */
export function decodeSubtitleBytes(input: Uint8Array): string {
  if (input.byteLength > MAX_SUBTITLE_FILE_BYTES) {
    throw new Error(`Subtitle file exceeds maximum safe size (${MAX_SUBTITLE_FILE_BYTES} bytes).`);
  }
  if (input.byteLength >= 2) {
    if (input[0] === 0xff && input[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(input.subarray(2));
    }
    if (input[0] === 0xfe && input[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(input.subarray(2));
    }
  }
  const hasUtf8Bom =
    input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf;
  const slice = hasUtf8Bom ? input.subarray(3) : input;

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(slice);
  } catch {
    return new TextDecoder('windows-1252').decode(slice);
  }
}

function stripUntrustedSubtitleMarkup(rawLine: string): string {
  // Never execute scripts/styles or HTML: remove script/style blocks completely, then tags & ASS overrides
  const withoutDangerousBlocks = rawLine
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const withoutAssOverrides = withoutDangerousBlocks.replace(/\{\\[^}]*\}/g, '');
  const withoutTags = withoutAssOverrides.replace(/<[^>]+>/g, '');
  return sanitizeSubtitleText(withoutTags);
}

function parseTimestampMs(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  // Matches H:MM:SS.mmm, MM:SS.mmm, or SS.mmm (with 1-3 fractional digits)
  const parts = clean.split(':');
  let hours = 0;
  let minutes = 0;
  let seconds = 0;

  if (parts.length === 3) {
    hours = Number.parseInt(parts[0]!, 10);
    minutes = Number.parseInt(parts[1]!, 10);
    seconds = Number.parseFloat(parts[2]!);
  } else if (parts.length === 2) {
    minutes = Number.parseInt(parts[0]!, 10);
    seconds = Number.parseFloat(parts[1]!);
  } else {
    return null;
  }

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    hours < 0 ||
    minutes < 0 ||
    minutes >= 60 ||
    seconds < 0 ||
    seconds >= 60
  ) {
    return null;
  }

  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

function parseAssTimestampMs(raw: string): number | null {
  // H:MM:SS.cc (centiseconds)
  const m = /^(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3})$/.exec(raw.trim());
  if (!m) return parseTimestampMs(raw);
  const h = Number.parseInt(m[1]!, 10);
  const min = Number.parseInt(m[2]!, 10);
  const sec = Number.parseInt(m[3]!, 10);
  const fracRaw = m[4]!;
  const ms =
    fracRaw.length === 2
      ? Number.parseInt(fracRaw, 10) * 10
      : fracRaw.length === 1
        ? Number.parseInt(fracRaw, 10) * 100
        : Number.parseInt(fracRaw.slice(0, 3), 10);
  return (h * 3600 + min * 60 + sec) * 1000 + ms;
}

function normalizeParsedLines(rawLines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of rawLines) {
    const clean = stripUntrustedSubtitleMarkup(line);
    if (clean) out.push(clean);
  }
  return out.slice(0, 4);
}

function parseSrtOrVttBlocks(
  text: string,
  format: 'srt' | 'vtt',
  opts: { mediaKey: string; audioTrackId: string; language: string; source: SubtitleSourceKind }
): { cues: SubtitleCue[]; warnings: string[]; originalCueCount: number } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  const warnings: string[] = [];
  let originalCueCount = 0;

  for (const rawBlock of blocks) {
    const trimmedBlock = rawBlock.trim();
    if (!trimmedBlock) continue;

    if (
      format === 'vtt' &&
      (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(trimmedBlock))
    ) {
      continue;
    }

    const lines = trimmedBlock.split('\n');
    const timingLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingLineIdx === -1) continue;

    originalCueCount += 1;
    const timingLine = lines[timingLineIdx]!;
    const arrowParts = timingLine.split('-->');
    if (arrowParts.length !== 2) {
      warnings.push(`Skipped malformed timing line: ${timingLine.slice(0, 40)}`);
      continue;
    }

    const startMs = parseTimestampMs(arrowParts[0]!);
    const endToken = arrowParts[1]!.trim().split(/\s+/)[0] ?? '';
    const endMs = parseTimestampMs(endToken);

    if (startMs === null || endMs === null || endMs <= startMs) {
      warnings.push(`Skipped invalid cue timestamps at index ${originalCueCount}`);
      continue;
    }

    const cueTextLines = normalizeParsedLines(lines.slice(timingLineIdx + 1));
    if (cueTextLines.length === 0) continue;

    const joinedText = cueTextLines.join(' ');
    cues.push({
      id: `sub-${startMs}-${cues.length}`,
      mediaKey: opts.mediaKey,
      audioTrackId: opts.audioTrackId,
      startMs,
      endMs,
      text: joinedText,
      lines: cueTextLines,
      language: opts.language,
      estimatedTiming: false,
      source: opts.source,
    });
  }

  return { cues, warnings, originalCueCount };
}

function parseAssDocument(
  text: string,
  opts: { mediaKey: string; audioTrackId: string; language: string; source: SubtitleSourceKind }
): { cues: SubtitleCue[]; warnings: string[]; originalCueCount: number } {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false;
  let formatFields: string[] = [];
  const cues: SubtitleCue[] = [];
  const warnings: string[] = [];
  let originalCueCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = line.toLowerCase() === '[events]';
      continue;
    }

    if (!inEvents) continue;

    if (line.toLowerCase().startsWith('format:')) {
      formatFields = line
        .slice(7)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      continue;
    }

    if (line.toLowerCase().startsWith('dialogue:')) {
      originalCueCount += 1;
      const body = line.slice(9).trimStart();
      const fieldCount = formatFields.length > 0 ? formatFields.length : 10;
      const parts: string[] = [];
      let cursor = 0;

      for (let f = 0; f < fieldCount - 1; f++) {
        const comma = body.indexOf(',', cursor);
        if (comma === -1) break;
        parts.push(body.slice(cursor, comma).trim());
        cursor = comma + 1;
      }
      parts.push(body.slice(cursor));

      const startIdx = formatFields.indexOf('start');
      const endIdx = formatFields.indexOf('end');
      const nameIdx = formatFields.indexOf('name');
      const textIdx = formatFields.indexOf('text');
      const rawStart = parts[startIdx >= 0 ? startIdx : 1] ?? '';
      const rawEnd = parts[endIdx >= 0 ? endIdx : 2] ?? '';
      const rawSpeaker = nameIdx >= 0 ? (parts[nameIdx] ?? '').trim() : '';
      const rawText = parts[textIdx >= 0 ? textIdx : parts.length - 1] ?? '';

      // Skip vector drawing commands ({\p1}...{\p0})
      if (/\{\\p[1-9]\d*\}/.test(rawText)) continue;

      const startMs = parseAssTimestampMs(rawStart);
      const endMs = parseAssTimestampMs(rawEnd);
      if (startMs === null || endMs === null || endMs <= startMs) {
        warnings.push(`Skipped invalid ASS dialogue line ${originalCueCount}`);
        continue;
      }

      const splitLines = normalizeParsedLines(rawText.split(/\\N|\\n/g));
      if (splitLines.length === 0) continue;

      cues.push({
        id: `ass-${startMs}-${cues.length}`,
        mediaKey: opts.mediaKey,
        audioTrackId: opts.audioTrackId,
        startMs,
        endMs,
        text: splitLines.join(' '),
        lines: splitLines,
        language: opts.language,
        ...(rawSpeaker ? { speaker: rawSpeaker.slice(0, 32) } : {}),
        estimatedTiming: false,
        source: opts.source,
      });
    }
  }

  return { cues, warnings, originalCueCount };
}

function finalizeParsedCues(cues: SubtitleCue[]): SubtitleCue[] {
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: SubtitleCue[] = [];

  for (const cue of sorted) {
    const prev = out[out.length - 1];
    if (prev) {
      // Deduplicate identical consecutive text within 250ms
      if (prev.text === cue.text && Math.abs(prev.startMs - cue.startMs) <= 250) {
        prev.endMs = Math.max(prev.endMs, cue.endMs);
        continue;
      }
      // Trim minor authoring overlaps cleanly while preserving dual simultaneous speakers when distinct
      if (cue.startMs < prev.endMs) {
        if (cue.startMs - prev.startMs >= 250) {
          prev.endMs = Math.max(prev.startMs + 200, cue.startMs - 20);
        } else {
          // Near-simultaneous overlapping line (e.g. dual speaker): merge onto 2 lines safely
          const mergedLines = [...prev.lines, ...cue.lines].slice(0, 4);
          prev.lines = mergedLines;
          prev.text = mergedLines.join(' ');
          prev.endMs = Math.max(prev.endMs, cue.endMs);
          continue;
        }
      }
    }

    out.push({
      ...cue,
      id: `cue-${cue.startMs}-${out.length}`,
    });
  }

  return out;
}

export function detectSubtitleFormat(text: string): SubtitleFileFormat {
  const sample = text.replace(/^\uFEFF/, '').trimStart().slice(0, 500);
  if (/^WEBVTT\b/i.test(sample)) return 'vtt';
  if (/^\[Script Info\]/i.test(sample) || /^\[Events\]/im.test(sample)) return 'ass';
  return 'srt';
}

export function parseSubtitleDocument(
  rawInput: string | Uint8Array,
  options: {
    mediaKey?: string;
    audioTrackId?: string;
    language?: string;
    source?: SubtitleSourceKind;
    hintFormat?: SubtitleFileFormat;
  } = {}
): ParsedSubtitleResult {
  const text =
    typeof rawInput === 'string'
      ? rawInput
      : decodeSubtitleBytes(rawInput);

  if (text.length > MAX_SUBTITLE_FILE_BYTES) {
    throw new Error(`Subtitle document exceeds maximum safe size (${MAX_SUBTITLE_FILE_BYTES} bytes).`);
  }

  const format = options.hintFormat ?? detectSubtitleFormat(text);
  const opts = {
    mediaKey: options.mediaKey ?? 'external-subtitle',
    audioTrackId: options.audioTrackId ?? 'default',
    language: options.language ?? 'und',
    source: options.source ?? ('downloaded_subtitle' as SubtitleSourceKind),
  };

  const rawResult =
    format === 'ass'
      ? parseAssDocument(text, opts)
      : parseSrtOrVttBlocks(text, format, opts);

  return {
    format,
    cues: finalizeParsedCues(rawResult.cues),
    warnings: rawResult.warnings,
    originalCueCount: rawResult.originalCueCount,
  };
}

export function exportCuesToSrt(cues: readonly SubtitleCue[]): string {
  return (
    cues
      .map((cue, idx) => {
        const start = formatSrtTimestamp(cue.startMs);
        const end = formatSrtTimestamp(Math.max(cue.startMs + 250, cue.endMs));
        const body = (cue.lines.length > 0 ? cue.lines : [cue.text]).join('\n');
        return `${idx + 1}\n${start} --> ${end}\n${body}`;
      })
      .join('\n\n') + (cues.length > 0 ? '\n' : '')
  );
}

export function exportCuesToVtt(cues: readonly SubtitleCue[]): string {
  const blocks = cues.map((cue, idx) => {
    const start = formatVttTimestamp(cue.startMs);
    const end = formatVttTimestamp(Math.max(cue.startMs + 250, cue.endMs));
    const body = (cue.lines.length > 0 ? cue.lines : [cue.text]).join('\n');
    return `${idx + 1}\n${start} --> ${end}\n${body}`;
  });
  return ['WEBVTT', ...blocks].join('\n\n') + '\n';
}
