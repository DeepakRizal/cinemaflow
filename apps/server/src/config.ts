import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  DEFAULT_FALLBACK_TRANSCRIPTION_MODEL,
  DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL,
  DEFAULT_SERVER_HOST,
  DEFAULT_SERVER_PORT,
  DEFAULT_TRANSCRIPTION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
} from '@cinemaflow/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
export const SERVER_ROOT = path.resolve(__dirname, '..');

// Load .env from repo root or server root without overwriting already-set env vars or printing to stdout
dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });
dotenv.config({ path: path.join(SERVER_ROOT, '.env'), quiet: true });

export interface ServerConfig {
  host: string;
  port: number;
  geminiApiKey: string;
  transcriptionModel: string;
  prerecordedTranscriptionModel: string;
  fallbackTranscriptionModel: string;
  translationModel: string;
  openSubtitlesApiKey: string;
  openSubtitlesUsername: string;
  openSubtitlesPassword: string;
  openSubtitlesUserAgent: string;
  dataDir: string;
  tokenFilePath: string;
  allowTestOrigin: boolean;
}

export function loadServerConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const host = overrides.host ?? (process.env.HOST?.trim() || DEFAULT_SERVER_HOST);
  // Enforce loopback binding by default unless explicitly overridden in tests
  const safeHost = host === '0.0.0.0' ? DEFAULT_SERVER_HOST : host;
  const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
  const port =
    overrides.port ??
    (Number.isFinite(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : DEFAULT_SERVER_PORT);

  const dataDir =
    overrides.dataDir ??
    (process.env.CINEMAFLOW_DATA_DIR?.trim() || path.join(SERVER_ROOT, 'data'));

  return {
    host: safeHost,
    port,
    geminiApiKey: overrides.geminiApiKey ?? (process.env.GEMINI_API_KEY?.trim() || ''),
    transcriptionModel:
      overrides.transcriptionModel ??
      (process.env.GEMINI_TRANSCRIPTION_MODEL?.trim() || DEFAULT_TRANSCRIPTION_MODEL),
    prerecordedTranscriptionModel:
      overrides.prerecordedTranscriptionModel ??
      (process.env.GEMINI_PRERECORDED_TRANSCRIPTION_MODEL?.trim() ||
        DEFAULT_PRERECORDED_TRANSCRIPTION_MODEL),
    fallbackTranscriptionModel:
      overrides.fallbackTranscriptionModel ??
      (process.env.GEMINI_FALLBACK_TRANSCRIPTION_MODEL?.trim() ||
        DEFAULT_FALLBACK_TRANSCRIPTION_MODEL),
    translationModel:
      overrides.translationModel ??
      (process.env.GEMINI_TRANSLATION_MODEL?.trim() || DEFAULT_TRANSLATION_MODEL),
    openSubtitlesApiKey:
      overrides.openSubtitlesApiKey ?? (process.env.OPENSUBTITLES_API_KEY?.trim() || ''),
    openSubtitlesUsername:
      overrides.openSubtitlesUsername ?? (process.env.OPENSUBTITLES_USERNAME?.trim() || ''),
    openSubtitlesPassword:
      overrides.openSubtitlesPassword ?? (process.env.OPENSUBTITLES_PASSWORD?.trim() || ''),
    openSubtitlesUserAgent:
      overrides.openSubtitlesUserAgent ??
      (process.env.OPENSUBTITLES_USER_AGENT?.trim() || 'CinemaFlow v1.0.0'),
    dataDir,
    tokenFilePath: overrides.tokenFilePath ?? path.join(REPO_ROOT, '.cinemaflow-token'),
    allowTestOrigin:
      overrides.allowTestOrigin ?? process.env.CINEMAFLOW_ALLOW_TEST_ORIGIN === '1',
  };
}

