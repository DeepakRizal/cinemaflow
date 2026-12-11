import { SUBSYNC_ALGORITHM_VERSION } from '../constants.js';
import type {
  PiecewiseSectionTransform,
  SubtitleCue,
  TimingTransform,
} from '../schemas.js';

export interface VadInterval {
  startMs: number;
  endMs: number;
}

export interface DialogueSampleAnchor {
  observedStartMs: number;
  observedEndMs: number;
  text: string;
  translatedHint?: string;
}

export interface MatchedAnchorEvidence {
  cueId: string;
  cueStartMs: number;
  observedStartMs: number;
  residualMs: number;
  similarity: number;
}

export interface AlignmentVerificationResult {
  transform: TimingTransform;
  candidateMismatch: boolean;
  reason: string;
  matchedAnchors: MatchedAnchorEvidence[];
}

const STANDARD_DRIFT_SCALES = [
  1.0,
  23.976 / 25.0, // 0.95904
  25.0 / 23.976, // 1.04271
  24.0 / 25.0,   // 0.96
  25.0 / 24.0,   // 1.04167
  23.976 / 24.0, // 0.999
  24.0 / 23.976, // 1.001
];

/**
 * Extracts speech-activity intervals `[startMs, endMs]` from 16 kHz mono PCM16 samples
 * using adaptive noise-floor tracking and hangover smoothing so music/hum stays suppressed.
 */
export function extractVadIntervalsFromPcm16(
  pcm16: Int16Array,
  baseOffsetMs = 0,
  sampleRate = 16000
): VadInterval[] {
  const frameMs = 20;
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const numFrames = Math.floor(pcm16.length / frameSamples);
  if (numFrames === 0) return [];

  const rmsValues = new Float64Array(numFrames);
  const zcrValues = new Float64Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSamples;
    let sumSq = 0;
    let zeroCrossings = 0;
    let prevSign = pcm16[start]! >= 0;
    for (let i = 0; i < frameSamples; i++) {
      const s = pcm16[start + i]! / 32768;
      sumSq += s * s;
      const sign = pcm16[start + i]! >= 0;
      if (sign !== prevSign) {
        zeroCrossings += 1;
        prevSign = sign;
      }
    }
    rmsValues[f] = Math.sqrt(sumSq / frameSamples);
    zcrValues[f] = zeroCrossings / frameSamples;
  }

  // Estimate adaptive noise floor using lower 25th percentile RMS
  const sortedRms = Array.from(rmsValues).sort((a, b) => a - b);
  const noiseFloor = sortedRms[Math.floor(sortedRms.length * 0.25)] ?? 0.002;
  const speechThreshold = Math.max(0.006, noiseFloor * 2.6);

  const activeFlags = new Uint8Array(numFrames);
  let hangover = 0;
  for (let f = 0; f < numFrames; f++) {
    const rms = rmsValues[f]!;
    const zcr = zcrValues[f]!;
    // Voiced/unvoiced speech typically has bounded ZCR (< 0.45) and clear SNR above noise floor
    const isSpeechLike = rms >= speechThreshold && zcr < 0.48;
    if (isSpeechLike) {
      activeFlags[f] = 1;
      hangover = 10; // ~200ms hangover smoothing
    } else if (hangover > 0) {
      activeFlags[f] = 1;
      hangover -= 1;
    }
  }

  const intervals: VadInterval[] = [];
  let inSegment = false;
  let segStart = 0;

  for (let f = 0; f < numFrames; f++) {
    if (activeFlags[f] && !inSegment) {
      inSegment = true;
      segStart = baseOffsetMs + f * frameMs;
    } else if (!activeFlags[f] && inSegment) {
      inSegment = false;
      const segEnd = baseOffsetMs + f * frameMs;
      if (segEnd - segStart >= 120) {
        intervals.push({ startMs: segStart, endMs: segEnd });
      }
    }
  }

  if (inSegment) {
    const segEnd = baseOffsetMs + numFrames * frameMs;
    if (segEnd - segStart >= 120) {
      intervals.push({ startMs: segStart, endMs: segEnd });
    }
  }

  return intervals;
}

/**
 * In-place iterative Cooley-Tukey radix-2 FFT.
 * `re` and `im` length must be a power of 2.
 */
function fftRadix2(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const idxA = i + j;
        const idxB = idxA + half;
        const uRe = re[idxA]!;
        const uIm = im[idxA]!;
        const vRe = re[idxB]! * wRe - im[idxB]! * wIm;
        const vIm = re[idxB]! * wIm + im[idxB]! * wRe;
        re[idxA] = uRe + vRe;
        im[idxA] = uIm + vIm;
        re[idxB] = uRe - vRe;
        im[idxB] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i]! /= n;
      im[i]! /= n;
    }
  }
}

function nextPow2(v: number): number {
  let n = 1;
  while (n < v) n <<= 1;
  return n;
}

/**
 * Aligns audio VAD speech-activity intervals against subtitle cue timelines using
 * O(N log N) FFT cross-correlation across framerate scale candidates and calibrated
 * peak-vs-runner-up confidence statistics (ffsubsync methodology).
 */
