import type { SubtitleCandidate, SubtitleCue } from '@cinemaflow/shared';

export type SubtitleProviderErrorCode =
  | 'NOT_CONFIGURED'
  | 'AUTH_FAILED'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'NOT_FOUND'
  | 'INVALID_DOWNLOAD_URL'
  | 'UNSUPPORTED_FORMAT'
  | 'NETWORK_ERROR';

export class SubtitleProviderError extends Error {
  public readonly code: SubtitleProviderErrorCode;
  public readonly recoverable: boolean;
  public readonly retryAfterMs?: number;

  constructor(
    code: SubtitleProviderErrorCode,
    message: string,
    recoverable = false,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'SubtitleProviderError';
    this.code = code;
    this.recoverable = recoverable;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface SearchSubtitlesQuery {
  query?: string;
  imdbId?: string;
  tmdbId?: number;
  year?: number;
  season?: number;
  episode?: number;
  languages: string[];
  moviehash?: string;
  hearingImpaired?: 'include' | 'exclude' | 'only';
}

export interface SubtitleProviderStatus {
  provider: string;
  configured: boolean;
  authenticated: boolean;
  username: string | null;
  remainingDownloads: number | null;
  allowedDownloads: number | null;
  resetTimeUtc: string | null;
  rateLimitedUntilMs: number | null;
  lastError: string | null;
}

export interface SubtitleProviderSearchResult {
  candidates: SubtitleCandidate[];
  totalCount: number;
  cached: boolean;
}

export interface DownloadedSubtitleFile {
  provider: string;
  fileId: number | string;
  fileName: string;
  format: 'srt' | 'vtt' | 'ass';
  language: string;
  cues: SubtitleCue[];
  warnings: string[];
  remainingDownloads: number | null;
  cached: boolean;
}

export interface SubtitleProvider {
  readonly name: string;
  getStatus(): Promise<SubtitleProviderStatus>;
  search(query: SearchSubtitlesQuery): Promise<SubtitleProviderSearchResult>;
  download(params: {
    fileId: number | string;
    language?: string;
    fileName?: string;
    preferredFormat?: 'srt' | 'vtt';
    mediaKey?: string;
  }): Promise<DownloadedSubtitleFile>;
}
