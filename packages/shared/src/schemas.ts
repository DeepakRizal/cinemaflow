import { z } from 'zod';
import {
  DEFAULT_SUBTITLE_APPEARANCE,
  DEFAULT_USAGE_LIMITS,
  SUBTITLE_STATUS_STATES,
} from './constants.js';

export const SubtitleStatusSchema = z.enum(SUBTITLE_STATUS_STATES);

export const SubtitleAppearanceSchema = z.object({
  fontSizePx: z.number().int().min(14).max(56).default(DEFAULT_SUBTITLE_APPEARANCE.fontSizePx),
  fontFamily: z.string().min(1).max(200).default(DEFAULT_SUBTITLE_APPEARANCE.fontFamily),
  fontWeight: z.union([z.literal(400), z.literal(500), z.literal(600), z.literal(700)]).default(500),
  textColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default(DEFAULT_SUBTITLE_APPEARANCE.textColor),
  textOpacity: z.number().min(0.2).max(1).default(DEFAULT_SUBTITLE_APPEARANCE.textOpacity),
  backgroundColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default(DEFAULT_SUBTITLE_APPEARANCE.backgroundColor),
  backgroundOpacity: z.number().min(0).max(1).default(DEFAULT_SUBTITLE_APPEARANCE.backgroundOpacity),
  textShadow: z.boolean().default(DEFAULT_SUBTITLE_APPEARANCE.textShadow),
  textShadowIntensity: z
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_SUBTITLE_APPEARANCE.textShadowIntensity),
  lineHeight: z.number().min(1.1).max(2).default(DEFAULT_SUBTITLE_APPEARANCE.lineHeight),
  position: z.enum(['bottom-center', 'top-center']).default(DEFAULT_SUBTITLE_APPEARANCE.position),
  verticalOffsetPx: z.number().int().min(8).max(240).default(DEFAULT_SUBTITLE_APPEARANCE.verticalOffsetPx),
  maxWidthPercent: z.number().int().min(30).max(95).default(DEFAULT_SUBTITLE_APPEARANCE.maxWidthPercent),
  maxLines: z.number().int().min(1).max(4).default(DEFAULT_SUBTITLE_APPEARANCE.maxLines),
});

export type SubtitleAppearance = z.infer<typeof SubtitleAppearanceSchema>;

export const UsageLimitsSchema = z.object({
  maxSessionDurationMinutes: z
    .number()
    .int()
    .min(5)
    .max(600)
    .default(DEFAULT_USAGE_LIMITS.maxSessionDurationMinutes),
  dailySpendingLimitUsd: z.number().min(0.1).max(500).default(DEFAULT_USAGE_LIMITS.dailySpendingLimitUsd),
  monthlySpendingLimitUsd: z
    .number()
    .min(0.5)
    .max(5000)
    .default(DEFAULT_USAGE_LIMITS.monthlySpendingLimitUsd),
  warningThresholdPercent: z
    .number()
    .int()
    .min(10)
    .max(100)
    .default(DEFAULT_USAGE_LIMITS.warningThresholdPercent),
});

export type UsageLimits = z.infer<typeof UsageLimitsSchema>;

export const AdBlockerSettingsSchema = z.object({
  globalEnabled: z.boolean().default(true),
  trackerBlockingEnabled: z.boolean().default(true),
  popupProtectionEnabled: z.boolean().default(true),
  cosmeticFilteringEnabled: z.boolean().default(true),
  allowlistedDomains: z.array(z.string().min(1).max(255)).default([]),
  strictPopupDomains: z.array(z.string().min(1).max(255)).default([]),
  popupAllowedDestinations: z.array(z.string().min(1).max(255)).default([]),
  popupDiagnosticsEnabled: z.boolean().default(false),
  customFilterRules: z.array(z.string().min(1).max(500)).default([]),
  filterListUrls: z
    .object({
      easylist: z
        .string()
        .url()
        .default('https://easylist.to/easylist/easylist.txt'),
      easyprivacy: z
        .string()
        .url()
        .default('https://easylist.to/easylist/easyprivacy.txt'),
    })
    .default({}),
  lastFilterUpdateAt: z.number().nullable().default(null),
  lastFilterUpdateStatus: z.enum(['never', 'success', 'failed']).default('never'),
  lastFilterUpdateMessage: z.string().default('Using bundled EasyList & EasyPrivacy ruleset'),
});