export function alignAudioVadWithSubtitlesFft(params: {
  audioVad: readonly VadInterval[];
  cues: readonly SubtitleCue[];
  windowStartMs?: number;
  windowEndMs?: number;
  maxLagMs?: number;
  binMs?: number;
  evaluateFramerateDrift?: boolean;
}): TimingTransform {
  const binMs = params.binMs ?? 50; // 20 Hz grid for ~25-50ms precision after parabolic interp
  const maxLagMs = params.maxLagMs ?? 90_000;

  if (params.audioVad.length === 0 || params.cues.length < 2) {
    return {
      kind: 'none',
      offsetMs: 0,
      scale: 1,
      sections: [],
      confidence: 0,
      residualErrorMs: null,
      verifiedSamples: 0,
      verified: false,
      method: 'unverified',
      version: SUBSYNC_ALGORITHM_VERSION,
    };
  }

  const audioMin = params.windowStartMs ?? params.audioVad[0]!.startMs;
  const audioMax =
    params.windowEndMs ?? params.audioVad[params.audioVad.length - 1]!.endMs;
  const subMin = Math.max(0, audioMin - maxLagMs);
  const subMax = audioMax + maxLagMs;
  const spanMs = Math.max(2000, subMax - subMin);
  const numBins = Math.ceil(spanMs / binMs);
  const fftLen = nextPow2(numBins * 2);

  // Build audio speech activity timeline (zero-padded outside observed window)
  const audioBins = new Float64Array(fftLen);
  let activeAudioBins = 0;
  for (const iv of params.audioVad) {
    const b0 = Math.max(0, Math.floor((iv.startMs - subMin) / binMs));
    const b1 = Math.min(numBins - 1, Math.ceil((iv.endMs - subMin) / binMs));
    for (let b = b0; b <= b1; b++) {
      if (audioBins[b] === 0) activeAudioBins += 1;
      audioBins[b] = 1;
    }
  }

  if (activeAudioBins < Math.ceil(700 / binMs)) {
    // Insufficient speech (< 0.7s total) to correlate reliably
    return {
      kind: 'none',
      offsetMs: 0,
      scale: 1,
      sections: [],
      confidence: 0,
      residualErrorMs: null,
      verifiedSamples: 0,
      verified: false,
      method: 'unverified',
      version: SUBSYNC_ALGORITHM_VERSION,
    };
  }

  // Zero-mean audio inside observed window
  const obsB0 = Math.max(0, Math.floor((audioMin - subMin) / binMs));
  const obsB1 = Math.min(numBins - 1, Math.ceil((audioMax - subMin) / binMs));
  const obsLen = Math.max(1, obsB1 - obsB0 + 1);
  const audioMean = activeAudioBins / obsLen;
  for (let b = obsB0; b <= obsB1; b++) {
    audioBins[b] = audioBins[b]! - audioMean;
  }

  let audioNormSq = 0;
  for (let b = obsB0; b <= obsB1; b++) {
    audioNormSq += audioBins[b]! * audioBins[b]!;
  }
  const audioNorm = Math.sqrt(audioNormSq) || 1;

  const fftAudioRe = Float64Array.from(audioBins);
  const fftAudioIm = new Float64Array(fftLen);
  fftRadix2(fftAudioRe, fftAudioIm, false);

  const scalesToTest = params.evaluateFramerateDrift ? STANDARD_DRIFT_SCALES : [1.0];
  const maxLagBins = Math.floor(maxLagMs / binMs);

  let bestScore = Number.NEGATIVE_INFINITY;
  let bestLagBins = 0;
  let bestScale = 1.0;
  let bestPeakZ = 0;
  let bestDistinctRatio = 0;
  let bestPeakCorr = 0;

  for (const scale of scalesToTest) {
    const subBins = new Float64Array(fftLen);
    let activeSubBins = 0;

    for (const cue of params.cues) {
      const scaledS = cue.startMs * scale;
      const scaledE = cue.endMs * scale;
      if (scaledE < subMin || scaledS > subMax) continue;
      const b0 = Math.max(0, Math.floor((scaledS - subMin) / binMs));
      const b1 = Math.min(numBins - 1, Math.ceil((scaledE - subMin) / binMs));
      for (let b = b0; b <= b1; b++) {
        if (subBins[b] === 0) activeSubBins += 1;
        subBins[b] = 1;
      }
    }

    if (activeSubBins < 10) continue;

    const subMean = activeSubBins / numBins;
    let subNormSq = 0;
    for (let b = 0; b < numBins; b++) {
      const v = subBins[b]! - subMean;
      subBins[b] = v;
      subNormSq += v * v;
    }
    const subNorm = Math.sqrt(subNormSq) || 1;

    const fftSubRe = Float64Array.from(subBins);
    const fftSubIm = new Float64Array(fftLen);
    fftRadix2(fftSubRe, fftSubIm, false);

    // Cross-correlation = IFFT(FFT(audio) * conj(FFT(sub)))
    const prodRe = new Float64Array(fftLen);
    const prodIm = new Float64Array(fftLen);
    for (let k = 0; k < fftLen; k++) {
      const aR = fftAudioRe[k]!;
      const aI = fftAudioIm[k]!;
      const sR = fftSubRe[k]!;
      const sI = -fftSubIm[k]!; // conjugate
      prodRe[k] = aR * sR - aI * sI;
      prodIm[k] = aR * sI + aI * sR;
    }
    fftRadix2(prodRe, prodIm, true);

    const denom = audioNorm * subNorm;
    const lagCorrs: Array<{ lag: number; corr: number }> = [];
    for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
      const idx = (lag + fftLen) % fftLen;
      lagCorrs.push({ lag, corr: prodRe[idx]! / denom });
    }

    let sum = 0;
    let sumSq = 0;
    let localBest = Number.NEGATIVE_INFINITY;
    let localBestLag = 0;
    for (const lc of lagCorrs) {
      sum += lc.corr;
      sumSq += lc.corr * lc.corr;
      if (lc.corr > localBest) {
        localBest = lc.corr;
        localBestLag = lc.lag;
      }
    }

    const mean = sum / lagCorrs.length;
    const std = Math.sqrt(Math.max(1e-9, sumSq / lagCorrs.length - mean * mean));
    const zScore = (localBest - mean) / std;

    // Find second highest peak separated by > 400ms to ensure peak uniqueness
    const minSepBins = Math.ceil(400 / binMs);
    let secondPeak = 0;
    for (const lc of lagCorrs) {
      if (Math.abs(lc.lag - localBestLag) > minSepBins && lc.corr > secondPeak) {
        secondPeak = lc.corr;
      }
    }
    const distinctRatio = secondPeak > 0.02 ? localBest / secondPeak : localBest > 0.08 ? 2.5 : 1.0;

    // Sub-bin parabolic interpolation around peak
    const centerPos = localBestLag + maxLagBins;
    let fracLag = localBestLag;
    if (centerPos > 0 && centerPos < lagCorrs.length - 1) {
      const y1 = lagCorrs[centerPos - 1]!.corr;
      const y2 = lagCorrs[centerPos]!.corr;
      const y3 = lagCorrs[centerPos + 1]!.corr;
      const d = y1 - 2 * y2 + y3;
      if (d < -1e-6) {
        fracLag += Math.max(-0.5, Math.min(0.5, (0.5 * (y1 - y3)) / d));
      }
    }

    const combinedScore = localBest * Math.max(0.5, Math.min(2.0, zScore / 4));
    if (combinedScore > bestScore) {
      bestScore = combinedScore;
      bestLagBins = fracLag;
      bestScale = scale;
      bestPeakZ = zScore;
      bestDistinctRatio = distinctRatio;
      bestPeakCorr = localBest;
    }
  }

  const offsetMs = Math.round(bestLagBins * binMs);
  const rawConf =
    bestPeakZ >= 2.6 && bestDistinctRatio >= 1.12 && bestPeakCorr >= 0.25
      ? Math.min(
          0.96,
          Math.max(
            0.35,
            Math.min(1, bestPeakZ / 4.2) * 0.42 +
              Math.min(1, bestPeakCorr) * 0.36 +
              Math.min(1, (bestDistinctRatio - 1) * 0.8) * 0.22
          )
        )
      : 0.2;
  const verified = rawConf >= 0.62;

  return {
    kind: !verified
      ? 'none'
      : Math.abs(bestScale - 1.0) > 0.0003
        ? 'linear'
        : offsetMs !== 0
          ? 'constant'
          : 'none',
    offsetMs: verified ? offsetMs : 0,
    scale: verified ? Number(bestScale.toFixed(6)) : 1,
    sections: [],
    confidence: Number(rawConf.toFixed(3)),
    residualErrorMs: verified ? Math.round(binMs / 2) : null,
    verifiedSamples: params.audioVad.length,
    verified,
    method: 'fft_vad',
    version: SUBSYNC_ALGORITHM_VERSION,
  };
}

function normalizeDialogueForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u3040-\u9fff]+/g, ' ')
    .trim();
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

export function computeDialogueSimilarity(asrText: string, cueText: string): number {
  const a = normalizeDialogueForMatch(asrText);
  const b = normalizeDialogueForMatch(cueText);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const wordsA = a.split(' ').filter(Boolean);
  const wordsB = b.split(' ').filter(Boolean);
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);

  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap += 1;
  }
  const jaccard = overlap / Math.max(1, setA.size + setB.size - overlap);

  const maxLen = Math.max(a.length, b.length);
  const editSim = maxLen <= 140 ? 1 - levenshteinDistance(a, b) / maxLen : jaccard;

  return Math.max(0, Math.min(1, jaccard * 0.55 + editSim * 0.45));
}

function medianNumber(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * Matches transcribed dialogue anchors (with observed video timestamps) against downloaded
 * subtitle cues to compute constant offset, framerate linear drift, piecewise scene edits,
 * or reject mismatched movie cuts cleanly.
 */
export function alignDialogueAnchors(params: {
  anchors: readonly DialogueSampleAnchor[];
  cues: readonly SubtitleCue[];
  searchRadiusMs?: number;
}): AlignmentVerificationResult {
  const radius = params.searchRadiusMs ?? 120_000;
  const matched: MatchedAnchorEvidence[] = [];

  for (const anchor of params.anchors) {
    const queryTexts = anchor.translatedHint ? [anchor.text, anchor.translatedHint] : [anchor.text];
    let bestCue: SubtitleCue | null = null;
    let bestSim = 0;
    let secondBestSim = 0;

    for (const cue of params.cues) {
      if (Math.abs(cue.startMs - anchor.observedStartMs) > radius) continue;
      let sim = 0;
      for (const qt of queryTexts) {
        sim = Math.max(sim, computeDialogueSimilarity(qt, cue.text));
      }
      if (sim > bestSim) {
        secondBestSim = bestSim;
        bestSim = sim;
        bestCue = cue;
      } else if (sim > secondBestSim) {
        secondBestSim = sim;
      }
    }

    // Reject weak or ambiguous repetitive matches ("Yes." appearing everywhere)
    if (bestCue && bestSim >= 0.58 && bestSim - secondBestSim >= 0.08) {
      matched.push({
        cueId: bestCue.id,
        cueStartMs: bestCue.startMs,
        observedStartMs: anchor.observedStartMs,
        residualMs: Math.round(anchor.observedStartMs - bestCue.startMs),
        similarity: Number(bestSim.toFixed(3)),
      });
    }
  }

  const substantialAnchors = params.anchors.filter((a) => a.text.trim().length >= 6);
  const totalSamples = substantialAnchors.length;
  if (matched.length === 0) {
    const totalWords = substantialAnchors.reduce(
      (s, a) => s + a.text.trim().split(/\s+/).length,
      0
    );
    const nearbyCues = params.cues.filter((c) =>
      substantialAnchors.some((a) => Math.abs(c.startMs - a.observedStartMs) <= radius)
    ).length;
    const mismatch =
      (totalSamples >= 3 || (totalSamples >= 2 && totalWords >= 8)) && nearbyCues >= 2;
    return {
      transform: {
        kind: 'none',
        offsetMs: 0,
        scale: 1,
        sections: [],
        confidence: 0,
        residualErrorMs: null,
        verifiedSamples: totalSamples,
        verified: false,
        method: 'dialogue_anchor',
        version: SUBSYNC_ALGORITHM_VERSION,
      },
      candidateMismatch: mismatch,
      reason: mismatch
        ? 'Spoken movie dialogue did not match downloaded subtitle cues.'
        : 'Insufficient spoken dialogue anchors for verification.',
      matchedAnchors: [],
    };
  }

  matched.sort((a, b) => a.cueStartMs - b.cueStartMs);
  const residuals = matched.map((m) => m.residualMs);
  const medOffset = Math.round(medianNumber(residuals));
  const absDevs = residuals.map((r) => Math.abs(r - medOffset));
  const mad = medianNumber(absDevs);

  // Check piecewise cut discontinuity: adjacent clusters shifted by > 650ms with consistent local MAD
  if (matched.length >= 4 && mad > 350) {
    const clusters: MatchedAnchorEvidence[][] = [[matched[0]!]];
    for (let i = 1; i < matched.length; i++) {
      const prev = clusters[clusters.length - 1]!;
      const prevMed = medianNumber(prev.map((x) => x.residualMs));
      if (Math.abs(matched[i]!.residualMs - prevMed) <= 550) {
        prev.push(matched[i]!);
      } else {
        clusters.push([matched[i]!]);
      }
    }

    const coherentClusters = clusters.filter((c) => {
      if (c.length < 2) return false;
      const cm = medianNumber(c.map((x) => x.residualMs));
      return medianNumber(c.map((x) => Math.abs(x.residualMs - cm))) <= 350;
    });

    if (coherentClusters.length >= 2 && coherentClusters.length === clusters.length) {
      const sections: PiecewiseSectionTransform[] = coherentClusters.map((cluster, idx) => {
        const nextCluster = coherentClusters[idx + 1];
        const secStart = idx === 0 ? 0 : Math.round((coherentClusters[idx - 1]![coherentClusters[idx - 1]!.length - 1]!.cueStartMs + cluster[0]!.cueStartMs) / 2);
        const secEnd = nextCluster
          ? Math.round((cluster[cluster.length - 1]!.cueStartMs + nextCluster[0]!.cueStartMs) / 2)
          : Number.MAX_SAFE_INTEGER;
        const secOffset = Math.round(medianNumber(cluster.map((x) => x.residualMs)));
        return {
          startMs: Math.max(0, secStart),
          endMs: secEnd,
          offsetMs: secOffset,
          scale: 1,
        };
      });

      const sectionResErrors = coherentClusters.flatMap((c) => {
        const cm = medianNumber(c.map((x) => x.residualMs));
        return c.map((x) => Math.abs(x.residualMs - cm));
      });
      const avgResErr = Math.round(
        sectionResErrors.reduce((s, e) => s + e, 0) / Math.max(1, sectionResErrors.length)
      );

      return {
        transform: {
          kind: 'piecewise',
          offsetMs: sections[0]?.offsetMs ?? 0,
          scale: 1,
          sections,
          confidence: Math.min(0.95, 0.65 + matched.length * 0.05),
          residualErrorMs: avgResErr,
          verifiedSamples: matched.length,
          verified: true,
          method: 'dialogue_anchor',
          version: SUBSYNC_ALGORITHM_VERSION,
        },
        candidateMismatch: false,
        reason: `Piecewise scene-edit synchronization across ${sections.length} movie sections.`,
        matchedAnchors: matched,
      };
    }

    if (mad > 2500) {
      return {
        transform: {
          kind: 'none',
          offsetMs: 0,
          scale: 1,
          sections: [],
          confidence: 0.15,
          residualErrorMs: Math.round(mad),
          verifiedSamples: matched.length,
          verified: false,
          method: 'dialogue_anchor',
          version: SUBSYNC_ALGORITHM_VERSION,
        },
        candidateMismatch: true,
        reason: 'Matched dialogue timestamps diverge incompatibly; likely wrong release cut.',
        matchedAnchors: matched,
      };
    }
  }

  // Check linear progressive drift (`observed = scale * cueStart + offset`) when span >= 90s
  const timeSpan = matched[matched.length - 1]!.cueStartMs - matched[0]!.cueStartMs;
  if (matched.length >= 3 && timeSpan >= 90_000) {
    const n = matched.length;
    const meanX = matched.reduce((s, m) => s + m.cueStartMs, 0) / n;
    const meanY = matched.reduce((s, m) => s + m.observedStartMs, 0) / n;
    let num = 0;
    let den = 0;
    for (const m of matched) {
      const dx = m.cueStartMs - meanX;
      num += dx * (m.observedStartMs - meanY);
      den += dx * dx;
    }
    const slope = den > 0 ? num / den : 1;
    const intercept = meanY - slope * meanX;
    const linearErrors = matched.map((m) =>
      Math.abs(m.observedStartMs - (m.cueStartMs * slope + intercept))
    );
    const linearMedErr = medianNumber(linearErrors);

    // Only accept linear scale if it clearly improves over constant offset (`mad`) & isn't wild
    if (
      Math.abs(slope - 1) >= 0.0004 &&
      slope >= 0.9 &&
      slope <= 1.1 &&
      linearMedErr < Math.max(250, mad * 0.55)
    ) {
      const conf = Math.min(0.97, 0.65 + (matched.length / 8) * 0.25);
      return {
        transform: {
          kind: 'linear',
          offsetMs: Math.round(intercept),
          scale: Number(slope.toFixed(6)),
          sections: [],
          confidence: Number(conf.toFixed(3)),
          residualErrorMs: Math.round(linearMedErr),
          verifiedSamples: matched.length,
          verified: true,
          method: 'dialogue_anchor',
          version: SUBSYNC_ALGORITHM_VERSION,
        },
        candidateMismatch: false,
        reason: `Corrected progressive drift (scale=${slope.toFixed(5)}, offset=${Math.round(intercept)}ms).`,
        matchedAnchors: matched,
      };
    }
  }

  // Constant offset transformation
  const singleHighConfidencePhrase =
    matched.length === 1 &&
    matched[0]!.similarity >= 0.72 &&
    params.anchors.some(
      (a) =>
        a.observedStartMs === matched[0]!.observedStartMs &&
        a.text.trim().split(/\s+/).length >= 4
    );
  const conf = singleHighConfidencePhrase
    ? Math.max(0.68, Math.min(0.84, matched[0]!.similarity))
    : Math.min(0.97, 0.55 + (matched.length / 6) * 0.35 - Math.min(0.3, mad / 1500));
  const verified = singleHighConfidencePhrase || (conf >= 0.62 && mad <= 650);
  return {
    transform: {
      kind: medOffset === 0 ? 'none' : 'constant',
      offsetMs: verified ? medOffset : 0,
      scale: 1,
      sections: [],
      confidence: Number(Math.max(0.2, conf).toFixed(3)),
      residualErrorMs: Math.round(mad),
      verifiedSamples: matched.length,
      verified,
      method: 'dialogue_anchor',
      version: SUBSYNC_ALGORITHM_VERSION,
    },
    candidateMismatch: false,
    reason: `Aligned constant timing offset (${medOffset >= 0 ? '+' : ''}${medOffset}ms across ${matched.length} dialogue anchors).`,
    matchedAnchors: matched,
  };
}

/**
 * Pure deterministic function applying a verified TimingTransform onto immutable source cues
 * (`correctedTime = originalTime * scale + offset`), enforcing monotonic non-overlapping bounds.
 */
export function applyTimingTransform(
  originalCues: readonly SubtitleCue[],
  transform: TimingTransform,
  mediaDurationMs?: number
): SubtitleCue[] {
  const maxEnd =
    mediaDurationMs && mediaDurationMs > 0 ? Math.round(mediaDurationMs) : Number.MAX_SAFE_INTEGER;

  const transformPoint = (tMs: number): number => {
    if (transform.kind === 'none') return tMs;
    if (transform.kind === 'piecewise' && transform.sections.length > 0) {
      const sec =
        transform.sections.find((s) => tMs >= s.startMs && tMs < s.endMs) ??
        transform.sections[transform.sections.length - 1]!;
      return Math.round(tMs * sec.scale + sec.offsetMs);
    }
    return Math.round(tMs * transform.scale + transform.offsetMs);
  };

  const out: SubtitleCue[] = [];
  for (const cue of originalCues) {
    const rawStart = transformPoint(cue.startMs);
    const rawEnd = transformPoint(cue.endMs);
    if (rawEnd <= 0 || rawStart >= maxEnd) continue;

    let startMs = Math.max(0, rawStart);
    const prev = out[out.length - 1];
    if (prev && startMs < prev.endMs) {
      if (startMs > prev.startMs + 250) {
        prev.endMs = Math.max(prev.startMs + 200, startMs - 20);
      } else {
        startMs = prev.endMs + 20;
      }
    }
    const endMs = Math.min(maxEnd, Math.max(startMs + 250, rawEnd));
    if (startMs >= maxEnd) continue;

    out.push({
      ...cue,
      startMs,
      endMs,
    });
  }
  return out;
}

const CONTRACTIONS_MAP: Record<string, readonly string[]> = {
  im: ['i', 'am'],
  ive: ['i', 'have'],
  ill: ['i', 'will'],
  id: ['i', 'would'],
  youre: ['you', 'are'],
  youve: ['you', 'have'],
  youll: ['you', 'will'],
  hes: ['he', 'is'],
  shes: ['she', 'is'],
  its: ['it', 'is'],
  were: ['we', 'are'],
  weve: ['we', 'have'],
  well: ['we', 'will'],
  theyre: ['they', 'are'],
  theyve: ['they', 'have'],
  dont: ['do', 'not'],
  doesnt: ['does', 'not'],
  didnt: ['did', 'not'],
  cant: ['can', 'not'],
  couldnt: ['could', 'not'],
  wont: ['will', 'not'],
  wouldnt: ['would', 'not'],
  shouldnt: ['should', 'not'],
  isnt: ['is', 'not'],
  arent: ['are', 'not'],
  wasnt: ['was', 'not'],
  havent: ['have', 'not'],
  gonna: ['going', 'to'],
  wanna: ['want', 'to'],
  gotta: ['got', 'to'],
  whats: ['what', 'is'],
  thats: ['that', 'is'],
  theres: ['there', 'is'],
  heres: ['here', 'is'],
};

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'is', 'it', 'i', 'you', 'and', 'or', 'we', 'he', 'she',
]);

