export const DEFAULT_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SERVER_PORT = 47831;

export const DEFAULT_TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe-live';
export const DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_FALLBACK_TRANSCRIPTION_MODEL = 'gemini-2.5-flash';
export const DEFAULT_TRANSLATION_MODEL = 'gemini-2.5-flash';

export const GEMINI_LIVE_SAMPLE_RATE = 16000;
export const GEMINI_AUDIO_CHANNELS = 1;
export const AUDIO_FRAME_DURATION_MS = 100;
export const AUDIO_FRAME_SAMPLES = (GEMINI_LIVE_SAMPLE_RATE * AUDIO_FRAME_DURATION_MS) / 1000; // 1600
export const AUDIO_FRAME_BYTES = AUDIO_FRAME_SAMPLES * 2; // 3200 bytes PCM16

export const VAD_PREFIX_PADDING_MS = 150;
export const VAD_SILENCE_DURATION_MS = 300;
export const HYBRID_VAD_SILENCE_MS = 350;
export const LOOKAHEAD_TARGET_SECONDS = 30;
export const LOOKAHEAD_MIN_SECONDS = 15;
export const LOOKAHEAD_MAX_SECONDS = 120;
export const LOOKAHEAD_CHUNK_OVERLAP_MS = 1500;
export const CUE_ALGORITHM_VERSION = 'v2-netflix-word-cues';
export const SUBSYNC_ALGORITHM_VERSION = 'v2-word-dp-vad-subsync';

export const MAX_WS_MESSAGE_BYTES = 65536; // 64 KB
export const MAX_AUDIO_BUFFER_FRAMES = 40; // 4 seconds bounded ring buffer
export const MAX_AUDIO_FRAME_AGE_MS = 3000; // Drop stale audio frames > 3s old instead of falling behind
export const MAX_SUBTITLE_QUEUE_LENGTH = 120;
export const MAX_SESSION_DURATION_MINUTES_DEFAULT = 180;
export const LIVE_SESSION_RENEWAL_MS = 12 * 60 * 1000; // Proactively renew every 12 minutes
export const MAX_RECONNECT_ATTEMPTS = 5;

