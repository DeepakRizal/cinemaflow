import {
  DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
  DEFAULT_SUBTITLE_APPEARANCE,
  ExtensionSettingsSchema,
  domainMatchesList,
  type AudioPipelineDiagnostics,
  type ExtensionSettings,
  type ServerHealthStatus,
  type SubtitleCue,
  type TranscriptEntry,
} from '@cinemaflow/shared';
import type {
  ActiveSubtitleSessionState,
  NativeEngineUiState,
  PopupStateSnapshot,
  RuntimeMessage,
} from '../shared/chrome-messages.js';
import {
  DEFAULT_SESSION_STATE,
  DEFAULT_STATS,
  loadSessionState,
  loadSettings,
  loadTranscripts,
  saveSessionState,
  saveSettings,
  saveStats,
  saveTranscripts,
} from '../shared/storage.js';
import {
  clearSubtitleCache,
  lookupCachedSubtitleTrack,
  upsertCachedSubtitleCues,
} from '../shared/subtitle-cache.js';
import { clearSyncedSubtitleCache } from '../shared/synced-subtitle-cache.js';
import {
  clearActiveSyncedTrack,
  exportActiveSubtitlesOrchestrated,
  findAndSyncSubtitlesOrchestrated,
  handleDriftReportOrchestrated,
  handleOffscreenVerificationSampleReady,
  importSubtitleFileOrchestrated,
  switchSubtitleCandidateOrchestrated,
  verifyActiveSyncedSubtitles,
  type SubSyncOrchestratorDeps,
} from './subsync-orchestrator.js';
import type { MediaCapabilityProbeResult } from '../content/media-source.js';
import {
  extractHostname,
  getAdBlockStats,
  getKnownPopupDomains,
  isDomainAllowlisted,
  registerAdBlockerListeners,
  syncDnrRulesFromSettings,
  updateRemoteFilterLists,
} from './adblocker.js';
import {
  getPopupDiagnostics,
  recordMainWorldPopupBlocked,
  registerExplicitUserLink,
} from './popup-guard.js';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
interface FrameVideoReport {
  hasVideo: boolean;
  hasVisibleVideo: boolean;
  videoCount: number;
  selectedIndex: number;
  videoArea: number;
  isPlaying: boolean;
}
const tabVideoFrames = new Map<number, Map<number, FrameVideoReport>>();

function getTabVideoSummary(tabId: number | undefined): {
  hasVideo: boolean;
  videoCount: number;
  activeFrameId: number | null;
  hasChildVideo: boolean;
} {
  if (!tabId) {
    return { hasVideo: false, videoCount: 0, activeFrameId: null, hasChildVideo: false };
  }
  const frames = tabVideoFrames.get(tabId);
  if (!frames || frames.size === 0) {
    return { hasVideo: false, videoCount: 0, activeFrameId: null, hasChildVideo: false };
  }

  let totalCount = 0;
  let bestFrameId: number | null = null;
  let bestScore = -1;
  let topFallbackFrameId: number | null = null;

  for (const [frameId, report] of frames.entries()) {
    if (!report.hasVideo) continue;
    totalCount += Math.max(1, report.videoCount);

    if (frameId === 0) {
      topFallbackFrameId = 0;
    }

    if (!report.hasVisibleVideo && !report.isPlaying) {
      continue;
    }

    // Prefer actively playing and larger-area video frames; break ties slightly toward top frame
    const score =
      (report.isPlaying ? 1_000_000_000 : 0) +
      (report.hasVisibleVideo ? report.videoArea : 0) +
      (frameId === 0 ? 1 : 0);

    if (score > bestScore) {
      bestScore = score;
      bestFrameId = frameId;
    }
  }

  const activeFrameId = bestFrameId ?? topFallbackFrameId;
  const hasChildVideo = activeFrameId !== null && activeFrameId > 0;
  return {
    hasVideo: totalCount > 0,
    videoCount: totalCount,
    activeFrameId,
    hasChildVideo,
  };
}

function getHttpBaseUrl(settings: ExtensionSettings): string {
  return `http://${settings.serverHost}:${settings.serverPort}`;
}

function getWsUrl(settings: ExtensionSettings): string {
  return `ws://${settings.serverHost}:${settings.serverPort}/ws/subtitles`;
}

async function fetchServerHealth(settings: ExtensionSettings): Promise<ServerHealthStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const res = await fetch(`${getHttpBaseUrl(settings)}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<ServerHealthStatus>;
    return {
      online: true,
      configured: Boolean(data.configured),
      openSubtitlesConfigured: Boolean(data.openSubtitlesConfigured),
      paired: Boolean(settings.pairingToken),
      version: data.version ?? '1.0.0',
      transcriptionModel: data.transcriptionModel ?? 'gemini-3.5-transcribe-live',
      fallbackModel: data.fallbackModel ?? 'gemini-2.5-flash',
      translationModel: data.translationModel ?? 'gemini-2.5-flash',
      liveApiSupported: Boolean(data.liveApiSupported),
    };
  } catch (err) {
    return {
      online: false,
      configured: false,
      paired: Boolean(settings.pairingToken),
      version: 'unknown',
      transcriptionModel: 'gemini-3.5-transcribe-live',
      fallbackModel: 'gemini-2.5-flash',
      translationModel: 'gemini-2.5-flash',
      liveApiSupported: false,
      error: err instanceof Error ? err.message : 'Local backend unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function pairWithLocalServer(
  settings: ExtensionSettings,
  manualToken?: string
): Promise<{ ok: boolean; settings: ExtensionSettings; message: string }> {
  if (manualToken && manualToken.trim().length >= 16) {
    settings.pairingToken = manualToken.trim();
    const saved = await saveSettings(settings);
    return { ok: true, settings: saved, message: 'Manual pairing token saved.' };
  }

  try {
    const res = await fetch(`${getHttpBaseUrl(settings)}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extensionId: chrome.runtime.id }),
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, settings, message: `Pairing failed (${res.status}): ${text}` };
    }
    const data = (await res.json()) as { token?: string };
    if (!data.token) {
      return { ok: false, settings, message: 'Server did not return a pairing token.' };
    }
    settings.pairingToken = data.token;
    const saved = await saveSettings(settings);
    return { ok: true, settings: saved, message: 'Paired with local CinemaFlow server.' };
  } catch (err) {
    return {
      ok: false,
      settings,
      message:
        err instanceof Error
          ? `Could not connect to local server: ${err.message}`
          : 'Local server is not running.',
    };
  }
}

async function ensureOffscreenDocument(): Promise<void> {
  const existing = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification:
      'Capture selected tab audio for Gemini subtitle transcription while keeping movie audio audible.',
  });
}

async function broadcastSettingsToAllTabs(settings: ExtensionSettings): Promise<void> {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id) continue;
    const domain = extractHostname(tab.url);
    const siteAllowlisted = isDomainAllowlisted(domain, settings.adblock.allowlistedDomains);
    chrome.tabs
      .sendMessage(tab.id, {
        type: 'CONTENT_APPLY_SETTINGS',
        settings,
        siteAllowlisted,
      } satisfies RuntimeMessage)
      .catch(() => {
        // Tab may not have content script (e.g. chrome://)
      });
  }
}

async function sendToTab(
  tabId: number | null,
  message: RuntimeMessage,
  frameId?: number | null
): Promise<boolean> {
  if (!tabId) return false;
  try {
    if (typeof frameId === 'number' && frameId >= 0) {
      await chrome.tabs.sendMessage(tabId, message, { frameId });
    } else {
      await chrome.tabs.sendMessage(tabId, message);
    }
    return true;
  } catch {
    return false;
  }
}

let subtitleLifecycleChain: Promise<void> = Promise.resolve();

