import type {
  AdBlockStats,
  AudioPipelineDiagnostics,
  DiagnosticsSnapshot,
  ExtensionSettings,
  NormalizedMediaIdentity,
  PopupDiagnosticEvent,
  ServerHealthStatus,
  SubtitleAppearance,
  SubtitleCandidate,
  SubtitleCue,
  SubtitleSegment,
  SubtitleSourceKind,
  SubtitleStatus,
  SubtitleSyncStage,
  TimingTransform,
  TranscriptEntry,
  UsageSnapshot,
} from '@cinemaflow/shared';

export interface ActiveSubtitleSessionState {
  active: boolean;
  sessionId: string | null;
  tabId: number | null;
  tabDomain: string | null;
  tabTitle: string | null;
  status: SubtitleStatus;
  statusMessage?: string;
  mode?: 'live' | 'chunked' | 'precision';
  syncMode?: 'live' | 'precision';
  sourceKind?: SubtitleSourceKind;
  syncStage?: SubtitleSyncStage;
  syncDetail?: string;
  movieIdentity?: NormalizedMediaIdentity | null;
  timingTransform?: TimingTransform | null;
  candidates?: SubtitleCandidate[];
  selectedCandidate?: SubtitleCandidate | null;
  needsTitleConfirmation?: boolean;
  bufferLeadSeconds?: number | null;
  model?: string;
  latencyMs: number | null;
  latestSegment: SubtitleSegment | null;
  usage: UsageSnapshot | null;
  diagnostics: DiagnosticsSnapshot | null;
  audioDiagnostics?: AudioPipelineDiagnostics | null;
  startedAt: number | null;
}

