import {
  buildMediaIdentityKey,
  languagesMatch,
  normalizeLanguageBase,
  sanitizeSubtitleText,
  splitSubtitleLines,
  type SubtitleCue,
} from '@cinemaflow/shared';

const MAX_BROWSER_DECODE_BYTES = 180 * 1024 * 1024; // 180 MB safety cap

export interface MediaCapabilityProbeResult {
  hasVideo: boolean;
  mediaKey: string;
  durationMs: number;
  currentTimeMs: number;
  audioTrackId: string;
  src: string;
  nativeTrack?: {
    language: string;
    label: string;
    cues: SubtitleCue[];
    needsTranslation: boolean;
  };
  aheadAccess: {
    supported: boolean;
    kind: 'progressive_cors' | 'hls_cors' | 'none';
    reason: string;
    mediaUrl?: string;
    hlsSegments?: Array<{ url: string; durationSec: number; startSec: number }>;
  };
}

export function getActiveAudioTrackId(video: HTMLVideoElement | null): string {
  if (!video) return 'default';
  const withAudioTracks = video as HTMLVideoElement & {
    audioTracks?: ArrayLike<{ id?: string; language?: string; label?: string; enabled?: boolean }>;
  };
  const tracks = withAudioTracks.audioTracks;
  if (!tracks || tracks.length === 0) return 'default';
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (t?.enabled) {
      return `${t.language || 'und'}:${t.id || t.label || i}`;
    }
  }
  return 'default';
}

function stripVttMarkupToPlainText(raw: string): string {
  // Strip <v>, <c>, <i>, <b>, <00:00:01.000> VTT cue tags purely via regex (no innerHTML parsing)
  return sanitizeSubtitleText(raw.replace(/<[^>]+>/g, ' '));
}

async function loadTrackCuesIfReady(track: TextTrack): Promise<TextTrackCueList | null> {
  if (track.cues && track.cues.length > 0) {
    return track.cues;
  }
  if (track.mode === 'disabled') {
    track.mode = 'hidden';
    await new Promise((r) => setTimeout(r, 320));
  }
  return track.cues && track.cues.length > 0 ? track.cues : null;
}

/**
 * Priority A: Detects legitimate existing HTML5 subtitle/caption tracks matching
 * the requested subtitle or spoken language, preserving original timings and
 * preventing duplicate rendering.
 */
export async function extractNativeSubtitleTrack(params: {
  video: HTMLVideoElement;
  mediaKey: string;
  audioTrackId: string;
  sourceLanguage: string;
  targetLanguage: string;
  maxLines?: number;
}): Promise<MediaCapabilityProbeResult['nativeTrack'] | undefined> {
  const { video, mediaKey, audioTrackId, sourceLanguage, targetLanguage, maxLines = 2 } = params;
  const tracks = video.textTracks;
  if (!tracks || tracks.length === 0) return undefined;

  const candidates: Array<{ track: TextTrack; priority: number; needsTranslation: boolean }> = [];

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (!t || t.label === 'CinemaFlow AI') continue;
    if (t.kind !== 'subtitles' && t.kind !== 'captions') continue;

    const trackLang = normalizeLanguageBase(t.language);
    if (targetLanguage !== 'none' && targetLanguage !== 'auto') {
      if (trackLang && languagesMatch(trackLang, targetLanguage)) {
        candidates.push({ track: t, priority: 100, needsTranslation: false });
        continue;
      }
      if (trackLang && (sourceLanguage === 'auto' || languagesMatch(trackLang, sourceLanguage))) {
        candidates.push({ track: t, priority: 60, needsTranslation: true });
        continue;
      }
    } else if (sourceLanguage !== 'auto') {
      if (trackLang && languagesMatch(trackLang, sourceLanguage)) {
        candidates.push({ track: t, priority: 90, needsTranslation: false });
        continue;
      }
    } else if (t.mode === 'showing' || trackLang === 'en' || tracks.length === 1) {
      candidates.push({ track: t, priority: 50, needsTranslation: false });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);

  for (const candidate of candidates) {
    const cueList = await loadTrackCuesIfReady(candidate.track);
    if (!cueList || cueList.length === 0) continue;

    const extracted: SubtitleCue[] = [];
    for (let j = 0; j < cueList.length; j++) {
      const c = cueList[j] as TextTrackCue & { text?: string };
      const text = stripVttMarkupToPlainText(c.text ?? '');
      if (!text) continue;
      const startMs = Math.max(0, Math.round(c.startTime * 1000));
      const endMs = Math.max(startMs + 300, Math.round(c.endTime * 1000));
      extracted.push({
        id: `native-${startMs}-${j}`,
        mediaKey,
        audioTrackId,
        startMs,
        endMs,
        text,
        lines: splitSubtitleLines(text, maxLines, 42),
        language: candidate.track.language || 'und',
        estimatedTiming: false,
        source: 'native_track',
      });
    }

    if (extracted.length > 0) {
      // Keep native browser track disabled while CinemaFlow renders identically styled cues cleanly
      try {
        candidate.track.mode = 'disabled';
      } catch {
        // Ignore read-only tracks
      }
      return {
        language: candidate.track.language || 'und',
        label: candidate.track.label || 'Embedded Track',
        cues: extracted,
        needsTranslation: candidate.needsTranslation,
      };
    }
  }

  return undefined;
}

