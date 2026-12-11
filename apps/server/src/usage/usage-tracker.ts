import fs from 'node:fs';
import path from 'node:path';
import {
  calculateEstimatedCost,
  DEFAULT_USAGE_LIMITS,
  evaluateUsageLimits,
  type UsageLimits,
  type UsageSnapshot,
} from '@cinemaflow/shared';

interface PersistedUsageData {
  daily: Record<string, { costUsd: number; audioSeconds: number }>;
  monthly: Record<string, { costUsd: number; audioSeconds: number }>;
}

export class UsageTracker {
  private readonly filePath: string;
  private data: PersistedUsageData;

  private sessionId: string | null = null;
  private sessionStartMs = 0;
  private audioSecondsProcessed = 0;
  private apiRequestsCount = 0;
  private translationRequestsCount = 0;
  private reportedInputTokens = 0;
  private reportedOutputTokens = 0;
  private translationInputTokens = 0;
  private translationOutputTokens = 0;
  private activeModel = '';
  private translationModel = '';
  private limits: UsageLimits = { ...DEFAULT_USAGE_LIMITS };
  private lastPersistedCostUsd = 0;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'usage.json');
    this.data = this.load();
  }

  private load(): PersistedUsageData {
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as PersistedUsageData;
        return {
          daily: parsed.daily ?? {},
          monthly: parsed.monthly ?? {},
        };
      } catch {
        // Corrupted usage file: start clean
      }
    }
    return { daily: {}, monthly: {} };
  }

  private save(): void {
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
  }

  private getDateKeys(now = new Date()): { dayKey: string; monthKey: string } {
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const day = String(now.getUTCDate()).padStart(2, '0');
    return {
      dayKey: `${year}-${month}-${day}`,
      monthKey: `${year}-${month}`,
    };
  }

  public startSession(params: {
    sessionId: string;
    activeModel: string;
    translationModel: string;
    limits?: UsageLimits;
  }): void {
    this.sessionId = params.sessionId;
    this.sessionStartMs = Date.now();
    this.audioSecondsProcessed = 0;
    this.apiRequestsCount = 0;
    this.translationRequestsCount = 0;
    this.reportedInputTokens = 0;
    this.reportedOutputTokens = 0;
    this.translationInputTokens = 0;
    this.translationOutputTokens = 0;
    this.activeModel = params.activeModel;
    this.translationModel = params.translationModel;
    this.limits = params.limits ?? { ...DEFAULT_USAGE_LIMITS };
    this.lastPersistedCostUsd = 0;
  }

  public setActiveModel(model: string): void {
    this.activeModel = model;
  }

  public setLimits(limits: UsageLimits): void {
    this.limits = limits;
  }

  public recordAudioSeconds(seconds: number): void {
    if (seconds <= 0) return;
    this.audioSecondsProcessed += seconds;
    this.flushCostDelta();
  }

  public recordApiRequest(inputTokens?: number, outputTokens?: number): void {
    this.apiRequestsCount += 1;
    if (typeof inputTokens === 'number' && inputTokens > 0) {
      this.reportedInputTokens += inputTokens;
    }
    if (typeof outputTokens === 'number' && outputTokens > 0) {
      this.reportedOutputTokens += outputTokens;
    }
    this.flushCostDelta();
  }

  public recordTranslation(inputTokens: number, outputTokens: number): void {
    this.translationRequestsCount += 1;
    this.translationInputTokens += Math.max(0, inputTokens);
    this.translationOutputTokens += Math.max(0, outputTokens);
    this.flushCostDelta();
  }

  public endSession(): void {
    this.flushCostDelta();
    this.sessionId = null;
  }

  private flushCostDelta(): void {
    const cost = this.computeSessionCost();
    const deltaCost = Math.max(0, cost.totalEstimatedCostUsd - this.lastPersistedCostUsd);
    if (deltaCost <= 0) return;

    this.lastPersistedCostUsd = cost.totalEstimatedCostUsd;
    const { dayKey, monthKey } = this.getDateKeys();

    if (!this.data.daily[dayKey]) {
      this.data.daily[dayKey] = { costUsd: 0, audioSeconds: 0 };
    }
    if (!this.data.monthly[monthKey]) {
      this.data.monthly[monthKey] = { costUsd: 0, audioSeconds: 0 };
    }

    this.data.daily[dayKey].costUsd = Number(
      (this.data.daily[dayKey].costUsd + deltaCost).toFixed(6)
    );
    this.data.monthly[monthKey].costUsd = Number(
      (this.data.monthly[monthKey].costUsd + deltaCost).toFixed(6)
    );
    this.save();
  }

  private computeSessionCost() {
    const estimatedAudioInput = Math.round(this.audioSecondsProcessed * 25);
    const estimatedTextOutput = Math.round((this.audioSecondsProcessed / 60) * 175);

    return calculateEstimatedCost({
      modelId: this.activeModel,
      audioSeconds: this.audioSecondsProcessed,
      inputTokens:
        this.reportedInputTokens > 0
          ? Math.max(this.reportedInputTokens, estimatedAudioInput)
          : undefined,
      outputTokens:
        this.reportedOutputTokens > 0
          ? Math.max(this.reportedOutputTokens, estimatedTextOutput)
          : undefined,
      translationModelId: this.translationModel,
      translationInputTokens: this.translationInputTokens,
      translationOutputTokens: this.translationOutputTokens,
    });
  }

  public getSnapshot(): UsageSnapshot {
    const cost = this.computeSessionCost();
    const { dayKey, monthKey } = this.getDateKeys();
    const dailyCostUsd = this.data.daily[dayKey]?.costUsd ?? 0;
    const monthlyCostUsd = this.data.monthly[monthKey]?.costUsd ?? 0;
    const sessionDurationSeconds =
      this.sessionId && this.sessionStartMs > 0
        ? Math.max(0, Math.round((Date.now() - this.sessionStartMs) / 1000))
        : 0;

    const evalResult = evaluateUsageLimits({
      sessionDurationSeconds,
      dailyCostUsd,
      monthlyCostUsd,
      limits: this.limits,
    });

    return {
      sessionId: this.sessionId,
      sessionDurationSeconds,
      audioSecondsProcessed: Number(this.audioSecondsProcessed.toFixed(1)),
      apiRequestsCount: this.apiRequestsCount,
      translationRequestsCount: this.translationRequestsCount,
      estimatedInputTokens: cost.estimatedInputTokens,
      estimatedOutputTokens: cost.estimatedOutputTokens,
      estimatedSessionCostUsd: cost.totalEstimatedCostUsd,
      estimatedDailyCostUsd: Number(dailyCostUsd.toFixed(4)),
      estimatedMonthlyCostUsd: Number(monthlyCostUsd.toFixed(4)),
      activeModel: this.activeModel,
      translationModel: this.translationModel,
      warningReached: evalResult.warningReached,
      limitExceeded: evalResult.limitExceeded,
      limitReason: evalResult.limitReason,
    };
  }
}