export function normalizeLanguageBase(code: string | undefined): string {
  if (!code) return '';
  return code.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

export function languagesMatch(a: string | undefined, b: string | undefined): boolean {
  const baseA = normalizeLanguageBase(a);
  const baseB = normalizeLanguageBase(b);
  if (!baseA || !baseB || baseA === 'auto' || baseB === 'none') return false;
  return baseA === baseB;
}

export const TRANSCRIPTION_SYSTEM_PROMPT =
  'You are a professional movie subtitle transcription engine. Transcribe only the spoken dialogue in the supplied audio. Preserve the original meaning, wording, tone and spoken language. Do not summarize, paraphrase, answer questions or invent missing dialogue. Ignore background music and non-speech sounds unless accessibility captions are explicitly enabled. Add natural punctuation. Split dialogue into short, readable subtitle segments. If the speech cannot be understood, do not guess. Return only the requested transcription output.';

export const CHROME_DNR_LIMITS = {
  MAX_STATIC_RULES_PER_RULESET: 30000,
  MAX_DYNAMIC_RULES: 30000,
  MAX_ENABLED_STATIC_RULESETS: 50,
} as const;

export const SUBTITLE_STATUS_STATES = [
  'ready',
  'connecting',
  'listening',
  'generating',
  'no_speech',
  'paused',
  'reconnecting',
  'api_limit_reached',
  'backend_unavailable',
  'error',
] as const;

export type SubtitleStatus = (typeof SUBTITLE_STATUS_STATES)[number];

export interface LanguageOption {
  code: string;
  bcp47: string;
  name: string;
  nativeName: string;
}

export const SUPPORTED_LANGUAGES: readonly LanguageOption[] = [
  { code: 'auto', bcp47: '', name: 'Auto-detect', nativeName: 'Auto-detect' },
  { code: 'en', bcp47: 'en-US', name: 'English', nativeName: 'English' },
  { code: 'hi', bcp47: 'hi-IN', name: 'Hindi', nativeName: 'हिन्दी' },
  { code: 'es', bcp47: 'es-ES', name: 'Spanish', nativeName: 'Español' },
  { code: 'fr', bcp47: 'fr-FR', name: 'French', nativeName: 'Français' },
  { code: 'de', bcp47: 'de-DE', name: 'German', nativeName: 'Deutsch' },
  { code: 'ja', bcp47: 'ja-JP', name: 'Japanese', nativeName: '日本語' },
  { code: 'ko', bcp47: 'ko-KR', name: 'Korean', nativeName: '한국어' },
  { code: 'pt', bcp47: 'pt-BR', name: 'Portuguese', nativeName: 'Português' },
  { code: 'it', bcp47: 'it-IT', name: 'Italian', nativeName: 'Italiano' },
  { code: 'ar', bcp47: 'ar-SA', name: 'Arabic', nativeName: 'العربية' },
  { code: 'zh', bcp47: 'zh-CN', name: 'Chinese (Mandarin)', nativeName: '中文' },
  { code: 'ru', bcp47: 'ru-RU', name: 'Russian', nativeName: 'Русский' },
  { code: 'ta', bcp47: 'ta-IN', name: 'Tamil', nativeName: 'தமிழ்' },
  { code: 'te', bcp47: 'te-IN', name: 'Telugu', nativeName: 'తెలుగు' },
] as const;

export const TRANSLATION_TARGET_LANGUAGES: readonly LanguageOption[] = [
  { code: 'none', bcp47: '', name: 'Original language only', nativeName: 'None' },
  ...SUPPORTED_LANGUAGES.filter((l) => l.code !== 'auto'),
] as const;

export interface ModelPricingRate {
  modelId: string;
  audioInputPerMillionTokensUsd: number;
  textInputPerMillionTokensUsd: number;
  textOutputPerMillionTokensUsd: number;
  audioTokensPerSecond: number;
  estimatedBlendedPerMinuteUsd: number;
  notes: string;
}

export const MODEL_PRICING_RATES: Record<string, ModelPricingRate> = {
  'gemini-3.5-transcribe': {
    modelId: 'gemini-3.5-transcribe',
    audioInputPerMillionTokensUsd: 2.5,
    textInputPerMillionTokensUsd: 0.5,
    textOutputPerMillionTokensUsd: 15.0,
    audioTokensPerSecond: 25,
    estimatedBlendedPerMinuteUsd: 0.0064,
    notes: 'Estimated Gemini prerecorded transcription (25 audio tokens/s + word timestamp output)',
  },
  'gemini-3.5-transcribe-live': {
    modelId: 'gemini-3.5-transcribe-live',
    audioInputPerMillionTokensUsd: 3.5,
    textInputPerMillionTokensUsd: 0.5,
    textOutputPerMillionTokensUsd: 21.0,
    audioTokensPerSecond: 25,
    estimatedBlendedPerMinuteUsd: 0.009,
    notes: 'Published Gemini Developer API live transcription estimate (~$0.009/min blended)',
  },
  'gemini-2.5-flash': {
    modelId: 'gemini-2.5-flash',
    audioInputPerMillionTokensUsd: 1.0,
    textInputPerMillionTokensUsd: 0.3,
    textOutputPerMillionTokensUsd: 2.5,
    audioTokensPerSecond: 25,
    estimatedBlendedPerMinuteUsd: 0.0022,
    notes: 'Gemini 2.5 Flash published standard paid-tier rates (audio/text)',
  },
  'gemini-2.5-flash-lite': {
    modelId: 'gemini-2.5-flash-lite',
    audioInputPerMillionTokensUsd: 0.3,
    textInputPerMillionTokensUsd: 0.1,
    textOutputPerMillionTokensUsd: 0.4,
    audioTokensPerSecond: 25,
    estimatedBlendedPerMinuteUsd: 0.0006,
    notes: 'Gemini 2.5 Flash-Lite published standard paid-tier rates',
  },
};

export const DEFAULT_SUBTITLE_APPEARANCE = {
  fontSizePx: 24,
  fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  fontWeight: 500 as 400 | 500 | 600 | 700,
  textColor: '#FFFFFF',
  textOpacity: 1,
  backgroundColor: '#000000',
  backgroundOpacity: 0.72,
  textShadow: true,
  textShadowIntensity: 1,
  lineHeight: 1.38,
  position: 'bottom-center' as 'bottom-center' | 'top-center',
  verticalOffsetPx: 48,
  maxWidthPercent: 78,
  maxLines: 2,
};

export const DEFAULT_USAGE_LIMITS = {
  maxSessionDurationMinutes: 180,
  dailySpendingLimitUsd: 2.5,
  monthlySpendingLimitUsd: 20.0,
  warningThresholdPercent: 80,
};