function expandNormalizedTokens(rawText: string): string[] {
  const cleaned = normalizeDialogueForMatch(rawText);
  if (!cleaned) return [];
  const rawTokens = cleaned.split(' ').filter(Boolean);
  const out: string[] = [];
  for (const tok of rawTokens) {
    const exp = CONTRACTIONS_MAP[tok];
    if (exp) {
      out.push(...exp);
    } else if (tok.length > 3 && tok.endsWith('s') && !tok.endsWith('ss')) {
      out.push(tok.slice(0, -1));
    } else {
      out.push(tok);
    }
  }
  return out;
}

function tokenPairScore(a: string, b: string): number {
  if (a === b) {
    if (STOP_WORDS.has(a)) return 2.2;
    return a.length >= 5 ? 5.0 : 3.5;
  }
  const maxLen = Math.max(a.length, b.length);
  if (maxLen >= 4 && Math.abs(a.length - b.length) <= 2) {
    const dist = levenshteinDistance(a, b);
    const sim = 1 - dist / maxLen;
    if (sim >= 0.74) return 2.4;
  }
  return -2.2;
}

interface SrtWordNode {
  token: string;
  cueId: string;
  cueIndex: number;
  cueStartMs: number;
  cueEndMs: number;
  estMs: number;
}

interface ObsWordNode {
  token: string;
  startMs: number;
  endMs: number;
}

