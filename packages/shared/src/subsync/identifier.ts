import type { NormalizedMediaIdentity, RawMediaMetadata } from '../schemas.js';

const RELEASE_TAG_RE =
  /\b(1080p|720p|2160p|4k|uhd|hdr10?|dv|hd|fhd|sd|web-?dl|webrip|bluray|blu-ray|bdrip|brrip|hdrip|dvdrip|cam|ts|hdcam|x264|x265|h\.?264|h\.?265|hevc|av1|aac|ac3|ddp5\.1|atmos|remux|proper|repack|extended|directors?\.?cut|unrated|theatrical)\b/gi;

const SITE_NOISE_RE =
  /\b(watch|stream|online|free|download|full\s+movie|hd\s+quality|subtitled|eng\s+sub|hindi\s+dubbed|dual\s+audio|yts|yify|rarbg|psa|galaxy|123movies|fmovies|soap2day|solarmovies?|watchluna|flixhq|putlocker)\b/gi;

const SEASON_EPISODE_PATTERNS = [
  /\bs(?:eason)?\s*(\d{1,2})\s*[.\-_\s]*e(?:pisode)?\s*(\d{1,3})\b/i,
  /\b(\d{1,2})x(\d{1,3})\b/i,
  /\bseason\s*(\d{1,2}).*?\bepisode\s*(\d{1,3})\b/i,
];

function extractYear(raw: string): { year?: number; stripped: string } {
  // Match parenthesized/bracketed year or separator-bounded trailing year (e.g. "Inception (2010)", "Dune.2021.1080p")
  const bracketed = raw.match(/[[(](19\d{2}|20\d{2})[\])]/);
  if (bracketed) {
    const year = Number.parseInt(bracketed[1]!, 10);
    return {
      year,
      stripped: raw.replace(bracketed[0], ' '),
    };
  }
  const trailing = raw.match(/(?:^|[\s._-])(19\d{2}|20\d{2})(?=[\s._-]|$)/g);
  if (trailing && trailing.length > 0) {
    const lastMatch = trailing[trailing.length - 1]!.trim();
    const year = Number.parseInt(lastMatch, 10);
    // Avoid stripping year if title is ONLY that year or e.g. "2001 A Space Odyssey" unless at end / followed by release tags
    const idx = raw.lastIndexOf(lastMatch);
    if (idx > 2) {
      return {
        year,
        stripped: raw.slice(0, idx) + ' ' + raw.slice(idx + lastMatch.length),
      };
    }
  }
  return { stripped: raw };
}

