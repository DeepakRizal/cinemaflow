import {
  ExtensionSettingsSchema,
  type AdBlockStats,
  type ExtensionSettings,
  type TranscriptEntry,
} from '@cinemaflow/shared';
import type { ActiveSubtitleSessionState } from './chrome-messages.js';

const STORAGE_KEYS = {
  SETTINGS: 'cinemaflow_settings',
  STATS: 'cinemaflow_adblock_stats',
  TRANSCRIPTS: 'cinemaflow_transcripts',
  SESSION: 'cinemaflow_active_session',
  CUSTOM_RULES_CACHE: 'cinemaflow_custom_dnr_meta',
} as const;

export const DEFAULT_STATS: AdBlockStats = {
  totalAdsBlocked: 0,
  totalTrackersBlocked: 0,
  totalPopupsBlocked: 0,
  byDomain: {},
  measurementMode: 'rule_match_debug',
};

export const DEFAULT_SESSION_STATE: ActiveSubtitleSessionState = {
  active: false,
  sessionId: null,
  tabId: null,
  tabDomain: null,
  tabTitle: null,
  status: 'ready',
  latencyMs: null,
  latestSegment: null,
  usage: null,
  diagnostics: null,
  startedAt: null,
};

export async function loadSettings(): Promise<ExtensionSettings> {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    const raw = res[STORAGE_KEYS.SETTINGS];
    const parsed = ExtensionSettingsSchema.safeParse(raw ?? {});
    if (parsed.success) {
      return parsed.data;
    }
    // Corrupted settings: recover cleanly with defaults
    const fallback = ExtensionSettingsSchema.parse({});
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: fallback });
    return fallback;
  } catch {
    return ExtensionSettingsSchema.parse({});
  }
}

export async function saveSettings(settings: ExtensionSettings): Promise<ExtensionSettings> {
  const validated = ExtensionSettingsSchema.parse(settings);
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: validated });
  return validated;
}

export async function loadStats(): Promise<AdBlockStats> {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEYS.STATS);
    const raw = res[STORAGE_KEYS.STATS] as Partial<AdBlockStats> | undefined;
    if (raw && typeof raw.totalAdsBlocked === 'number') {
      return {
        totalAdsBlocked: raw.totalAdsBlocked ?? 0,
        totalTrackersBlocked: raw.totalTrackersBlocked ?? 0,
        totalPopupsBlocked: raw.totalPopupsBlocked ?? 0,
        byDomain: raw.byDomain ?? {},
        measurementMode: raw.measurementMode ?? 'rule_match_debug',
      };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_STATS, byDomain: {} };
}

export async function saveStats(stats: AdBlockStats): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.STATS]: stats });
}

export async function loadTranscripts(): Promise<TranscriptEntry[]> {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEYS.TRANSCRIPTS);
    const raw = res[STORAGE_KEYS.TRANSCRIPTS];
    return Array.isArray(raw) ? (raw as TranscriptEntry[]) : [];
  } catch {
    return [];
  }
}

export async function saveTranscripts(entries: TranscriptEntry[]): Promise<void> {
  // Keep bounded to last 2000 entries to respect local storage quota
  const bounded = entries.slice(-2000);
  await chrome.storage.local.set({ [STORAGE_KEYS.TRANSCRIPTS]: bounded });
}

export async function loadSessionState(): Promise<ActiveSubtitleSessionState> {
  try {
    const res = await chrome.storage.session.get(STORAGE_KEYS.SESSION);
    const raw = res[STORAGE_KEYS.SESSION] as ActiveSubtitleSessionState | undefined;
    if (raw && typeof raw.status === 'string') {
      return raw;
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_SESSION_STATE };
}

export async function saveSessionState(state: ActiveSubtitleSessionState): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.SESSION]: state });
}