function runSubtitleLifecycle<T>(fn: () => Promise<T>): Promise<T> {
  const next = subtitleLifecycleChain.then(fn, fn);
  subtitleLifecycleChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function startSubtitlesForTab(requestedTabId?: number): Promise<{ ok: boolean; error?: string }> {
  return runSubtitleLifecycle(() => startSubtitlesForTabLocked(requestedTabId));
}

const NATIVE_HOST_NAME = 'com.cinemaflow.host';

interface NativeHostReply {
  ok: boolean;
  action: 'status' | 'start_server' | 'stop_server';
  online: boolean;
  pid?: number | null;
  alreadyRunning?: boolean;
  configured?: boolean;
  error?: string;
}

let nativeHostChecked = false;
let nativeHostInstalled = false;
let nativeEngineStarting = false;
let nativeEngineLastError: string | undefined;
let nativeEngineChain: Promise<unknown> = Promise.resolve();

function runNativeEngineSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = nativeEngineChain.then(fn, fn);
  nativeEngineChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function sendNativeHostRequest(
  action: 'status' | 'start_server' | 'stop_server',
  serverPort: number,
  timeoutMs = 11000
): Promise<{ ok: boolean; reply?: NativeHostReply; hostMissing?: boolean; error?: string }> {
  if (!chrome.runtime?.sendNativeMessage) {
    return {
      ok: false,
      hostMissing: true,
      error: 'Native messaging API unavailable.',
    };
  }
  try {
    const reply = await Promise.race([
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
        action,
        serverPort,
      }) as Promise<NativeHostReply>,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Native host request timed out.')), timeoutMs)
      ),
    ]);
    nativeHostChecked = true;
    nativeHostInstalled = true;
    nativeEngineLastError = reply?.ok ? undefined : reply?.error;
    return { ok: Boolean(reply?.ok), reply, error: reply?.error };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    const hostMissing =
      lower.includes('not found') ||
      lower.includes('forbidden') ||
      lower.includes('specified native messaging host') ||
      lower.includes('access');
    nativeHostChecked = true;
    if (hostMissing) {
      nativeHostInstalled = false;
    }
    nativeEngineLastError = msg;
    return { ok: false, hostMissing, error: msg };
  }
}

async function checkNativeHostAvailability(serverPort: number): Promise<void> {
  if (nativeHostChecked && nativeHostInstalled) return;
  await sendNativeHostRequest('status', serverPort, 1200);
}

async function startBackendEngineLocked(): Promise<{
  ok: boolean;
  nativeHostMissing?: boolean;
  extensionId?: string;
  error?: string;
}> {
  let settings = await loadSettings();
  const existing = await fetchServerHealth(settings);
  if (existing.online) {
    if (!settings.pairingToken) {
      await pairWithLocalServer(settings);
    }
    const session = await loadSessionState();
    if (!session.active && session.status === 'backend_unavailable') {
      session.status = 'ready';
      session.statusMessage = undefined;
      await saveSessionState(session);
    }
    return { ok: true };
  }

  nativeEngineStarting = true;
  nativeEngineLastError = undefined;
  try {
    const res = await sendNativeHostRequest('start_server', settings.serverPort, 12000);
    if (!res.ok || !res.reply?.online) {
      return {
        ok: false,
        nativeHostMissing: res.hostMissing,
        extensionId: chrome.runtime.id,
        error:
          res.error ??
          (res.hostMissing
            ? 'One-time Windows native launcher setup required to start engine from Chrome.'
            : 'Failed to start local subtitle engine.'),
      };
    }

    settings = await loadSettings();
    let needsPair = !settings.pairingToken;
    if (!needsPair) {
      try {
        const probe = await fetch(`${getHttpBaseUrl(settings)}/api/usage`, {
          headers: { Authorization: `Bearer ${settings.pairingToken}` },
        });
        if (probe.status === 401) needsPair = true;
      } catch {
        // Ignore transient probe error
      }
    }
    if (needsPair) {
      await pairWithLocalServer(settings);
    }
    const session = await loadSessionState();
    if (!session.active && (session.status === 'backend_unavailable' || session.status === 'error')) {
      session.status = 'ready';
      session.statusMessage = undefined;
      await saveSessionState(session);
    }
    return { ok: true };
  } finally {
    nativeEngineStarting = false;
  }
}

async function stopBackendEngineLocked(): Promise<{ ok: boolean; error?: string }> {
  const session = await loadSessionState();
  if (session.active) {
    await stopSubtitles();
  }
  const settings = await loadSettings();
  const res = await sendNativeHostRequest('stop_server', settings.serverPort, 4000);
  if (!res.ok) {
    return { ok: false, error: res.error ?? 'Could not stop subtitle engine.' };
  }
  const latestSession = await loadSessionState();
  if (!latestSession.active) {
    latestSession.status = 'ready';
    latestSession.statusMessage = undefined;
    await saveSessionState(latestSession);
  }
  return { ok: true };
}

async function probeTabMediaCapability(
  tabId: number,
  frameId?: number | null
): Promise<MediaCapabilityProbeResult | null> {
  try {
    const res = await Promise.race([
      typeof frameId === 'number' && frameId >= 0
        ? (chrome.tabs.sendMessage(
            tabId,
            { type: 'CONTENT_PROBE_MEDIA_CAPABILITY' } satisfies RuntimeMessage,
            { frameId }
          ) as Promise<{ ok?: boolean; capability?: MediaCapabilityProbeResult }>)
        : (chrome.tabs.sendMessage(tabId, {
            type: 'CONTENT_PROBE_MEDIA_CAPABILITY',
          } satisfies RuntimeMessage) as Promise<{
            ok?: boolean;
            capability?: MediaCapabilityProbeResult;
          }>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1600)),
    ]);
    return res?.ok && res.capability ? res.capability : null;
  } catch {
    return null;
  }
}

