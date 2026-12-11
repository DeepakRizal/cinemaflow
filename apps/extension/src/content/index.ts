import {
  ExtensionSettingsSchema,
  SubtitleSyncEngine,
  applyTimingTransform,
  buildMediaIdentityKey,
  type ExtensionSettings,
  type SubtitleCue,
  type SubtitleSourceKind,
  type TimingTransform,
} from '@cinemaflow/shared';
import type { RuntimeMessage } from '../shared/chrome-messages.js';
import { SafeCosmeticFilter } from './cosmetic-filter.js';
import { PrerecordedLookaheadWorker } from './lookahead.js';
import { collectRawMediaMetadata, sampleCorsMediaAudioWindows } from './media-metadata.js';
import { getActiveAudioTrackId, probeMediaCapability } from './media-source.js';
import { SubtitleOverlay, getFullscreenElement } from './subtitle-overlay.js';
import { VideoTracker } from './video-tracker.js';

const hostname = window.location.hostname.toLowerCase();
const isTopFrame = window === window.top;

const cosmeticFilter = new SafeCosmeticFilter(hostname);
const syncEngine = new SubtitleSyncEngine();
const overlay = new SubtitleOverlay();
const lookaheadWorker = new PrerecordedLookaheadWorker();

let subtitleSessionActive = false;
let currentSessionId: string | null = null;
let sessionGeneration = 0;
let currentSyncMode: 'live' | 'precision' = 'precision';
let currentSubtitlesVisible = true;
let currentSourceLanguage = 'auto';
let currentTargetLanguage = 'en';
let currentMaxLines = 2;
let currentSourceKind: SubtitleSourceKind = 'gemini_transcribe';
let hasExternalSyncedTrack = false;
let activeBaseSyncedCues: SubtitleCue[] = [];
let activeTimingTransform: TimingTransform | null = null;
let lastDriftReportMediaMs = -1;
let lastDriftReportWallMs = 0;
let diagnosticsEnabled = false;
let expiryTimer: number | null = null;
let precisionPumpTimer: number | null = null;
let lastRenderedCueKey = '';
let lastMetricsSentAtMs = 0;

function reportStabilityMetricsIfEnabled(nowMs: number, force = false): void {
  if (!diagnosticsEnabled || !currentSessionId) return;
  if (!force && nowMs - lastMetricsSentAtMs < 1500) return;
  lastMetricsSentAtMs = nowMs;
  const stability = syncEngine.getStabilityMetrics();
  chrome.runtime
    .sendMessage({
      type: 'CONTENT_SUBTITLE_METRICS',
      sessionId: currentSessionId,
      captionUpdatesCount: stability.captionUpdatesCount,
      textRevisionCount: stability.textRevisionCount,
      previouslyVisibleWordsReplaced: stability.previouslyVisibleWordsReplaced,
      unexpectedDisappearances: stability.unexpectedDisappearances,
      stabilizationDelayMs: stability.stabilizationDelayMs,
      renderMs: overlay.getLastRenderDurationMs(),
    } satisfies RuntimeMessage)
    .catch(() => {});
}

function refreshOverlay(nowMs = Date.now()): void {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }

  if (!subtitleSessionActive) {
    lastRenderedCueKey = '';
    overlay.renderCue(null);
    return;
  }

  const cue = syncEngine.getVisibleCue(nowMs);
  const cueKey = cue
    ? `${cue.id}:${cue.text}:${cue.translatedText ?? ''}:${cue.isFinal}`
    : '';

  if (cueKey !== lastRenderedCueKey) {
    lastRenderedCueKey = cueKey;
    overlay.renderCue(cue);
    reportStabilityMetricsIfEnabled(nowMs, Boolean(cue?.isFinal));
    if (
      cue &&
      currentSyncMode === 'precision' &&
      currentSessionId &&
      cue.source &&
      cue.source !== 'gemini_live'
    ) {
      chrome.runtime
        .sendMessage({
          type: 'PRECISION_STATUS_UPDATE',
          sessionId: currentSessionId,
          status: 'generating',
          sourceKind: cue.source,
          latestCue: {
            id: cue.id,
            mediaKey: '',
            audioTrackId: 'default',
            startMs: cue.mediaStartMs,
            endMs: cue.mediaEndMs,
            text: cue.text,
            lines: cue.lines ?? [cue.text],
            translatedText: cue.translatedText,
            language: currentSourceLanguage,
            speaker: cue.speakerLabel,
            estimatedTiming: cue.estimatedTiming,
            source: cue.source,
          },
        } satisfies RuntimeMessage)
        .catch(() => {});
    }
  }

  // Schedule exact next wakeup for stabilized hold releases, multi-page transitions, or expiration
  const nextWakeupMs = syncEngine.getNextWakeupMs(nowMs);
  if (nextWakeupMs !== null) {
    const delayMs = Math.max(16, nextWakeupMs - nowMs);
    expiryTimer = window.setTimeout(() => {
      refreshOverlay(Date.now());
    }, delayMs + 4);
  }
}

