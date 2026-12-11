import {
  CUE_ALGORITHM_VERSION,
  CachedSubtitleTrackSchema,
  mergeCoveredRanges,
  type CachedSubtitleTrack,
  type SubtitleCue,
} from '@cinemaflow/shared';

const SUBTITLE_CACHE_KEY = 'cinemaflow_subtitle_cache_v2';
const MAX_CACHED_TRACKS = 20;
const MAX_CUES_PER_TRACK = 2500;

export function makeSubtitleCacheKey(params: {
  mediaKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  model: string;
  algorithmVersion?: string;
}): string {
  const src = (params.sourceLanguage || 'auto').toLowerCase();
  const tgt = (params.targetLanguage || 'none').toLowerCase();
  const ver = params.algorithmVersion || CUE_ALGORITHM_VERSION;
  return `${params.mediaKey}|src=${src}|tgt=${tgt}|model=${params.model}|alg=${ver}`;
}

export async function loadSubtitleCacheMap(): Promise<Record<string, CachedSubtitleTrack>> {
  try {
    const res = await chrome.storage.local.get(SUBTITLE_CACHE_KEY);
    const raw = res[SUBTITLE_CACHE_KEY] as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') return {};

    const valid: Record<string, CachedSubtitleTrack> = {};
    for (const [key, val] of Object.entries(raw)) {
      const parsed = CachedSubtitleTrackSchema.safeParse(val);
      if (parsed.success) {
        valid[key] = parsed.data;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export async function lookupCachedSubtitleTrack(params: {
  mediaKey: string;
  durationMs: number;
  audioTrackId: string;
  sourceLanguage: string;
  targetLanguage: string;
  model: string;
}): Promise<CachedSubtitleTrack | null> {
  const map = await loadSubtitleCacheMap();
  const cacheKey = makeSubtitleCacheKey(params);
  const entry = map[cacheKey];
  if (!entry) return null;

  if (
    entry.audioTrackId !== params.audioTrackId ||
    entry.algorithmVersion !== CUE_ALGORITHM_VERSION
  ) {
    return null;
  }

  // Strictly verify duration parity (within 1s) so alternate cuts/versions never collide
  if (
    params.durationMs > 0 &&
    entry.durationMs > 0 &&
    Math.abs(entry.durationMs - params.durationMs) > 1000
  ) {
    return null;
  }

  return entry;
}

export async function upsertCachedSubtitleCues(params: {
  mediaKey: string;
  durationMs: number;
  audioTrackId: string;
  sourceLanguage: string;
  targetLanguage: string;
  model: string;
  cues: readonly SubtitleCue[];
  coveredRange?: readonly [number, number];
}): Promise<CachedSubtitleTrack> {
  const map = await loadSubtitleCacheMap();
  const cacheKey = makeSubtitleCacheKey(params);
  const existing = map[cacheKey];

  const byId = new Map<string, SubtitleCue>();
  if (existing) {
    for (const c of existing.cues) {
      byId.set(c.id, c);
    }
  }
  for (const c of params.cues) {
    byId.set(c.id, { ...c, source: 'cache' });
  }

  const mergedCues = Array.from(byId.values())
    .sort((a, b) => a.startMs - b.startMs)
    .slice(0, MAX_CUES_PER_TRACK);

  const mergedRanges = mergeCoveredRanges(
    existing?.coveredRanges ?? [],
    params.coveredRange
  );

  const nextEntry: CachedSubtitleTrack = {
    cacheKey,
    mediaKey: params.mediaKey,
    durationMs: params.durationMs,
    audioTrackId: params.audioTrackId,
    sourceLanguage: params.sourceLanguage,
    targetLanguage: params.targetLanguage,
    model: params.model,
    algorithmVersion: CUE_ALGORITHM_VERSION,
    coveredRanges: mergedRanges,
    cues: mergedCues,
    updatedAt: Date.now(),
  };

  map[cacheKey] = nextEntry;

  // Enforce bounded LRU eviction
  const entries = Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const pruned: Record<string, CachedSubtitleTrack> = {};
  for (const [k, v] of entries.slice(0, MAX_CACHED_TRACKS)) {
    pruned[k] = v;
  }

  await chrome.storage.local.set({ [SUBTITLE_CACHE_KEY]: pruned });
  return nextEntry;
}

export async function clearSubtitleCache(): Promise<void> {
  await chrome.storage.local.remove(SUBTITLE_CACHE_KEY);
}