async function startSubtitlesForTabLocked(
  requestedTabId?: number,
  forceLiveFallbackReason?: string
): Promise<{ ok: boolean; error?: string }> {
  let settings = await loadSettings();
  if (!settings.subtitles.googleAudioConsentAccepted) {
    return {
      ok: false,
      error: 'Please review and accept the audio transmission notice before starting subtitles.',
    };
  }

  let targetTab: chrome.tabs.Tab | undefined;
  if (requestedTabId) {
    targetTab = await chrome.tabs.get(requestedTabId);
  } else {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetTab = active;
  }

  if (!targetTab?.id || !targetTab.url) {
    return { ok: false, error: 'No active browser tab found.' };
  }

  const domain = extractHostname(targetTab.url);
  if (!domain) {
    return {
      ok: false,
      error: 'Subtitles are supported on http:// and https:// web pages only.',
    };
  }

  const summary = getTabVideoSummary(targetTab.id);

  // Stop any existing session cleanly before starting a new one
  await stopSubtitlesLocked();
  clearActiveSyncedTrack();

  // Inspect automatic capability tiers (Priority A: Native Track -> B: Cache -> C: Precision Ahead -> D: Live)
  const capability =
    !forceLiveFallbackReason && settings.subtitles.syncMode === 'precision'
      ? await probeTabMediaCapability(targetTab.id, summary.activeFrameId)
      : null;

  // Priority A: Existing accurately timed subtitle/caption track
  if (capability?.nativeTrack && capability.nativeTrack.cues.length > 0) {
    let canTranslate = false;
    if (capability.nativeTrack.needsTranslation) {
      const health = await fetchServerHealth(settings);
      if (health.online && health.configured) {
        if (!settings.pairingToken) {
          const pairResult = await pairWithLocalServer(settings);
          if (pairResult.ok) settings = pairResult.settings;
        }
        canTranslate = Boolean(settings.pairingToken);
      }
    }

    const sessionId = crypto.randomUUID();
    const firstCue = capability.nativeTrack.cues[0]!;
    await saveSessionState({
      ...DEFAULT_SESSION_STATE,
      active: true,
      sessionId,
      tabId: targetTab.id,
      tabDomain: domain,
      tabTitle: targetTab.title ?? domain,
      status: 'generating',
      statusMessage: `Synchronized subtitles ready (existing ${capability.nativeTrack.label})`,
      mode: 'precision',
      syncMode: 'precision',
      sourceKind: 'native_track',
      model: 'native-track',
      startedAt: Date.now(),
      latestSegment: {
        id: firstCue.id,
        sessionId,
        seq: 0,
        generation: 0,
        text: firstCue.text,
        isFinal: true,
        startMs: firstCue.startMs,
        endMs: firstCue.endMs,
        estimatedTiming: false,
        source: 'native_track',
        createdAt: Date.now(),
      },
    });

    await sendToTab(
      targetTab.id,
      {
        type: 'CONTENT_START_PRECISION_SESSION',
        sessionId,
        sourceKind: 'native_track',
        mediaKey: capability.mediaKey,
        durationMs: capability.durationMs,
        audioTrackId: capability.audioTrackId,
        cues: capability.nativeTrack.cues,
        coveredRanges: [[0, capability.durationMs]],
        needsTranscription: false,
        needsTranslation: canTranslate,
        sourceLanguage: capability.nativeTrack.language,
        targetLanguage: settings.subtitles.targetLanguage,
      },
      summary.activeFrameId
    );
    return { ok: true };
  }

  // Priority B: Previously generated and locally cached subtitles for exact media identity/version
  const cachedTrack =
    capability?.hasVideo && capability.mediaKey && capability.durationMs > 0
      ? await lookupCachedSubtitleTrack({
          mediaKey: capability.mediaKey,
          durationMs: capability.durationMs,
          audioTrackId: capability.audioTrackId,
          sourceLanguage: settings.subtitles.sourceLanguage,
          targetLanguage: settings.subtitles.targetLanguage,
          model: DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
        })
      : null;

  const currentCoveredAhead = cachedTrack
    ? cachedTrack.coveredRanges.some(
        ([s, e]) =>
          capability!.currentTimeMs >= s - 500 &&
          e >= Math.min(capability!.durationMs - 1500, capability!.currentTimeMs + 15000)
      )
    : false;
  const fullMovieCached = cachedTrack
    ? cachedTrack.coveredRanges.some(
        ([s, e]) => s <= 1500 && e >= Math.max(0, capability!.durationMs - 2000)
      )
    : false;

  if (cachedTrack && cachedTrack.cues.length > 0 && (fullMovieCached || currentCoveredAhead || !capability?.aheadAccess.supported)) {
    const needsMoreAhead = Boolean(capability?.aheadAccess.supported && !fullMovieCached);
    if (needsMoreAhead) {
      const health = await fetchServerHealth(settings);
      if (!health.online || !health.configured) {
        // Still allow offline playback of cached cues
      } else if (!settings.pairingToken) {
        const pairResult = await pairWithLocalServer(settings);
        if (pairResult.ok) settings = pairResult.settings;
      }
    }

    const sessionId = crypto.randomUUID();
    await saveSessionState({
      ...DEFAULT_SESSION_STATE,
      active: true,
      sessionId,
      tabId: targetTab.id,
      tabDomain: domain,
      tabTitle: targetTab.title ?? domain,
      status: 'generating',
      statusMessage: fullMovieCached
        ? 'Synchronized subtitles ready (cached)'
        : 'Synchronized subtitles ready (resuming cached lookahead)',
      mode: 'precision',
      syncMode: 'precision',
      sourceKind: 'cache',
      model: cachedTrack.model,
      startedAt: Date.now(),
    });

    await sendToTab(
      targetTab.id,
      {
        type: 'CONTENT_START_PRECISION_SESSION',
        sessionId,
        sourceKind: 'cache',
        mediaKey: capability!.mediaKey,
        durationMs: capability!.durationMs,
        audioTrackId: capability!.audioTrackId,
        cues: cachedTrack.cues,
        coveredRanges: cachedTrack.coveredRanges,
        needsTranscription: needsMoreAhead,
        needsTranslation: false,
        sourceLanguage: settings.subtitles.sourceLanguage,
        targetLanguage: settings.subtitles.targetLanguage,
      },
      summary.activeFrameId
    );
    return { ok: true };
  }

  // Ensure server is running, paired, and configured for AI generation (Priority C or D)
  let health = await fetchServerHealth(settings);
  if (!health.online) {
    const autoLaunch = await runNativeEngineSerialized(() => startBackendEngineLocked());
    if (autoLaunch.ok) {
      settings = await loadSettings();
      health = await fetchServerHealth(settings);
    }
  }
  if (!health.online) {
    const session = await loadSessionState();
    session.status = 'backend_unavailable';
    session.statusMessage = nativeHostInstalled
      ? nativeEngineLastError || 'Local subtitle engine failed to start on 127.0.0.1:' + settings.serverPort
      : 'Subtitle engine is offline. Click Start Engine in the popup (or run install-native-host.ps1 once).';
    await saveSessionState(session);
    return { ok: false, error: session.statusMessage };
  }

  if (!settings.pairingToken) {
    const pairResult = await pairWithLocalServer(settings);
    if (!pairResult.ok) {
      return { ok: false, error: pairResult.message };
    }
    settings = pairResult.settings;
  }

  if (!health.configured) {
    const session = await loadSessionState();
    session.status = 'error';
    session.statusMessage = 'GEMINI_API_KEY is missing in the local server .env file.';
    await saveSessionState(session);
    return { ok: false, error: session.statusMessage };
  }

  // Priority C: Ahead-of-playback AI precision transcription (`gemini-3.5-transcribe`) without tabCapture
  if (capability?.aheadAccess.supported && settings.subtitles.syncMode === 'precision') {
    const sessionId = crypto.randomUUID();
    await saveSessionState({
      ...DEFAULT_SESSION_STATE,
      active: true,
      sessionId,
      tabId: targetTab.id,
      tabDomain: domain,
      tabTitle: targetTab.title ?? domain,
      status: 'connecting',
      statusMessage: 'Preparing synchronized subtitles...',
      mode: 'precision',
      syncMode: 'precision',
      sourceKind: 'gemini_transcribe',
      model: DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
      startedAt: Date.now(),
    });

    await sendToTab(
      targetTab.id,
      {
        type: 'CONTENT_START_PRECISION_SESSION',
        sessionId,
        sourceKind: 'gemini_transcribe',
        mediaKey: capability.mediaKey,
        durationMs: capability.durationMs,
        audioTrackId: capability.audioTrackId,
        cues: cachedTrack?.cues ?? [],
        coveredRanges: cachedTrack?.coveredRanges ?? [],
        needsTranscription: true,
        needsTranslation: false,
        sourceLanguage: settings.subtitles.sourceLanguage,
        targetLanguage: settings.subtitles.targetLanguage,
      },
      summary.activeFrameId
    );
    return { ok: true };
  }

  // Priority D: Optimized real-time tabCapture + `gemini-3.5-transcribe-live` fallback
  let streamId: string;
  try {
    streamId = await new Promise<string>((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: targetTab.id! }, (id) => {
        if (chrome.runtime.lastError || !id) {
          reject(new Error(chrome.runtime.lastError?.message ?? 'Capture permission denied.'));
          return;
        }
        resolve(id);
      });
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Tab capture permission was denied.';
    const session: ActiveSubtitleSessionState = {
      ...DEFAULT_SESSION_STATE,
      status: 'error',
      statusMessage: msg,
    };
    await saveSessionState(session);
    return { ok: false, error: msg };
  }

  await ensureOffscreenDocument();

  const liveStatusReason =
    forceLiveFallbackReason ??
    capability?.aheadAccess.reason ??
    'Live subtitles — future audio unavailable.';

  const sessionId = crypto.randomUUID();
  const nextSession: ActiveSubtitleSessionState = {
    active: true,
    sessionId,
    tabId: targetTab.id,
    tabDomain: domain,
    tabTitle: targetTab.title ?? domain,
    status: 'connecting',
    statusMessage: liveStatusReason,
    mode: 'live',
    syncMode: 'live',
    sourceKind: 'gemini_live',
    latencyMs: null,
    latestSegment: null,
    usage: null,
    diagnostics: null,
    startedAt: Date.now(),
  };
  await saveSessionState(nextSession);

  await sendToTab(targetTab.id, {
    type: 'CONTENT_SUBTITLE_STATUS',
    status: 'connecting',
    active: true,
    sessionId,
  });

  await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_START_CAPTURE',
    sessionId,
    streamId,
    serverUrl: getWsUrl(settings),
    pairingToken: settings.pairingToken,
    sourceLanguage: settings.subtitles.sourceLanguage,
    targetLanguage: settings.subtitles.targetLanguage,
    bilingualMode: settings.subtitles.bilingualMode,
    preferLiveMode: settings.subtitles.preferLiveMode,
    syncMode: 'live',
    tabDomain: domain,
    limits: settings.usageLimits,
  } satisfies RuntimeMessage);

  // If the tab was already in DOM fullscreen before capture began, sync window state.
  void syncCapturedTabFullscreenFromApi(targetTab.id);

  return { ok: true };
}

