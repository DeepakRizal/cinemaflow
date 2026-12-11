import { GEMINI_LIVE_SAMPLE_RATE, type RawMediaMetadata } from '@cinemaflow/shared';
import { getActiveAudioTrackId, probeAheadMediaEligibility } from './media-source.js';

function getMetaContent(selectors: string[]): string | undefined {
  for (const sel of selectors) {
    const el = document.querySelector<HTMLMetaElement>(sel);
    const val = el?.content?.trim();
    if (val) return val.slice(0, 400);
  }
  return undefined;
}

function extractImdbHint(): string | undefined {
  const metaImdb = getMetaContent(['meta[property="imdb:id"]', 'meta[name="imdb:id"]']);
  if (metaImdb && /^tt\d{6,10}$/i.test(metaImdb)) return metaImdb.toLowerCase();

  const urlMatch = window.location.href.match(/tt\d{6,10}/i);
  return urlMatch ? urlMatch[0].toLowerCase() : undefined;
}

function extractTmdbHint(): string | undefined {
  const metaTmdb = getMetaContent(['meta[property="tmdb:id"]', 'meta[name="tmdb:id"]']);
  if (metaTmdb && /^\d+$/.test(metaTmdb)) return metaTmdb;

  return undefined;
}

function extractJsonLdSummary(): RawMediaMetadata['jsonLdSummary'] | undefined {
  const scripts = document.querySelectorAll<HTMLScriptElement>(
    'script[type="application/ld+json"]'
  );
  for (let i = 0; i < Math.min(scripts.length, 6); i++) {
    const raw = scripts[i]?.textContent?.trim();
    if (!raw || raw.length > 64_000) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const typeStr = String(obj['@type'] ?? '').trim();
        if (!/Movie|TVEpisode|TVSeries|VideoObject/i.test(typeStr)) continue;

        const partOfSeries = obj.partOfSeries as Record<string, unknown> | undefined;
        const partOfSeason = obj.partOfSeason as Record<string, unknown> | undefined;
        const sameAs = String(obj.sameAs ?? obj.url ?? '');
        const imdbMatch = sameAs.match(/tt\d{6,10}/i);
        const tmdbMatch = sameAs.match(/themoviedb\.org\/(?:movie|tv)\/(\d+)/i);

        const seasonNum = Number(obj.seasonNumber ?? partOfSeason?.seasonNumber);
        const episodeNum = Number(obj.episodeNumber);

        return {
          type: typeStr.slice(0, 64),
          name: typeof obj.name === 'string' ? obj.name.slice(0, 400) : undefined,
          seriesName:
            typeof partOfSeries?.name === 'string'
              ? partOfSeries.name.slice(0, 400)
              : undefined,
          datePublished:
            typeof obj.datePublished === 'string'
              ? obj.datePublished.slice(0, 64)
              : undefined,
          seasonNumber: Number.isInteger(seasonNum) && seasonNum >= 0 ? seasonNum : undefined,
          episodeNumber: Number.isInteger(episodeNum) && episodeNum >= 0 ? episodeNum : undefined,
          imdbId: imdbMatch ? imdbMatch[0].toLowerCase() : undefined,
          tmdbId: tmdbMatch?.[1],
        };
      }
    } catch {
      // Ignore malformed JSON-LD script blocks cleanly
    }
  }
  return undefined;
}

function extractPlayerTitle(video: HTMLVideoElement | null): string | undefined {
  const directAttr =
    video?.getAttribute('aria-label') ||
    video?.getAttribute('data-title') ||
    video?.getAttribute('title');
  if (directAttr?.trim()) return directAttr.trim().slice(0, 400);

  const candidates = [
    '[data-media-title]',
    '[data-title]',
    '[class*="player-title" i]',
    '[class*="video-title" i]',
    '[class*="movie-title" i]',
    'main h1',
    'article h1',
    'h1',
  ];
  for (const sel of candidates) {
    const el = document.querySelector<HTMLElement>(sel);
    const txt = el?.textContent?.replace(/\s+/g, ' ').trim();
    if (txt && txt.length >= 2 && txt.length <= 250) {
      return txt;
    }
  }
  return undefined;
}