export type AdBlockerSettings = z.infer<typeof AdBlockerSettingsSchema>;

export const SubtitleSourceKindSchema = z.enum([
  'native_track',
  'cache',
  'gemini_transcribe',
  'gemini_live',
  'downloaded_subtitle',
  'imported_subtitle',
]);
export type SubtitleSourceKind = z.infer<typeof SubtitleSourceKindSchema>;

export const WordTimingSchema = z.object({
  text: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  speaker: z.string().max(32).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type WordTiming = z.infer<typeof WordTimingSchema>;

export const SubtitleCueSchema = z.object({
  id: z.string().min(1).max(128),
  mediaKey: z.string().min(1).max(512),
  audioTrackId: z.string().min(1).max(128).default('default'),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string().min(1).max(2000),
  lines: z.array(z.string()).min(1).max(4),
  translatedText: z.string().max(2000).optional(),
  language: z.string().max(32).default('und'),
  speaker: z.string().max(32).optional(),
  confidence: z.number().min(0).max(1).optional(),
  estimatedTiming: z.boolean().default(false),
  source: SubtitleSourceKindSchema.default('gemini_transcribe'),
});
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

export const SubtitleSettingsSchema = z.object({
  sourceLanguage: z.string().min(2).max(16).default('auto'),
  targetLanguage: z.string().min(2).max(16).default('en'),
  bilingualMode: z.boolean().default(false),
  timingOffsetMs: z.number().int().min(-10000).max(10000).default(0),
  subtitlesVisible: z.boolean().default(true),
  preferLiveMode: z.boolean().default(true),
  syncMode: z.enum(['live', 'precision']).default('precision'),
  presentationMode: z.enum(['fast', 'balanced', 'smooth']).default('balanced'),
  diagnosticsEnabled: z.boolean().default(false),
  saveTranscriptHistory: z.boolean().default(false),
  googleAudioConsentAccepted: z.boolean().default(false),
  appearance: SubtitleAppearanceSchema.default({}),
});

export type SubtitleSettings = z.infer<typeof SubtitleSettingsSchema>;

export const ExtensionSettingsSchema = z.object({
  serverHost: z.string().min(1).max(64).default('127.0.0.1'),
  serverPort: z.number().int().min(1024).max(65535).default(47831),
  pairingToken: z.string().max(256).default(''),
  adblock: AdBlockerSettingsSchema.default({}),
  subtitles: SubtitleSettingsSchema.default({}),
  usageLimits: UsageLimitsSchema.default({}),
});

export type ExtensionSettings = z.infer<typeof ExtensionSettingsSchema>;

export const SubtitleSegmentSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative().default(0),
  text: z.string().max(2000),
  translatedText: z.string().max(2000).optional(),
  detectedLanguage: z.string().max(32).optional(),
  speakerLabel: z.string().max(32).optional(),
  isFinal: z.boolean(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  estimatedTiming: z.boolean(),
  source: SubtitleSourceKindSchema.optional(),
  words: z.array(WordTimingSchema).optional(),
  latencyMs: z.number().nonnegative().optional(),
  firstInterimMs: z.number().nonnegative().optional(),
  finalizationMs: z.number().nonnegative().optional(),
  createdAt: z.number().nonnegative(),
});

export const SubtitleSyncStageSchema = z.enum([
  'idle',
  'identifying_movie',
  'searching_subtitles',
  'downloading',
  'checking_timing',
  'synchronizing',
  'subtitles_ready',
  'timing_verified',
  'timing_unverified',
  'no_subtitles_found',
  'ai_live_active',
  'needs_title_confirmation',
]);
export type SubtitleSyncStage = z.infer<typeof SubtitleSyncStageSchema>;

export const RawMediaMetadataSchema = z.object({
  tabTitle: z.string().max(400).optional(),
  pageTitle: z.string().max(400).optional(),
  ogTitle: z.string().max(400).optional(),
  ogType: z.string().max(64).optional(),
  releaseDate: z.string().max(64).optional(),
  playerTitle: z.string().max(400).optional(),
  filename: z.string().max(400).optional(),
  pageUrl: z.string().max(1500).optional(),
  mediaUrl: z.string().max(1500).optional(),
  imdbIdHint: z.string().max(32).optional(),
  tmdbIdHint: z.string().max(32).optional(),
  seasonHint: z.number().int().min(0).max(100).optional(),
  episodeHint: z.number().int().min(0).max(5000).optional(),
  durationMs: z.number().nonnegative().optional(),
  audioLanguage: z.string().max(32).optional(),
  jsonLdSummary: z
    .object({
      type: z.string().max(64).optional(),
      name: z.string().max(400).optional(),
      seriesName: z.string().max(400).optional(),
      datePublished: z.string().max(64).optional(),
      seasonNumber: z.number().int().min(0).max(100).optional(),
      episodeNumber: z.number().int().min(0).max(5000).optional(),
      imdbId: z.string().max(32).optional(),
      tmdbId: z.string().max(32).optional(),
    })
    .optional(),
});
export type RawMediaMetadata = z.infer<typeof RawMediaMetadataSchema>;

export const NormalizedMediaIdentitySchema = z.object({
  title: z.string().min(1).max(300),
  originalQuery: z.string().max(400).optional(),
  year: z.number().int().min(1888).max(2100).optional(),
  mediaType: z.enum(['movie', 'episode', 'unknown']).default('unknown'),
  season: z.number().int().min(0).max(100).optional(),
  episode: z.number().int().min(0).max(5000).optional(),
  episodeTitle: z.string().max(300).optional(),
  imdbId: z.string().max(32).optional(),
  tmdbId: z.number().int().positive().optional(),
  releaseTags: z.array(z.string()).default([]),
  durationMs: z.number().nonnegative().optional(),
  audioLanguage: z.string().max(32).optional(),
  moviehash: z.string().regex(/^[0-9a-fA-F]{16}$/).optional(),
  confidence: z.number().min(0).max(1),
  needsUserConfirmation: z.boolean().default(false),
  sourceEvidence: z.array(z.string()).default([]),
});
export type NormalizedMediaIdentity = z.infer<typeof NormalizedMediaIdentitySchema>;

export const SubtitleCandidateSchema = z.object({
  id: z.string().min(1).max(128),
  provider: z.string().min(1).max(64),
  fileId: z.union([z.number().int().positive(), z.string().min(1).max(128)]),
  fileName: z.string().max(400),
  language: z.string().max(32),
  title: z.string().max(400),
  year: z.number().int().min(1888).max(2100).optional(),
  mediaType: z.enum(['movie', 'episode', 'unknown']).default('unknown'),
  season: z.number().int().min(0).max(100).optional(),
  episode: z.number().int().min(0).max(5000).optional(),
  imdbId: z.string().max(32).optional(),
  tmdbId: z.number().int().positive().optional(),
  releaseName: z.string().max(400).default(''),
  fps: z.number().nonnegative().optional(),
  rating: z.number().min(0).max(10).default(0),
  downloadCount: z.number().int().nonnegative().default(0),
  fromTrusted: z.boolean().default(false),
  hearingImpaired: z.boolean().default(false),
  foreignPartsOnly: z.boolean().default(false),
  machineTranslated: z.boolean().default(false),
  aiTranslated: z.boolean().default(false),
  moviehashMatch: z.boolean().default(false),
  score: z.number().default(0),
  confidence: z.number().min(0).max(1).default(0),
  matchReasons: z.array(z.string()).default([]),
});
export type SubtitleCandidate = z.infer<typeof SubtitleCandidateSchema>;

export const PiecewiseSectionTransformSchema = z.object({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  offsetMs: z.number(),
  scale: z.number().positive().default(1),
});
export type PiecewiseSectionTransform = z.infer<typeof PiecewiseSectionTransformSchema>;

export const TimingTransformSchema = z.object({
  kind: z.enum(['none', 'constant', 'linear', 'piecewise']),
  offsetMs: z.number().default(0),
  scale: z.number().positive().default(1),
  sections: z.array(PiecewiseSectionTransformSchema).default([]),
  confidence: z.number().min(0).max(1).default(0),
  residualErrorMs: z.number().nonnegative().nullable().default(null),
  verifiedSamples: z.number().int().nonnegative().default(0),
  verified: z.boolean().default(false),
  method: z
    .enum(['unverified', 'fft_vad', 'dialogue_anchor', 'hybrid_fft_dialogue', 'provider_exact'])
    .default('unverified'),
  version: z.string().max(64).default('v1-fft-semantic-subsync'),
});
export type TimingTransform = z.infer<typeof TimingTransformSchema>;

export const CachedSyncedSubtitleSchema = z.object({
  cacheKey: z.string().min(1).max(512),
  movieIdentity: NormalizedMediaIdentitySchema,
  provider: z.string().min(1).max(64),
  fileId: z.union([z.number().int().positive(), z.string().min(1).max(128)]),
  releaseName: z.string().max(400),
  audioLanguage: z.string().max(32),
  subtitleLanguage: z.string().max(32),
  durationMs: z.number().nonnegative(),
  fingerprint: z.string().max(256),
  timingTransform: TimingTransformSchema,
  alignmentConfidence: z.number().min(0).max(1),
  algorithmVersion: z.string().max(64),
  cues: z.array(SubtitleCueSchema),
  updatedAt: z.number().nonnegative(),
});
export type CachedSyncedSubtitle = z.infer<typeof CachedSyncedSubtitleSchema>;

export const CachedSubtitleTrackSchema = z.object({
  cacheKey: z.string().min(1).max(512),
  mediaKey: z.string().min(1).max(512),
  durationMs: z.number().nonnegative(),
  audioTrackId: z.string().min(1).max(128),
  sourceLanguage: z.string().max(32),
  targetLanguage: z.string().max(32),
  model: z.string().max(128),
  algorithmVersion: z.string().max(64),
  coveredRanges: z.array(z.tuple([z.number().nonnegative(), z.number().nonnegative()])),
  cues: z.array(SubtitleCueSchema),
  updatedAt: z.number().nonnegative(),
});
export type CachedSubtitleTrack = z.infer<typeof CachedSubtitleTrackSchema>;

export type SubtitleSegment = z.infer<typeof SubtitleSegmentSchema>;

export const AudioPipelineDiagnosticsSchema = z.object({
  activeCaptureSessions: z.number().int().nonnegative().default(0),
  activeAudioContexts: z.number().int().nonnegative().default(0),
  audibleOutputPaths: z.number().int().nonnegative().default(0),
  audioGraphInitCount: z.number().int().nonnegative().default(0),
  audioCleanupCount: z.number().int().nonnegative().default(0),
  duplicateStreamsDetected: z.number().int().nonnegative().default(0),
  capturedSampleRate: z.number().nonnegative().nullable().default(null),
  capturedChannelCount: z.number().int().nonnegative().nullable().default(null),
  audioWorkletFramesEmitted: z.number().int().nonnegative().default(0),
});

export type AudioPipelineDiagnostics = z.infer<typeof AudioPipelineDiagnosticsSchema>;

export const DiagnosticsSnapshotSchema = z.object({
  model: z.string(),
  syncMode: z.enum(['live', 'precision']),
  presentationMode: z.enum(['fast', 'balanced', 'smooth']).default('balanced'),
  chunkDurationMs: z.number().int().positive(),
  audioQueueFrames: z.number().int().nonnegative(),
  audioQueueDurationMs: z.number().nonnegative(),
  subtitleQueueLength: z.number().int().nonnegative(),
  browserToBackendMedianMs: z.number().nullable(),
  browserToBackendP95Ms: z.number().nullable(),
  backendQueueMedianMs: z.number().nullable(),
  firstInterimMedianMs: z.number().nullable(),
  firstInterimP95Ms: z.number().nullable(),
  finalizationMedianMs: z.number().nullable(),
  finalizationP95Ms: z.number().nullable(),
  translationMedianMs: z.number().nullable(),
  translationP95Ms: z.number().nullable(),
  renderMedianMs: z.number().nullable(),
  renderP95Ms: z.number().nullable(),
  endToEndMedianMs: z.number().nullable(),
  endToEndP95Ms: z.number().nullable(),
  stabilizationMedianMs: z.number().nullable().default(null),
  captionUpdatesCount: z.number().int().nonnegative().default(0),
  textRevisionCount: z.number().int().nonnegative().default(0),
  previouslyVisibleWordsReplaced: z.number().int().nonnegative().default(0),
  unexpectedDisappearances: z.number().int().nonnegative().default(0),
  reconnectCount: z.number().int().nonnegative(),
  droppedAudioGaps: z.number().int().nonnegative(),
});

export type DiagnosticsSnapshot = z.infer<typeof DiagnosticsSnapshotSchema>;

export const TranscriptEntrySchema = z.object({
  id: z.string(),
  domain: z.string(),
  title: z.string(),
  text: z.string(),
  translatedText: z.string().optional(),
  detectedLanguage: z.string().optional(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  estimatedTiming: z.boolean(),
  createdAt: z.number().nonnegative(),
});

export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>;

export const UsageSnapshotSchema = z.object({
  sessionId: z.string().nullable(),
  sessionDurationSeconds: z.number().nonnegative(),
  audioSecondsProcessed: z.number().nonnegative(),
  apiRequestsCount: z.number().int().nonnegative(),
  translationRequestsCount: z.number().int().nonnegative(),
  estimatedInputTokens: z.number().nonnegative(),
  estimatedOutputTokens: z.number().nonnegative(),
  estimatedSessionCostUsd: z.number().nonnegative(),
  estimatedDailyCostUsd: z.number().nonnegative(),
  estimatedMonthlyCostUsd: z.number().nonnegative(),
  activeModel: z.string(),
  translationModel: z.string(),
  warningReached: z.boolean(),
  limitExceeded: z.boolean(),
  limitReason: z.string().nullable(),
});

export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

// WebSocket messages: Extension Offscreen -> Local Server
export const ClientWsMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    token: z.string().min(1).max(256),
  }),
  z.object({
    type: z.literal('clock_sync'),
    clientSendMs: z.number().nonnegative(),
  }),
  z.object({
    type: z.literal('start_session'),
    sessionId: z.string().min(1).max(128),
    sourceLanguage: z.string().min(2).max(16),
    targetLanguage: z.string().min(2).max(16),
    bilingualMode: z.boolean(),
    preferLiveMode: z.boolean(),
    syncMode: z.enum(['live', 'precision']).default('live'),
    tabDomain: z.string().max(255).optional(),
    limits: UsageLimitsSchema.optional(),
  }),
  z.object({
    type: z.literal('audio_chunk'),
    sessionId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    captureTimestampMs: z.number().nonnegative(),
    mediaTimeMs: z.number().nonnegative().nullable(),
    playbackRate: z.number().positive().max(16).default(1),
    rmsEnergy: z.number().min(0).max(1),
    isSilent: z.boolean(),
    pcm16Base64: z.string().min(1).max(32768),
  }),
  z.object({
    type: z.literal('playback_event'),
    sessionId: z.string().min(1).max(128),
    event: z.enum(['play', 'pause', 'seek', 'rate_change', 'video_switch']),
    mediaTimeMs: z.number().nonnegative().nullable(),
    playbackRate: z.number().positive().max(16).default(1),
    generation: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('update_languages'),
    sessionId: z.string().min(1).max(128),
    sourceLanguage: z.string().min(2).max(16),
    targetLanguage: z.string().min(2).max(16),
    bilingualMode: z.boolean(),
  }),
  z.object({
    type: z.literal('stop_session'),
    sessionId: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().nonnegative(),
  }),
]);

