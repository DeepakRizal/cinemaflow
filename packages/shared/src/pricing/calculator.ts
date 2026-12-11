import { MODEL_PRICING_RATES } from '../constants.js';
import type { UsageLimits } from '../schemas.js';

export interface CostCalculationInput {
  modelId: string;
  audioSeconds: number;
  inputTokens?: number;
  outputTokens?: number;
  translationModelId?: string;
  translationInputTokens?: number;
  translationOutputTokens?: number;
}

export interface CostCalculationResult {
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  transcriptionCostUsd: number;
  translationCostUsd: number;
  totalEstimatedCostUsd: number;
  pricingKnown: boolean;
}

export function estimateAudioTokens(audioSeconds: number, tokensPerSecond = 25): number {
  return Math.max(0, Math.round(audioSeconds * tokensPerSecond));
}

export function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function calculateEstimatedCost(input: CostCalculationInput): CostCalculationResult {
  const rate = MODEL_PRICING_RATES[input.modelId] ?? MODEL_PRICING_RATES['gemini-3.5-transcribe-live']!;
  const pricingKnown = Boolean(MODEL_PRICING_RATES[input.modelId]);

  const audioTokens =
    input.inputTokens !== undefined
      ? input.inputTokens
      : estimateAudioTokens(input.audioSeconds, rate.audioTokensPerSecond);

  // Average subtitle text output ~ 175 tokens/min if exact token metadata isn't emitted
  const outputTokens =
    input.outputTokens !== undefined
      ? input.outputTokens
      : Math.round((input.audioSeconds / 60) * 175);

  const transcriptionCostUsd =
    (audioTokens / 1_000_000) * rate.audioInputPerMillionTokensUsd +
    (outputTokens / 1_000_000) * rate.textOutputPerMillionTokensUsd;

  let translationCostUsd = 0;
  if (input.translationModelId && (input.translationInputTokens || input.translationOutputTokens)) {
    const tRate =
      MODEL_PRICING_RATES[input.translationModelId] ?? MODEL_PRICING_RATES['gemini-2.5-flash']!;
    translationCostUsd =
      ((input.translationInputTokens ?? 0) / 1_000_000) * tRate.textInputPerMillionTokensUsd +
      ((input.translationOutputTokens ?? 0) / 1_000_000) * tRate.textOutputPerMillionTokensUsd;
  }

  const totalEstimatedCostUsd = Number((transcriptionCostUsd + translationCostUsd).toFixed(6));

  return {
    estimatedInputTokens: audioTokens + (input.translationInputTokens ?? 0),
    estimatedOutputTokens: outputTokens + (input.translationOutputTokens ?? 0),
    transcriptionCostUsd: Number(transcriptionCostUsd.toFixed(6)),
    translationCostUsd: Number(translationCostUsd.toFixed(6)),
    totalEstimatedCostUsd,
    pricingKnown,
  };
}

export interface LimitEvaluation {
  warningReached: boolean;
  limitExceeded: boolean;
  limitReason: string | null;
}

export function evaluateUsageLimits(params: {
  sessionDurationSeconds: number;
  dailyCostUsd: number;
  monthlyCostUsd: number;
  limits: UsageLimits;
}): LimitEvaluation {
  const { sessionDurationSeconds, dailyCostUsd, monthlyCostUsd, limits } = params;

  if (sessionDurationSeconds >= limits.maxSessionDurationMinutes * 60) {
    return {
      warningReached: true,
      limitExceeded: true,
      limitReason: `Maximum session duration (${limits.maxSessionDurationMinutes} min) reached.`,
    };
  }

  if (dailyCostUsd >= limits.dailySpendingLimitUsd) {
    return {
      warningReached: true,
      limitExceeded: true,
      limitReason: `Estimated daily spending limit ($${limits.dailySpendingLimitUsd.toFixed(2)}) reached.`,
    };
  }

  if (monthlyCostUsd >= limits.monthlySpendingLimitUsd) {
    return {
      warningReached: true,
      limitExceeded: true,
      limitReason: `Estimated monthly spending limit ($${limits.monthlySpendingLimitUsd.toFixed(2)}) reached.`,
    };
  }

  const warnFactor = limits.warningThresholdPercent / 100;
  const warningReached =
    dailyCostUsd >= limits.dailySpendingLimitUsd * warnFactor ||
    monthlyCostUsd >= limits.monthlySpendingLimitUsd * warnFactor ||
    sessionDurationSeconds >= limits.maxSessionDurationMinutes * 60 * warnFactor;

  return {
    warningReached,
    limitExceeded: false,
    limitReason: null,
  };
}

