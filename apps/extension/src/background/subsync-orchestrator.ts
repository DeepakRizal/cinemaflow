import {
  SUBSYNC_ALGORITHM_VERSION,
  applyTimingTransform,
  buildMediaIdentityKey,
  exportCuesToSrt,
  exportCuesToVtt,
  normalizeMediaMetadata,
  parseSubtitleDocument,
  type ExtensionSettings,
  type NormalizedMediaIdentity,
  type RawMediaMetadata,
  type ServerHealthStatus,
  type SubtitleCandidate,
  type SubtitleCue,
  type TimingTransform,
} from '@cinemaflow/shared';
import type { ActiveSubtitleSessionState, RuntimeMessage } from '../shared/chrome-messages.js';
import { DEFAULT_SESSION_STATE } from '../shared/storage.js';
import {
  lookupCachedSyncedSubtitle,
  saveCachedSyncedSubtitle,
} from '../shared/synced-subtitle-cache.js';

export interface SubSyncOrchestratorDeps {
  loadSettings: () => Promise<ExtensionSettings>;
  loadSessionState: () => Promise<ActiveSubtitleSessionState>;
  saveSessionState: (state: ActiveSubtitleSessionState) => Promise<void>;
  stopSubtitlesLocked: () => Promise<void>;
  sendToTab: (
    tabId: number | null,
    message: RuntimeMessage,
    frameId?: number | null
  ) => Promise<boolean>;
  getTabVideoSummary: (tabId: number | undefined) => {
    hasVideo: boolean;
    videoCount: number;
    activeFrameId: number | null;
    hasChildVideo: boolean;
  };
  extractHostname: (url?: string) => string | null;
  getHttpBaseUrl: (settings: ExtensionSettings) => string;
  fetchServerHealth: (settings: ExtensionSettings) => Promise<ServerHealthStatus>;
  ensureBackendRunning: () => Promise<{ ok: boolean; error?: string }>;
  pairWithLocalServer: (
    settings: ExtensionSettings
  ) => Promise<{ ok: boolean; settings: ExtensionSettings; message: string }>;
  ensureOffscreenDocument: () => Promise<void>;
}

interface ActiveSyncedTrackState {
  sessionId: string;
  tabId: number;
  frameId: number | null;
  domain: string;
  mediaKey: string;
  durationMs: number;
  identity: NormalizedMediaIdentity;
  sourceKind: 'downloaded_subtitle' | 'imported_subtitle' | 'cache';
  candidates: SubtitleCandidate[];
  selectedCandidate: SubtitleCandidate | null;
  baseCues: SubtitleCue[];
  timingTransform: TimingTransform;
  subtitleLanguage: string;
  audioLanguage: string;
  fileName: string;
  verifying: boolean;
  switchAttempts: number;
  checkedWindowStartsMs: number[];
  matchedAnchors: Array<{
    cueId: string;
    cueStartMs: number;
    observedStartMs: number;
    residualMs: number;
    similarity: number;
  }>;
}

const ACTIVE_TRACK_STORAGE_KEY = 'cinemaflow_active_synced_track_v1';