function parseUnencryptedHlsMediaPlaylist(
  manifestText: string,
  baseUrl: string
): Array<{ url: string; durationSec: number; startSec: number }> | null {
  if (manifestText.includes('#EXT-X-KEY') && !manifestText.includes('#EXT-X-KEY:METHOD=NONE')) {
    // Encrypted HLS — never attempt key extraction; require live fallback
    return null;
  }
  const lines = manifestText.split(/\r?\n/).map((l) => l.trim());
  const segments: Array<{ url: string; durationSec: number; startSec: number }> = [];
  let nextDuration = 0;
  let timelineSec = 0;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const val = Number.parseFloat(line.slice(8).split(',')[0] ?? '0');
      if (Number.isFinite(val) && val > 0) nextDuration = val;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#')) {
      continue;
    } else if (nextDuration > 0) {
      try {
        const segUrl = new URL(line, baseUrl).href;
        segments.push({ url: segUrl, durationSec: nextDuration, startSec: timelineSec });
        timelineSec += nextDuration;
      } catch {
        // Skip invalid URI
      }
      nextDuration = 0;
    }
  }

  return segments.length > 0 ? segments : null;
}

/**
 * Checks whether upcoming media audio can be legitimately decoded ahead of playback
 * without violating DRM, CORS, authentication, or browser security boundaries.
 */
