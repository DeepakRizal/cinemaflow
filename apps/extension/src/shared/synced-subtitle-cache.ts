import {
  SUBSYNC_ALGORITHM_VERSION,
  CachedSyncedSubtitleSchema,
  type CachedSyncedSubtitle,
  type NormalizedMediaIdentity,
  type SubtitleCue,
  type TimingTransform,
} from '@cinemaflow/shared';

const SYNCED_SUBTITLE_CACHE_KEY = 'cinemaflow_synced_subtitles_v1';
const MAX_SYNCED_CACHE_ENTRIES = 25;
const MAX_CUES_PER_ENTRY = 3500;

export function makeSyncedSubtitleCacheKey(params: {
  identity: NormalizedMediaIdentity;
  mediaKey?: string;
  subtitleLanguage: string;
}): string {
  const lang = (params.subtitleLanguage || 'en').trim().toLowerCase();
  const idPart = params.identity.imdbId
    ? `imdb:${params.identity.imdbId.toLowerCase()}`
    : params.identity.tmdbId
      ? `tmdb:${params.identity.tmdbId}`
      : `title:${params.identity.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')}|y:${params.identity.year ?? ''}|s:${
          params.identity.season ?? ''
        }|e:${params.identity.episode ?? ''}`;
  const durBucket = params.identity.durationMs
    ? Math.round(params.identity.durationMs / 5000)
    : 0;
  return `${idPart}|sub:${lang}|d:${durBucket}`;
}

export async function loadSyncedSubtitleCacheMap(): Promise<Record<string, CachedSyncedSubtitle>> {
  try {
    const res = await chrome.storage.local.get(SYNCED_SUBTITLE_CACHE_KEY);
    const raw = res[SYNCED_SUBTITLE_CACHE_KEY] as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') return {};

    const valid: Record<string, CachedSyncedSubtitle> = {};
    for (const [key, val] of Object.entries(raw)) {
      const parsed = CachedSyncedSubtitleSchema.safeParse(val);
      if (parsed.success && parsed.data.algorithmVersion === SUBSYNC_ALGORITHM_VERSION) {
        valid[key] = parsed.data;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export async function lookupCachedSyncedSubtitle(params: {
  identity: NormalizedMediaIdentity;
  mediaKey?: string;
  durationMs: number;
  subtitleLanguage: string;
}): Promise<CachedSyncedSubtitle | null> {
  const map = await loadSyncedSubtitleCacheMap();
  const directKey = makeSyncedSubtitleCacheKey(params);
  const direct = map[directKey];
  if (direct && isCompatibleCacheEntry(direct, params)) {
    return direct;
  }

  // Fallback check across same movie ID + subtitle language within duration tolerance
  const targetLang = (params.subtitleLanguage || 'en').trim().toLowerCase();
  for (const entry of Object.values(map)) {
    if (entry.subtitleLanguage.toLowerCase() !== targetLang) continue;
    if (isCompatibleCacheEntry(entry, params)) {
      return entry;
    }
  }
  return null;
}

function isCompatibleCacheEntry(
  entry: CachedSyncedSubtitle,
  params: {
    identity: NormalizedMediaIdentity;
    durationMs: number;
    subtitleLanguage: string;
  }
): boolean {
  if (entry.algorithmVersion !== SUBSYNC_ALGORITHM_VERSION) return false;
  if (entry.subtitleLanguage.toLowerCase() !== params.subtitleLanguage.trim().toLowerCase()) {
    return false;
  }
  if (
    params.durationMs > 0 &&
    entry.durationMs > 0 &&
    Math.abs(entry.durationMs - params.durationMs) > 3500
  ) {
    return false;
  }
  if (
    params.identity.imdbId &&
    entry.movieIdentity.imdbId &&
    params.identity.imdbId.toLowerCase() === entry.movieIdentity.imdbId.toLowerCase()
  ) {
    return true;
  }
  if (
    params.identity.tmdbId &&
    entry.movieIdentity.tmdbId &&
    params.identity.tmdbId === entry.movieIdentity.tmdbId
  ) {
    return true;
  }
  const normA = params.identity.title.trim().toLowerCase();
  const normB = entry.movieIdentity.title.trim().toLowerCase();
  if (!normA || normA !== normB) return false;
  if (
    params.identity.season !== undefined &&
    entry.movieIdentity.season !== undefined &&
    params.identity.season !== entry.movieIdentity.season
  ) {
    return false;
  }
  if (
    params.identity.episode !== undefined &&
    entry.movieIdentity.episode !== undefined &&
    params.identity.episode !== entry.movieIdentity.episode
  ) {
    return false;
  }
  return true;
}

export async function saveCachedSyncedSubtitle(params: {
  identity: NormalizedMediaIdentity;
  provider: string;
  fileId: number | string;
  releaseName: string;
  audioLanguage: string;
  subtitleLanguage: string;
  durationMs: number;
  mediaKey: string;
  timingTransform: TimingTransform;
  alignmentConfidence: number;
  cues: readonly SubtitleCue[];
}): Promise<CachedSyncedSubtitle | null> {
  try {
    const map = await loadSyncedSubtitleCacheMap();
    const cacheKey = makeSyncedSubtitleCacheKey({
      identity: params.identity,
      mediaKey: params.mediaKey,
      subtitleLanguage: params.subtitleLanguage,
    });

    const entry: CachedSyncedSubtitle = {
      cacheKey,
      movieIdentity: params.identity,
      provider: params.provider,
      fileId: params.fileId,
      releaseName: params.releaseName,
      audioLanguage: params.audioLanguage,
      subtitleLanguage: params.subtitleLanguage,
      durationMs: params.durationMs,
      fingerprint: `${params.mediaKey}:${String(params.fileId)}:${Math.round(params.durationMs / 1000)}`,
      timingTransform: params.timingTransform,
      alignmentConfidence: params.alignmentConfidence,
      algorithmVersion: SUBSYNC_ALGORITHM_VERSION,
      cues: params.cues.slice(0, MAX_CUES_PER_ENTRY),
      updatedAt: Date.now(),
    };

    map[cacheKey] = entry;

    const sorted = Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const bounded: Record<string, CachedSyncedSubtitle> = {};
    for (const [k, v] of sorted.slice(0, MAX_SYNCED_CACHE_ENTRIES)) {
      bounded[k] = v;
    }

    await chrome.storage.local.set({ [SYNCED_SUBTITLE_CACHE_KEY]: bounded });
    return entry;
  } catch {
    return null;
  }
}

export async function listCachedSyncedSubtitles(): Promise<CachedSyncedSubtitle[]> {
  const map = await loadSyncedSubtitleCacheMap();
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function clearSyncedSubtitleCache(): Promise<void> {
  await chrome.storage.local.remove(SYNCED_SUBTITLE_CACHE_KEY);
}