let activeTrack: ActiveSyncedTrackState | null = null;
let inFlightVerifySessionId: string | null = null;
let inFlightVerifyPromise: Promise<{ ok: boolean; error?: string }> | null = null;
let pendingSampleResolver:
  | ((msg: Extract<RuntimeMessage, { type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY' }>) => void)
  | null = null;

async function persistActiveTrack(track: ActiveSyncedTrackState | null): Promise<void> {
  try {
    if (!track) {
      await chrome.storage.session.remove(ACTIVE_TRACK_STORAGE_KEY);
      return;
    }
    await chrome.storage.session.set({
      [ACTIVE_TRACK_STORAGE_KEY]: { ...track, verifying: false },
    });
  } catch {
    // Non-fatal: SW session quota / test mock without session storage
  }
}

async function getOrRestoreActiveTrack(
  expectedSessionId?: string
): Promise<ActiveSyncedTrackState | null> {
  if (activeTrack && (!expectedSessionId || activeTrack.sessionId === expectedSessionId)) {
    return activeTrack;
  }
  try {
    const res = await chrome.storage.session.get(ACTIVE_TRACK_STORAGE_KEY);
    const saved = res[ACTIVE_TRACK_STORAGE_KEY] as ActiveSyncedTrackState | undefined;
    if (
      saved &&
      typeof saved.sessionId === 'string' &&
      Array.isArray(saved.baseCues) &&
      (!expectedSessionId || saved.sessionId === expectedSessionId)
    ) {
      activeTrack = { ...saved, verifying: false };
      return activeTrack;
    }
  } catch {
    // Ignore storage read failure
  }
  return activeTrack && (!expectedSessionId || activeTrack.sessionId === expectedSessionId)
    ? activeTrack
    : null;
}

export function clearActiveSyncedTrack(sessionId?: string): void {
  if (!sessionId || activeTrack?.sessionId === sessionId) {
    activeTrack = null;
    if (!sessionId || inFlightVerifySessionId === sessionId) {
      inFlightVerifySessionId = null;
      inFlightVerifyPromise = null;
    }
    void persistActiveTrack(null);
  }
  if (pendingSampleResolver) {
    const r = pendingSampleResolver;
    pendingSampleResolver = null;
    r({
      type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY',
      sessionId: sessionId ?? '',
      windowStartMs: 0,
      durationMs: 0,
      pcm16Base64: '',
      error: 'Cancelled',
    });
  }
}

export function handleOffscreenVerificationSampleReady(
  msg: Extract<RuntimeMessage, { type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY' }>
): void {
  if (pendingSampleResolver) {
    const r = pendingSampleResolver;
    pendingSampleResolver = null;
    r(msg);
  }
}

async function queryTabFrame<T>(
  tabId: number,
  frameId: number | null,
  message: RuntimeMessage,
  timeoutMs = 2000
): Promise<T | null> {
  try {
    const call =
      typeof frameId === 'number' && frameId >= 0
        ? chrome.tabs.sendMessage(tabId, message, { frameId })
        : chrome.tabs.sendMessage(tabId, message);
    return (await Promise.race([
      call as Promise<T>,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])) as T | null;
  } catch {
    return null;
  }
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function defaultTransform(verified: boolean): TimingTransform {
  return {
    kind: 'none',
    offsetMs: 0,
    scale: 1,
    sections: [],
    confidence: verified ? 0.92 : 0.4,
    residualErrorMs: null,
    verifiedSamples: 0,
    verified,
    method: verified ? 'provider_exact' : 'unverified',
    version: SUBSYNC_ALGORITHM_VERSION,
  };
}

async function postAuthedServerJson<T extends { error?: string }>(
  deps: SubSyncOrchestratorDeps,
  initialSettings: ExtensionSettings,
  routePath: string,
  bodyPayload: unknown
): Promise<{ res: Response; data: T; settings: ExtensionSettings }> {
  let settings = initialSettings;
  const sendRequest = async (token: string): Promise<{ res: Response; data: T }> => {
    const res = await fetch(`${deps.getHttpBaseUrl(settings)}${routePath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(bodyPayload),
    });
    const data = (await res.json()) as T;
    return { res, data };
  };

  let attempt = await sendRequest(settings.pairingToken);
  if (attempt.res.status === 401 && attempt.data?.error === 'Unauthorized') {
    const repaired = await deps.pairWithLocalServer(settings);
    if (repaired.ok) {
      settings = repaired.settings;
      attempt = await sendRequest(settings.pairingToken);
    }
  }
  return { ...attempt, settings };
}

async function ensureServerAndPair(
  deps: SubSyncOrchestratorDeps
): Promise<{ ok: true; settings: ExtensionSettings; health: ServerHealthStatus } | { ok: false; error: string }> {
  let settings = await deps.loadSettings();
  let health = await deps.fetchServerHealth(settings);
  if (!health.online) {
    const launch = await deps.ensureBackendRunning();
    if (launch.ok) {
      settings = await deps.loadSettings();
      health = await deps.fetchServerHealth(settings);
    }
  }
  if (!health.online) {
    return {
      ok: false,
      error: 'Subtitle engine is offline. Click Start Engine in the popup first.',
    };
  }
  if (!settings.pairingToken) {
    const pair = await deps.pairWithLocalServer(settings);
    if (!pair.ok) {
      return { ok: false, error: pair.message };
    }
    settings = pair.settings;
  }
  return { ok: true, settings, health };
}

export async function findAndSyncSubtitlesOrchestrated(
  deps: SubSyncOrchestratorDeps,
  params: {
    tabId?: number;
    userConfirmedTitle?: string;
    userConfirmedYear?: number;
    userConfirmedSeason?: number;
    userConfirmedEpisode?: number;
    preferHearingImpaired?: boolean;
  }
): Promise<{ ok: boolean; error?: string; needsConfirmation?: boolean; noSubtitlesFound?: boolean }> {
  let targetTab: chrome.tabs.Tab | undefined;
  if (params.tabId) {
    targetTab = await chrome.tabs.get(params.tabId);
  } else {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetTab = active;
  }
  if (!targetTab?.id || !targetTab.url) {
    return { ok: false, error: 'No active browser tab found.' };
  }
  const domain = deps.extractHostname(targetTab.url);
  if (!domain) {
    return { ok: false, error: 'Subtitles are supported on http:// and https:// pages only.' };
  }

  const summary = deps.getTabVideoSummary(targetTab.id);
  const frameId = summary.activeFrameId;

  await deps.stopSubtitlesLocked();
  clearActiveSyncedTrack();

  const initialSettings = await deps.loadSettings();
  const requestedLang =
    initialSettings.subtitles.targetLanguage &&
    initialSettings.subtitles.targetLanguage !== 'none'
      ? initialSettings.subtitles.targetLanguage
      : initialSettings.subtitles.sourceLanguage !== 'auto'
        ? initialSettings.subtitles.sourceLanguage
        : 'en';

  const sessionId = crypto.randomUUID();
  await deps.saveSessionState({
    ...DEFAULT_SESSION_STATE,
    active: false,
    sessionId,
    tabId: targetTab.id,
    tabDomain: domain,
    tabTitle: targetTab.title ?? domain,
    status: 'connecting',
    syncStage: 'identifying_movie',
    syncDetail: 'Identifying movie or episode...',
    statusMessage: 'Identifying movie or episode...',
    startedAt: Date.now(),
  });

  // Step 1: Collect legitimate DOM/player metadata from BOTH the top movie page (frame 0) and active video frame
  const [collectedVideoFrame, collectedTopFrame] = await Promise.all([
    queryTabFrame<{
      ok?: boolean;
      metadata?: RawMediaMetadata;
      mediaKey?: string;
      durationMs?: number;
      audioTrackId?: string;
    }>(targetTab.id, frameId, { type: 'CONTENT_COLLECT_MEDIA_METADATA' }),
    frameId !== null && frameId > 0
      ? queryTabFrame<{
          ok?: boolean;
          metadata?: RawMediaMetadata;
          mediaKey?: string;
          durationMs?: number;
          audioTrackId?: string;
        }>(targetTab.id, 0, { type: 'CONTENT_COLLECT_MEDIA_METADATA' })
      : Promise.resolve(null),
  ]);

  const topMeta = collectedTopFrame?.metadata ?? {};
  const videoMeta = collectedVideoFrame?.metadata ?? {};
  const rawMeta: RawMediaMetadata = {
    ...videoMeta,
    // Prefer authoritative top movie webpage metadata over cross-origin embed player DOM
    pageTitle: topMeta.pageTitle || videoMeta.pageTitle,
    ogTitle: topMeta.ogTitle || videoMeta.ogTitle,
    ogType: topMeta.ogType || videoMeta.ogType,
    releaseDate: topMeta.releaseDate || videoMeta.releaseDate,
    imdbIdHint: topMeta.imdbIdHint || videoMeta.imdbIdHint,
    tmdbIdHint: topMeta.tmdbIdHint || videoMeta.tmdbIdHint,
    jsonLdSummary: topMeta.jsonLdSummary || videoMeta.jsonLdSummary,
    tabTitle: targetTab.title ?? topMeta.tabTitle ?? videoMeta.tabTitle,
    pageUrl: targetTab.url,
  };
  const durationMs = collectedVideoFrame?.durationMs ?? rawMeta.durationMs ?? 0;
  const mediaKey =
    collectedVideoFrame?.mediaKey ||
    buildMediaIdentityKey({
      src: rawMeta.mediaUrl || targetTab.url,
      durationMs,
      audioTrackId: collectedVideoFrame?.audioTrackId ?? 'default',
    });

  const preliminaryIdentity = normalizeMediaMetadata(rawMeta);
  if (params.userConfirmedTitle) {
    preliminaryIdentity.title = params.userConfirmedTitle;
    if (params.userConfirmedYear) preliminaryIdentity.year = params.userConfirmedYear;
    if (params.userConfirmedSeason !== undefined) {
      preliminaryIdentity.season = params.userConfirmedSeason;
      preliminaryIdentity.mediaType = 'episode';
    }
    if (params.userConfirmedEpisode !== undefined) {
      preliminaryIdentity.episode = params.userConfirmedEpisode;
      preliminaryIdentity.mediaType = 'episode';
    }
    preliminaryIdentity.needsUserConfirmation = false;
    preliminaryIdentity.confidence = Math.max(preliminaryIdentity.confidence, 0.85);
  }

  // Step 2: Check local verified synced-subtitle cache first (0 provider / Gemini calls!)
  if (!params.userConfirmedTitle && !preliminaryIdentity.needsUserConfirmation) {
    const cached = await lookupCachedSyncedSubtitle({
      identity: preliminaryIdentity,
      mediaKey,
      durationMs,
      subtitleLanguage: requestedLang,
    });
    if (cached && cached.cues.length > 0 && cached.timingTransform.verified) {
      activeTrack = {
        sessionId,
        tabId: targetTab.id,
        frameId,
        domain,
        mediaKey,
        durationMs,
        identity: cached.movieIdentity,
        sourceKind: 'cache',
        candidates: [],
        selectedCandidate: null,
        baseCues: cached.cues,
        timingTransform: cached.timingTransform,
        subtitleLanguage: requestedLang,
        audioLanguage: cached.audioLanguage,
        fileName: cached.releaseName || `${cached.movieIdentity.title}.srt`,
        verifying: false,
        switchAttempts: 0,
        checkedWindowStartsMs: [],
        matchedAnchors: [],
      };
      void persistActiveTrack(activeTrack);

      const stage = cached.timingTransform.verified ? 'timing_verified' : 'subtitles_ready';
      const detail = cached.timingTransform.verified
        ? `Subtitles ready (cached • ${Math.round(cached.timingTransform.offsetMs)}ms calibrated)`
        : 'Subtitles ready (cached)';
      await deps.saveSessionState({
        ...DEFAULT_SESSION_STATE,
        active: true,
        sessionId,
        tabId: targetTab.id,
        tabDomain: domain,
        tabTitle: targetTab.title ?? domain,
        status: 'generating',
        statusMessage: detail,
        mode: 'precision',
        syncMode: 'precision',
        sourceKind: 'cache',
        syncStage: stage,
        syncDetail: detail,
        movieIdentity: cached.movieIdentity,
        timingTransform: cached.timingTransform,
        startedAt: Date.now(),
      });

      await deps.sendToTab(
        targetTab.id,
        {
          type: 'CONTENT_APPLY_SYNCED_SUBTITLES',
          sessionId,
          mediaKey,
          cues: cached.cues,
          timingTransform: cached.timingTransform,
          sourceKind: 'cache',
        },
        frameId
      );
      return { ok: true };
    }
  }

  // Step 3: Ensure local backend is running (one-click Native Messaging launch if needed)
  const ready = await ensureServerAndPair(deps);
  if (!ready.ok) {
    await deps.saveSessionState({
      ...DEFAULT_SESSION_STATE,
      status: 'backend_unavailable',
      syncStage: 'idle',
      syncDetail: ready.error,
      statusMessage: ready.error,
    });
    return { ok: false, error: ready.error };
  }

  await deps.saveSessionState({
    ...DEFAULT_SESSION_STATE,
    active: false,
    sessionId,
    tabId: targetTab.id,
    tabDomain: domain,
    tabTitle: targetTab.title ?? domain,
    status: 'connecting',
    syncStage: 'searching_subtitles',
    syncDetail: `Searching subtitles for "${preliminaryIdentity.title}"...`,
    statusMessage: `Searching subtitles for "${preliminaryIdentity.title}"...`,
    movieIdentity: preliminaryIdentity,
    startedAt: Date.now(),
  });

  // Step 4: Call local server Find & Sync endpoint
  try {
    type FindSyncApiResponse = {
      ok?: boolean;
      status?: 'needs_confirmation' | 'no_subtitles_found' | 'downloaded';
      error?: string;
      message?: string;
      identity?: NormalizedMediaIdentity;
      candidates?: SubtitleCandidate[];
      selectedCandidate?: SubtitleCandidate;
      downloaded?: { fileName?: string; language?: string };
      cues?: SubtitleCue[];
      timingTransform?: TimingTransform;
    };

    const { res, data } = await postAuthedServerJson<FindSyncApiResponse>(
      deps,
      ready.settings,
      '/api/subtitles/find-and-sync',
      {
        metadata: rawMeta,
        userConfirmedTitle: params.userConfirmedTitle,
        userConfirmedYear: params.userConfirmedYear,
        userConfirmedSeason: params.userConfirmedSeason,
        userConfirmedEpisode: params.userConfirmedEpisode,
        subtitleLanguage: requestedLang,
        preferHearingImpaired: params.preferHearingImpaired ?? false,
        mediaKey,
      }
    );

    if (!res.ok || !data.ok) {
      const errMsg = data.error || `Subtitle search failed (HTTP ${res.status}).`;
      await deps.saveSessionState({
        ...DEFAULT_SESSION_STATE,
        status: 'error',
        syncStage: 'no_subtitles_found',
        syncDetail: errMsg,
        statusMessage: errMsg,
        movieIdentity: data.identity ?? preliminaryIdentity,
      });
      return { ok: false, error: errMsg };
    }

    if (data.status === 'needs_confirmation') {
      await deps.saveSessionState({
        ...DEFAULT_SESSION_STATE,
        active: false,
        sessionId,
        tabId: targetTab.id,
        tabDomain: domain,
        tabTitle: targetTab.title ?? domain,
        status: 'ready',
        syncStage: 'needs_title_confirmation',
        syncDetail: data.message || 'Confirm movie/episode title to find matching subtitles.',
        statusMessage: data.message,
        movieIdentity: data.identity ?? preliminaryIdentity,
        needsTitleConfirmation: true,
      });
      return { ok: true, needsConfirmation: true };
    }

    if (data.status === 'no_subtitles_found' || !data.cues?.length) {
      const msg =
        data.message || 'No suitable subtitles found. Try Import SRT/VTT or Generate AI Subtitles.';
      await deps.saveSessionState({
        ...DEFAULT_SESSION_STATE,
        active: false,
        sessionId,
        tabId: targetTab.id,
        tabDomain: domain,
        tabTitle: targetTab.title ?? domain,
        status: 'ready',
        syncStage: 'no_subtitles_found',
        syncDetail: msg,
        statusMessage: msg,
        movieIdentity: data.identity ?? preliminaryIdentity,
        candidates: data.candidates ?? [],
      });
      return { ok: false, noSubtitlesFound: true, error: msg };
    }

    const identity = data.identity ?? preliminaryIdentity;
    const transform = data.timingTransform ?? defaultTransform(false);
    const chosen = data.selectedCandidate ?? null;
    const cues = data.cues;

    activeTrack = {
      sessionId,
      tabId: targetTab.id,
      frameId,
      domain,
      mediaKey,
      durationMs,
      identity,
      sourceKind: 'downloaded_subtitle',
      candidates: data.candidates ?? [],
      selectedCandidate: chosen,
      baseCues: cues,
      timingTransform: transform,
      subtitleLanguage: data.downloaded?.language || requestedLang,
      audioLanguage: rawMeta.audioLanguage || 'auto',
      fileName: data.downloaded?.fileName || chosen?.fileName || `${identity.title}.srt`,
      verifying: false,
      switchAttempts: 0,
      checkedWindowStartsMs: [],
      matchedAnchors: [],
    };
    void persistActiveTrack(activeTrack);

    const initialStage = transform.verified ? 'timing_verified' : 'checking_timing';
    const initialDetail = transform.verified
      ? `Timing verified • ${identity.title}`
      : `Subtitles loaded (${chosen?.releaseName || identity.title}) — checking audio sync...`;

    await deps.saveSessionState({
      ...DEFAULT_SESSION_STATE,
      active: true,
      sessionId,
      tabId: targetTab.id,
      tabDomain: domain,
      tabTitle: targetTab.title ?? domain,
      status: 'generating',
      statusMessage: initialDetail,
      mode: 'precision',
      syncMode: 'precision',
      sourceKind: 'downloaded_subtitle',
      syncStage: initialStage,
      syncDetail: initialDetail,
      movieIdentity: identity,
      timingTransform: transform,
      candidates: data.candidates ?? [],
      selectedCandidate: chosen,
      startedAt: Date.now(),
    });

    await deps.sendToTab(
      targetTab.id,
      {
        type: 'CONTENT_APPLY_SYNCED_SUBTITLES',
        sessionId,
        mediaKey,
        cues,
        timingTransform: transform,
        sourceKind: 'downloaded_subtitle',
      },
      frameId
    );

    if (chosen) {
      void saveCachedSyncedSubtitle({
        identity,
        provider: chosen.provider,
        fileId: chosen.fileId,
        releaseName: chosen.releaseName || chosen.fileName,
        audioLanguage: rawMeta.audioLanguage || 'auto',
        subtitleLanguage: requestedLang,
        durationMs,
        mediaKey,
        timingTransform: transform,
        alignmentConfidence: transform.confidence,
        cues,
      });
    }

    // Step 5: Verify & calibrate timing asynchronously against actual movie audio
    if (!transform.verified) {
      void verifyActiveSyncedSubtitles(deps, sessionId, false);
    }

    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to find subtitles.';
    await deps.saveSessionState({
      ...DEFAULT_SESSION_STATE,
      status: 'error',
      syncStage: 'idle',
      syncDetail: msg,
      statusMessage: msg,
    });
    return { ok: false, error: msg };
  }
}

export async function switchSubtitleCandidateOrchestrated(
  deps: SubSyncOrchestratorDeps,
  candidateId: string
): Promise<{ ok: boolean; error?: string }> {
  const track = await getOrRestoreActiveTrack();
  if (!track) {
    return { ok: false, error: 'No active subtitle search session.' };
  }
  const target = track.candidates.find((c) => c.id === candidateId);
  if (!target) {
    return { ok: false, error: 'Requested subtitle candidate was not found.' };
  }

  const ready = await ensureServerAndPair(deps);
  if (!ready.ok) {
    return { ok: false, error: ready.error };
  }

  const session = await deps.loadSessionState();
  await deps.saveSessionState({
    ...session,
    syncStage: 'downloading',
    syncDetail: `Switching to "${target.releaseName || target.fileName}"...`,
    statusMessage: `Downloading candidate subtitle...`,
  });

  try {
    type DownloadCandidateResponse = {
      ok?: boolean;
      error?: string;
      cues?: SubtitleCue[];
      timingTransform?: TimingTransform;
    };
    const { res, data } = await postAuthedServerJson<DownloadCandidateResponse>(
      deps,
      ready.settings,
      '/api/subtitles/download-candidate',
      { candidate: target, mediaKey: track.mediaKey }
    );
    if (!res.ok || !data.ok || !data.cues?.length) {
      return { ok: false, error: data.error || 'Failed to download candidate subtitle.' };
    }

    track.selectedCandidate = target;
    track.baseCues = data.cues;
    track.timingTransform = data.timingTransform ?? defaultTransform(target.moviehashMatch);
    track.fileName = target.fileName;
    track.checkedWindowStartsMs = [];
    track.matchedAnchors = [];
    void persistActiveTrack(track);

    const latest = await deps.loadSessionState();
    await deps.saveSessionState({
      ...latest,
      selectedCandidate: target,
      timingTransform: track.timingTransform,
      syncStage: 'checking_timing',
      syncDetail: `Loaded "${target.releaseName || target.fileName}" — checking audio sync...`,
      statusMessage: `Checking timing for ${target.fileName}...`,
    });

    await deps.sendToTab(
      track.tabId,
      {
        type: 'CONTENT_APPLY_SYNCED_SUBTITLES',
        sessionId: track.sessionId,
        mediaKey: track.mediaKey,
        cues: track.baseCues,
        timingTransform: track.timingTransform,
        sourceKind: 'downloaded_subtitle',
      },
      track.frameId
    );

    void verifyActiveSyncedSubtitles(deps, track.sessionId, true);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Candidate switch failed.' };
  }
}

export async function importSubtitleFileOrchestrated(
  deps: SubSyncOrchestratorDeps,
  params: { tabId?: number; fileName: string; rawBase64: string; language?: string }
): Promise<{ ok: boolean; error?: string; cueCount?: number }> {
  let activeTab: chrome.tabs.Tab | undefined;
  if (params.tabId) {
    activeTab = await chrome.tabs.get(params.tabId);
  } else {
    const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeTab = focused;
  }
  if (!activeTab?.id || !activeTab.url) {
    return { ok: false, error: 'No active video tab found to display imported subtitles.' };
  }
  const domain = deps.extractHostname(activeTab.url);
  if (!domain) {
    return { ok: false, error: 'Open a http:// or https:// video page before importing subtitles.' };
  }

  const lower = params.fileName.toLowerCase();
  const hintFormat = lower.endsWith('.vtt')
    ? 'vtt'
    : lower.endsWith('.ass') || lower.endsWith('.ssa')
      ? 'ass'
      : 'srt';

  const summary = deps.getTabVideoSummary(activeTab.id);
  const frameId = summary.activeFrameId;
  const collected = await queryTabFrame<{
    ok?: boolean;
    metadata?: RawMediaMetadata;
    mediaKey?: string;
    durationMs?: number;
  }>(activeTab.id, frameId, { type: 'CONTENT_COLLECT_MEDIA_METADATA' });

  const mediaKey = collected?.mediaKey || `import:${domain}`;
  const bytes = base64ToUint8Array(params.rawBase64);
  const parsed = parseSubtitleDocument(bytes, {
    mediaKey,
    language: params.language ?? 'en',
    source: 'imported_subtitle',
    hintFormat,
  });

  if (parsed.cues.length === 0) {
    return { ok: false, error: 'No valid subtitle cues found in selected file.' };
  }

  await deps.stopSubtitlesLocked();
  clearActiveSyncedTrack();

  const sessionId = crypto.randomUUID();
  const transform = defaultTransform(false);
  const identity = normalizeMediaMetadata({
    ...(collected?.metadata ?? {}),
    tabTitle: activeTab.title ?? params.fileName,
    pageUrl: activeTab.url,
  });

  activeTrack = {
    sessionId,
    tabId: activeTab.id,
    frameId,
    domain,
    mediaKey,
    durationMs: collected?.durationMs ?? 0,
    identity,
    sourceKind: 'imported_subtitle',
    candidates: [],
    selectedCandidate: null,
    baseCues: parsed.cues,
    timingTransform: transform,
    subtitleLanguage: params.language ?? 'en',
    audioLanguage: collected?.metadata?.audioLanguage ?? 'auto',
    fileName: params.fileName,
    verifying: false,
    switchAttempts: 0,
    checkedWindowStartsMs: [],
    matchedAnchors: [],
  };
  void persistActiveTrack(activeTrack);

  await deps.saveSessionState({
    ...DEFAULT_SESSION_STATE,
    active: true,
    sessionId,
    tabId: activeTab.id,
    tabDomain: domain,
    tabTitle: activeTab.title ?? domain,
    status: 'generating',
    statusMessage: `Loaded ${params.fileName} (${parsed.cues.length} lines)`,
    mode: 'precision',
    syncMode: 'precision',
    sourceKind: 'imported_subtitle',
    syncStage: 'subtitles_ready',
    syncDetail: `Imported ${params.fileName} (${parsed.cues.length} lines)`,
    movieIdentity: identity,
    timingTransform: transform,
    startedAt: Date.now(),
  });

  await deps.sendToTab(
    activeTab.id,
    {
      type: 'CONTENT_APPLY_SYNCED_SUBTITLES',
      sessionId,
      mediaKey,
      cues: parsed.cues,
      timingTransform: transform,
      sourceKind: 'imported_subtitle',
    },
    frameId
  );

  // Best-effort timing verification if local engine is already online
  const settings = await deps.loadSettings();
  const health = await deps.fetchServerHealth(settings);
  if (health.online) {
    void verifyActiveSyncedSubtitles(deps, sessionId, false);
  }

  return { ok: true, cueCount: parsed.cues.length };
}

export async function verifyActiveSyncedSubtitles(
  deps: SubSyncOrchestratorDeps,
  sessionId: string,
  forceSemantic = false
): Promise<{ ok: boolean; error?: string }> {
  const track = await getOrRestoreActiveTrack(sessionId);
  if (!track || track.sessionId !== sessionId) {
    return { ok: false, error: 'No active subtitle track ready to verify.' };
  }
  if (track.verifying) {
    if (inFlightVerifyPromise && inFlightVerifySessionId === sessionId) {
      return inFlightVerifyPromise;
    }
    return { ok: false, error: 'Sync verification is already running.' };
  }

  const runPromise = runVerifyActiveSyncedSubtitlesInternal(deps, track, sessionId, forceSemantic);
  inFlightVerifySessionId = sessionId;
  inFlightVerifyPromise = runPromise;
  try {
    return await runPromise;
  } finally {
    if (inFlightVerifyPromise === runPromise) {
      inFlightVerifyPromise = null;
      inFlightVerifySessionId = null;
    }
  }
}

async function runVerifyActiveSyncedSubtitlesInternal(
  deps: SubSyncOrchestratorDeps,
  track: ActiveSyncedTrackState,
  sessionId: string,
  forceSemantic: boolean
): Promise<{ ok: boolean; error?: string }> {
  track.verifying = true;
  let captureErrorMsg: string | null = null;
  try {
    const ready = await ensureServerAndPair(deps);
    if (!ready.ok) {
      return { ok: false, error: ready.error };
    }

    const playback = await queryTabFrame<{
      ok?: boolean;
      isPlaying?: boolean;
      currentTimeMs?: number;
      durationMs?: number;
    }>(track.tabId, track.frameId, { type: 'CONTENT_GET_PLAYBACK_SNAPSHOT' });

    const currentMs = playback?.currentTimeMs ?? 0;
    const totalMs = playback?.durationMs || track.durationMs;
    const starts: number[] = [currentMs];
    if (totalMs > 90_000) {
      starts.push(Math.min(totalMs - 12_000, currentMs + 45_000));
      starts.push(Math.round(totalMs * 0.5));
    }

    const windows: Array<{ windowStartMs: number; durationMs: number; pcm16Base64: string }> = [];

    // Mode A: CORS-accessible media decoding (zero playback disturbance, multi-window)
    const corsSample = await queryTabFrame<{
      ok?: boolean;
      supported?: boolean;
      windows?: Array<{ windowStartMs: number; durationMs: number; pcm16Base64: string }>;
    }>(
      track.tabId,
      track.frameId,
      {
        type: 'CONTENT_SAMPLE_AUDIO_WINDOWS',
        windowStartsMs: starts,
        windowDurationMs: 10_000,
      },
      12_000
    );

    if (corsSample?.supported && corsSample.windows && corsSample.windows.length > 0) {
      windows.push(...corsSample.windows);
    } else if (playback?.isPlaying) {
      const playbackPre = await queryTabFrame<{
        ok?: boolean;
        isPlaying?: boolean;
        currentTimeMs?: number;
        playbackRate?: number;
      }>(track.tabId, track.frameId, { type: 'CONTENT_GET_PLAYBACK_SNAPSHOT' });

      // Mode B: Bounded single-path tabCapture sample (14s) then release capture cleanly
      try {
        const streamId = await new Promise<string>((resolve, reject) => {
          chrome.tabCapture.getMediaStreamId({ targetTabId: track.tabId }, (id) => {
            if (chrome.runtime.lastError || !id) {
              reject(new Error(chrome.runtime.lastError?.message ?? 'Capture unavailable.'));
              return;
            }
            resolve(id);
          });
        });

        await deps.ensureOffscreenDocument();
        const sampleReadyPromise = new Promise<
          Extract<RuntimeMessage, { type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY' }>
        >((resolve) => {
          pendingSampleResolver = resolve;
          setTimeout(() => {
            if (pendingSampleResolver === resolve) {
              pendingSampleResolver = null;
              resolve({
                type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY',
                sessionId,
                windowStartMs: playbackPre?.currentTimeMs ?? currentMs,
                durationMs: 0,
                pcm16Base64: '',
                error: 'Sample timeout',
              });
            }
          }, 18_500);
        });

        const preCaptureMs = playbackPre?.currentTimeMs ?? currentMs;
        await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_RECORD_VERIFICATION_SAMPLE',
          sessionId,
          streamId,
          durationMs: 14_000,
          sampleStartMediaMs: preCaptureMs,
        } satisfies RuntimeMessage);

        const sample = await sampleReadyPromise;
        const playbackPost = await queryTabFrame<{
          ok?: boolean;
          isPlaying?: boolean;
          currentTimeMs?: number;
          playbackRate?: number;
        }>(track.tabId, track.frameId, { type: 'CONTENT_GET_PLAYBACK_SNAPSHOT' });

        // Reject Mode B buffer if user paused or sought mid-capture, or compute exact post-capture onset
        const rate = playbackPost?.playbackRate || playbackPre?.playbackRate || 1;
        const captureValid =
          Boolean(playbackPost?.isPlaying) &&
          playbackPost &&
          typeof playbackPost.currentTimeMs === 'number' &&
          sample.durationMs >= 2000 &&
          Math.abs(playbackPost.currentTimeMs - preCaptureMs - sample.durationMs * rate) <= 3500;
        const estimatedStartMs =
          captureValid && playbackPost && typeof playbackPost.currentTimeMs === 'number'
            ? Math.max(0, Math.round(playbackPost.currentTimeMs - sample.durationMs * rate))
            : sample.windowStartMs;

        if (captureValid && sample.pcm16Base64) {
          windows.push({
            windowStartMs: estimatedStartMs,
            durationMs: sample.durationMs,
            pcm16Base64: sample.pcm16Base64,
          });
        } else if (sample.error) {
          captureErrorMsg = sample.error;
        }
      } catch (err) {
        captureErrorMsg = err instanceof Error ? err.message : 'Unable to capture playback audio.';
      }
    }

    if (activeTrack?.sessionId !== sessionId) {
      return { ok: false, error: 'Session replaced.' };
    }

    if (windows.length === 0) {
      const msg = playback?.isPlaying
        ? captureErrorMsg
          ? `Exact timing not yet verified — ${captureErrorMsg}`
          : 'Exact timing not yet verified — playback audio inaccessible.'
        : 'Exact timing not yet verified — play video briefly to verify sync.';
      const curSession = await deps.loadSessionState();
      await deps.saveSessionState({
        ...curSession,
        syncStage: 'timing_unverified',
        syncDetail: msg,
        statusMessage: msg,
      });
      return { ok: true };
    }

    for (const w of windows) {
      track.checkedWindowStartsMs.push(w.windowStartMs);
    }

    type VerifyAlignmentResponse = {
      ok?: boolean;
      error?: string;
      transform?: TimingTransform;
      candidateMismatch?: boolean;
      reason?: string;
      matchedAnchors?: ActiveSyncedTrackState['matchedAnchors'];
    };
    const { res: verifyRes, data: verifiedData } =
      await postAuthedServerJson<VerifyAlignmentResponse>(
        deps,
        ready.settings,
        '/api/subtitles/verify-alignment',
        {
          cues: track.baseCues,
          mediaDurationMs: track.durationMs,
          windows,
          allowGeminiSemantic: forceSemantic || windows.length >= 2 || true,
          subtitleLanguage: track.subtitleLanguage,
          audioLanguageHint: track.audioLanguage,
          evaluateFramerateDrift: true,
          previousMatches: track.matchedAnchors,
        }
      );

    if (!verifyRes.ok) {
      return { ok: false, error: `Verification HTTP ${verifyRes.status}` };
    }

    if (activeTrack?.sessionId !== sessionId || !verifiedData.transform) {
      return { ok: false };
    }

    if (Array.isArray(verifiedData.matchedAnchors) && verifiedData.matchedAnchors.length > 0) {
      track.matchedAnchors = verifiedData.matchedAnchors.slice(0, 30);
    }

    // Intelligent candidate switching if dialogue genuinely mismatches this subtitle cut
    if (
      verifiedData.candidateMismatch &&
      track.switchAttempts < 2 &&
      track.candidates.length > 1
    ) {
      const currentIdx = track.selectedCandidate
        ? track.candidates.findIndex((c) => c.id === track.selectedCandidate?.id)
        : 0;
      const nextCandidate = track.candidates[currentIdx + 1];
      if (nextCandidate) {
        track.switchAttempts += 1;
        track.verifying = false;
        return switchSubtitleCandidateOrchestrated(deps, nextCandidate.id);
      }
    }

    track.timingTransform = verifiedData.transform;
    void persistActiveTrack(track);
    const isVerified = verifiedData.transform.verified;
    const offsetSec = (verifiedData.transform.offsetMs / 1000).toFixed(2);
    const detailText = isVerified
      ? `Timing verified (${verifiedData.transform.kind}, ${Number(offsetSec) >= 0 ? '+' : ''}${offsetSec}s)`
      : verifiedData.reason || 'Exact timing not yet verified.';

    const session = await deps.loadSessionState();
    await deps.saveSessionState({
      ...session,
      timingTransform: verifiedData.transform,
      syncStage: isVerified ? 'timing_verified' : 'timing_unverified',
      syncDetail: detailText,
      statusMessage: detailText,
    });

    await deps.sendToTab(
      track.tabId,
      {
        type: 'CONTENT_UPDATE_TIMING_TRANSFORM',
        sessionId,
        timingTransform: verifiedData.transform,
      },
      track.frameId
    );

    if (track.selectedCandidate || track.sourceKind === 'cache') {
      void saveCachedSyncedSubtitle({
        identity: track.identity,
        provider: track.selectedCandidate?.provider ?? 'opensubtitles',
        fileId: track.selectedCandidate?.fileId ?? track.fileName,
        releaseName: track.selectedCandidate?.releaseName || track.fileName,
        audioLanguage: track.audioLanguage,
        subtitleLanguage: track.subtitleLanguage,
        durationMs: track.durationMs,
        mediaKey: track.mediaKey,
        timingTransform: verifiedData.transform,
        alignmentConfidence: verifiedData.transform.confidence,
        cues: track.baseCues,
      });
    }

    return { ok: true };
  } finally {
    if (activeTrack?.sessionId === sessionId) {
      activeTrack.verifying = false;
    }
  }
}

export async function handleDriftReportOrchestrated(
  deps: SubSyncOrchestratorDeps,
  msg: Extract<RuntimeMessage, { type: 'CONTENT_DRIFT_REPORT' }>
): Promise<void> {
  const track = await getOrRestoreActiveTrack(msg.sessionId);
  if (!track || track.sessionId !== msg.sessionId || track.verifying) return;
  if (track.timingTransform.method === 'provider_exact') return;
  const nearAlreadyChecked = track.checkedWindowStartsMs.some(
    (s) => Math.abs(s - msg.currentTimeMs) < 90_000
  );
  if (nearAlreadyChecked && track.timingTransform.verified) return;
  if (track.checkedWindowStartsMs.length >= 4) return;
  await verifyActiveSyncedSubtitles(deps, msg.sessionId, true);
}

export async function exportActiveSubtitlesOrchestrated(
  format: 'srt' | 'vtt'
): Promise<{ ok: boolean; content?: string; fileName?: string; error?: string }> {
  const track = await getOrRestoreActiveTrack();
  if (!track || track.baseCues.length === 0) {
    return { ok: false, error: 'No active downloaded or imported subtitles to export.' };
  }
  const adjusted = applyTimingTransform(
    track.baseCues,
    track.timingTransform,
    track.durationMs > 0 ? track.durationMs : undefined
  );
  const content = format === 'vtt' ? exportCuesToVtt(adjusted) : exportCuesToSrt(adjusted);
  const baseName = track.fileName.replace(/\.(srt|vtt|ass|ssa)$/i, '') || track.identity.title;
  return {
    ok: true,
    content,
    fileName: `${baseName}.synced.${format}`,
  };
}
