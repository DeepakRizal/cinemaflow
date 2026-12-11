import type { DiagnosticsSnapshot } from '../schemas.js';

class RollingMetric {
  private readonly samples: number[] = [];
  private readonly maxSamples: number;

  constructor(maxSamples = 100) {
    this.maxSamples = maxSamples;
  }

  public record(valueMs: number): void {
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    this.samples.push(valueMs);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
  }

  public getStats(): { medianMs: number | null; p95Ms: number | null } {
    if (this.samples.length === 0) {
      return { medianMs: null, p95Ms: null };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length * 0.5);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      medianMs: Math.round(sorted[mid] ?? 0),
      p95Ms: Math.round(sorted[p95Idx] ?? 0),
    };
  }

  public clear(): void {
    this.samples.length = 0;
  }
}

export class LatencyDiagnosticsTracker {
  private readonly transport = new RollingMetric(120);
  private readonly backendQueue = new RollingMetric(120);
  private readonly firstInterim = new RollingMetric(60);
  private readonly finalization = new RollingMetric(60);
  private readonly translation = new RollingMetric(60);
  private readonly render = new RollingMetric(120);
  private readonly stabilization = new RollingMetric(120);
  private readonly endToEnd = new RollingMetric(120);

  private model = '';
  private syncMode: 'live' | 'precision' = 'live';
  private presentationMode: 'fast' | 'balanced' | 'smooth' = 'balanced';
  private chunkDurationMs = 100;
  private audioQueueFrames = 0;
  private subtitleQueueLength = 0;
  private captionUpdatesCount = 0;
  private textRevisionCount = 0;
  private previouslyVisibleWordsReplaced = 0;
  private unexpectedDisappearances = 0;
  private reconnectCount = 0;
  private droppedAudioGaps = 0;

  public reset(model: string, syncMode: 'live' | 'precision', chunkDurationMs = 100): void {
    this.transport.clear();
    this.backendQueue.clear();
    this.firstInterim.clear();
    this.finalization.clear();
    this.translation.clear();
    this.render.clear();
    this.stabilization.clear();
    this.endToEnd.clear();
    this.model = model;
    this.syncMode = syncMode;
    this.chunkDurationMs = chunkDurationMs;
    this.audioQueueFrames = 0;
    this.subtitleQueueLength = 0;
    this.captionUpdatesCount = 0;
    this.textRevisionCount = 0;
    this.previouslyVisibleWordsReplaced = 0;
    this.unexpectedDisappearances = 0;
    this.reconnectCount = 0;
    this.droppedAudioGaps = 0;
  }

  public setModel(model: string): void {
    this.model = model;
  }

  public setSyncMode(syncMode: 'live' | 'precision'): void {
    this.syncMode = syncMode;
  }

  public setPresentationMode(mode: 'fast' | 'balanced' | 'smooth'): void {
    this.presentationMode = mode;
  }

  public recordStabilizationMs(ms: number): void {
    this.stabilization.record(ms);
  }

  public recordStabilityTelemetry(params: {
    captionUpdatesCount?: number;
    textRevisionCount?: number;
    previouslyVisibleWordsReplaced?: number;
    unexpectedDisappearances?: number;
  }): void {
    if (typeof params.captionUpdatesCount === 'number') {
      this.captionUpdatesCount = params.captionUpdatesCount;
    }
    if (typeof params.textRevisionCount === 'number') {
      this.textRevisionCount = params.textRevisionCount;
    }
    if (typeof params.previouslyVisibleWordsReplaced === 'number') {
      this.previouslyVisibleWordsReplaced = params.previouslyVisibleWordsReplaced;
    }
    if (typeof params.unexpectedDisappearances === 'number') {
      this.unexpectedDisappearances = params.unexpectedDisappearances;
    }
  }

  public setQueueDepths(audioQueueFrames: number, subtitleQueueLength: number): void {
    this.audioQueueFrames = audioQueueFrames;
    this.subtitleQueueLength = subtitleQueueLength;
  }

  public incrementReconnects(): void {
    this.reconnectCount += 1;
  }

  public incrementDroppedGaps(count = 1): void {
    this.droppedAudioGaps += count;
  }

  public recordTransportMs(ms: number): void {
    this.transport.record(ms);
  }

  public recordBackendQueueMs(ms: number): void {
    this.backendQueue.record(ms);
  }

  public recordFirstInterimMs(ms: number): void {
    this.firstInterim.record(ms);
  }

  public recordFinalizationMs(ms: number): void {
    this.finalization.record(ms);
  }

  public recordTranslationMs(ms: number): void {
    this.translation.record(ms);
  }

  public recordRenderMs(ms: number): void {
    this.render.record(ms);
  }

  public recordEndToEndMs(ms: number): void {
    this.endToEnd.record(ms);
  }

  public getSnapshot(): DiagnosticsSnapshot {
    const tr = this.transport.getStats();
    const bq = this.backendQueue.getStats();
    const fi = this.firstInterim.getStats();
    const fn = this.finalization.getStats();
    const tl = this.translation.getStats();
    const rn = this.render.getStats();
    const st = this.stabilization.getStats();
    const e2e = this.endToEnd.getStats();

    return {
      model: this.model,
      syncMode: this.syncMode,
      presentationMode: this.presentationMode,
      chunkDurationMs: this.chunkDurationMs,
      audioQueueFrames: this.audioQueueFrames,
      audioQueueDurationMs: this.audioQueueFrames * this.chunkDurationMs,
      subtitleQueueLength: this.subtitleQueueLength,
      browserToBackendMedianMs: tr.medianMs,
      browserToBackendP95Ms: tr.p95Ms,
      backendQueueMedianMs: bq.medianMs,
      firstInterimMedianMs: fi.medianMs,
      firstInterimP95Ms: fi.p95Ms,
      finalizationMedianMs: fn.medianMs,
      finalizationP95Ms: fn.p95Ms,
      translationMedianMs: tl.medianMs,
      translationP95Ms: tl.p95Ms,
      renderMedianMs: rn.medianMs,
      renderP95Ms: rn.p95Ms,
      endToEndMedianMs: e2e.medianMs,
      endToEndP95Ms: e2e.p95Ms,
      stabilizationMedianMs: st.medianMs,
      captionUpdatesCount: this.captionUpdatesCount,
      textRevisionCount: this.textRevisionCount,
      previouslyVisibleWordsReplaced: this.previouslyVisibleWordsReplaced,
      unexpectedDisappearances: this.unexpectedDisappearances,
      reconnectCount: this.reconnectCount,
      droppedAudioGaps: this.droppedAudioGaps,
    };
  }
}