function runSmithWatermanWordAlign(
  obsWords: readonly ObsWordNode[],
  srtWords: readonly SrtWordNode[]
): Array<{ obs: ObsWordNode; srt: SrtWordNode; score: number }> {
  const m = obsWords.length;
  const n = srtWords.length;
  if (m < 2 || n < 2) return [];

  const stride = n + 1;
  const dp = new Float64Array((m + 1) * stride);
  // dir: 0 = stop, 1 = diag, 2 = up (gap in srt / extra obs word), 3 = left (gap in obs / missed srt word)
  const dir = new Uint8Array((m + 1) * stride);
  const GAP_OBS = -1.6;
  const GAP_SRT = -1.8;

  let bestCellScore = 0;
  let bestI = 0;
  let bestJ = 0;

  for (let i = 1; i <= m; i++) {
    const obsTok = obsWords[i - 1]!.token;
    const rowOff = i * stride;
    const prevRowOff = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      const match = dp[prevRowOff + j - 1]! + tokenPairScore(obsTok, srtWords[j - 1]!.token);
      const delObs = dp[prevRowOff + j]! + GAP_OBS;
      const delSrt = dp[rowOff + j - 1]! + GAP_SRT;
      let val = 0;
      let d = 0;
      if (match > val) {
        val = match;
        d = 1;
      }
      if (delObs > val) {
        val = delObs;
        d = 2;
      }
      if (delSrt > val) {
        val = delSrt;
        d = 3;
      }
      dp[rowOff + j] = val;
      dir[rowOff + j] = d;
      if (val > bestCellScore) {
        bestCellScore = val;
        bestI = i;
        bestJ = j;
      }
    }
  }

  if (bestCellScore < 7.0) return [];

  const pairs: Array<{ obs: ObsWordNode; srt: SrtWordNode; score: number }> = [];
  let ci = bestI;
  let cj = bestJ;
  while (ci > 0 && cj > 0) {
    const idx = ci * stride + cj;
    const d = dir[idx]!;
    if (d === 0 || dp[idx]! <= 0) break;
    if (d === 1) {
      const obs = obsWords[ci - 1]!;
      const srt = srtWords[cj - 1]!;
      const sc = tokenPairScore(obs.token, srt.token);
      if (sc > 0) {
        pairs.push({ obs, srt, score: sc });
      }
      ci -= 1;
      cj -= 1;
    } else if (d === 2) {
      ci -= 1;
    } else {
      cj -= 1;
    }
  }

  pairs.reverse();
  return pairs;
}