export type RuntimeMessage =
  | { type: 'GET_STATE' }
  | { type: 'GET_CONTENT_INIT' }
  | { type: 'GET_SERVER_HEALTH' }
  | { type: 'PAIR_SERVER'; manualToken?: string }
  | { type: 'UPDATE_SETTINGS'; patch: Partial<ExtensionSettings> }
  | {
      type: 'PREVIEW_SUBTITLE_APPEARANCE';
      appearance: SubtitleAppearance;
      timingOffsetMs?: number;
    }
  | { type: 'RESET_SETTINGS' }
  | { type: 'TOGGLE_SITE_ALLOWLIST'; domain: string; allowlisted: boolean }
  | { type: 'TOGGLE_SITE_STRICT_POPUPS'; domain: string; enabled: boolean }
  | { type: 'GET_POPUP_POLICY'; frameHost?: string }
  | { type: 'GET_POPUP_DIAGNOSTICS' }
  | {
      type: 'POPUP_GUARD_EVENT';
      event: 'prevented';
      mechanism: string;
      url: string;
      reason: string;
      frameUrl: string;
    }
  | { type: 'REGISTER_EXPLICIT_USER_LINK'; url: string }
  | { type: 'UPDATE_FILTER_LISTS' }
  | { type: 'START_SUBTITLES'; tabId?: number }
  | { type: 'STOP_SUBTITLES' }
  | { type: 'START_BACKEND_ENGINE' }
  | { type: 'STOP_BACKEND_ENGINE' }
  | { type: 'CHECK_NATIVE_HOST' }
  | { type: 'ADJUST_SUBTITLE_SIZE'; deltaPx: number }
  | { type: 'TOGGLE_SUBTITLE_VISIBILITY' }
  | { type: 'GET_TRANSCRIPTS' }
  | { type: 'CLEAR_TRANSCRIPTS' }
  | { type: 'DELETE_TRANSCRIPT_ENTRY'; id: string }
  | { type: 'PLAYBACK_STATE_FROM_CONTENT'; tabId?: number; generation: number; isPlaying: boolean; mediaTimeMs: number | null; playbackRate: number; event: 'play' | 'pause' | 'seek' | 'rate_change' | 'video_switch' }
  | {
      type: 'VIDEO_DETECTION_REPORT';
      hasVideo: boolean;
      videoCount: number;
      selectedIndex: number;
      hasVisibleVideo?: boolean;
      videoArea?: number;
      isPlaying?: boolean;
    }
  | { type: 'SELECT_VIDEO_INDEX'; index: number }
  | { type: 'CONTENT_PROBE_MEDIA_CAPABILITY' }
  | {
      type: 'CONTENT_START_PRECISION_SESSION';
      sessionId: string;
      sourceKind: SubtitleSourceKind;
      mediaKey: string;
      durationMs: number;
      audioTrackId: string;
      cues: SubtitleCue[];
      coveredRanges: Array<[number, number]>;
      needsTranscription: boolean;
      needsTranslation: boolean;
      sourceLanguage: string;
      targetLanguage: string;
    }
  | {
      type: 'PRECISION_TRANSCRIBE_SEGMENT';
      sessionId: string;
      chunkStartMs: number;
      durationMs: number;
      mediaDurationMs: number;
      mediaKey: string;
      audioTrackId: string;
      pcm16Base64: string;
    }
  | {
      type: 'PRECISION_TRANSLATE_CUES';
      sessionId: string;
      cues: Array<{ id: string; text: string; language?: string }>;
      sourceLanguage: string;
      targetLanguage: string;
    }
  | {
      type: 'PRECISION_SAVE_CUES_CACHE';
      sessionId: string;
      mediaKey: string;
      durationMs: number;
      audioTrackId: string;
      model: string;
      cues: SubtitleCue[];
      coveredRange?: [number, number];
    }
  | {
      type: 'PRECISION_STATUS_UPDATE';
      sessionId: string;
      status: SubtitleStatus;
      statusMessage?: string;
      sourceKind: SubtitleSourceKind;
      bufferLeadSeconds?: number | null;
      model?: string;
      latestCue?: SubtitleCue | null;
    }
  | {
      type: 'PRECISION_FALLBACK_TO_LIVE';
      sessionId: string;
      reason: string;
    }
  | {
      type: 'REQUEST_LOOKAHEAD_TRANSCRIPTION';
      sessionId: string;
      mediaStartMs: number;
      durationMs: number;
      pcm16Base64: string;
    }
  | {
      type: 'OFFSCREEN_START_CAPTURE';
      sessionId: string;
      streamId: string;
      serverUrl: string;
      pairingToken: string;
      sourceLanguage: string;
      targetLanguage: string;
      bilingualMode: boolean;
      preferLiveMode: boolean;
      syncMode: 'live' | 'precision';
      tabDomain: string;
      limits: ExtensionSettings['usageLimits'];
    }
  | { type: 'OFFSCREEN_STOP_CAPTURE' }
  | { type: 'OFFSCREEN_GET_AUDIO_DIAGNOSTICS' }
  | {
      type: 'OFFSCREEN_UPDATE_LANGUAGES';
      sessionId: string;
      sourceLanguage: string;
      targetLanguage: string;
      bilingualMode: boolean;
    }
  | {
      type: 'OFFSCREEN_PLAYBACK_EVENT';
      sessionId: string;
      event: 'play' | 'pause' | 'seek' | 'rate_change' | 'video_switch';
      mediaTimeMs: number | null;
      playbackRate: number;
      generation: number;
    }
  | { type: 'OFFSCREEN_STATUS_UPDATE'; sessionId: string | null; status: SubtitleStatus; message?: string; mode?: 'live' | 'chunked'; model?: string }
  | { type: 'OFFSCREEN_SUBTITLE_EVENT'; segment: SubtitleSegment }
  | { type: 'OFFSCREEN_TRANSLATION_UPDATE'; sessionId: string; segmentId: string; translatedText: string; targetLanguage: string }
  | { type: 'OFFSCREEN_USAGE_UPDATE'; usage: UsageSnapshot }
  | { type: 'OFFSCREEN_DIAGNOSTICS_UPDATE'; diagnostics: DiagnosticsSnapshot }
  | { type: 'OFFSCREEN_ERROR_EVENT'; sessionId: string | null; code: string; message: string; recoverable: boolean }
  | { type: 'CONTENT_SUBTITLE_EVENT'; segment: SubtitleSegment }
  | { type: 'CONTENT_TRANSLATION_UPDATE'; sessionId: string; segmentId: string; translatedText: string }
  | { type: 'CONTENT_SUBTITLE_STATUS'; status: SubtitleStatus; active: boolean; sessionId: string | null }
  | { type: 'CONTENT_APPLY_SETTINGS'; settings: ExtensionSettings; siteAllowlisted: boolean }
  | {
      type: 'CONTENT_PREVIEW_APPEARANCE';
      appearance: SubtitleAppearance;
      timingOffsetMs?: number;
    }
  | { type: 'CONTENT_SET_VIDEO_OWNER'; hasChildVideo: boolean }
  | {
      type: 'CONTENT_SUBTITLE_METRICS';
      sessionId: string;
      captionUpdatesCount: number;
      textRevisionCount: number;
      previouslyVisibleWordsReplaced: number;
      unexpectedDisappearances: number;
      stabilizationDelayMs: number | null;
      renderMs?: number;
    }
  | { type: 'CONTENT_CLEAR_SUBTITLES' }
  | {
      type: 'FIND_AND_SYNC_SUBTITLES';
      tabId?: number;
      userConfirmedTitle?: string;
      userConfirmedYear?: number;
      userConfirmedSeason?: number;
      userConfirmedEpisode?: number;
      preferHearingImpaired?: boolean;
    }
  | { type: 'SWITCH_SUBTITLE_CANDIDATE'; candidateId: string }
  | { type: 'IMPORT_SUBTITLE_FILE'; tabId?: number; fileName: string; rawBase64: string; language?: string }
  | { type: 'EXPORT_ACTIVE_SUBTITLES'; format: 'srt' | 'vtt' }
  | { type: 'VERIFY_SUBTITLE_ALIGNMENT_NOW'; forceSemantic?: boolean }
  | { type: 'CLEAR_SYNCED_SUBTITLE_CACHE' }
  | { type: 'CONTENT_COLLECT_MEDIA_METADATA' }
  | { type: 'CONTENT_SAMPLE_AUDIO_WINDOWS'; windowStartsMs: number[]; windowDurationMs?: number }
  | {
      type: 'CONTENT_APPLY_SYNCED_SUBTITLES';
      sessionId: string;
      mediaKey: string;
      cues: SubtitleCue[];
      timingTransform: TimingTransform;
      sourceKind: 'downloaded_subtitle' | 'imported_subtitle' | 'cache';
    }
  | { type: 'CONTENT_UPDATE_TIMING_TRANSFORM'; sessionId: string; timingTransform: TimingTransform }
  | { type: 'CONTENT_GET_PLAYBACK_SNAPSHOT' }
  | {
      type: 'CONTENT_DRIFT_REPORT';
      sessionId: string;
      currentTimeMs: number;
      reason: 'seek' | 'periodic';
    }
  | {
      type: 'OFFSCREEN_RECORD_VERIFICATION_SAMPLE';
      sessionId: string;
      streamId: string;
      durationMs: number;
      sampleStartMediaMs: number;
    }
  | {
      type: 'OFFSCREEN_VERIFICATION_SAMPLE_READY';
      sessionId: string;
      windowStartMs: number;
      durationMs: number;
      pcm16Base64: string;
      error?: string;
    };

export interface NativeEngineUiState {
  hostInstalled: boolean;
  hostChecked: boolean;
  starting: boolean;
  extensionId: string;
  lastError?: string;
}

export interface PopupStateSnapshot {
  settings: ExtensionSettings;
  stats: AdBlockStats;
  subtitleSession: ActiveSubtitleSessionState;
  serverHealth: ServerHealthStatus;
  nativeEngine: NativeEngineUiState;
  openSubtitlesStatus?: {
    configured: boolean;
    authenticated: boolean;
    username: string | null;
    remainingDownloads: number | null;
    lastError: string | null;
  } | null;
  currentTab: {
    id: number | null;
    domain: string | null;
    title: string | null;
    url: string | null;
    supported: boolean;
    allowlisted: boolean;
    strictPopups: boolean;
    hasVideo: boolean;
    videoCount: number;
  };
  transcriptsCount: number;
}

export interface PopupDiagnosticsResponse {
  ok: true;
  events: PopupDiagnosticEvent[];
}

export interface StateResponse {
  ok: true;
  state: PopupStateSnapshot;
}

export interface TranscriptsResponse {
  ok: true;
  entries: TranscriptEntry[];
}