const videoTracker = new VideoTracker({
  onPlaybackEvent: (payload) => {
    if (payload.event === 'seek') {
      syncEngine.onSeek(payload.mediaTimeMs, currentSyncMode === 'precision');
      sessionGeneration = syncEngine.getGeneration();
      lookaheadWorker.reset(false);
      if (hasExternalSyncedTrack && currentSessionId && payload.mediaTimeMs !== null) {
        const now = Date.now();
        if (
          Math.abs(payload.mediaTimeMs - lastDriftReportMediaMs) >= 90_000 &&
          now - lastDriftReportWallMs >= 15_000
        ) {
          lastDriftReportMediaMs = payload.mediaTimeMs;
          lastDriftReportWallMs = now;
          chrome.runtime
            .sendMessage({
              type: 'CONTENT_DRIFT_REPORT',
              sessionId: currentSessionId,
              currentTimeMs: payload.mediaTimeMs,
              reason: 'seek',
            } satisfies RuntimeMessage)
            .catch(() => {});
        }
      } else if (currentSyncMode === 'precision' && subtitleSessionActive) {
        const v = videoTracker.getActiveVideo();
        if (v) triggerPrecisionLookahead(v);
      }
    } else if (subtitleSessionActive && payload.event === 'video_switch') {
      sessionGeneration += 1;
      if (currentSyncMode !== 'precision') {
        lookaheadWorker.reset(true);
      }
    }

    syncEngine.updatePlayback({
      isPlaying: payload.isPlaying,
      mediaTimeMs: payload.mediaTimeMs,
      playbackRate: payload.playbackRate,
      generation: sessionGeneration,
    });
    refreshOverlay();

    // Auto-calibrate once playback starts if initial verification was deferred while paused
    if (
      payload.event === 'play' &&
      hasExternalSyncedTrack &&
      currentSessionId &&
      !activeTimingTransform?.verified &&
      payload.mediaTimeMs !== null
    ) {
      const now = Date.now();
      if (now - lastDriftReportWallMs >= 1500) {
        lastDriftReportWallMs = now;
        lastDriftReportMediaMs = payload.mediaTimeMs;
        window.setTimeout(() => {
          if (hasExternalSyncedTrack && currentSessionId && !activeTimingTransform?.verified) {
            chrome.runtime
              .sendMessage({
                type: 'CONTENT_DRIFT_REPORT',
                sessionId: currentSessionId,
                currentTimeMs: payload.mediaTimeMs!,
                reason: 'periodic',
              } satisfies RuntimeMessage)
              .catch(() => {});
          }
        }, 900);
      }
    }

    if (subtitleSessionActive) {
      chrome.runtime
        .sendMessage({
          type: 'PLAYBACK_STATE_FROM_CONTENT',
          ...payload,
          generation: sessionGeneration,
        } satisfies RuntimeMessage)
        .catch(() => {});
    }
  },
  onFrameTick: (mediaTimeMs, playbackRate, isPlaying) => {
    if (!subtitleSessionActive) return;
    syncEngine.updatePlayback({
      isPlaying,
      mediaTimeMs,
      playbackRate,
      generation: sessionGeneration,
    });
    refreshOverlay();

    // Continuous playback auto-calibration (catches movies started paused OR initial silent shots, plus +2min drift checks)
    if (hasExternalSyncedTrack && currentSessionId && isPlaying) {
      const now = Date.now();
      const unverifiedRetry = !activeTimingTransform?.verified && now - lastDriftReportWallMs >= 16_000;
      const driftCheck =
        Boolean(activeTimingTransform?.verified) &&
        activeTimingTransform?.method !== 'provider_exact' &&
        (activeTimingTransform?.verifiedSamples ?? 0) < 3 &&
        Math.abs(mediaTimeMs - lastDriftReportMediaMs) >= 120_000 &&
        now - lastDriftReportWallMs >= 20_000;
      if (unverifiedRetry || driftCheck) {
        lastDriftReportWallMs = now;
        lastDriftReportMediaMs = mediaTimeMs;
        chrome.runtime
          .sendMessage({
            type: 'CONTENT_DRIFT_REPORT',
            sessionId: currentSessionId,
            currentTimeMs: mediaTimeMs,
            reason: 'periodic',
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
    }

    // Mode B: request adaptive lookahead window if enabled and eligible
    const video = videoTracker.getActiveVideo();
    if (
      !hasExternalSyncedTrack &&
      currentSyncMode === 'precision' &&
      video &&
      currentSessionId &&
      !lookaheadWorker.isUnavailable()
    ) {
      triggerPrecisionLookahead(video);
    }
  },
  onVideoChanged: (video, totalVideos, selectedIndex) => {
    overlay.setTargetVideo(video);
    if (video && isTopFrame) {
      overlay.setSuppressedByChildFrame(false);
    }
    if (isTopFrame || totalVideos > 0) {
      const rect = video?.getBoundingClientRect();
      const videoArea = rect ? Math.round(Math.max(0, rect.width) * Math.max(0, rect.height)) : 0;
      const hasVisibleVideo = Boolean(rect && rect.width >= 160 && rect.height >= 90);
      const isPlaying = Boolean(video && !video.paused && !video.ended);
      chrome.runtime
        .sendMessage({
          type: 'VIDEO_DETECTION_REPORT',
          hasVideo: Boolean(video),
          videoCount: totalVideos,
          selectedIndex,
          hasVisibleVideo,
          videoArea,
          isPlaying,
        } satisfies RuntimeMessage)
        .catch(() => {});
    }
  },
});

function triggerPrecisionLookahead(video: HTMLVideoElement): void {
  if (!subtitleSessionActive || !currentSessionId || lookaheadWorker.isUnavailable()) {
    return;
  }
  const activeSid = currentSessionId;
  void lookaheadWorker.maybeProcessWindow({
    video,
    sessionId: activeSid,
    generation: sessionGeneration,
    onCuesReady: (cues, gen) => {
      if (gen === sessionGeneration && currentSessionId === activeSid) {
        syncEngine.ingestPrecisionCues(cues);
        refreshOverlay();
      }
    },
    onStatus: (status, statusMessage, bufferLeadSec, model) => {
      if (currentSessionId !== activeSid) return;
      chrome.runtime
        .sendMessage({
          type: 'PRECISION_STATUS_UPDATE',
          sessionId: activeSid,
          status,
          statusMessage,
          sourceKind: currentSourceKind,
          bufferLeadSeconds: Math.round(bufferLeadSec),
          model,
        } satisfies RuntimeMessage)
        .catch(() => {});
    },
    onFallbackToLive: (reason) => {
      if (currentSessionId !== activeSid) return;
      stopPrecisionPump();
      currentSyncMode = 'live';
      syncEngine.setSyncMode('live');
      chrome.runtime
        .sendMessage({
          type: 'PRECISION_FALLBACK_TO_LIVE',
          sessionId: activeSid,
          reason,
        } satisfies RuntimeMessage)
        .catch(() => {});
    },
  });
}

function stopPrecisionPump(): void {
  if (precisionPumpTimer !== null) {
    clearInterval(precisionPumpTimer);
    precisionPumpTimer = null;
  }
}

function startPrecisionPump(): void {
  stopPrecisionPump();
  const v = videoTracker.getActiveVideo();
  if (v) triggerPrecisionLookahead(v);
  precisionPumpTimer = window.setInterval(() => {
    if (!subtitleSessionActive || currentSyncMode !== 'precision' || lookaheadWorker.isUnavailable()) {
      stopPrecisionPump();
      return;
    }
    const video = videoTracker.getActiveVideo();
    if (video) triggerPrecisionLookahead(video);
  }, 1200);
}

function applyExtensionSettings(settings: ExtensionSettings, siteAllowlisted: boolean): void {
  const cosmeticActive =
    settings.adblock.globalEnabled &&
    settings.adblock.cosmeticFilteringEnabled &&
    !siteAllowlisted;
  const overlayNeutralization =
    settings.adblock.globalEnabled &&
    settings.adblock.popupProtectionEnabled &&
    !siteAllowlisted;
  cosmeticFilter.updateState(cosmeticActive, overlayNeutralization);

  currentSyncMode = settings.subtitles.syncMode;
  currentSubtitlesVisible = settings.subtitles.subtitlesVisible;
  currentSourceLanguage = settings.subtitles.sourceLanguage;
  currentTargetLanguage = settings.subtitles.targetLanguage;
  currentMaxLines = settings.subtitles.appearance.maxLines;
  diagnosticsEnabled = settings.subtitles.diagnosticsEnabled;
  syncEngine.setSyncMode(currentSyncMode);
  syncEngine.setPresentationMode(settings.subtitles.presentationMode ?? 'balanced');
  syncEngine.setMaxLines(currentMaxLines);
  syncEngine.setTimingOffsetMs(settings.subtitles.timingOffsetMs);
  syncEngine.setBilingualMode(settings.subtitles.bilingualMode);
  overlay.setAppearance(settings.subtitles.appearance, currentSubtitlesVisible);
  refreshOverlay();
}

// Initialize settings and video tracking immediately without waiting on server health check
void chrome.runtime
  .sendMessage({ type: 'GET_CONTENT_INIT' } satisfies RuntimeMessage)
  .then(
    (
      res:
        | {
            ok?: boolean;
            settings?: ExtensionSettings;
            allowlisted?: boolean;
            hasChildVideo?: boolean;
            subtitleSession?: { active: boolean; sessionId: string | null };
          }
        | undefined
    ) => {
      if (res?.ok && res.settings) {
        applyExtensionSettings(res.settings, Boolean(res.allowlisted));
        if (isTopFrame && !videoTracker.getActiveVideo()) {
          overlay.setSuppressedByChildFrame(Boolean(res.hasChildVideo));
        }
        if (res.subtitleSession?.active && res.subtitleSession.sessionId) {
          subtitleSessionActive = true;
          currentSessionId = res.subtitleSession.sessionId;
          sessionGeneration = 0;
          syncEngine.startSession(currentSessionId);
          overlay.mount();
        }
      } else {
        applyExtensionSettings(ExtensionSettingsSchema.parse({}), false);
      }
    }
  )
  .catch(() => {
    applyExtensionSettings(ExtensionSettingsSchema.parse({}), false);
  });

videoTracker.start();

// Watch for SPA URL changes to re-scan video elements cleanly
let lastHref = window.location.href;
window.setInterval(() => {
  if (window.location.href !== lastHref) {
    lastHref = window.location.href;
    syncEngine.onSeek(null);
    lookaheadWorker.reset(true);
    videoTracker.scanVideos();
    refreshOverlay();
  }
}, 1000);

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  switch (message.type) {
    case 'CONTENT_PROBE_MEDIA_CAPABILITY': {
      void probeMediaCapability({
        video: videoTracker.getActiveVideo(),
        sourceLanguage: currentSourceLanguage,
        targetLanguage: currentTargetLanguage,
        maxLines: currentMaxLines,
      })
        .then((capability) => sendResponse({ ok: true, capability }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    case 'CONTENT_COLLECT_MEDIA_METADATA': {
      const video = videoTracker.getActiveVideo();
      const metadata = collectRawMediaMetadata(video);
      const durationMs = metadata.durationMs ?? 0;
      const audioTrackId = video ? getActiveAudioTrackId(video) : 'default';
      const src = video?.currentSrc || video?.src || window.location.href;
      const mediaKey = buildMediaIdentityKey({ src, durationMs, audioTrackId });
      sendResponse({ ok: true, metadata, mediaKey, durationMs, audioTrackId });
      return false;
    }
    case 'CONTENT_SAMPLE_AUDIO_WINDOWS': {
      void sampleCorsMediaAudioWindows({
        video: videoTracker.getActiveVideo(),
        windowStartsMs: message.windowStartsMs,
        windowDurationMs: message.windowDurationMs,
      })
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch(() => sendResponse({ ok: false, supported: false, windows: [] }));
      return true;
    }
    case 'CONTENT_GET_PLAYBACK_SNAPSHOT': {
      const video = videoTracker.getActiveVideo();
      sendResponse({
        ok: true,
        isPlaying: video ? !video.paused && !video.ended : false,
        currentTimeMs: video ? Math.round((video.currentTime || 0) * 1000) : 0,
        playbackRate: video?.playbackRate || 1,
        durationMs:
          video && Number.isFinite(video.duration) && video.duration > 0
            ? Math.round(video.duration * 1000)
            : 0,
      });
      return false;
    }
    case 'CONTENT_APPLY_SYNCED_SUBTITLES': {
      stopPrecisionPump();
      lookaheadWorker.reset(true);
      hasExternalSyncedTrack = true;
      activeBaseSyncedCues = message.cues;
      activeTimingTransform = message.timingTransform;
      lastDriftReportWallMs = 0;
      subtitleSessionActive = true;
      currentSessionId = message.sessionId;
      currentSyncMode = 'precision';
      currentSourceKind = message.sourceKind;
      sessionGeneration = 0;

      const activeVideo = videoTracker.getActiveVideo();
      const durationMs =
        activeVideo && Number.isFinite(activeVideo.duration) && activeVideo.duration > 0
          ? Math.round(activeVideo.duration * 1000)
          : undefined;
      lastDriftReportMediaMs = activeVideo ? Math.round((activeVideo.currentTime || 0) * 1000) : 0;

      syncEngine.setSyncMode('precision');
      syncEngine.startSession(message.sessionId);
      syncEngine.updatePlayback({
        isPlaying: activeVideo ? !activeVideo.paused && !activeVideo.ended : false,
        mediaTimeMs: activeVideo ? Math.round((activeVideo.currentTime || 0) * 1000) : 0,
        playbackRate: activeVideo?.playbackRate || 1,
        generation: sessionGeneration,
      });
      const transformed = applyTimingTransform(
        activeBaseSyncedCues,
        message.timingTransform,
        durationMs
      );
      syncEngine.replacePrecisionCues(transformed);
      overlay.setTargetVideo(activeVideo);
      overlay.mount();
      refreshOverlay();
      break;
    }
    case 'CONTENT_UPDATE_TIMING_TRANSFORM': {
      if (
        !hasExternalSyncedTrack ||
        currentSessionId !== message.sessionId ||
        activeBaseSyncedCues.length === 0
      ) {
        break;
      }
      const prev = activeTimingTransform;
      const next = message.timingTransform;
      if (!next.verified) {
        activeTimingTransform = next;
        break;
      }
      const offsetDelta = prev ? Math.abs(next.offsetMs - prev.offsetMs) : Math.abs(next.offsetMs);
      const scaleDelta = prev ? Math.abs(next.scale - prev.scale) : Math.abs(next.scale - 1);
      const kindChanged = prev?.kind !== next.kind;
      activeTimingTransform = next;

      // Apply tight 80ms hysteresis so small precision adjustments snap subtitles cleanly onto lips
      if (offsetDelta >= 80 || scaleDelta >= 0.002 || kindChanged || next.kind === 'piecewise') {
        const activeVideo = videoTracker.getActiveVideo();
        const durationMs =
          activeVideo && Number.isFinite(activeVideo.duration) && activeVideo.duration > 0
            ? Math.round(activeVideo.duration * 1000)
            : undefined;
        const transformed = applyTimingTransform(activeBaseSyncedCues, next, durationMs);
        syncEngine.replacePrecisionCues(transformed);
        refreshOverlay();
      }
      break;
    }
    case 'CONTENT_START_PRECISION_SESSION': {
      stopPrecisionPump();
      hasExternalSyncedTrack = false;
      activeBaseSyncedCues = [];
      activeTimingTransform = null;
      subtitleSessionActive = true;
      currentSessionId = message.sessionId;
      currentSyncMode = 'precision';
      currentSourceKind = message.sourceKind;
      sessionGeneration = 0;

      syncEngine.setSyncMode('precision');
      syncEngine.startSession(message.sessionId);
      const activeVideo = videoTracker.getActiveVideo();
      syncEngine.updatePlayback({
        isPlaying: activeVideo ? !activeVideo.paused && !activeVideo.ended : true,
        mediaTimeMs:
          activeVideo && Number.isFinite(activeVideo.currentTime)
            ? Math.round(activeVideo.currentTime * 1000)
            : 0,
        playbackRate: activeVideo?.playbackRate || 1,
        generation: 0,
      });

      if (message.cues.length > 0) {
        syncEngine.ingestPrecisionCues(message.cues);
      }

      lookaheadWorker.configureSession({
        sessionId: message.sessionId,
        mediaKey: message.mediaKey,
        durationMs: message.durationMs,
        audioTrackId: message.audioTrackId,
        sourceKind: message.sourceKind,
        coveredRanges: message.coveredRanges,
        sourceLanguage: message.sourceLanguage,
        targetLanguage: message.targetLanguage,
        maxLines: currentMaxLines,
        needsTranscription: message.needsTranscription,
      });

      if (message.needsTranslation && message.cues.length > 0) {
        void lookaheadWorker.translateNativeCuesIfNeeded({
          sessionId: message.sessionId,
          cues: message.cues,
          sourceLanguage: message.sourceLanguage,
          targetLanguage: message.targetLanguage,
          onTranslatedBatch: (updates) => {
            updates.forEach((tr, id) => syncEngine.applyTranslation(id, tr));
            refreshOverlay();
          },
        });
      }

      overlay.mount();
      refreshOverlay();

      if (message.needsTranscription) {
        startPrecisionPump();
      }
      break;
    }
    case 'CONTENT_APPLY_SETTINGS': {
      applyExtensionSettings(message.settings, message.siteAllowlisted);
      break;
    }
    case 'CONTENT_PREVIEW_APPEARANCE': {
      if (typeof message.timingOffsetMs === 'number') {
        syncEngine.setTimingOffsetMs(message.timingOffsetMs);
      }
      overlay.setAppearance(message.appearance, currentSubtitlesVisible);
      break;
    }
    case 'CONTENT_SET_VIDEO_OWNER': {
      if (isTopFrame && !videoTracker.getActiveVideo()) {
        overlay.setSuppressedByChildFrame(message.hasChildVideo);
      } else {
        overlay.setSuppressedByChildFrame(false);
      }
      break;
    }
    case 'CONTENT_SUBTITLE_STATUS': {
      subtitleSessionActive = message.active;
      if (message.active && message.sessionId) {
        if (currentSessionId !== message.sessionId) {
          currentSessionId = message.sessionId;
          sessionGeneration = 0;
          syncEngine.startSession(message.sessionId);
          lookaheadWorker.reset(true);
        }
        overlay.mount();
      } else if (!message.active) {
        stopPrecisionPump();
        currentSessionId = null;
        sessionGeneration = 0;
        syncEngine.stopSession();
        lookaheadWorker.reset(true);
        refreshOverlay();
      }
      break;
    }
    case 'CONTENT_SUBTITLE_EVENT': {
      currentSyncMode = 'live';
      syncEngine.setSyncMode('live');
      const fsEl = getFullscreenElement();
      const childOwnsFullscreen =
        !isTopFrame &&
        fsEl !== null &&
        !(typeof HTMLIFrameElement !== 'undefined' && fsEl instanceof HTMLIFrameElement);
      if (!isTopFrame && !videoTracker.getActiveVideo() && !childOwnsFullscreen) {
        return;
      }
      if (isTopFrame) {
        // Re-ensure overlay is not erroneously suppressed if events are routed here
        overlay.setSuppressedByChildFrame(false);
      }
      subtitleSessionActive = true;
      overlay.mount();
      syncEngine.ingestSegment(message.segment, Date.now());
      // Render immediately upon event receipt (zero artificial polling delay)
      refreshOverlay();
      break;
    }
    case 'CONTENT_TRANSLATION_UPDATE': {
      syncEngine.applyTranslation(message.segmentId, message.translatedText);
      refreshOverlay();
      break;
    }
    case 'CONTENT_CLEAR_SUBTITLES': {
      stopPrecisionPump();
      hasExternalSyncedTrack = false;
      activeBaseSyncedCues = [];
      activeTimingTransform = null;
      subtitleSessionActive = false;
      currentSessionId = null;
      syncEngine.stopSession();
      lookaheadWorker.reset(true);
      refreshOverlay();
      break;
    }
    case 'SELECT_VIDEO_INDEX': {
      videoTracker.selectVideoIndex(message.index);
      break;
    }
    default:
      break;
  }
});
