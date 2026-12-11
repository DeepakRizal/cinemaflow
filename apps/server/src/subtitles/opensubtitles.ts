import {
  parseSubtitleDocument,
  type SubtitleCandidate,
} from '@cinemaflow/shared';
import {
  SubtitleProviderError,
  type DownloadedSubtitleFile,
  type SearchSubtitlesQuery,
  type SubtitleProvider,
  type SubtitleProviderSearchResult,
  type SubtitleProviderStatus,
} from './provider.js';

const DEFAULT_OPENSUBTITLES_BASE_URL = 'https://api.opensubtitles.com/api/v1';
const MAX_SUBTITLE_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;
const DOWNLOAD_CACHE_TTL_MS = 30 * 60 * 1000;
const DOWNLOAD_CACHE_MAX = 24;

export interface OpenSubtitlesConfig {
  apiKey: string;
  username?: string;
  password?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

interface SearchCacheEntry {
  result: SubtitleProviderSearchResult;
  expiresAt: number;
}

interface DownloadCacheEntry {
  file: DownloadedSubtitleFile;
  expiresAt: number;
}

function isAllowedOpenSubtitlesHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'opensubtitles.com' ||
    host.endsWith('.opensubtitles.com') ||
    host === 'opensubtitles.org' ||
    host.endsWith('.opensubtitles.org')
  );
}

export function isAllowedOpenSubtitlesDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return isAllowedOpenSubtitlesHost(parsed.hostname);
  } catch {
    return false;
  }
}

function normalizeLanguageCodes(languages: readonly string[]): string[] {
  const out = new Set<string>();
  for (const lang of languages) {
    const lower = lang.trim().toLowerCase();
    if (!lower || lower === 'auto' || lower === 'none') continue;
    const base = lower.split('-')[0] ?? lower;
    if (base === 'zh') {
      out.add('zh-cn');
      out.add('zh-tw');
    } else if (base === 'pt') {
      out.add('pt-pt');
      out.add('pt-br');
    } else {
      out.add(base);
    }
  }
  return Array.from(out);
}

function parseOptionalNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function mapOpenSubtitlesItem(item: Record<string, unknown>): SubtitleCandidate | null {
  const attrs = (item.attributes ?? {}) as Record<string, unknown>;
  const files = Array.isArray(attrs.files) ? (attrs.files as Array<Record<string, unknown>>) : [];
  const primaryFile = files[0];
  const rawFileId = primaryFile?.file_id;
  if (typeof rawFileId !== 'number' && typeof rawFileId !== 'string') {
    return null;
  }

  const feature = (attrs.feature_details ?? {}) as Record<string, unknown>;
  const featureTypeRaw = String(feature.feature_type ?? '').toLowerCase();
  const season = parseOptionalNumber(feature.season_number);
  const episode = parseOptionalNumber(feature.episode_number);
  const mediaType: 'movie' | 'episode' | 'unknown' =
    featureTypeRaw.includes('episode') || season !== undefined || episode !== undefined
      ? 'episode'
      : featureTypeRaw.includes('movie')
        ? 'movie'
        : 'unknown';

  const rawImdb = parseOptionalNumber(feature.imdb_id);
  const imdbId =
    rawImdb !== undefined ? `tt${String(Math.trunc(rawImdb)).padStart(7, '0')}` : undefined;
  const tmdbId = parseOptionalNumber(feature.tmdb_id);
  const year = parseOptionalNumber(feature.year);
  const fps = parseOptionalNumber(attrs.fps);
  const rating = Math.max(0, Math.min(10, parseOptionalNumber(attrs.ratings) ?? 0));
  const downloadCount = Math.max(0, Math.trunc(parseOptionalNumber(attrs.download_count) ?? 0));
  const fileName = String(primaryFile?.file_name ?? attrs.release ?? `subtitle-${rawFileId}.srt`);
  const releaseName = String(attrs.release ?? fileName);
  const rawTitle = String(
    feature.parent_title || feature.title || feature.movie_name || releaseName || 'Unknown'
  );
  const title = rawTitle.replace(/^\d{4}\s*-\s*/, '').trim() || rawTitle;

  return {
    id: `os-${String(item.id ?? rawFileId)}`,
    provider: 'opensubtitles',
    fileId: rawFileId,
    fileName,
    language: String(attrs.language ?? 'en').toLowerCase(),
    title,
    year: year !== undefined && year >= 1888 && year <= 2100 ? Math.trunc(year) : undefined,
    mediaType,
    season: season !== undefined && season >= 0 ? Math.trunc(season) : undefined,
    episode: episode !== undefined && episode >= 0 ? Math.trunc(episode) : undefined,
    imdbId,
    tmdbId: tmdbId !== undefined && tmdbId > 0 ? Math.trunc(tmdbId) : undefined,
    releaseName,
    fps: fps !== undefined && fps > 0 ? fps : undefined,
    rating,
    downloadCount,
    fromTrusted: Boolean(attrs.from_trusted),
    hearingImpaired: Boolean(attrs.hearing_impaired),
    foreignPartsOnly: Boolean(attrs.foreign_parts_only),
    machineTranslated: Boolean(attrs.machine_translated),
    aiTranslated: Boolean(attrs.ai_translated),
    moviehashMatch: Boolean(attrs.moviehash_match),
    score: 0,
    confidence: 0,
    matchReasons: [],
  };
}

