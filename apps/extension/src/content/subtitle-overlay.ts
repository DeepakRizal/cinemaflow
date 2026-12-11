import {
  DEFAULT_SUBTITLE_APPEARANCE,
  splitSubtitleLines,
  type ActiveSubtitleCue,
  type SubtitleAppearance,
} from '@cinemaflow/shared';

const HOST_ID = 'cinemaflow-subtitle-host';
const HOST_TAG = 'cinemaflow-subtitles';
const NATIVE_TRACK_LABEL = 'CinemaFlow AI';

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

export function getFullscreenElement(): Element | null {
  return (
    document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element | null })
      .webkitFullscreenElement ??
    null
  );
}

/**
 * Computes the true rendered movie picture rectangle inside an <video> element,
 * accounting for object-fit letterboxing/pillarboxing (e.g. ultrawide displays or 4:3/2.39:1 films).
 */
export function computeVisibleVideoBox(params: {
  videoRect: { left: number; top: number; width: number; height: number } | null;
  videoWidth: number;
  videoHeight: number;
  objectFit: string;
  boundsRect: { left: number; top: number; width: number; height: number };
}): { left: number; top: number; width: number; height: number } {
  const { videoRect, videoWidth, videoHeight, objectFit, boundsRect } = params;
  if (!videoRect || videoRect.width < 160 || videoRect.height < 90) {
    return boundsRect;
  }

  let contentLeft = videoRect.left;
  let contentTop = videoRect.top;
  let contentWidth = videoRect.width;
  let contentHeight = videoRect.height;

  const normalizedFit = objectFit || 'contain';
  if (
    videoWidth > 0 &&
    videoHeight > 0 &&
    (normalizedFit === 'contain' || normalizedFit === 'scale-down')
  ) {
    const mediaAspect = videoWidth / videoHeight;
    const boxAspect = videoRect.width / videoRect.height;
    if (Math.abs(mediaAspect - boxAspect) > 0.01) {
      if (boxAspect > mediaAspect) {
        contentWidth = videoRect.height * mediaAspect;
        contentLeft = videoRect.left + (videoRect.width - contentWidth) / 2;
      } else {
        contentHeight = videoRect.width / mediaAspect;
        contentTop = videoRect.top + (videoRect.height - contentHeight) / 2;
      }
    }
  }

  const left = Math.max(boundsRect.left, contentLeft);
  const top = Math.max(boundsRect.top, contentTop);
  const right = Math.min(boundsRect.left + boundsRect.width, contentLeft + contentWidth);
  const bottom = Math.min(boundsRect.top + boundsRect.height, contentTop + contentHeight);

  if (right - left < 160 || bottom - top < 90) {
    return boundsRect;
  }

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * Shadow DOM isolated subtitle overlay that anchors cleanly over HTML5 video players,
 * supports fullscreen transitions (including native <video> fullscreen via TextTrack/VTTCue,
 * custom player containers without mutating page layout, and ultrawide letterbox bounds),
 * falls back cleanly when no video rect is available, and strictly uses textContent (never innerHTML).
 */
export class SubtitleOverlay {
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private container: HTMLDivElement | null = null;
  private box: HTMLDivElement | null = null;
  private primaryEl: HTMLDivElement | null = null;
  private secondaryEl: HTMLDivElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private fsResizeObserver: ResizeObserver | null = null;
  private observedFsEl: Element | null = null;
  private targetVideo: HTMLVideoElement | null = null;
  private nativeTrack: TextTrack | null = null;
  private nativeTrackVideo: HTMLVideoElement | null = null;
  private appearance: SubtitleAppearance = { ...DEFAULT_SUBTITLE_APPEARANCE };
  private visible = true;
  private suppressedByChildFrame = false;
  private currentCue: ActiveSubtitleCue | null = null;
  private hasPositionedOnce = false;
  private lastPrimaryText = '';
  private lastSecondaryText = '';
  private lastRenderDurationMs = 0;
  private positionRafId: number | null = null;
  private followUpRafId: number | null = null;

  private readonly onViewportChange = () => {
    this.schedulePositionUpdate();
  };

  private readonly onFullscreenChange = () => {
    this.mountToAppropriateRoot();
    this.syncNativeTextTrackCue();
    this.schedulePositionUpdate(true);
  };

  public mount(): void {
    if (this.host) return;

    this.host = document.createElement(HOST_TAG);
    this.host.id = HOST_ID;
    this.host.setAttribute('aria-hidden', 'true');
    this.applyHostIsolationStyles(false);

    this.shadow = this.host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .cf-wrapper {
        position: fixed;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
        pointer-events: none;
        box-sizing: border-box;
        transition: opacity 90ms ease-out;
        opacity: 0;
      }
      @media (prefers-reduced-motion: reduce) {
        .cf-wrapper {
          transition: none !important;
        }
      }
      .cf-wrapper.cf-visible {
        opacity: 1;
      }
      .cf-box {
        display: inline-flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        border-radius: 6px;
        padding: 6px 14px;
        font-family: var(--cf-font-family, system-ui, -apple-system, sans-serif);
        font-weight: var(--cf-font-weight, 500);
        font-size: var(--cf-font-size, 24px);
        line-height: var(--cf-line-height, 1.38);
        color: var(--cf-text-color, rgba(255, 255, 255, 1));
        background-color: var(--cf-bg-color, rgba(0, 0, 0, 0.72));
        text-shadow: var(--cf-text-shadow, 0 1px 4px rgba(0, 0, 0, 0.92), 0 0 2px rgba(0, 0, 0, 0.85));
        max-width: var(--cf-max-width, 78%);
        letter-spacing: 0.01em;
        word-break: break-word;
        box-sizing: border-box;
      }
      .cf-primary {
        white-space: pre-line;
      }
      .cf-secondary {
        white-space: pre-line;
        margin-top: 4px;
        opacity: 0.88;
        font-size: 0.88em;
      }
      .cf-interim {
        opacity: 0.96;
      }
    `;

    this.container = document.createElement('div');
    this.container.className = 'cf-wrapper';

    this.box = document.createElement('div');
    this.box.className = 'cf-box';

    this.primaryEl = document.createElement('div');
    this.primaryEl.className = 'cf-primary';

    this.secondaryEl = document.createElement('div');
    this.secondaryEl.className = 'cf-secondary';
    this.secondaryEl.style.display = 'none';

    this.box.appendChild(this.primaryEl);
    this.box.appendChild(this.secondaryEl);
    this.container.appendChild(this.box);
    this.shadow.appendChild(style);
    this.shadow.appendChild(this.container);

    this.mountToAppropriateRoot();
    window.addEventListener('resize', this.onViewportChange, { passive: true });
    window.addEventListener('scroll', this.onViewportChange, { passive: true });
    window.visualViewport?.addEventListener('resize', this.onViewportChange, { passive: true });
    window.visualViewport?.addEventListener('scroll', this.onViewportChange, { passive: true });
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', this.onFullscreenChange);
    document.addEventListener('fullscreenerror', this.onFullscreenChange);

    this.applyAppearanceStyles();
    this.updatePosition();
  }

  private applyHostIsolationStyles(hidden: boolean): void {
    if (!this.host) return;
    const displayVal = hidden ? 'none' : 'block';
    this.host.style.cssText =
      `all: initial !important; position: fixed !important; z-index: 2147483647 !important; pointer-events: none !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; overflow: visible !important; display: ${displayVal} !important;`;
  }

  private updateFullscreenObserver(fsEl: Element | null): void {
    if (this.observedFsEl === fsEl) return;
    if (this.fsResizeObserver) {
      this.fsResizeObserver.disconnect();
      this.fsResizeObserver = null;
    }
    this.observedFsEl = fsEl;
    if (fsEl && typeof ResizeObserver !== 'undefined') {
      this.fsResizeObserver = new ResizeObserver(() => {
        this.schedulePositionUpdate();
      });
      this.fsResizeObserver.observe(fsEl);
    }
  }

  private mountToAppropriateRoot(): void {
    if (!this.host) return;
    const fsEl = getFullscreenElement();
    this.updateFullscreenObserver(fsEl);

    const isNativeVideoFullscreen =
      typeof HTMLVideoElement !== 'undefined' && fsEl instanceof HTMLVideoElement;
    const isIframeFullscreen =
      typeof HTMLIFrameElement !== 'undefined' && fsEl instanceof HTMLIFrameElement;

    // Never append HTML overlay host directly inside <video> or <iframe> elements;
    // keep it on document root (hidden during native <video> or iframe fullscreen).
    if (this.suppressedByChildFrame || isNativeVideoFullscreen || isIframeFullscreen) {
      this.applyHostIsolationStyles(true);
      const safeRoot = document.body ?? document.documentElement;
      if (safeRoot && this.host.parentElement !== safeRoot) {
        safeRoot.appendChild(this.host);
      }
      return;
    }

    this.applyHostIsolationStyles(false);
    const mountTarget = fsEl ?? document.body ?? document.documentElement;
    if (mountTarget && this.host.parentElement !== mountTarget) {
      mountTarget.appendChild(this.host);
    }
  }

  public setSuppressedByChildFrame(suppressed: boolean): void {
    if (this.suppressedByChildFrame === suppressed) return;
    this.suppressedByChildFrame = suppressed;
    this.mountToAppropriateRoot();
    if (suppressed && this.container) {
      this.container.classList.remove('cf-visible');
    } else if (!suppressed) {
      this.renderCue(this.currentCue);
    }
  }

  public setTargetVideo(video: HTMLVideoElement | null): void {
    if (this.targetVideo === video) return;

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.clearNativeTextTrack();

    this.targetVideo = video;
    if (video && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.schedulePositionUpdate();
      });
      this.resizeObserver.observe(video);
    }
    this.syncNativeTextTrackCue();
    this.schedulePositionUpdate();
  }

  public setAppearance(appearance: SubtitleAppearance, visible: boolean): void {
    const maxLinesChanged = this.appearance.maxLines !== appearance.maxLines;
    const visibilityChanged = this.visible !== visible;
    this.appearance = appearance;
    this.visible = visible;
    this.applyAppearanceStyles();
    if (maxLinesChanged || visibilityChanged) {
      this.renderCue(this.currentCue);
    } else {
      this.syncNativeTextTrackCue();
    }
    this.schedulePositionUpdate();
  }

  public getLastRenderDurationMs(): number {
    return this.lastRenderDurationMs;
  }

  public renderCue(cue: ActiveSubtitleCue | null): void {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.currentCue = cue;
    this.syncNativeTextTrackCue();

    if (this.suppressedByChildFrame) {
      if (this.container) {
        this.container.classList.remove('cf-visible');
      }
      return;
    }

    if (!this.container || !this.primaryEl || !this.secondaryEl || !this.box) {
      if (cue) this.mount();
      if (!this.container || !this.primaryEl || !this.secondaryEl || !this.box) return;
    }

    // Re-attach cleanly if a streaming site's player framework detached the host node
    if (this.host) {
      const fsEl = getFullscreenElement();
      const needsReattach =
        !this.host.isConnected ||
        (fsEl &&
          !(typeof HTMLVideoElement !== 'undefined' && fsEl instanceof HTMLVideoElement) &&
          !(typeof HTMLIFrameElement !== 'undefined' && fsEl instanceof HTMLIFrameElement) &&
          this.host.parentElement !== fsEl);
      if (needsReattach) {
        this.mountToAppropriateRoot();
        this.hasPositionedOnce = false;
      }
    }

    const wasVisible = this.container.classList.contains('cf-visible');

    if (!cue || !this.visible || !cue.text.trim()) {
      if (wasVisible) {
        this.container.classList.remove('cf-visible');
      }
      if (this.lastPrimaryText !== '') {
        this.lastPrimaryText = '';
        this.primaryEl.textContent = '';
      }
      if (this.lastSecondaryText !== '') {
        this.lastSecondaryText = '';
        this.secondaryEl.textContent = '';
        this.secondaryEl.style.display = 'none';
      }
      this.lastRenderDurationMs =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      return;
    }

    const nextPrimary = splitSubtitleLines(cue.text, this.appearance.maxLines, 42).join('\n');
    // Strict safe DOM text rendering: never innerHTML
    if (this.lastPrimaryText !== nextPrimary) {
      this.lastPrimaryText = nextPrimary;
      this.primaryEl.textContent = nextPrimary;
    }

    const nextSecondary =
      cue.translatedText && cue.translatedText.trim()
        ? splitSubtitleLines(cue.translatedText, this.appearance.maxLines, 42).join('\n')
        : '';

    if (this.lastSecondaryText !== nextSecondary) {
      this.lastSecondaryText = nextSecondary;
      if (nextSecondary) {
        this.secondaryEl.textContent = nextSecondary;
        this.secondaryEl.style.display = 'block';
      } else {
        this.secondaryEl.textContent = '';
        this.secondaryEl.style.display = 'none';
      }
    }

    if (cue.isFinal) {
      this.box.classList.remove('cf-interim');
    } else {
      this.box.classList.add('cf-interim');
    }

    if (!wasVisible) {
      this.container.classList.add('cf-visible');
    }
    if (!wasVisible || !this.hasPositionedOnce) {
      this.hasPositionedOnce = true;
      this.schedulePositionUpdate();
    }
    this.lastRenderDurationMs =
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  }

  private clearNativeTextTrack(): void {
    const track = this.nativeTrack;
    if (!track) return;
    try {
      if (track.cues) {
        while (track.cues.length > 0) {
          track.removeCue(track.cues[0]!);
        }
      }
      track.mode = 'disabled';
    } catch {
      // Ignore if media element was detached
    }
  }

  /**
   * When an HTML <video> element enters native fullscreen directly (video.requestFullscreen()),
   * DOM siblings/children cannot paint over the replaced video surface. In that case, project the
   * active cue onto a CinemaFlow TextTrack so native fullscreen displays synchronized subtitles.
   */
  private syncNativeTextTrackCue(): void {
    const fsEl = getFullscreenElement();
    const isNativeVideoFs =
      typeof HTMLVideoElement !== 'undefined' && fsEl instanceof HTMLVideoElement;

    if (!isNativeVideoFs || this.suppressedByChildFrame) {
      this.clearNativeTextTrack();
      return;
    }

    const video = fsEl as HTMLVideoElement;
    if (this.nativeTrackVideo !== video || !this.nativeTrack) {
      this.clearNativeTextTrack();
      this.nativeTrackVideo = video;
      try {
        // Reuse existing CinemaFlow track if present rather than piling duplicate tracks
        let reusable: TextTrack | null = null;
        for (let i = 0; i < video.textTracks.length; i++) {
          const candidate = video.textTracks[i];
          if (candidate && candidate.label === NATIVE_TRACK_LABEL) {
            reusable = candidate;
            break;
          }
        }
        this.nativeTrack =
          reusable ?? video.addTextTrack('subtitles', NATIVE_TRACK_LABEL, 'und');
      } catch {
        this.nativeTrack = null;
      }
    }

    const track = this.nativeTrack;
    if (!track) return;

    this.clearNativeTextTrack();

    const cue = this.currentCue;
    if (!cue || !this.visible || !cue.text.trim()) {
      return;
    }

    const lines = splitSubtitleLines(cue.text, this.appearance.maxLines, 48);
    const secondary = cue.translatedText?.trim()
      ? splitSubtitleLines(cue.translatedText, this.appearance.maxLines, 48)
      : [];
    const combinedText = [...lines, ...secondary].join('\n');

    if (typeof VTTCue === 'undefined') return;
    try {
      track.mode = 'showing';
      const baseTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const vtt = new VTTCue(0, Math.max(baseTime + 86400, 86400), combinedText);
      vtt.align = 'center';
      vtt.line = this.appearance.position === 'top-center' ? 1 : -2;
      track.addCue(vtt);
    } catch {
      // Ignore unsupported cue environments
    }
  }

  private applyAppearanceStyles(): void {
    if (!this.container) return;

    const s = this.container.style;
    s.setProperty('--cf-font-family', this.appearance.fontFamily);
    s.setProperty('--cf-font-weight', String(this.appearance.fontWeight));
    s.setProperty(
      '--cf-text-color',
      hexToRgba(this.appearance.textColor, this.appearance.textOpacity ?? 1)
    );
    s.setProperty(
      '--cf-bg-color',
      hexToRgba(this.appearance.backgroundColor, this.appearance.backgroundOpacity)
    );
    s.setProperty('--cf-line-height', String(this.appearance.lineHeight ?? 1.38));

    const shadowIntensity = this.appearance.textShadow
      ? Math.max(0, Math.min(1, this.appearance.textShadowIntensity ?? 1))
      : 0;
    s.setProperty(
      '--cf-text-shadow',
      shadowIntensity > 0
        ? `0 1px ${Math.round(2 + shadowIntensity * 4)}px rgba(0, 0, 0, ${(0.92 * shadowIntensity).toFixed(2)}), 0 0 ${Math.round(shadowIntensity * 3)}px rgba(0, 0, 0, ${(0.85 * shadowIntensity).toFixed(2)})`
        : 'none'
    );
  }

  private schedulePositionUpdate(withFollowUp = false): void {
    if (withFollowUp && typeof requestAnimationFrame === 'function') {
      if (this.followUpRafId !== null) {
        cancelAnimationFrame(this.followUpRafId);
      }
      this.followUpRafId = requestAnimationFrame(() => {
        this.followUpRafId = null;
        this.schedulePositionUpdate(false);
      });
    }

    if (this.positionRafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.positionRafId = requestAnimationFrame(() => {
        this.positionRafId = null;
        this.updatePosition();
      });
    } else {
      this.updatePosition();
    }
  }

  private updatePosition(): void {
    if (!this.container || !this.box) return;

    const fsEl = getFullscreenElement();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let boundsLeft = 0;
    let boundsTop = 0;
    let boundsWidth = vw;
    let boundsHeight = vh;

    if (fsEl) {
      const fsRect = fsEl.getBoundingClientRect();
      boundsLeft = Math.max(0, fsRect.left);
      boundsTop = Math.max(0, fsRect.top);
      boundsWidth = Math.min(vw - boundsLeft, fsRect.width || vw);
      boundsHeight = Math.min(vh - boundsTop, fsRect.height || vh);
    }

    const rawVideoRect = this.targetVideo?.getBoundingClientRect() ?? null;
    const hasUsableVideoRect =
      rawVideoRect &&
      rawVideoRect.width >= 160 &&
      rawVideoRect.height >= 90 &&
      rawVideoRect.bottom > 0 &&
      rawVideoRect.top < vh;

    const objectFit =
      this.targetVideo && hasUsableVideoRect
        ? window.getComputedStyle(this.targetVideo).objectFit
        : 'contain';

    const box = computeVisibleVideoBox({
      videoRect: hasUsableVideoRect ? rawVideoRect : null,
      videoWidth: this.targetVideo?.videoWidth ?? 0,
      videoHeight: this.targetVideo?.videoHeight ?? 0,
      objectFit,
      boundsRect: {
        left: boundsLeft,
        top: boundsTop,
        width: boundsWidth,
        height: boundsHeight,
      },
    });

    // Scale font size proportionally for smaller embeds or larger fullscreen players
    const scaleFactor = Math.max(0.68, Math.min(1.45, box.width / 960));
    const computedFontSize = Math.round(this.appearance.fontSizePx * scaleFactor);
    this.container.style.setProperty('--cf-font-size', `${computedFontSize}px`);

    const maxBoxWidth = Math.round((box.width * this.appearance.maxWidthPercent) / 100);
    this.container.style.setProperty('--cf-max-width', `${Math.max(220, maxBoxWidth)}px`);

    this.container.style.left = `${Math.round(box.left)}px`;
    this.container.style.width = `${Math.round(box.width)}px`;

    // Keep clear of player control bar at the bottom
    const safeOffset = Math.min(Math.round(box.height * 0.35), this.appearance.verticalOffsetPx);

    if (this.appearance.position === 'top-center') {
      this.container.style.top = `${Math.round(box.top + safeOffset)}px`;
      this.container.style.bottom = 'auto';
      this.container.style.justifyContent = 'flex-start';
    } else {
      const bottomDistance = Math.max(12, vh - (box.top + box.height) + safeOffset);
      this.container.style.top = 'auto';
      this.container.style.bottom = `${Math.round(bottomDistance)}px`;
      this.container.style.justifyContent = 'flex-end';
    }
  }

  public destroy(): void {
    if (this.positionRafId !== null) {
      cancelAnimationFrame(this.positionRafId);
      this.positionRafId = null;
    }
    if (this.followUpRafId !== null) {
      cancelAnimationFrame(this.followUpRafId);
      this.followUpRafId = null;
    }
    this.clearNativeTextTrack();
    window.removeEventListener('resize', this.onViewportChange);
    window.removeEventListener('scroll', this.onViewportChange);
    window.visualViewport?.removeEventListener('resize', this.onViewportChange);
    window.visualViewport?.removeEventListener('scroll', this.onViewportChange);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', this.onFullscreenChange);
    document.removeEventListener('fullscreenerror', this.onFullscreenChange);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.fsResizeObserver) {
      this.fsResizeObserver.disconnect();
      this.fsResizeObserver = null;
    }
    this.observedFsEl = null;
    if (this.host) {
      this.host.remove();
      this.host = null;
      this.shadow = null;
      this.container = null;
      this.box = null;
      this.primaryEl = null;
      this.secondaryEl = null;
    }
  }
}