/**
 * Aligns Gemini word-level timestamps (`words[]`) and acoustic PCM16 VAD onsets against
 * subtitle cues using Smith-Waterman local word sequence DP, MAD-trimmed residual consensus,
 * multi-window framerate/piecewise regression, and sub-50ms acoustic onset snapping.
 */
export function alignWordsAndVadWithSubtitles(params: {
  observedWords: ReadonlyArray<{ text: string; startMs: number; endMs: number }>;
  audioVad: readonly VadInterval[];
  cues: readonly SubtitleCue[];
  previousMatches?: readonly MatchedAnchorEvidence[];
  searchRadiusMs?: number;
}): AlignmentVerificationResult {
  const { observedWords, audioVad, cues, previousMatches = [], searchRadiusMs = 180_000 } = params;

  const obsNodes: ObsWordNode[] = [];
  for (const w of observedWords) {
    const tokens = expandNormalizedTokens(w.text);
    const dur = Math.max(40, w.endMs - w.startMs);
    tokens.forEach((tok, idx) => {
      obsNodes.push({
        token: tok,
        startMs: Math.round(w.startMs + (idx / Math.max(1, tokens.length)) * dur),
        endMs: Math.round(w.startMs + ((idx + 1) / Math.max(1, tokens.length)) * dur),
      });
    });
  }

  if (obsNodes.length < 3 || cues.length === 0) {
    return {
      transform: {
        kind: 'none',
        offsetMs: 0,
        scale: 1,
        sections: [],
        confidence: 0,
        residualErrorMs: null,
        verifiedSamples: previousMatches.length,
        verified: false,
        method: 'dialogue_anchor',
        version: SUBSYNC_ALGORITHM_VERSION,
      },
      candidateMismatch: false,
      reason: 'Insufficient transcribed speech words for word-level alignment.',
      matchedAnchors: [...previousMatches],
    };
  }

  const windowCenterMs = (obsNodes[0]!.startMs + obsNodes[obsNodes.length - 1]!.startMs) / 2;

  const buildSrtNodes = (radius: number): { nodes: SrtWordNode[]; nearbyCues: number } => {
    const nodes: SrtWordNode[] = [];
    let nearbyCues = 0;
    for (let cIdx = 0; cIdx < cues.length; cIdx++) {
      const cue = cues[cIdx]!;
      if (Number.isFinite(radius) && Math.abs(cue.startMs - windowCenterMs) > radius) continue;
      nearbyCues += 1;
      const toks = expandNormalizedTokens(cue.text);
      const span = Math.max(250, cue.endMs - cue.startMs);
      toks.forEach((tok, wIdx) => {
        nodes.push({
          token: tok,
          cueId: cue.id,
          cueIndex: cIdx,
          cueStartMs: cue.startMs,
          cueEndMs: cue.endMs,
          estMs: Math.round(cue.startMs + (wIdx / Math.max(1, toks.length)) * span),
        });
      });
    }
    return { nodes, nearbyCues };
  };

  let { nodes: srtNodes, nearbyCues } = buildSrtNodes(searchRadiusMs);
  let pairs = runSmithWatermanWordAlign(obsNodes, srtNodes);

  // If no strong local match inside +/-3 min, widen search across full movie track (< 5ms)
  if (pairs.length < 3 && cues.length <= 4000) {
    const full = buildSrtNodes(Number.POSITIVE_INFINITY);
    if (full.nodes.length <= 28_000) {
      srtNodes = full.nodes;
      pairs = runSmithWatermanWordAlign(obsNodes, srtNodes);
    }
  }

  if (pairs.length < 3) {
    const mismatch = obsNodes.length >= 7 && nearbyCues >= 2;
    return {
      transform: {
        kind: 'none',
        offsetMs: 0,
        scale: 1,
        sections: [],
        confidence: mismatch ? 0.1 : 0.25,
        residualErrorMs: null,
        verifiedSamples: previousMatches.length,
        verified: false,
        method: 'dialogue_anchor',
        version: SUBSYNC_ALGORITHM_VERSION,
      },
      candidateMismatch: mismatch,
      reason: mismatch
        ? 'Spoken movie dialogue did not match downloaded subtitle words.'
        : 'Waiting for clearer spoken dialogue to verify subtitle sync.',
      matchedAnchors: [...previousMatches],
    };
  }

  // MAD-filter aligned word residuals to drop stray false word matches cleanly
  const wordResiduals = pairs.map((p) => p.obs.startMs - p.srt.estMs);
  const medWordOffset = medianNumber(wordResiduals);
  const consistentPairs = pairs.filter(
    (p) => Math.abs(p.obs.startMs - p.srt.estMs - medWordOffset) <= 1200
  );

  if (consistentPairs.length < 3) {
    return {
      transform: {
        kind: 'none',
        offsetMs: 0,
        scale: 1,
        sections: [],
        confidence: 0.25,
        residualErrorMs: null,
        verifiedSamples: previousMatches.length,
        verified: false,
        method: 'dialogue_anchor',
        version: SUBSYNC_ALGORITHM_VERSION,
      },
      candidateMismatch: false,
      reason: 'Dialogue match too ambiguous; waiting for another spoken scene.',
      matchedAnchors: [...previousMatches],
    };
  }

  // Build per-cue anchor evidence using earliest matched word in each cue adjusted to cue onset
  const byCue = new Map<number, typeof consistentPairs>();
  for (const p of consistentPairs) {
    const list = byCue.get(p.srt.cueIndex) ?? [];
    list.push(p);
    byCue.set(p.srt.cueIndex, list);
  }

  const currentMatches: MatchedAnchorEvidence[] = [];
  for (const [, group] of byCue) {
    const first = group[0]!;
    const estimatedCueStartObsMs = Math.round(
      first.obs.startMs - (first.srt.estMs - first.srt.cueStartMs)
    );
    const totalSubWords = Math.max(
      1,
      expandNormalizedTokens(cues[first.srt.cueIndex]!.text).length
    );
    const sim = Math.min(0.98, Math.max(0.65, group.length / Math.min(totalSubWords, obsNodes.length)));
    currentMatches.push({
      cueId: first.srt.cueId,
      cueStartMs: first.srt.cueStartMs,
      observedStartMs: estimatedCueStartObsMs,
      residualMs: Math.round(estimatedCueStartObsMs - first.srt.cueStartMs),
      similarity: Number(sim.toFixed(3)),
    });
  }

  // Acoustic VAD onset fine-snap (sub-50ms speech onset precision)
  let refinedWordOffset = Math.round(
    medianNumber(consistentPairs.map((p) => p.obs.startMs - p.srt.estMs))
  );
  if (audioVad.length > 0 && currentMatches.length > 0) {
    const vadDeltasFromObs: number[] = [];
    const claimedVadIndices = new Set<number>();
    const cueMatchedVad = new Map<string, number>();
    const sortedMatches = [...currentMatches].sort((a, b) => a.cueStartMs - b.cueStartMs);

    for (const cm of sortedMatches) {
      let nearestIdx = -1;
      let nearestVadStart: number | null = null;
      let bestDist = 750;
      for (let vIdx = 0; vIdx < audioVad.length; vIdx++) {
        if (claimedVadIndices.has(vIdx)) continue;
        const iv = audioVad[vIdx]!;
        const dist = Math.abs(iv.startMs - cm.observedStartMs);
        if (dist < bestDist) {
          bestDist = dist;
          nearestIdx = vIdx;
          nearestVadStart = iv.startMs;
        }
      }
      if (nearestVadStart !== null && nearestIdx >= 0) {
        claimedVadIndices.add(nearestIdx);
        cueMatchedVad.set(cm.cueId, nearestVadStart);
        vadDeltasFromObs.push(nearestVadStart - cm.observedStartMs);
      }
    }

    if (vadDeltasFromObs.length > 0) {
      const medDelta = Math.round(medianNumber(vadDeltasFromObs));
      const snapSpread = medianNumber(vadDeltasFromObs.map((v) => Math.abs(v - medDelta)));
      if (snapSpread <= 250) {
        const snappedResiduals: number[] = [];
        for (const cm of currentMatches) {
          const snappedStart = cueMatchedVad.get(cm.cueId);
          if (snappedStart !== undefined) {
            cm.observedStartMs = snappedStart;
            cm.residualMs = snappedStart - cm.cueStartMs;
            snappedResiduals.push(cm.residualMs);
          }
        }
        if (snappedResiduals.length > 0) {
          refinedWordOffset = Math.round(medianNumber(snappedResiduals));
          for (const cm of currentMatches) {
            if (!cueMatchedVad.has(cm.cueId)) {
              // Continuation cue inside an already-snapped speech burst inherits refined offset
              cm.observedStartMs = cm.cueStartMs + refinedWordOffset;
              cm.residualMs = refinedWordOffset;
            }
          }
        }
      }
    }
  }

  // Merge cumulative matches across scenes cleanly (avoid duplicates by cueId)
  const mergedMap = new Map<string, MatchedAnchorEvidence>();
  for (const pm of previousMatches) mergedMap.set(pm.cueId, pm);
  for (const cm of currentMatches) mergedMap.set(cm.cueId, cm);
  const allMatches = Array.from(mergedMap.values()).sort((a, b) => a.cueStartMs - b.cueStartMs);

  // Check multi-window piecewise or linear drift when >= 2 distinct scenes exist
  if (allMatches.length >= 3) {
    const span = allMatches[allMatches.length - 1]!.cueStartMs - allMatches[0]!.cueStartMs;
    const allRes = allMatches.map((m) => m.residualMs);
    const medAll = Math.round(medianNumber(allRes));
    const madAll = medianNumber(allRes.map((r) => Math.abs(r - medAll)));

    if (span >= 90_000) {
      const n = allMatches.length;
      const meanX = allMatches.reduce((s, m) => s + m.cueStartMs, 0) / n;
      const meanY = allMatches.reduce((s, m) => s + m.observedStartMs, 0) / n;
      let num = 0;
      let den = 0;
      for (const m of allMatches) {
        const dx = m.cueStartMs - meanX;
        num += dx * (m.observedStartMs - meanY);
        den += dx * dx;
      }
      const slope = den > 0 ? num / den : 1;
      const intercept = meanY - slope * meanX;
      const linMedErr = medianNumber(
        allMatches.map((m) => Math.abs(m.observedStartMs - (m.cueStartMs * slope + intercept)))
      );

      if (
        Math.abs(slope - 1) >= 0.0004 &&
        slope >= 0.9 &&
        slope <= 1.1 &&
        linMedErr < Math.max(220, madAll * 0.5)
      ) {
        return {
          transform: {
            kind: 'linear',
            offsetMs: Math.round(intercept),
            scale: Number(slope.toFixed(6)),
            sections: [],
            confidence: Number(Math.min(0.97, 0.72 + Math.min(0.24, n * 0.04)).toFixed(3)),
            residualErrorMs: Math.round(linMedErr),
            verifiedSamples: n,
            verified: true,
            method: 'hybrid_fft_dialogue',
            version: SUBSYNC_ALGORITHM_VERSION,
          },
          candidateMismatch: false,
          reason: `Word DP synced progressive drift (scale=${slope.toFixed(5)}, offset=${Math.round(intercept)}ms).`,
          matchedAnchors: allMatches,
        };
      }
    }

    if (madAll > 600 && allMatches.length >= 4) {
      const clusters: MatchedAnchorEvidence[][] = [[allMatches[0]!]];
      for (let i = 1; i < allMatches.length; i++) {
        const curCluster = clusters[clusters.length - 1]!;
        const cMed = medianNumber(curCluster.map((x) => x.residualMs));
        if (Math.abs(allMatches[i]!.residualMs - cMed) <= 500) {
          curCluster.push(allMatches[i]!);
        } else {
          clusters.push([allMatches[i]!]);
        }
      }
      const coherent = clusters.filter((c) => c.length >= 2);
      if (coherent.length >= 2 && coherent.length === clusters.length) {
        const sections: PiecewiseSectionTransform[] = coherent.map((cluster, idx) => {
          const nextCluster = coherent[idx + 1];
          const secStart =
            idx === 0
              ? 0
              : Math.round(
                  (coherent[idx - 1]![coherent[idx - 1]!.length - 1]!.cueStartMs +
                    cluster[0]!.cueStartMs) /
                    2
                );
          const secEnd = nextCluster
            ? Math.round((cluster[cluster.length - 1]!.cueStartMs + nextCluster[0]!.cueStartMs) / 2)
            : Number.MAX_SAFE_INTEGER;
          return {
            startMs: Math.max(0, secStart),
            endMs: secEnd,
            offsetMs: Math.round(medianNumber(cluster.map((x) => x.residualMs))),
            scale: 1,
          };
        });
        return {
          transform: {
            kind: 'piecewise',
            offsetMs: sections[0]?.offsetMs ?? refinedWordOffset,
            scale: 1,
            sections,
            confidence: Number(Math.min(0.96, 0.72 + coherent.length * 0.08).toFixed(3)),
            residualErrorMs: 120,
            verifiedSamples: allMatches.length,
            verified: true,
            method: 'hybrid_fft_dialogue',
            version: SUBSYNC_ALGORITHM_VERSION,
          },
          candidateMismatch: false,
          reason: `Piecewise scene-edit sync across ${sections.length} movie sections.`,
          matchedAnchors: allMatches,
        };
      }
    }
  }

  const residualsFinal = allMatches.map((m) => m.residualMs);
  const medOffset = Math.round(medianNumber(residualsFinal));
  const madFinal = Math.round(medianNumber(residualsFinal.map((r) => Math.abs(r - medOffset))));
  const conf = Math.min(0.97, 0.66 + Math.min(0.28, consistentPairs.length * 0.03));

  return {
    transform: {
      kind: medOffset === 0 ? 'none' : 'constant',
      offsetMs: medOffset,
      scale: 1,
      sections: [],
      confidence: Number(conf.toFixed(3)),
      residualErrorMs: madFinal,
      verifiedSamples: allMatches.length,
      verified: true,
      method: 'hybrid_fft_dialogue',
      version: SUBSYNC_ALGORITHM_VERSION,
    },
    candidateMismatch: false,
    reason: `Synced exact spoken words (${consistentPairs.length} matched words across ${currentMatches.length} cues, offset ${medOffset >= 0 ? '+' : ''}${medOffset}ms).`,
    matchedAnchors: allMatches,
  };
}