export class OpenSubtitlesProvider implements SubtitleProvider {
  public readonly name = 'opensubtitles';
  private readonly apiKey: string;
  private readonly username: string;
  private readonly password: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  private baseUrl = DEFAULT_OPENSUBTITLES_BASE_URL;
  private token: string | null = null;
  private loginInFlight: Promise<string | null> | null = null;
  private remainingDownloads: number | null = null;
  private allowedDownloads: number | null = null;
  private resetTimeUtc: string | null = null;
  private rateLimitedUntilMs: number | null = null;
  private lastError: string | null = null;

  private readonly searchCache = new Map<string, SearchCacheEntry>();
  private readonly downloadCache = new Map<string, DownloadCacheEntry>();

  constructor(config: OpenSubtitlesConfig) {
    this.apiKey = config.apiKey.trim();
    this.username = config.username?.trim() ?? '';
    this.password = config.password?.trim() ?? '';
    this.userAgent = config.userAgent?.trim() || 'CinemaFlow v1.0.0';
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  public async getStatus(): Promise<SubtitleProviderStatus> {
    if (this.apiKey && this.username && this.password && !this.token) {
      try {
        await this.ensureAuthenticated(false);
      } catch {
        // Surface error safely in status without throwing
      }
    }
    return {
      provider: this.name,
      configured: Boolean(this.apiKey),
      authenticated: Boolean(this.token),
      username: this.username || null,
      remainingDownloads: this.remainingDownloads,
      allowedDownloads: this.allowedDownloads,
      resetTimeUtc: this.resetTimeUtc,
      rateLimitedUntilMs:
        this.rateLimitedUntilMs && this.rateLimitedUntilMs > Date.now()
          ? this.rateLimitedUntilMs
          : null,
      lastError: this.lastError,
    };
  }

  private buildHeaders(includeAuth: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Api-Key': this.apiKey,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
    if (includeAuth && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async ensureAuthenticated(forceRefresh: boolean): Promise<string | null> {
    if (!this.apiKey) {
      throw new SubtitleProviderError(
        'NOT_CONFIGURED',
        'OPENSUBTITLES_API_KEY is not configured in .env.'
      );
    }
    if (!this.username || !this.password) {
      return null;
    }
    if (!forceRefresh && this.token) {
      return this.token;
    }
    if (this.loginInFlight) {
      return this.loginInFlight;
    }

    this.loginInFlight = (async () => {
      try {
        const res = await this.fetchImpl(`${DEFAULT_OPENSUBTITLES_BASE_URL}/login`, {
          method: 'POST',
          headers: {
            ...this.buildHeaders(false),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            username: this.username,
            password: this.password,
          }),
          signal: AbortSignal.timeout(12_000),
        });

        if (res.status === 401 || res.status === 403 || res.status === 400) {
          this.token = null;
          this.lastError = 'OpenSubtitles username or password rejected.';
          throw new SubtitleProviderError(
            'AUTH_FAILED',
            'OpenSubtitles login failed. Check OPENSUBTITLES_USERNAME and OPENSUBTITLES_PASSWORD in .env.'
          );
        }
        if (res.status === 429) {
          this.recordRateLimit(res);
          throw new SubtitleProviderError(
            'RATE_LIMITED',
            'OpenSubtitles rate limit reached during authentication.',
            true,
            this.rateLimitedUntilMs ? this.rateLimitedUntilMs - Date.now() : 5000
          );
        }
        if (!res.ok) {
          this.lastError = `OpenSubtitles login HTTP ${res.status}`;
          throw new SubtitleProviderError(
            'NETWORK_ERROR',
            `OpenSubtitles login failed with HTTP ${res.status}.`,
            true
          );
        }

        const data = (await res.json()) as {
          token?: string;
          base_url?: string;
          user?: { allowed_downloads?: number };
        };
        if (!data.token) {
          throw new SubtitleProviderError('AUTH_FAILED', 'OpenSubtitles login returned no token.');
        }

        this.token = data.token;
        this.lastError = null;
        if (typeof data.user?.allowed_downloads === 'number') {
          this.allowedDownloads = data.user.allowed_downloads;
        }
        if (data.base_url) {
          const cleanHost = data.base_url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
          if (isAllowedOpenSubtitlesHost(cleanHost)) {
            this.baseUrl = `https://${cleanHost}/api/v1`;
          }
        }
        return this.token;
      } finally {
        this.loginInFlight = null;
      }
    })();

    return this.loginInFlight;
  }

  private recordRateLimit(res: Response): void {
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 15_000;
    this.rateLimitedUntilMs = Date.now() + delayMs;
    this.lastError = 'OpenSubtitles API rate limit reached.';
  }

  private checkRateLimitCooldown(): void {
    if (this.rateLimitedUntilMs && this.rateLimitedUntilMs > Date.now()) {
      const retryAfterMs = this.rateLimitedUntilMs - Date.now();
      throw new SubtitleProviderError(
        'RATE_LIMITED',
        'OpenSubtitles rate limit active. Please wait a moment before retrying.',
        true,
        retryAfterMs
      );
    }
  }

  public async search(query: SearchSubtitlesQuery): Promise<SubtitleProviderSearchResult> {
    if (!this.apiKey) {
      throw new SubtitleProviderError(
        'NOT_CONFIGURED',
        'OPENSUBTITLES_API_KEY is not configured in .env.'
      );
    }
    this.checkRateLimitCooldown();

    const langs = normalizeLanguageCodes(query.languages);
    const effectiveLangs = langs.length > 0 ? langs : ['en'];

    const params = new URLSearchParams();
    if (query.imdbId) {
      const digits = query.imdbId.replace(/^tt/i, '').replace(/\D/g, '');
      if (digits) params.set('imdb_id', digits);
    }
    if (query.tmdbId) {
      params.set('tmdb_id', String(query.tmdbId));
    }
    if (query.query?.trim()) {
      params.set('query', query.query.trim());
    }
    if (query.year && query.season === undefined) {
      params.set('year', String(query.year));
    }
    if (query.season !== undefined) {
      params.set('season_number', String(query.season));
    }
    if (query.episode !== undefined) {
      params.set('episode_number', String(query.episode));
    }
    if (query.moviehash && /^[0-9a-fA-F]{16}$/.test(query.moviehash)) {
      params.set('moviehash', query.moviehash.toLowerCase());
    }
    params.set('languages', effectiveLangs.join(','));
    if (query.hearingImpaired) {
      params.set('hearing_impaired', query.hearingImpaired);
    }

    const cacheKey = params.toString();
    const cached = this.searchCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.result, cached: true };
    }

    const res = await this.fetchImpl(`${this.baseUrl}/subtitles?${params.toString()}`, {
      method: 'GET',
      headers: this.buildHeaders(Boolean(this.token)),
      signal: AbortSignal.timeout(12_000),
    });

    if (res.status === 429) {
      this.recordRateLimit(res);
      throw new SubtitleProviderError(
        'RATE_LIMITED',
        'OpenSubtitles search rate limit reached.',
        true,
        this.rateLimitedUntilMs ? this.rateLimitedUntilMs - Date.now() : 10_000
      );
    }
    if (res.status === 401 || res.status === 403) {
      this.lastError = 'OpenSubtitles API key or session unauthorized.';
      throw new SubtitleProviderError(
        'AUTH_FAILED',
        'OpenSubtitles rejected credentials during search. Check OPENSUBTITLES_API_KEY in .env.'
      );
    }
    if (!res.ok) {
      this.lastError = `OpenSubtitles search HTTP ${res.status}`;
      throw new SubtitleProviderError(
        'NETWORK_ERROR',
        `OpenSubtitles search failed (HTTP ${res.status}).`,
        true
      );
    }

    const payload = (await res.json()) as {
      total_count?: number;
      data?: Array<Record<string, unknown>>;
    };

    const candidates: SubtitleCandidate[] = [];
    for (const item of payload.data ?? []) {
      const mapped = mapOpenSubtitlesItem(item);
      if (mapped) candidates.push(mapped);
    }

    const result: SubtitleProviderSearchResult = {
      candidates,
      totalCount: Number(payload.total_count ?? candidates.length),
      cached: false,
    };
    this.lastError = null;

    if (this.searchCache.size >= SEARCH_CACHE_MAX) {
      const oldest = this.searchCache.keys().next().value;
      if (oldest) this.searchCache.delete(oldest);
    }
    this.searchCache.set(cacheKey, { result, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });

    return result;
  }