export async function probeAheadMediaEligibility(
  video: HTMLVideoElement
): Promise<MediaCapabilityProbeResult['aheadAccess']> {
  if (video.mediaKeys) {
    return { supported: false, kind: 'none', reason: 'Live subtitles — DRM-protected stream.' };
  }
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    return {
      supported: false,
      kind: 'none',
      reason: 'Live subtitles — future audio unavailable for live/unknown duration stream.',
    };
  }

  const src = video.currentSrc || video.src;
  if (!src) {
    return {
      supported: false,
      kind: 'none',
      reason: 'Live subtitles — future audio unavailable.',
    };
  }

  if (src.startsWith('mediasource:')) {
    return {
      supported: false,
      kind: 'none',
      reason: 'Live subtitles — future audio unavailable (MediaSource stream).',
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(src, window.location.href);
  } catch {
    return { supported: false, kind: 'none', reason: 'Live subtitles — invalid media URL.' };
  }

  // Local user-selected file object URL (`blob:` backed by Blob, NOT MSE)
  if (parsedUrl.protocol === 'blob:' || parsedUrl.protocol === 'file:') {
    try {
      const res = await fetch(src);
      if (!res.ok) {
        return {
          supported: false,
          kind: 'none',
          reason: 'Live subtitles — opaque blob stream.',
        };
      }
      const size = Number(res.headers.get('content-length') ?? '0');
      if (size > MAX_BROWSER_DECODE_BYTES) {
        return {
          supported: false,
          kind: 'none',
          reason: 'Live subtitles — media exceeds safe lookahead buffer size.',
        };
      }
      return {
        supported: true,
        kind: 'progressive_cors',
        reason: 'Local or accessible prerecorded media ready.',
        mediaUrl: src,
      };
    } catch {
      return {
        supported: false,
        kind: 'none',
        reason: 'Live subtitles — future audio unavailable.',
      };
    }
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      supported: false,
      kind: 'none',
      reason: 'Live subtitles — unsupported media protocol.',
    };
  }

  // Authorized unencrypted HLS playlist
  if (parsedUrl.pathname.toLowerCase().endsWith('.m3u8')) {
    try {
      const res = await fetch(src, { mode: 'cors' });
      if (!res.ok) {
        return {
          supported: false,
          kind: 'none',
          reason: 'Live subtitles — HLS playlist blocked by CORS/auth.',
        };
      }
      const manifest = await res.text();
      if (manifest.includes('#EXT-X-STREAM-INF')) {
        // Master playlist: only follow first audio/media playlist if unencrypted
        return {
          supported: false,
          kind: 'none',
          reason: 'Live subtitles — adaptive master playlist uses live capture.',
        };
      }
      const segments = parseUnencryptedHlsMediaPlaylist(manifest, parsedUrl.href);
      if (!segments) {
        return {
          supported: false,
          kind: 'none',
          reason: 'Live subtitles — encrypted or unsupported HLS playlist.',
        };
      }
      return {
        supported: true,
        kind: 'hls_cors',
        reason: 'CORS-permitted HLS segments ready.',
        mediaUrl: parsedUrl.href,
        hlsSegments: segments,
      };
    } catch {
      return {
        supported: false,
        kind: 'none',
        reason: 'Live subtitles — future audio unavailable.',
      };
    }
  }

  // Standard HTTP/HTTPS progressive media: verify CORS permission cleanly via HEAD / tiny Range
  try {
    let headRes = await fetch(parsedUrl.href, { method: 'HEAD', mode: 'cors' }).catch(() => null);
    if (!headRes || !headRes.ok) {
      headRes = await fetch(parsedUrl.href, {
        method: 'GET',
        mode: 'cors',
        headers: { Range: 'bytes=0-1' },
      });
    }
    if (!headRes.ok) {
      return {
        supported: false,
        kind: 'none',
        reason: 'Live subtitles — media host does not allow CORS lookahead.',
      };
    }
    const len = Number(headRes.headers.get('content-length') ?? '0');
    const cr = headRes.headers.get('content-range') ?? '';
    const totalFromRange = cr.includes('/') ? Number(cr.split('/')[1] ?? '0') : 0;
    const totalBytes = totalFromRange || len;
    if (totalBytes > MAX_BROWSER_DECODE_BYTES) {
      return {
        supported: false,
        kind: 'none',
        reason: 'Live subtitles — media file exceeds safe lookahead buffer size.',
      };
    }
    return {
      supported: true,
      kind: 'progressive_cors',
      reason: 'CORS-accessible prerecorded media ready.',
      mediaUrl: parsedUrl.href,
    };
  } catch {
    return {
      supported: false,
      kind: 'none',
      reason: 'Live subtitles — future audio unavailable (CORS restricted).',
    };
  }
}

export async function probeMediaCapability(params: {
  video: HTMLVideoElement | null;
  sourceLanguage: string;
  targetLanguage: string;
  maxLines?: number;
}): Promise<MediaCapabilityProbeResult> {
  const { video, sourceLanguage, targetLanguage, maxLines } = params;
  if (!video) {
    return {
      hasVideo: false,
      mediaKey: '',
      durationMs: 0,
      currentTimeMs: 0,
      audioTrackId: 'default',
      src: '',
      aheadAccess: {
        supported: false,
        kind: 'none',
        reason: 'Live subtitles — no HTML5 video detected in frame.',
      },
    };
  }

  const src = video.currentSrc || video.src || '';
  const durationMs =
    Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
  const currentTimeMs =
    Number.isFinite(video.currentTime) && video.currentTime >= 0
      ? Math.round(video.currentTime * 1000)
      : 0;
  const audioTrackId = getActiveAudioTrackId(video);
  const mediaKey = buildMediaIdentityKey({ src, durationMs, audioTrackId });

  // Priority A: Existing subtitle/caption tracks
  const nativeTrack = await extractNativeSubtitleTrack({
    video,
    mediaKey,
    audioTrackId,
    sourceLanguage,
    targetLanguage,
    maxLines,
  });

  if (nativeTrack) {
    return {
      hasVideo: true,
      mediaKey,
      durationMs,
      currentTimeMs,
      audioTrackId,
      src,
      nativeTrack,
      aheadAccess: {
        supported: true,
        kind: 'progressive_cors',
        reason: 'Existing accurately timed subtitle track loaded.',
      },
    };
  }

  const aheadAccess = await probeAheadMediaEligibility(video);
  return {
    hasVideo: true,
    mediaKey,
    durationMs,
    currentTimeMs,
    audioTrackId,
    src,
    aheadAccess,
  };
}