function cleanRawTitle(raw: string): {
  cleanTitle: string;
  year?: number;
  season?: number;
  episode?: number;
  releaseTags: string[];
} {
  let working = raw
    .replace(/\.[a-z0-9]{2,4}$/i, '') // strip file extensions (.mp4, .mkv)
    .replace(/\s+(?:[-–—|•])\s+[^-–—|•]{2,40}$/, '') // strip trailing " - SiteName" / "| SiteName"
    .replace(/[_]+/g, ' ');

  const tagsFound = new Set<string>();
  const tagMatches = working.match(RELEASE_TAG_RE);
  if (tagMatches) {
    for (const t of tagMatches) {
      tagsFound.add(t.toLowerCase());
    }
  }

  let season: number | undefined;
  let episode: number | undefined;
  for (const pat of SEASON_EPISODE_PATTERNS) {
    const m = pat.exec(working);
    if (m) {
      season = Number.parseInt(m[1]!, 10);
      episode = Number.parseInt(m[2]!, 10);
      working = working.slice(0, m.index) + ' ' + working.slice(m.index + m[0].length);
      break;
    }
  }

  // Replace dots used as word separators in filenames (e.g. "The.Dark.Knight.2008.1080p")
  if (!working.includes(' ') && working.includes('.')) {
    working = working.replace(/\./g, ' ');
  }

  working = working.replace(RELEASE_TAG_RE, ' ').replace(SITE_NOISE_RE, ' ');

  const yr = extractYear(working);
  working = yr.stripped;

  // Remove empty brackets/parens and trailing dash clutter
  const cleanTitle = working
    .replace(/[[(]\s*[\])]/g, ' ')
    .replace(/^[\s\-:|–—]+|[\s\-:|–—]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return {
    cleanTitle,
    year: yr.year,
    season,
    episode,
    releaseTags: Array.from(tagsFound),
  };
}

const GENERIC_TITLES_RE =
  /^(?:video\s*player|media\s*player|html5\s*player|jw\s*player|plyr|video|movie|player|embed(?:\s*player)?|server\s*\d*|stream|live|master|index|playlist|chunklist|manifest|videoplayback|default|untitled|home|watch|unknown)$/i;

function isGenericOrOpaqueTitle(title: string): boolean {
  const t = title.trim();
  if (t.length < 2) return true;
  if (GENERIC_TITLES_RE.test(t)) return true;
  if (/^\d+$/.test(t)) return true;
  // Opaque CDN filenames/hashes lacking spaces (e.g. "f82a91c3d04b", "v1a2b3c4")
  if (!t.includes(' ') && t.length >= 10 && /^[a-z0-9_-]+$/i.test(t) && /\d{3,}/.test(t)) {
    return true;
  }
  return false;
}

function extractTitleFromUrlSlug(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname
      .split('/')
      .map((s) => decodeURIComponent(s).trim())
      .filter((s) => s.length >= 3 && !/^(movies?|tv|series|watch|embed|stream|v|player)$/i.test(s));
    const slug = segments[segments.length - 1];
    if (!slug) return undefined;
    const spaced = slug
      .replace(/^watch[-_]+/i, '')
      .replace(/[-_]+(?:online|free|full[-_]?movie)(?:[-_]+|$).*/i, '')
      .replace(/[-_]+\d{4,}$/, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (!spaced || isGenericOrOpaqueTitle(spaced)) return undefined;
    return spaced;
  } catch {
    return undefined;
  }
}

function extractImdbFromAny(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (!v) continue;
    const m = /\b(tt\d{7,9})\b/i.exec(v);
    if (m) return m[1]!.toLowerCase();
  }
  return undefined;
}