  public async download(params: {
    fileId: number | string;
    language?: string;
    fileName?: string;
    preferredFormat?: 'srt' | 'vtt';
    mediaKey?: string;
  }): Promise<DownloadedSubtitleFile> {
    if (!this.apiKey) {
      throw new SubtitleProviderError(
        'NOT_CONFIGURED',
        'OPENSUBTITLES_API_KEY is not configured in .env.'
      );
    }
    this.checkRateLimitCooldown();

    const cacheKey = `${String(params.fileId)}:${params.preferredFormat ?? 'srt'}`;
    const cached = this.downloadCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.file, cached: true };
    }

    await this.ensureAuthenticated(false);

    const requestDownload = async (): Promise<Response> => {
      return this.fetchImpl(`${this.baseUrl}/download`, {
        method: 'POST',
        headers: {
          ...this.buildHeaders(true),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          file_id: typeof params.fileId === 'number' ? params.fileId : Number(params.fileId),
          sub_format: params.preferredFormat ?? 'srt',
        }),
        signal: AbortSignal.timeout(12_000),
      });
    };

    let res = await requestDownload();
    if (res.status === 401 && this.username && this.password) {
      await this.ensureAuthenticated(true);
      res = await requestDownload();
    }

    if (res.status === 429) {
      this.recordRateLimit(res);
      throw new SubtitleProviderError(
        'RATE_LIMITED',
        'OpenSubtitles rate limit reached during download.',
        true,
        this.rateLimitedUntilMs ? this.rateLimitedUntilMs - Date.now() : 15_000
      );
    }
    if (res.status === 406) {
      this.remainingDownloads = 0;
      this.lastError = 'OpenSubtitles daily download quota exceeded.';
      throw new SubtitleProviderError(
        'QUOTA_EXCEEDED',
        'OpenSubtitles download quota exceeded for today.'
      );
    }
    if (res.status === 401 || res.status === 403) {
      this.lastError = 'OpenSubtitles login required for downloads.';
      throw new SubtitleProviderError(
        'AUTH_FAILED',
        'OpenSubtitles download authentication failed. Check OPENSUBTITLES_USERNAME and OPENSUBTITLES_PASSWORD in .env.'
      );
    }
    if (res.status === 404) {
      throw new SubtitleProviderError('NOT_FOUND', 'Requested subtitle file ID was not found.');
    }
    if (!res.ok) {
      throw new SubtitleProviderError(
        'NETWORK_ERROR',
        `OpenSubtitles download API failed (HTTP ${res.status}).`,
        true
      );
    }

    const downloadMeta = (await res.json()) as {
      link?: string;
      file_name?: string;
      remaining?: number;
      requests?: number;
      reset_time_utc?: string;
    };

    if (typeof downloadMeta.remaining === 'number') {
      this.remainingDownloads = downloadMeta.remaining;
    }
    if (downloadMeta.reset_time_utc) {
      this.resetTimeUtc = downloadMeta.reset_time_utc;
    }

    const link = downloadMeta.link?.trim() ?? '';
    if (!isAllowedOpenSubtitlesDownloadUrl(link)) {
      throw new SubtitleProviderError(
        'INVALID_DOWNLOAD_URL',
        'OpenSubtitles returned an untrusted or non-HTTPS download URL.'
      );
    }

    const fileRes = await this.fetchImpl(link, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
    });
    if (!fileRes.ok) {
      throw new SubtitleProviderError(
        'NETWORK_ERROR',
        `Failed to fetch subtitle payload (HTTP ${fileRes.status}).`,
        true
      );
    }

    const contentLength = Number.parseInt(fileRes.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_SUBTITLE_DOWNLOAD_BYTES) {
      throw new SubtitleProviderError(
        'UNSUPPORTED_FORMAT',
        'Subtitle file exceeds maximum safe size of 2 MB.'
      );
    }

    const arrayBuffer = await fileRes.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_SUBTITLE_DOWNLOAD_BYTES) {
      throw new SubtitleProviderError(
        'UNSUPPORTED_FORMAT',
        'Subtitle file exceeds maximum safe size of 2 MB.'
      );
    }

    const bytes = new Uint8Array(arrayBuffer);
    const resolvedName = downloadMeta.file_name || params.fileName || `subtitle-${params.fileId}.srt`;
    const ext = resolvedName.toLowerCase().endsWith('.vtt')
      ? 'vtt'
      : resolvedName.toLowerCase().endsWith('.ass') || resolvedName.toLowerCase().endsWith('.ssa')
        ? 'ass'
        : 'srt';

    const parsed = parseSubtitleDocument(bytes, {
      mediaKey: params.mediaKey ?? 'subsync',
      language: params.language,
      source: 'downloaded_subtitle',
      hintFormat: ext,
    });

    if (parsed.cues.length === 0) {
      throw new SubtitleProviderError(
        'UNSUPPORTED_FORMAT',
        'Downloaded subtitle file contained no valid timed cues.'
      );
    }

    const downloaded: DownloadedSubtitleFile = {
      provider: this.name,
      fileId: params.fileId,
      fileName: resolvedName,
      format: parsed.format,
      language: params.language ?? 'en',
      cues: parsed.cues,
      warnings: parsed.warnings,
      remainingDownloads: this.remainingDownloads,
      cached: false,
    };

    if (this.downloadCache.size >= DOWNLOAD_CACHE_MAX) {
      const oldest = this.downloadCache.keys().next().value;
      if (oldest) this.downloadCache.delete(oldest);
    }
    this.downloadCache.set(cacheKey, {
      file: downloaded,
      expiresAt: Date.now() + DOWNLOAD_CACHE_TTL_MS,
    });
    this.lastError = null;

    return downloaded;
  }
}