async function stopSubtitles(): Promise<void> {
  return runSubtitleLifecycle(() => stopSubtitlesLocked());
}

async function stopSubtitlesLocked(): Promise<void> {
  const session = await loadSessionState();
  const previousTabId = session.tabId;
  clearActiveSyncedTrack(session.sessionId ?? undefined);

  try {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE' } satisfies RuntimeMessage);
  } catch {
    // Offscreen document may not be open
  }

  await saveSessionState({ ...DEFAULT_SESSION_STATE });

  if (previousTabId) {
    await restoreCapturedFullscreenWindow(previousTabId);
    await sendToTab(previousTabId, {
      type: 'CONTENT_CLEAR_SUBTITLES',
    });
    await sendToTab(previousTabId, {
      type: 'CONTENT_SUBTITLE_STATUS',
      status: 'ready',
      active: false,
      sessionId: null,
    });
  } else {
    await restoreCapturedFullscreenWindow();
  }
}

async function buildPopupStateSnapshot(): Promise<PopupStateSnapshot> {
  const [settings, stats, subtitleSession, transcripts, activeTabs] = await Promise.all([
    loadSettings(),
    getAdBlockStats(),
    loadSessionState(),
    loadTranscripts(),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
  ]);

  const serverHealth = await fetchServerHealth(settings);
  if (!serverHealth.online && !nativeHostChecked) {
    await checkNativeHostAvailability(settings.serverPort);
  }
  let openSubtitlesStatus: PopupStateSnapshot['openSubtitlesStatus'] = null;
  if (serverHealth.online && settings.pairingToken) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      const statusRes = await fetch(`${getHttpBaseUrl(settings)}/api/subtitles/provider-status`, {
        headers: { Authorization: `Bearer ${settings.pairingToken}` },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (statusRes.status === 401) {
        await pairWithLocalServer(settings);
      } else if (statusRes.ok) {
        const json = (await statusRes.json()) as {
          ok?: boolean;
          status?: PopupStateSnapshot['openSubtitlesStatus'];
        };
        if (json.ok && json.status) {
          openSubtitlesStatus = json.status;
        }
      }
    } catch {
      // Ignore provider status probe failures
    }
  }
  const nativeEngine: NativeEngineUiState = {
    hostInstalled: nativeHostInstalled,
    hostChecked: nativeHostChecked,
    starting: nativeEngineStarting,
    extensionId: chrome.runtime.id,
    lastError: nativeEngineLastError,
  };
  const activeTab = activeTabs[0];
  const domain = extractHostname(activeTab?.url);
  const videoReport = getTabVideoSummary(activeTab?.id);

  if (subtitleSession.active && settings.subtitles.diagnosticsEnabled) {
    try {
      const audioRes = await Promise.race([
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_GET_AUDIO_DIAGNOSTICS',
        } satisfies RuntimeMessage) as Promise<{
          ok?: boolean;
          audioDiagnostics?: AudioPipelineDiagnostics;
        }>,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 250)),
      ]);
      if (audioRes?.ok && audioRes.audioDiagnostics) {
        subtitleSession.audioDiagnostics = audioRes.audioDiagnostics;
      }
    } catch {
      // Offscreen may not be running
    }
  }

  return {
    settings,
    stats,
    subtitleSession,
    serverHealth,
    nativeEngine,
    openSubtitlesStatus,
    currentTab: {
      id: activeTab?.id ?? null,
      domain,
      title: activeTab?.title ?? null,
      url: activeTab?.url ?? null,
      supported: Boolean(domain),
      allowlisted: isDomainAllowlisted(domain, settings.adblock.allowlistedDomains),
      strictPopups: domainMatchesList(domain, settings.adblock.strictPopupDomains),
      hasVideo: videoReport.hasVideo,
      videoCount: videoReport.videoCount,
    },
    transcriptsCount: transcripts.length,
  };
}

function mergeSettings(base: ExtensionSettings, patch: Partial<ExtensionSettings>): ExtensionSettings {
  return ExtensionSettingsSchema.parse({
    ...base,
    ...patch,
    adblock: patch.adblock ? { ...base.adblock, ...patch.adblock } : base.adblock,
    subtitles: patch.subtitles
      ? {
          ...base.subtitles,
          ...patch.subtitles,
          appearance: patch.subtitles.appearance
            ? { ...base.subtitles.appearance, ...patch.subtitles.appearance }
            : base.subtitles.appearance,
        }
      : base.subtitles,
    usageLimits: patch.usageLimits
      ? { ...base.usageLimits, ...patch.usageLimits }
      : base.usageLimits,
  });
}

interface CapturedFullscreenRecord {
  tabId: number;
  windowId: number;
  previousState: chrome.windows.windowStateEnum;
}

const CAPTURED_FS_STORAGE_KEY = 'cinemaflow_captured_fullscreen_window';
let capturedFullscreenRecord: CapturedFullscreenRecord | null = null;
let fullscreenSyncQueue: Promise<void> = Promise.resolve();