export function collectRawMediaMetadata(video: HTMLVideoElement | null): RawMediaMetadata {
  const src = video?.currentSrc || video?.src || '';
  let filename: string | undefined;
  if (src && !src.startsWith('blob:') && !src.startsWith('mediasource:')) {
    try {
      const parsed = new URL(src, window.location.href);
      const lastSeg = decodeURIComponent(parsed.pathname.split('/').pop() ?? '').trim();
      if (lastSeg && lastSeg.length <= 300) {
        filename = lastSeg;
      }
    } catch {
      // ignore invalid URL
    }
  }

  const audioTrackId = video ? getActiveAudioTrackId(video) : 'default';
  const htmlLang = document.documentElement?.lang?.trim();
  const durationMs =
    video && Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1000)
      : undefined;

  return {
    pageTitle: document.title ? document.title.slice(0, 400) : undefined,
    ogTitle: getMetaContent(['meta[property="og:title"]', 'meta[name="twitter:title"]']),
    ogType: getMetaContent(['meta[property="og:type"]']),
    releaseDate: getMetaContent([
      'meta[property="video:release_date"]',
      'meta[property="og:video:release_date"]',
    ]),
    playerTitle: extractPlayerTitle(video),
    filename,
    pageUrl: window.location.href.slice(0, 1500),
    mediaUrl: src ? src.slice(0, 1500) : undefined,
    imdbIdHint: extractImdbHint(),
    tmdbIdHint: extractTmdbHint(),
    durationMs,
    audioLanguage:
      audioTrackId && audioTrackId !== 'default'
        ? audioTrackId.slice(0, 32)
        : htmlLang
          ? htmlLang.slice(0, 32)
          : undefined,
    jsonLdSummary: extractJsonLdSummary(),
  };
}

function int16ToBase64(pcm16: Int16Array): string {
  const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function sampleCorsMediaAudioWindows(params: {
  video: HTMLVideoElement | null;
  windowStartsMs: readonly number[];
  windowDurationMs?: number;
}): Promise<{
  supported: boolean;
  reason?: string;
  windows: Array<{ windowStartMs: number; durationMs: number; pcm16Base64: string }>;
}> {
  const { video, windowStartsMs, windowDurationMs = 10_000 } = params;
  if (!video) {
    return {
      supported: false,
      reason: 'No active HTML5 video element.',
      windows: [],
    };
  }
  const eligibility = await probeAheadMediaEligibility(video);
  if (!eligibility.supported) {
    return {
      supported: false,
      reason: eligibility.reason || 'Media stream does not allow CORS decoding.',
      windows: [],
    };
  }

  const src = video.currentSrc || video.src;
  try {
    let arrayBuf: ArrayBuffer;
    if (eligibility.kind === 'hls_cors' && eligibility.hlsSegments?.length) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      const limitBytes = 90 * 1024 * 1024;
      for (const seg of eligibility.hlsSegments.slice(0, 16)) {
        const res = await fetch(seg.url, { mode: 'cors' });
        if (!res.ok) throw new Error(`HLS fetch HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        total += bytes.byteLength;
        if (total > limitBytes) break;
        chunks.push(bytes);
      }
      const joined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        joined.set(c, off);
        off += c.byteLength;
      }
      arrayBuf = joined.buffer;
    } else {
      const res = await fetch(src, src.startsWith('blob:') ? undefined : { mode: 'cors' });
      if (!res.ok) {
        return { supported: false, reason: `HTTP ${res.status}`, windows: [] };
      }
      const len = Number.parseInt(res.headers.get('content-length') ?? '', 10);
      if (Number.isFinite(len) && len > 160 * 1024 * 1024) {
        return {
          supported: false,
          reason: 'Media file exceeds browser memory budget; falling back to playback sampling.',
          windows: [],
        };
      }
      arrayBuf = await res.arrayBuffer();
    }

    const audioCtx = new AudioContext();
    let decoded: AudioBuffer;
    try {
      decoded = await audioCtx.decodeAudioData(arrayBuf);
    } finally {
      await audioCtx.close().catch(() => {});
    }

    const totalMs = Math.round(decoded.duration * 1000);
    const outWindows: Array<{ windowStartMs: number; durationMs: number; pcm16Base64: string }> =
      [];

    for (const rawStart of windowStartsMs.slice(0, 4)) {
      const startMs = Math.max(0, Math.min(Math.max(0, totalMs - 2500), rawStart));
      const durMs = Math.min(windowDurationMs, Math.max(0, totalMs - startMs));
      if (durMs < 2000) continue;

      const durSec = durMs / 1000;
      const targetFrames = Math.ceil(durSec * GEMINI_LIVE_SAMPLE_RATE);
      const offline = new OfflineAudioContext(1, targetFrames, GEMINI_LIVE_SAMPLE_RATE);
      const srcNode = offline.createBufferSource();
      srcNode.buffer = decoded;
      srcNode.connect(offline.destination);
      srcNode.start(0, startMs / 1000, durSec);
      const rendered = await offline.startRendering();
      const ch0 = rendered.getChannelData(0);

      const pcm16 = new Int16Array(ch0.length);
      for (let i = 0; i < ch0.length; i++) {
        const clamped = Math.max(-1, Math.min(1, ch0[i] ?? 0));
        pcm16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      }

      outWindows.push({
        windowStartMs: Math.round(startMs),
        durationMs: Math.round(durMs),
        pcm16Base64: int16ToBase64(pcm16),
      });
    }

    return {
      supported: outWindows.length > 0,
      windows: outWindows,
    };
  } catch (err) {
    return {
      supported: false,
      reason: err instanceof Error ? err.message : 'Unable to decode CORS audio windows.',
      windows: [],
    };
  }
}