export type ClientWsMessage = z.infer<typeof ClientWsMessageSchema>;

// WebSocket messages: Local Server -> Extension Offscreen
export const ServerWsMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth_ok'),
    serverVersion: z.string(),
    configured: z.boolean(),
    transcriptionModel: z.string(),
    fallbackModel: z.string(),
    translationModel: z.string(),
  }),
  z.object({
    type: z.literal('clock_sync_ack'),
    clientSendMs: z.number().nonnegative(),
    serverRecvMs: z.number().nonnegative(),
    serverSendMs: z.number().nonnegative(),
  }),
  z.object({
    type: z.literal('diagnostics'),
    diagnostics: DiagnosticsSnapshotSchema,
  }),
  z.object({
    type: z.literal('session_started'),
    sessionId: z.string(),
    mode: z.enum(['live', 'chunked']),
    model: z.string(),
  }),
  z.object({
    type: z.literal('status'),
    sessionId: z.string().nullable(),
    status: SubtitleStatusSchema,
    message: z.string().optional(),
    mode: z.enum(['live', 'chunked']).optional(),
    model: z.string().optional(),
  }),
  z.object({
    type: z.literal('subtitle'),
    segment: SubtitleSegmentSchema,
  }),
  z.object({
    type: z.literal('translation_update'),
    sessionId: z.string(),
    segmentId: z.string(),
    translatedText: z.string(),
    targetLanguage: z.string(),
  }),
  z.object({
    type: z.literal('usage'),
    usage: UsageSnapshotSchema,
  }),
  z.object({
    type: z.literal('error'),
    sessionId: z.string().nullable(),
    code: z.enum([
      'UNAUTHORIZED',
      'INVALID_MESSAGE',
      'MISSING_API_KEY',
      'INVALID_API_KEY',
      'MODEL_UNAVAILABLE',
      'RATE_LIMITED',
      'QUOTA_EXHAUSTED',
      'USAGE_LIMIT_REACHED',
      'NETWORK_ERROR',
      'SESSION_ERROR',
    ]),
    message: z.string(),
    recoverable: z.boolean(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().nonnegative(),
    serverTs: z.number().nonnegative(),
  }),
]);

export type ServerWsMessage = z.infer<typeof ServerWsMessageSchema>;

export interface AdBlockStats {
  totalAdsBlocked: number;
  totalTrackersBlocked: number;
  totalPopupsBlocked: number;
  byDomain: Record<
    string,
    {
      adsBlocked: number;
      trackersBlocked: number;
      popupsBlocked: number;
    }
  >;
  measurementMode: 'rule_match_debug' | 'unavailable';
}

export interface PopupDiagnosticEvent {
  timestamp: number;
  layer: 'main_world' | 'service_worker' | 'overlay';
  mechanism: string;
  sourceTabId: number | null;
  sourceFrameId: number | null;
  targetTabId: number | null;
  sourceDomain: string | null;
  destinationUrl: string;
  classification: 'blocked' | 'allowed' | 'neutralized';
  reason: string;
  actionLatencyMs: number;
  focusRestored: boolean;
  sourceTabRemainedActive: boolean;
}

export interface ServerHealthStatus {
  online: boolean;
  configured: boolean;
  openSubtitlesConfigured?: boolean;
  paired: boolean;
  version: string;
  transcriptionModel: string;
  fallbackModel: string;
  translationModel: string;
  liveApiSupported: boolean;
  error?: string;
}