function extractTmdbFromAny(...values: Array<string | undefined>): number | undefined {
  for (const v of values) {
    if (!v) continue;
    const m = /(?:themoviedb\.org\/(?:movie|tv)\/|tmdb[_=:/-]?)(\d{2,9})/i.exec(v);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return undefined;
}

/**
 * Deterministically extracts and normalizes movie/TV episode identity from legitimate
 * page/DOM/JSON-LD/player metadata, calculating calibrated confidence before optional
 * Gemini disambiguation.
 */
export function normalizeMediaMetadata(raw: RawMediaMetadata): NormalizedMediaIdentity {
  const evidence: string[] = [];
  const allTags = new Set<string>();

  const imdbId = extractImdbFromAny(
    raw.jsonLdSummary?.imdbId,
    raw.imdbIdHint,
    raw.pageUrl,
    raw.tabTitle,
    raw.pageTitle
  );
  if (imdbId) evidence.push(`imdb:${imdbId}`);

  const tmdbId = extractTmdbFromAny(
    raw.jsonLdSummary?.tmdbId,
    raw.tmdbIdHint,
    raw.pageUrl
  );
  if (tmdbId) evidence.push(`tmdb:${tmdbId}`);

  const slugTitle = extractTitleFromUrlSlug(raw.pageUrl);
  const candidateStrings = [
    raw.jsonLdSummary?.seriesName && raw.jsonLdSummary?.name
      ? raw.jsonLdSummary.seriesName
      : raw.jsonLdSummary?.name,
    raw.ogTitle,
    raw.tabTitle,
    raw.pageTitle,
    raw.playerTitle,
    raw.filename,
    slugTitle,
  ].filter((s): s is string => Boolean(s && s.trim()));

  let bestTitle = '';
  let bestYear: number | undefined;
  let bestSeason = raw.jsonLdSummary?.seasonNumber ?? raw.seasonHint;
  let bestEpisode = raw.jsonLdSummary?.episodeNumber ?? raw.episodeHint;

  for (const src of candidateStrings) {
    const parsed = cleanRawTitle(src);
    parsed.releaseTags.forEach((t) => allTags.add(t));
    if (!bestTitle && !isGenericOrOpaqueTitle(parsed.cleanTitle)) {
      bestTitle = parsed.cleanTitle;
    }
    if (bestYear === undefined && parsed.year !== undefined) {
      bestYear = parsed.year;
    }
    if (bestSeason === undefined && parsed.season !== undefined) {
      bestSeason = parsed.season;
    }
    if (bestEpisode === undefined && parsed.episode !== undefined) {
      bestEpisode = parsed.episode;
    }
  }

  if (!bestYear && (raw.jsonLdSummary?.datePublished || raw.releaseDate)) {
    const yMatch = /\b(19\d{2}|20\d{2})\b/.exec(
      raw.jsonLdSummary?.datePublished ?? raw.releaseDate ?? ''
    );
    if (yMatch) bestYear = Number.parseInt(yMatch[1]!, 10);
  }

  if (raw.filename) {
    cleanRawTitle(raw.filename).releaseTags.forEach((t) => allTags.add(t));
  }

  const hasEpisodeNumbers = bestSeason !== undefined && bestEpisode !== undefined;
  const isEpisodeType =
    hasEpisodeNumbers ||
    /episode/i.test(raw.jsonLdSummary?.type ?? '') ||
    /episode/i.test(raw.ogType ?? '');
  const mediaType = isEpisodeType ? 'episode' : bestTitle ? 'movie' : 'unknown';

  const episodeTitle =
    mediaType === 'episode' &&
    raw.jsonLdSummary?.seriesName &&
    raw.jsonLdSummary?.name &&
    raw.jsonLdSummary.name !== raw.jsonLdSummary.seriesName
      ? raw.jsonLdSummary.name
      : undefined;

  if (raw.jsonLdSummary?.name) evidence.push('json-ld');
  if (raw.ogTitle) evidence.push('open-graph');
  if (raw.filename) evidence.push('filename');
  if (bestYear) evidence.push(`year:${bestYear}`);
  if (hasEpisodeNumbers) evidence.push(`S${bestSeason}E${bestEpisode}`);
  const slugAgrees =
    Boolean(slugTitle && bestTitle) &&
    slugTitle!.toLowerCase().includes(bestTitle.toLowerCase());
  if (slugAgrees) evidence.push('url-slug');

  // Compute honest deterministic confidence
  let confidence = 0.25;
  if (bestTitle.length >= 2) confidence += 0.25;
  if (imdbId || tmdbId) confidence += 0.35;
  if (bestYear) confidence += 0.12;
  if (raw.jsonLdSummary?.name || raw.ogTitle) confidence += 0.1;
  if (slugAgrees) confidence += 0.08;
  if (hasEpisodeNumbers) confidence += 0.08;
  // Penalize very short single-token weak titles lacking structured IDs or slug corroboration
  const wordCount = bestTitle.split(/\s+/).filter(Boolean).length;
  if (!imdbId && !tmdbId && !bestYear && !slugAgrees && wordCount <= 1 && bestTitle.length <= 4) {
    confidence -= 0.2;
  }
  confidence = Math.max(0.05, Math.min(0.99, Number(confidence.toFixed(2))));

  const needsUserConfirmation =
    bestTitle.length < 2 || (confidence < 0.48 && !imdbId && !tmdbId);

  return {
    title: bestTitle || 'Unknown Video',
    originalQuery: candidateStrings[0],
    year: bestYear,
    mediaType,
    season: bestSeason,
    episode: bestEpisode,
    episodeTitle,
    imdbId,
    tmdbId,
    releaseTags: Array.from(allTags),
    durationMs: raw.durationMs,
    audioLanguage: raw.audioLanguage,
    confidence,
    needsUserConfirmation,
    sourceEvidence: evidence,
  };
}
