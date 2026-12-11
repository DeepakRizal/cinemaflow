export type PlaybackEventType = 'play' | 'pause' | 'seek' | 'rate_change' | 'video_switch';

export interface VideoTrackerCallbacks {
  onPlaybackEvent: (payload: {
    event: PlaybackEventType;
    isPlaying: boolean;
    mediaTimeMs: number | null;
    playbackRate: number;
    generation: number;
  }) => void;
  onFrameTick: (mediaTimeMs: number, playbackRate: number, isPlaying: boolean) => void;
  onVideoChanged: (video: HTMLVideoElement | null, totalVideos: number, selectedIndex: number) => void;
}

function collectVideosDeep(root: Document | ShadowRoot): HTMLVideoElement[] {
  const result: HTMLVideoElement[] = [];
  const seen = new Set<HTMLVideoElement>();
  const walk = (container: Document | ShadowRoot) => {
    container.querySelectorAll('video').forEach((v) => {
      if (!seen.has(v)) {
        seen.add(v);
        result.push(v);
      }
    });
    container.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) {
        walk(el.shadowRoot);
      }
    });
  };
  walk(root);
  return result;
}

/**
 * Dynamically detects HTML5 <video> elements (including open Shadow DOM players), tracks media
 * presentation timing using HTMLVideoElement.requestVideoFrameCallback when supported,
 * and emits playback transitions (play, pause, seek, speed, video switch).
 */
export class VideoTracker {
  private videos: HTMLVideoElement[] = [];
  private activeVideo: HTMLVideoElement | null = null;
  private manualIndex: number | null = null;
  private generation = 0;
  private observer: MutationObserver | null = null;
  private cleanupVideoListeners: (() => void) | null = null;
  private vfcHandle: number | null = null;
  private readonly discoveredPlayVideos = new Set<HTMLVideoElement>();
  private readonly callbacks: VideoTrackerCallbacks;

  private readonly onDocumentMediaActivity = (ev: Event) => {
    const target = ev.target;
    if (typeof HTMLVideoElement !== 'undefined' && target instanceof HTMLVideoElement) {
      this.discoveredPlayVideos.add(target);
      this.scanVideos();
    }
  };

  private readonly onDocumentFullscreenChange = () => {
    this.scanVideos();
  };

  constructor(callbacks: VideoTrackerCallbacks) {
    this.callbacks = callbacks;
  }

