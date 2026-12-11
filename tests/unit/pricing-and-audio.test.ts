import { describe, expect, it } from 'vitest';
import {
  DEFAULT_USAGE_LIMITS,
  calculateEstimatedCost,
  evaluateUsageLimits,
} from '@cinemaflow/shared';

describe('Pricing & usage limit calculations', () => {
  it('estimates Gemini 3.5 Live transcription cost accurately near ~$0.009/min', () => {
    // 120 minutes movie = 7200 seconds
    const result = calculateEstimatedCost({
      modelId: 'gemini-3.5-transcribe-live',
      audioSeconds: 7200,
    });

    // 7200s * 25 tokens/s = 180,000 audio input tokens ($0.63) + ~21,000 output tokens ($0.441) = ~$1.071
    expect(result.pricingKnown).toBe(true);
    expect(result.estimatedInputTokens).toBe(180000);
    expect(result.totalEstimatedCostUsd).toBeGreaterThan(0.95);
    expect(result.totalEstimatedCostUsd).toBeLessThan(1.2);
  });

  it('enforces max session duration, daily limit, and monthly limit thresholds', () => {
    const ok = evaluateUsageLimits({
      sessionDurationSeconds: 600,
      dailyCostUsd: 0.5,
      monthlyCostUsd: 3.0,
      limits: DEFAULT_USAGE_LIMITS,
    });
    expect(ok.limitExceeded).toBe(false);
    expect(ok.warningReached).toBe(false);

    const warn = evaluateUsageLimits({
      sessionDurationSeconds: 600,
      dailyCostUsd: 2.1,
      monthlyCostUsd: 3.0,
      limits: DEFAULT_USAGE_LIMITS,
    });
    expect(warn.limitExceeded).toBe(false);
    expect(warn.warningReached).toBe(true);

    const exceededDaily = evaluateUsageLimits({
      sessionDurationSeconds: 600,
      dailyCostUsd: 2.5,
      monthlyCostUsd: 3.0,
      limits: DEFAULT_USAGE_LIMITS,
    });
    expect(exceededDaily.limitExceeded).toBe(true);
    expect(exceededDaily.limitReason).toContain('daily spending limit');

    const exceededDuration = evaluateUsageLimits({
      sessionDurationSeconds: 180 * 60,
      dailyCostUsd: 0.5,
      monthlyCostUsd: 3.0,
      limits: DEFAULT_USAGE_LIMITS,
    });
    expect(exceededDuration.limitExceeded).toBe(true);
    expect(exceededDuration.limitReason).toContain('Maximum session duration');
  });
});