async function loadCapturedFullscreenRecord(): Promise<CapturedFullscreenRecord | null> {
  if (capturedFullscreenRecord) {
    return capturedFullscreenRecord;
  }
  try {
    const data = await chrome.storage.session.get(CAPTURED_FS_STORAGE_KEY);
    const saved = data[CAPTURED_FS_STORAGE_KEY] as CapturedFullscreenRecord | undefined;
    if (saved && typeof saved.tabId === 'number' && typeof saved.windowId === 'number') {
      capturedFullscreenRecord = saved;
      return saved;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

async function saveCapturedFullscreenRecord(record: CapturedFullscreenRecord | null): Promise<void> {
  capturedFullscreenRecord = record;
  try {
    if (record) {
      await chrome.storage.session.set({ [CAPTURED_FS_STORAGE_KEY]: record });
    } else {
      await chrome.storage.session.remove(CAPTURED_FS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function enqueueFullscreenSync(fn: () => Promise<void>): Promise<void> {
  const next = fullscreenSyncQueue.then(fn, fn);
  fullscreenSyncQueue = next.catch(() => {});
  return next;
}

/**
 * Chromium forces tabs under active `chrome.tabCapture` into windowed Tab-Contents
 * Fullscreen instead of promoting the OS browser window to native fullscreen.
 * When `tabCapture` enters DOM fullscreen for an active subtitle session, promote
 * its containing browser window to `fullscreen` and restore the prior window state
 * as soon as fullscreen ends, capture stops, or the user switches/closes the tab.
 */
async function syncCapturedTabWindowFullscreen(tabId: number, isFullscreen: boolean): Promise<void> {
  return enqueueFullscreenSync(async () => {
    if (!isFullscreen) {
      await restoreCapturedFullscreenWindowUnlocked(tabId);
      return;
    }

    const session = await loadSessionState();
    if (!session.active || session.tabId !== tabId) {
      return;
    }

    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }

    if (!tab.active || tab.windowId === undefined) {
      return;
    }

    const existing = await loadCapturedFullscreenRecord();
    if (existing && existing.tabId === tabId && existing.windowId === tab.windowId) {
      try {
        const win = await chrome.windows.get(tab.windowId);
        if (win.state !== 'fullscreen') {
          await chrome.windows.update(tab.windowId, { state: 'fullscreen' });
        }
      } catch {
        // Window may have closed
      }
      return;
    }

    let win: chrome.windows.Window;
    try {
      win = await chrome.windows.get(tab.windowId);
    } catch {
      return;
    }

    if (win.id === undefined || !win.state || win.state === 'fullscreen') {
      // Respect user-initiated OS fullscreen (e.g., F11) — never take ownership of it.
      return;
    }

    const previousState: chrome.windows.windowStateEnum =
      win.state === 'minimized' ? 'normal' : win.state;

    await saveCapturedFullscreenRecord({
      tabId,
      windowId: win.id,
      previousState,
    });

    try {
      await chrome.windows.update(win.id, { state: 'fullscreen' });
    } catch {
      await saveCapturedFullscreenRecord(null);
    }
  });
}

async function restoreCapturedFullscreenWindowUnlocked(tabId?: number): Promise<void> {
  const existing = await loadCapturedFullscreenRecord();
  if (!existing) {
    return;
  }
  if (tabId !== undefined && existing.tabId !== tabId) {
    return;
  }

  await saveCapturedFullscreenRecord(null);

  try {
    const win = await chrome.windows.get(existing.windowId);
    if (win.state === 'fullscreen') {
      await chrome.windows.update(existing.windowId, { state: existing.previousState });
    }
  } catch {
    // Window was already closed
  }
}

async function restoreCapturedFullscreenWindow(tabId?: number): Promise<void> {
  return enqueueFullscreenSync(() => restoreCapturedFullscreenWindowUnlocked(tabId));
}

async function syncCapturedTabFullscreenFromApi(tabId: number): Promise<void> {
  if (!chrome.tabCapture?.getCapturedTabs) {
    return;
  }
  try {
    const captured = await new Promise<chrome.tabCapture.CaptureInfo[]>((resolve) => {
      chrome.tabCapture.getCapturedTabs((tabs) => {
        if (chrome.runtime.lastError || !tabs) {
          resolve([]);
          return;
        }
        resolve(tabs);
      });
    });
    const info = captured.find((t) => t.tabId === tabId);
    if (info && info.status === 'active') {
      await syncCapturedTabWindowFullscreen(tabId, Boolean(info.fullscreen));
    }
  } catch {
    // Ignore API lookup errors
  }
}

// Initialization on install / startup / SW wake
chrome.runtime.onInstalled.addListener(() => {
  void loadSettings().then((s) => syncDnrRulesFromSettings(s.adblock));
});

chrome.runtime.onStartup.addListener(() => {
  void loadSettings().then((s) => syncDnrRulesFromSettings(s.adblock));
});

registerAdBlockerListeners();

if (chrome.tabCapture?.onStatusChanged) {
  chrome.tabCapture.onStatusChanged.addListener((info) => {
    const isActiveFullscreen = info.status === 'active' && info.fullscreen;
    void syncCapturedTabWindowFullscreen(info.tabId, isActiveFullscreen);
  });
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  void enqueueFullscreenSync(async () => {
    const existing = await loadCapturedFullscreenRecord();
    if (
      existing &&
      existing.windowId === activeInfo.windowId &&
      existing.tabId !== activeInfo.tabId
    ) {
      await restoreCapturedFullscreenWindowUnlocked(existing.tabId);
      return;
    }

    const session = await loadSessionState();
    if (session.active && session.tabId === activeInfo.tabId) {
      // Release lock temporarily to let syncCapturedTabFullscreenFromApi query state
    }
  }).then(async () => {
    const session = await loadSessionState();
    if (session.active && session.tabId === activeInfo.tabId) {
      await syncCapturedTabFullscreenFromApi(activeInfo.tabId);
    }
  });
});

// Clean up subtitle capture if user closes the captured tab
chrome.tabs.onRemoved.addListener((tabId) => {
  tabVideoFrames.delete(tabId);
  void restoreCapturedFullscreenWindow(tabId);
  void loadSessionState().then((session) => {
    if (session.active && session.tabId === tabId) {
      void stopSubtitles();
    }
  });
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) {
    tabVideoFrames.delete(details.tabId);
  } else {
    const frames = tabVideoFrames.get(details.tabId);
    if (frames?.delete(details.frameId)) {
      const summary = getTabVideoSummary(details.tabId);
      void sendToTab(
        details.tabId,
        { type: 'CONTENT_SET_VIDEO_OWNER', hasChildVideo: summary.hasChildVideo },
        0
      );
    }
  }
});

// Keyboard shortcuts
chrome.commands.onCommand.addListener((command) => {
  void handleCommand(command);
});

async function handleCommand(command: string): Promise<void> {
  if (command === 'toggle-subtitles') {
    const session = await loadSessionState();
    if (session.active) {
      await stopSubtitles();
    } else {
      await startSubtitlesForTab();
    }
    return;
  }

  if (command === 'increase-subtitle-size' || command === 'decrease-subtitle-size') {
    const delta = command === 'increase-subtitle-size' ? 2 : -2;
    const settings = await loadSettings();
    const nextSize = Math.max(14, Math.min(56, settings.subtitles.appearance.fontSizePx + delta));
    const updated = mergeSettings(settings, {
      subtitles: {
        ...settings.subtitles,
        appearance: { ...settings.subtitles.appearance, fontSizePx: nextSize },
      },
    });
    await saveSettings(updated);
    await broadcastSettingsToAllTabs(updated);
    return;
  }

  if (command === 'toggle-subtitle-visibility') {
    const settings = await loadSettings();
    const updated = mergeSettings(settings, {
      subtitles: {
        ...settings.subtitles,
        subtitlesVisible: !settings.subtitles.subtitlesVisible,
      },
    });
    await saveSettings(updated);
    await broadcastSettingsToAllTabs(updated);
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (
    message.type === 'OFFSCREEN_START_CAPTURE' ||
    message.type === 'OFFSCREEN_STOP_CAPTURE' ||
    message.type === 'OFFSCREEN_GET_AUDIO_DIAGNOSTICS' ||
    message.type === 'OFFSCREEN_UPDATE_LANGUAGES' ||
    message.type === 'OFFSCREEN_PLAYBACK_EVENT'
  ) {
    return false;
  }
  void handleRuntimeMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((err) => {
      console.error('[CinemaFlow] Runtime message error:', err);
      sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Unexpected error' });
    });
  return true;
});

async function handleRuntimeMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender
): Promise<unknown> {
  switch (message.type) {
    case 'GET_STATE': {
      const state = await buildPopupStateSnapshot();
      return { ok: true, state };
    }

    case 'GET_CONTENT_INIT': {
      const [settings, subtitleSession] = await Promise.all([
        loadSettings(),
        loadSessionState(),
      ]);
      const domain = extractHostname(sender.tab?.url);
      const allowlisted = isDomainAllowlisted(domain, settings.adblock.allowlistedDomains);
      const summary = getTabVideoSummary(sender.tab?.id);
      return {
        ok: true,
        settings,
        allowlisted,
        hasChildVideo: summary.hasChildVideo,
        subtitleSession: {
          active: subtitleSession.active,
          sessionId: subtitleSession.sessionId,
        },
      };
    }

    case 'GET_SERVER_HEALTH': {
      const settings = await loadSettings();
      const health = await fetchServerHealth(settings);
      return { ok: true, health };
    }

    case 'PAIR_SERVER': {
      const settings = await loadSettings();
      return pairWithLocalServer(settings, message.manualToken);
    }

    case 'UPDATE_SETTINGS': {
      const current = await loadSettings();
      const updated = mergeSettings(current, message.patch);
      await saveSettings(updated);
      if (message.patch.adblock !== undefined) {
        await syncDnrRulesFromSettings(updated.adblock);
      }
      await broadcastSettingsToAllTabs(updated);

      const languageChanged =
        updated.subtitles.sourceLanguage !== current.subtitles.sourceLanguage ||
        updated.subtitles.targetLanguage !== current.subtitles.targetLanguage ||
        updated.subtitles.bilingualMode !== current.subtitles.bilingualMode;

      if (languageChanged) {
        const session = await loadSessionState();
        if (session.active && session.sessionId) {
          chrome.runtime
            .sendMessage({
              type: 'OFFSCREEN_UPDATE_LANGUAGES',
              sessionId: session.sessionId,
              sourceLanguage: updated.subtitles.sourceLanguage,
              targetLanguage: updated.subtitles.targetLanguage,
              bilingualMode: updated.subtitles.bilingualMode,
            } satisfies RuntimeMessage)
            .catch(() => {});
        }
      }

      return { ok: true, settings: updated };
    }

    case 'PREVIEW_SUBTITLE_APPEARANCE': {
      const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
      for (const tab of tabs) {
        if (!tab.id) continue;
        chrome.tabs
          .sendMessage(tab.id, {
            type: 'CONTENT_PREVIEW_APPEARANCE',
            appearance: message.appearance,
            timingOffsetMs: message.timingOffsetMs,
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
      return { ok: true };
    }

    case 'RESET_SETTINGS': {
      const current = await loadSettings();
      const fresh = ExtensionSettingsSchema.parse({
        pairingToken: current.pairingToken,
        subtitles: {
          googleAudioConsentAccepted: current.subtitles.googleAudioConsentAccepted,
          appearance: DEFAULT_SUBTITLE_APPEARANCE,
        },
      });
      await saveSettings(fresh);
      await saveStats({ ...DEFAULT_STATS, byDomain: {} });
      await syncDnrRulesFromSettings(fresh.adblock);
      await broadcastSettingsToAllTabs(fresh);
      return { ok: true, settings: fresh };
    }

    case 'TOGGLE_SITE_ALLOWLIST': {
      const settings = await loadSettings();
      const cleanDomain = message.domain.toLowerCase();
      const nextList = message.allowlisted
        ? Array.from(new Set([...settings.adblock.allowlistedDomains, cleanDomain]))
        : settings.adblock.allowlistedDomains.filter((d) => d.toLowerCase() !== cleanDomain);

      const updated = mergeSettings(settings, {
        adblock: { ...settings.adblock, allowlistedDomains: nextList },
      });
      await saveSettings(updated);
      await syncDnrRulesFromSettings(updated.adblock);
      await broadcastSettingsToAllTabs(updated);
      return { ok: true, settings: updated };
    }

    case 'TOGGLE_SITE_STRICT_POPUPS': {
      const settings = await loadSettings();
      const cleanDomain = message.domain.toLowerCase();
      const nextList = message.enabled
        ? Array.from(new Set([...settings.adblock.strictPopupDomains, cleanDomain]))
        : settings.adblock.strictPopupDomains.filter((d) => d.toLowerCase() !== cleanDomain);

      const updated = mergeSettings(settings, {
        adblock: { ...settings.adblock, strictPopupDomains: nextList },
      });
      await saveSettings(updated);
      await broadcastSettingsToAllTabs(updated);
      return { ok: true, settings: updated };
    }

    case 'GET_POPUP_POLICY': {
      const settings = await loadSettings();
      const topDomain = extractHostname(sender.tab?.url) ?? message.frameHost?.toLowerCase() ?? '';
      return {
        ok: true,
        policy: {
          globalEnabled: settings.adblock.globalEnabled,
          popupProtectionEnabled: settings.adblock.popupProtectionEnabled,
          siteAllowlisted: isDomainAllowlisted(topDomain, settings.adblock.allowlistedDomains),
          strictEnabled: domainMatchesList(topDomain, settings.adblock.strictPopupDomains),
          knownPopupDomains: Array.from(getKnownPopupDomains()),
          allowedDestinations: settings.adblock.popupAllowedDestinations,
          topHostname: topDomain,
        },
      };
    }

    case 'GET_POPUP_DIAGNOSTICS': {
      return { ok: true, events: getPopupDiagnostics() };
    }

    case 'POPUP_GUARD_EVENT': {
      const settings = await loadSettings();
      const sourceDomain =
        extractHostname(sender.tab?.url) ?? extractHostname(message.frameUrl) ?? 'unknown';
      recordMainWorldPopupBlocked({
        sourceTabId: sender.tab?.id ?? null,
        sourceFrameId: sender.frameId ?? null,
        sourceDomain,
        url: message.url,
        mechanism: message.mechanism,
        reason: message.reason,
        diagnosticsEnabled: settings.adblock.popupDiagnosticsEnabled,
      });
      return { ok: true };
    }

    case 'REGISTER_EXPLICIT_USER_LINK': {
      registerExplicitUserLink(message.url);
      return { ok: true };
    }

    case 'UPDATE_FILTER_LISTS': {
      const result = await updateRemoteFilterLists();
      const settings = await loadSettings();
      return { ...result, settings };
    }

    case 'START_SUBTITLES': {
      return startSubtitlesForTab(message.tabId);
    }

    case 'FIND_AND_SYNC_SUBTITLES': {
      const subSyncDeps = buildSubSyncDeps();
      return runSubtitleLifecycle(() =>
        findAndSyncSubtitlesOrchestrated(subSyncDeps, {
          tabId: message.tabId,
          userConfirmedTitle: message.userConfirmedTitle,
          userConfirmedYear: message.userConfirmedYear,
          userConfirmedSeason: message.userConfirmedSeason,
          userConfirmedEpisode: message.userConfirmedEpisode,
          preferHearingImpaired: message.preferHearingImpaired,
        })
      );
    }

    case 'SWITCH_SUBTITLE_CANDIDATE': {
      const subSyncDeps = buildSubSyncDeps();
      return runSubtitleLifecycle(() =>
        switchSubtitleCandidateOrchestrated(subSyncDeps, message.candidateId)
      );
    }

    case 'IMPORT_SUBTITLE_FILE': {
      const subSyncDeps = buildSubSyncDeps();
      return runSubtitleLifecycle(() =>
        importSubtitleFileOrchestrated(subSyncDeps, {
          tabId: message.tabId,
          fileName: message.fileName,
          rawBase64: message.rawBase64,
          language: message.language,
        })
      );
    }

    case 'EXPORT_ACTIVE_SUBTITLES': {
      return exportActiveSubtitlesOrchestrated(message.format);
    }

    case 'VERIFY_SUBTITLE_ALIGNMENT_NOW': {
      const session = await loadSessionState();
      if (!session.sessionId) {
        return { ok: false, error: 'No active subtitle session.' };
      }
      const subSyncDeps = buildSubSyncDeps();
      return verifyActiveSyncedSubtitles(
        subSyncDeps,
        session.sessionId,
        Boolean(message.forceSemantic)
      );
    }

    case 'CLEAR_SYNCED_SUBTITLE_CACHE': {
      await clearSyncedSubtitleCache();
      await clearSubtitleCache();
      return { ok: true };
    }

    case 'STOP_SUBTITLES': {
      await stopSubtitles();
      return { ok: true };
    }

    case 'START_BACKEND_ENGINE': {
      return runNativeEngineSerialized(() => startBackendEngineLocked());
    }

    case 'STOP_BACKEND_ENGINE': {
      return runNativeEngineSerialized(() => stopBackendEngineLocked());
    }

    case 'CHECK_NATIVE_HOST': {
      const settings = await loadSettings();
      await checkNativeHostAvailability(settings.serverPort);
      return {
        ok: true,
        nativeEngine: {
          hostInstalled: nativeHostInstalled,
          hostChecked: nativeHostChecked,
          starting: nativeEngineStarting,
          extensionId: chrome.runtime.id,
          lastError: nativeEngineLastError,
        },
      };
    }

    case 'ADJUST_SUBTITLE_SIZE': {
      const settings = await loadSettings();
      const nextSize = Math.max(
        14,
        Math.min(56, settings.subtitles.appearance.fontSizePx + message.deltaPx)
      );
      const updated = mergeSettings(settings, {
        subtitles: {
          ...settings.subtitles,
          appearance: { ...settings.subtitles.appearance, fontSizePx: nextSize },
        },
      });
      await saveSettings(updated);
      await broadcastSettingsToAllTabs(updated);
      return { ok: true, settings: updated };
    }

    case 'TOGGLE_SUBTITLE_VISIBILITY': {
      const settings = await loadSettings();
      const updated = mergeSettings(settings, {
        subtitles: {
          ...settings.subtitles,
          subtitlesVisible: !settings.subtitles.subtitlesVisible,
        },
      });
      await saveSettings(updated);
      await broadcastSettingsToAllTabs(updated);
      return { ok: true, settings: updated };
    }

    case 'GET_TRANSCRIPTS': {
      const entries = await loadTranscripts();
      return { ok: true, entries };
    }

    case 'CLEAR_TRANSCRIPTS': {
      await saveTranscripts([]);
      return { ok: true };
    }

    case 'DELETE_TRANSCRIPT_ENTRY': {
      const entries = await loadTranscripts();
      await saveTranscripts(entries.filter((e) => e.id !== message.id));
      return { ok: true };
    }

    case 'VIDEO_DETECTION_REPORT': {
      const tabId = sender.tab?.id;
      const frameId = sender.frameId ?? 0;
      if (tabId) {
        let frames = tabVideoFrames.get(tabId);
        if (!frames) {
          frames = new Map();
          tabVideoFrames.set(tabId, frames);
        }
        frames.set(frameId, {
          hasVideo: message.hasVideo,
          hasVisibleVideo: message.hasVisibleVideo ?? message.hasVideo,
          videoCount: message.videoCount,
          selectedIndex: message.selectedIndex,
          videoArea: message.videoArea ?? 0,
          isPlaying: message.isPlaying ?? false,
        });
        const summary = getTabVideoSummary(tabId);
        // Inform top frame when an embedded iframe owns the active video so subtitles don't double-render
        await sendToTab(
          tabId,
          { type: 'CONTENT_SET_VIDEO_OWNER', hasChildVideo: summary.hasChildVideo },
          0
        );
        // If session is active on this tab and this child frame just mounted a video, hydrate it
        if (message.hasVideo && frameId > 0) {
          const session = await loadSessionState();
          if (session.active && session.tabId === tabId && session.sessionId) {
            await sendToTab(
              tabId,
              {
                type: 'CONTENT_SUBTITLE_STATUS',
                status: session.status,
                active: true,
                sessionId: session.sessionId,
              },
              frameId
            );
          }
        }
      }
      return { ok: true };
    }

    case 'SELECT_VIDEO_INDEX': {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab?.id) {
        const summary = getTabVideoSummary(activeTab.id);
        await sendToTab(activeTab.id, message, summary.activeFrameId);
      }
      return { ok: true };
    }

    case 'PLAYBACK_STATE_FROM_CONTENT': {
      const session = await loadSessionState();
      if (session.active && session.sessionId && sender.tab?.id === session.tabId) {
        const summary = getTabVideoSummary(session.tabId);
        const senderFrame = sender.frameId ?? 0;
        // Ignore stray pause events from non-owner promo/ad frames
        if (
          message.event === 'pause' &&
          summary.activeFrameId !== null &&
          senderFrame !== summary.activeFrameId
        ) {
          return { ok: true };
        }
        if (message.event === 'pause') {
          session.status = 'paused';
          await saveSessionState(session);
        } else if (message.event === 'play' && session.status === 'paused') {
          session.status = 'listening';
          await saveSessionState(session);
        }
        chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_PLAYBACK_EVENT',
            sessionId: session.sessionId,
            event: message.event,
            mediaTimeMs: message.mediaTimeMs,
            playbackRate: message.playbackRate,
            generation: message.generation,
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
      return { ok: true };
    }

    case 'PRECISION_TRANSCRIBE_SEGMENT': {
      const settings = await loadSettings();
      if (!settings.pairingToken) {
        return { ok: false, error: 'Not paired with local server.' };
      }
      try {
        const res = await fetch(`${getHttpBaseUrl(settings)}/api/transcribe-segment`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.pairingToken}`,
          },
          body: JSON.stringify({
            chunkStartMs: message.chunkStartMs,
            durationMs: message.durationMs,
            mediaDurationMs: message.mediaDurationMs,
            mediaKey: message.mediaKey,
            audioTrackId: message.audioTrackId,
            sourceLanguage: settings.subtitles.sourceLanguage,
            targetLanguage: settings.subtitles.targetLanguage,
            maxLines: settings.subtitles.appearance.maxLines,
            pcm16Base64: message.pcm16Base64,
          }),
        });
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}` };
        }
        const data = (await res.json()) as {
          ok: boolean;
          model?: string;
          rtf?: number;
          words?: unknown[];
          cues?: SubtitleCue[];
          usage?: ActiveSubtitleSessionState['usage'];
        };
        if (data.usage) {
          const session = await loadSessionState();
          if (session.sessionId === message.sessionId) {
            session.usage = data.usage;
            await saveSessionState(session);
          }
        }
        return data;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Transcription failed' };
      }
    }

    case 'PRECISION_TRANSLATE_CUES': {
      const settings = await loadSettings();
      if (!settings.pairingToken) {
        return { ok: false, error: 'Not paired with local server.' };
      }
      try {
        const res = await fetch(`${getHttpBaseUrl(settings)}/api/translate-cues`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.pairingToken}`,
          },
          body: JSON.stringify({
            cues: message.cues,
            sourceLanguage: message.sourceLanguage,
            targetLanguage: message.targetLanguage,
          }),
        });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return await res.json();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Translation failed' };
      }
    }

    case 'PRECISION_SAVE_CUES_CACHE': {
      const settings = await loadSettings();
      await upsertCachedSubtitleCues({
        mediaKey: message.mediaKey,
        durationMs: message.durationMs,
        audioTrackId: message.audioTrackId,
        sourceLanguage: settings.subtitles.sourceLanguage,
        targetLanguage: settings.subtitles.targetLanguage,
        model: message.model,
        cues: message.cues,
        coveredRange: message.coveredRange,
      });

      if (settings.subtitles.saveTranscriptHistory && message.cues.length > 0) {
        const session = await loadSessionState();
        const existing = await loadTranscripts();
        const seenIds = new Set(existing.map((e) => e.id));
        const additions: TranscriptEntry[] = [];
        for (const cue of message.cues) {
          if (seenIds.has(cue.id)) continue;
          additions.push({
            id: cue.id,
            domain: session.tabDomain ?? 'unknown',
            title: session.tabTitle ?? 'Video',
            text: cue.text,
            translatedText: cue.translatedText,
            detectedLanguage: cue.language,
            startMs: cue.startMs,
            endMs: cue.endMs,
            estimatedTiming: cue.estimatedTiming,
            createdAt: Date.now(),
          });
        }
        if (additions.length > 0) {
          await saveTranscripts([...existing, ...additions]);
        }
      }
      return { ok: true };
    }

    case 'PRECISION_STATUS_UPDATE': {
      const session = await loadSessionState();
      if (!session.active || session.sessionId !== message.sessionId) return { ok: true };
      session.status = message.status;
      if (message.statusMessage) session.statusMessage = message.statusMessage;
      session.sourceKind = message.sourceKind;
      if (typeof message.bufferLeadSeconds === 'number') {
        session.bufferLeadSeconds = message.bufferLeadSeconds;
      }
      if (message.model) session.model = message.model;
      if (message.latestCue) {
        session.latestSegment = {
          id: message.latestCue.id,
          sessionId: message.sessionId,
          seq: 0,
          generation: 0,
          text: message.latestCue.text,
          translatedText: message.latestCue.translatedText,
          isFinal: true,
          startMs: message.latestCue.startMs,
          endMs: message.latestCue.endMs,
          estimatedTiming: false,
          source: message.sourceKind,
          createdAt: Date.now(),
        };
      }
      await saveSessionState(session);
      return { ok: true };
    }

    case 'PRECISION_FALLBACK_TO_LIVE': {
      const session = await loadSessionState();
      if (!session.active || session.sessionId !== message.sessionId || !session.tabId) {
        return { ok: true };
      }
      const tabId = session.tabId;
      return runSubtitleLifecycle(() => startSubtitlesForTabLocked(tabId, message.reason));
    }

    case 'REQUEST_LOOKAHEAD_TRANSCRIPTION': {
      const settings = await loadSettings();
      if (!settings.pairingToken) {
        return { ok: false, error: 'Not paired with local server.' };
      }
      try {
        const res = await fetch(`${getHttpBaseUrl(settings)}/api/lookahead`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.pairingToken}`,
          },
          body: JSON.stringify({
            mediaStartMs: message.mediaStartMs,
            durationMs: message.durationMs,
            sourceLanguage: settings.subtitles.sourceLanguage,
            targetLanguage: settings.subtitles.targetLanguage,
            pcm16Base64: message.pcm16Base64,
          }),
        });
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}` };
        }
        return (await res.json()) as { ok: boolean; segments?: unknown[] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Lookahead failed' };
      }
    }

    case 'OFFSCREEN_STATUS_UPDATE': {
      const session = await loadSessionState();
      if (session.sessionId && message.sessionId && session.sessionId !== message.sessionId) {
        return { ok: true };
      }
      session.status = message.status;
      session.statusMessage = message.message;
      if (message.mode) session.mode = message.mode;
      if (message.model) session.model = message.model;
      if (
        message.status === 'ready' ||
        message.status === 'backend_unavailable' ||
        message.status === 'error'
      ) {
        session.active = false;
      }
      await saveSessionState(session);
      await sendToTab(session.tabId, {
        type: 'CONTENT_SUBTITLE_STATUS',
        status: session.status,
        active: session.active,
        sessionId: session.sessionId,
      });
      return { ok: true };
    }

    case 'OFFSCREEN_SUBTITLE_EVENT': {
      const session = await loadSessionState();
      if (!session.active || session.sessionId !== message.segment.sessionId) {
        return { ok: true };
      }
      const statusChanged = session.status !== 'generating';
      session.status = 'generating';
      session.latestSegment = message.segment;
      if (typeof message.segment.latencyMs === 'number') {
        session.latencyMs = message.segment.latencyMs;
      }
      // Dispatch subtitle immediately to active tab/frame BEFORE async storage persistence
      const summary = getTabVideoSummary(session.tabId ?? undefined);
      const delivered = await sendToTab(
        session.tabId,
        {
          type: 'CONTENT_SUBTITLE_EVENT',
          segment: message.segment,
        },
        summary.activeFrameId
      );
      if (!delivered && summary.activeFrameId !== null) {
        // Stale frame closed/reloaded: clean up owner entry and broadcast safely to live frames
        tabVideoFrames.get(session.tabId!)?.delete(summary.activeFrameId);
        await sendToTab(
          session.tabId,
          { type: 'CONTENT_SET_VIDEO_OWNER', hasChildVideo: false },
          0
        );
        await sendToTab(session.tabId, {
          type: 'CONTENT_SUBTITLE_EVENT',
          segment: message.segment,
        });
      }
      if (message.segment.isFinal || statusChanged) {
        void saveSessionState(session);
      }

      // Optionally persist finalized transcript entries ONLY when user enabled transcript history
      if (message.segment.isFinal) {
        const settings = await loadSettings();
        if (settings.subtitles.saveTranscriptHistory) {
          const existing = await loadTranscripts();
          const entry: TranscriptEntry = {
            id: message.segment.id,
            domain: session.tabDomain ?? 'unknown',
            title: session.tabTitle ?? 'Video',
            text: message.segment.text,
            translatedText: message.segment.translatedText,
            detectedLanguage: message.segment.detectedLanguage,
            startMs: message.segment.startMs,
            endMs: message.segment.endMs,
            estimatedTiming: message.segment.estimatedTiming,
            createdAt: message.segment.createdAt,
          };
          await saveTranscripts([...existing, entry]);
        }
      }
      return { ok: true };
    }

    case 'OFFSCREEN_TRANSLATION_UPDATE': {
      const session = await loadSessionState();
      if (session.sessionId !== message.sessionId) return { ok: true };
      if (session.latestSegment?.id === message.segmentId) {
        session.latestSegment = {
          ...session.latestSegment,
          translatedText: message.translatedText,
        };
        await saveSessionState(session);
      }
      const summary = getTabVideoSummary(session.tabId ?? undefined);
      const delivered = await sendToTab(
        session.tabId,
        {
          type: 'CONTENT_TRANSLATION_UPDATE',
          sessionId: message.sessionId,
          segmentId: message.segmentId,
          translatedText: message.translatedText,
        },
        summary.activeFrameId
      );
      if (!delivered && summary.activeFrameId !== null) {
        await sendToTab(session.tabId, {
          type: 'CONTENT_TRANSLATION_UPDATE',
          sessionId: message.sessionId,
          segmentId: message.segmentId,
          translatedText: message.translatedText,
        });
      }

      const settings = await loadSettings();
      if (settings.subtitles.saveTranscriptHistory) {
        const entries = await loadTranscripts();
        const updated = entries.map((e) =>
          e.id === message.segmentId ? { ...e, translatedText: message.translatedText } : e
        );
        await saveTranscripts(updated);
      }
      return { ok: true };
    }

    case 'OFFSCREEN_USAGE_UPDATE': {
      const session = await loadSessionState();
      session.usage = message.usage;
      await saveSessionState(session);
      return { ok: true };
    }

    case 'OFFSCREEN_DIAGNOSTICS_UPDATE': {
      const session = await loadSessionState();
      const existingStable = session.diagnostics;
      session.diagnostics = existingStable
        ? {
            ...message.diagnostics,
            stabilizationMedianMs: existingStable.stabilizationMedianMs,
            captionUpdatesCount: existingStable.captionUpdatesCount,
            textRevisionCount: existingStable.textRevisionCount,
            previouslyVisibleWordsReplaced: existingStable.previouslyVisibleWordsReplaced,
            unexpectedDisappearances: existingStable.unexpectedDisappearances,
            renderMedianMs: existingStable.renderMedianMs,
            renderP95Ms: existingStable.renderP95Ms,
          }
        : message.diagnostics;
      await saveSessionState(session);
      return { ok: true };
    }

    case 'CONTENT_SUBTITLE_METRICS': {
      const session = await loadSessionState();
      if (!session.active || session.sessionId !== message.sessionId || !session.diagnostics) {
        return { ok: true };
      }
      session.diagnostics = {
        ...session.diagnostics,
        captionUpdatesCount: message.captionUpdatesCount,
        textRevisionCount: message.textRevisionCount,
        previouslyVisibleWordsReplaced: message.previouslyVisibleWordsReplaced,
        unexpectedDisappearances: message.unexpectedDisappearances,
        stabilizationMedianMs: message.stabilizationDelayMs,
        ...(typeof message.renderMs === 'number'
          ? { renderMedianMs: Math.round(message.renderMs) }
          : {}),
      };
      await saveSessionState(session);
      return { ok: true };
    }

    case 'OFFSCREEN_ERROR_EVENT': {
      const session = await loadSessionState();
      session.status =
        message.code === 'RATE_LIMITED' ||
        message.code === 'QUOTA_EXHAUSTED' ||
        message.code === 'USAGE_LIMIT_REACHED'
          ? 'api_limit_reached'
          : 'error';
      session.statusMessage = message.message;
      if (!message.recoverable) {
        session.active = false;
      }
      await saveSessionState(session);
      await sendToTab(session.tabId, {
        type: 'CONTENT_SUBTITLE_STATUS',
        status: session.status,
        active: session.active,
        sessionId: session.sessionId,
      });
      return { ok: true };
    }

    case 'OFFSCREEN_VERIFICATION_SAMPLE_READY': {
      handleOffscreenVerificationSampleReady(message);
      return { ok: true };
    }

    case 'CONTENT_DRIFT_REPORT': {
      const subSyncDeps = buildSubSyncDeps();
      void handleDriftReportOrchestrated(subSyncDeps, message);
      return { ok: true };
    }

    default:
      return { ok: false };
  }
}

function buildSubSyncDeps(): SubSyncOrchestratorDeps {
  return {
    loadSettings,
    loadSessionState,
    saveSessionState,
    stopSubtitlesLocked,
    sendToTab,
    getTabVideoSummary,
    extractHostname,
    getHttpBaseUrl,
    fetchServerHealth,
    ensureBackendRunning: () => runNativeEngineSerialized(() => startBackendEngineLocked()),
    pairWithLocalServer,
    ensureOffscreenDocument,
  };
}