  public start(): void {
    this.scanVideos();
    if (!this.observer && document.documentElement) {
      this.observer = new MutationObserver((mutations) => {
        let shouldRescan = false;
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (
              node instanceof HTMLVideoElement ||
              (node instanceof HTMLElement && node.querySelector('video'))
            ) {
              shouldRescan = true;
              break;
            }
          }
          for (const node of m.removedNodes) {
            if (
              node === this.activeVideo ||
              (node instanceof HTMLElement && this.activeVideo && node.contains(this.activeVideo))
            ) {
              shouldRescan = true;
              break;
            }
          }
          if (shouldRescan) break;
        }
        if (shouldRescan) {
          this.scanVideos();
        }
      });
      this.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    document.addEventListener('play', this.onDocumentMediaActivity, true);
    document.addEventListener('playing', this.onDocumentMediaActivity, true);
    document.addEventListener('fullscreenchange', this.onDocumentFullscreenChange);
  }

  public selectVideoIndex(index: number): void {
    this.manualIndex = index;
    this.scanVideos();
  }

  public getActiveVideo(): HTMLVideoElement | null {
    return this.activeVideo;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public scanVideos(): void {
    const found = collectVideosDeep(document);
    for (const v of this.discoveredPlayVideos) {
      if (v.isConnected && !found.includes(v)) {
        found.push(v);
      } else if (!v.isConnected) {
        this.discoveredPlayVideos.delete(v);
      }
    }
    this.videos = found;

    let chosen: HTMLVideoElement | null = null;
    let chosenIndex = -1;

    if (
      this.manualIndex !== null &&
      this.manualIndex >= 0 &&
      this.manualIndex < this.videos.length
    ) {
      chosen = this.videos[this.manualIndex] ?? null;
      chosenIndex = this.manualIndex;
    } else {
      let bestScore = -1;
      this.videos.forEach((v, idx) => {
        const rect = v.getBoundingClientRect();
        const area = Math.max(0, rect.width) * Math.max(0, rect.height);
        const playingBoost = !v.paused && !v.ended ? 1_000_000_000 : 0;
        const score = playingBoost + area;
        if (score > bestScore && (rect.width > 0 || !v.paused)) {
          bestScore = score;
          chosen = v;
          chosenIndex = idx;
        }
      });
      if (!chosen && this.videos.length > 0) {
        chosen = this.videos[0] ?? null;
        chosenIndex = 0;
      }
    }

    if (chosen !== this.activeVideo) {
      this.attachToVideo(chosen);
      this.callbacks.onVideoChanged(chosen, this.videos.length, chosenIndex);
    } else {
      this.callbacks.onVideoChanged(chosen, this.videos.length, chosenIndex);
    }
  }

  private attachToVideo(video: HTMLVideoElement | null): void {
    if (this.cleanupVideoListeners) {
      this.cleanupVideoListeners();
      this.cleanupVideoListeners = null;
    }

    this.activeVideo = video;

    if (!video) return;

    const emit = (event: PlaybackEventType, incrementGen = false) => {
      if (incrementGen) {
        this.generation += 1;
      }
      this.callbacks.onPlaybackEvent({
        event,
        isPlaying: !video.paused && !video.ended,
        mediaTimeMs: Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 1000) : null,
        playbackRate: video.playbackRate || 1,
        generation: this.generation,
      });
    };

    const onPlay = () => emit('play', false);
    const onPause = () => emit('pause', false);
    const onSeeked = () => emit('seek', true);
    const onRateChange = () => emit('rate_change', false);
    const onLoadedData = () => emit('video_switch', true);
    const onTimeUpdate = () => {
      if (Number.isFinite(video.currentTime)) {
        this.callbacks.onFrameTick(
          Math.round(video.currentTime * 1000),
          video.playbackRate || 1,
          !video.paused && !video.ended
        );
      }
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('ratechange', onRateChange);
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('timeupdate', onTimeUpdate);

    // Register requestVideoFrameCallback when supported for frame-accurate media presentation timing
    const videoWithRvfc = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (
        cb: (now: number, metadata: { mediaTime: number }) => void
      ) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };

    let cancelled = false;
    if (typeof videoWithRvfc.requestVideoFrameCallback === 'function') {
      const onFrame = (_now: number, metadata: { mediaTime: number }) => {
        if (cancelled || this.activeVideo !== video) return;
        const mediaMs = Math.round(
          (Number.isFinite(metadata.mediaTime) ? metadata.mediaTime : video.currentTime) * 1000
        );
        this.callbacks.onFrameTick(mediaMs, video.playbackRate || 1, !video.paused && !video.ended);
        this.vfcHandle = videoWithRvfc.requestVideoFrameCallback!(onFrame);
      };
      this.vfcHandle = videoWithRvfc.requestVideoFrameCallback(onFrame);
    }

    emit('video_switch', false);

    this.cleanupVideoListeners = () => {
      cancelled = true;
      if (this.vfcHandle !== null && typeof videoWithRvfc.cancelVideoFrameCallback === 'function') {
        try {
          videoWithRvfc.cancelVideoFrameCallback(this.vfcHandle);
        } catch {
          // ignore
        }
        this.vfcHandle = null;
      }
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('ratechange', onRateChange);
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('timeupdate', onTimeUpdate);
    };
  }

  public destroy(): void {
    document.removeEventListener('play', this.onDocumentMediaActivity, true);
    document.removeEventListener('playing', this.onDocumentMediaActivity, true);
    document.removeEventListener('fullscreenchange', this.onDocumentFullscreenChange);
    this.discoveredPlayVideos.clear();
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.cleanupVideoListeners) {
      this.cleanupVideoListeners();
      this.cleanupVideoListeners = null;
    }
    this.activeVideo = null;
  }
}
