import { languagesMatch } from '../constants.js';
import type { NormalizedMediaIdentity, SubtitleCandidate } from '../schemas.js';

export interface RankingPreferences {
  targetLanguage: string;
  preferHearingImpaired?: boolean;
  allowForeignPartsOnly?: boolean;
  expectedFps?: number;
}

function normalizeTextTokens(raw: string): Set<string> {
  return new Set(
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((t) => t.length >= 2)
  );
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

/**
 * Ranks subtitle candidates using deterministic multi-factor identity, release, edition,
 * framerate, trust, and quality signals rather than raw download count alone.
 * Automatically rejects candidates with conflicting TV episode/season or wrong movie IDs.
 */
export function rankSubtitleCandidates(
  candidates: readonly SubtitleCandidate[],
  identity: NormalizedMediaIdentity,
  prefs: RankingPreferences
): SubtitleCandidate[] {
  const idTitleTokens = normalizeTextTokens(identity.title);
  const idReleaseTokens = new Set(identity.releaseTags.map((t) => t.toLowerCase()));

  const scored: SubtitleCandidate[] = [];

  for (const cand of candidates) {
    const reasons: string[] = [];
    let score = 0;
    let rejected = false;

    // Language filter
    if (
      prefs.targetLanguage &&
      prefs.targetLanguage !== 'auto' &&
      prefs.targetLanguage !== 'none' &&
      !languagesMatch(cand.language, prefs.targetLanguage)
    ) {
      continue;
    }

    // Hard IMDb / TMDB conflict rejection
    if (identity.imdbId && cand.imdbId && identity.imdbId.toLowerCase() !== cand.imdbId.toLowerCase()) {
      rejected = true;
    }
    if (identity.tmdbId && cand.tmdbId && identity.tmdbId !== cand.tmdbId) {
      rejected = true;
    }

    // Hard Episode season/episode mismatch rejection
    if (identity.mediaType === 'episode') {
      if (
        identity.season !== undefined &&
        cand.season !== undefined &&
        identity.season !== cand.season
      ) {
        rejected = true;
      }
      if (
        identity.episode !== undefined &&
        cand.episode !== undefined &&
        identity.episode !== cand.episode
      ) {
        rejected = true;
      }
    }

    if (rejected) continue;

    // 1. Exact binary moviehash match (gold standard)
    if (cand.moviehashMatch) {
      score += 0.45;
      reasons.push('exact-moviehash');
    }

    // 2. Exact external ID verification
    if (identity.imdbId && cand.imdbId && identity.imdbId.toLowerCase() === cand.imdbId.toLowerCase()) {
      score += 0.30;
      reasons.push('imdb-id-match');
    } else if (identity.tmdbId && cand.tmdbId && identity.tmdbId === cand.tmdbId) {
      score += 0.28;
      reasons.push('tmdb-id-match');
    }

    // 3. Title similarity (strip OpenSubtitles leading "YYYY - " prefix if present)
    const normalizedCandTitle = cand.title.replace(/^\d{4}\s*-\s*/, '').trim();
    const candTitleTokens = normalizeTextTokens(normalizedCandTitle);
    const titleSim = tokenJaccard(idTitleTokens, candTitleTokens);
    score += titleSim * 0.42;
    if (titleSim >= 0.75) {
      reasons.push('title-match');
    } else if (titleSim < 0.25 && !cand.imdbId && !cand.tmdbId && !cand.moviehashMatch) {
      // Weak title with no ID confirmation
      score -= 0.25;
    }

    // 4. Episode match boost
    if (
      identity.mediaType === 'episode' &&
      identity.season !== undefined &&
      identity.episode !== undefined &&
      cand.season === identity.season &&
      cand.episode === identity.episode
    ) {
      score += 0.22;
      reasons.push(`S${cand.season}E${cand.episode}`);
    }

    // 5. Release year compatibility
    if (identity.year && cand.year) {
      const yearDiff = Math.abs(identity.year - cand.year);
      if (yearDiff === 0) {
        score += 0.12;
        reasons.push(`year:${cand.year}`);
      } else if (yearDiff === 1) {
        score += 0.04;
      } else {
        score -= 0.32;
        reasons.push(`year-mismatch:${cand.year}`);
      }
    }

    // 6. Release/edition compatibility
    const candRelTokens = normalizeTextTokens(`${cand.releaseName} ${cand.fileName}`);
    if (idReleaseTokens.size > 0) {
      const relOverlap = tokenJaccard(idReleaseTokens, candRelTokens);
      if (relOverlap > 0) {
        score += Math.min(0.14, relOverlap * 0.22);
        reasons.push('release-match');
      }
    }

    // 7. FPS compatibility
    if (prefs.expectedFps && cand.fps) {
      if (Math.abs(prefs.expectedFps - cand.fps) < 0.05) {
        score += 0.05;
        reasons.push(`fps:${cand.fps}`);
      } else {
        score -= 0.05;
      }
    }

    // 8. Quality, uploader trust, ratings, popularity (bounded so popularity never beats accuracy)
    if (cand.fromTrusted) {
      score += 0.08;
      reasons.push('trusted-uploader');
    }
    if (cand.rating > 0) {
      score += Math.min(0.05, (cand.rating / 10) * 0.05);
    }
    if (cand.downloadCount > 0) {
      score += Math.min(0.05, Math.log10(cand.downloadCount + 1) * 0.012);
    }

    // 9. Penalties for machine-translated, foreign-parts-only, HI mismatch
    if (cand.machineTranslated || cand.aiTranslated) {
      score -= 0.35;
      reasons.push('machine-translated-penalty');
    }
    if (cand.foreignPartsOnly && !prefs.allowForeignPartsOnly) {
      score -= 0.45;
      reasons.push('forced-only-penalty');
    }
    if (cand.hearingImpaired !== Boolean(prefs.preferHearingImpaired)) {
      score -= 0.06;
    }

    const calibratedConfidence = Math.max(0.02, Math.min(0.99, Number(score.toFixed(3))));
    scored.push({
      ...cand,
      score: Number(score.toFixed(4)),
      confidence: calibratedConfidence,
      matchReasons: reasons,
    });
  }

  return scored.sort((a, b) => b.score - a.score);
}
