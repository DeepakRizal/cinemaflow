import { BUNDLED_EASYLIST_ADS_TEXT, convertAbpFilterListToDnr, type CosmeticSelectorRule } from '@cinemaflow/shared';

const STYLE_ELEMENT_ID = 'cinemaflow-cosmetic-style';
const HIDDEN_ATTR = 'data-cinemaflow-hidden';
const NEUTRALIZED_OVERLAY_ATTR = 'data-cinemaflow-overlay-neutralized';

const PROTECTED_ANCESTOR_OR_SELF_SELECTOR = [
  'video',
  'audio',
  'nav',
  'header',
  'dialog',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '#cinemaflow-subtitle-host',
  'cinemaflow-subtitles',
  '.html5-video-player',
  '.vjs-tech',
  '.vjs-control-bar',
  '.vjs-fullscreen-control',
  '.plyr__controls',
  '.jw-controls',
  '.jwplayer',
  '.plyr',
  ':fullscreen',
].join(',');

export class SafeCosmeticFilter {
  private readonly rules: CosmeticSelectorRule[];
  private observer: MutationObserver | null = null;
  private styleEl: HTMLStyleElement | null = null;
  private enabled = false;
  private overlayNeutralizationEnabled = false;
  private fullscreenListenerAttached = false;
  private readonly hostname: string;

  private readonly onFullscreenChange = () => {
    const fsEl = document.fullscreenElement;
    if (fsEl instanceof HTMLElement) {
      // Restore pointer events on any legitimate non-link container inside the fullscreen element
      fsEl.querySelectorAll(`[${NEUTRALIZED_OVERLAY_ATTR}="1"]`).forEach((el) => {
        if (el instanceof HTMLElement && el.tagName !== 'A') {
          el.style.removeProperty('pointer-events');
          el.removeAttribute(NEUTRALIZED_OVERLAY_ATTR);
        }
      });
    }
    if (this.overlayNeutralizationEnabled) {
      this.scanForClickOverlays(document.body ?? document.documentElement);
    }
  };

  constructor(hostname: string) {
    this.hostname = hostname.toLowerCase();
    const converted = convertAbpFilterListToDnr(BUNDLED_EASYLIST_ADS_TEXT);
    this.rules = converted.cosmeticRules;
  }

  public updateState(enabled: boolean, overlayNeutralization = enabled): void {
    if (this.enabled === enabled && this.overlayNeutralizationEnabled === overlayNeutralization) {
      return;
    }
    this.enabled = enabled;
    this.overlayNeutralizationEnabled = overlayNeutralization;

    if (enabled || overlayNeutralization) {
      this.enable();
    } else {
      this.disable();
    }
  }

  private getActiveSelectors(): string[] {
    const selectors: string[] = [];
    for (const rule of this.rules) {
      if (rule.excludedDomains.some((d) => this.hostname === d || this.hostname.endsWith(`.${d}`))) {
        continue;
      }
      if (
        rule.domains.length > 0 &&
        !rule.domains.some((d) => this.hostname === d || this.hostname.endsWith(`.${d}`))
      ) {
        continue;
      }
      selectors.push(rule.selector);
    }
    return selectors;
  }

  private enable(): void {
    const selectors = this.enabled ? this.getActiveSelectors() : [];

    if (this.enabled && selectors.length > 0 && !this.styleEl) {
      this.styleEl = document.createElement('style');
      this.styleEl.id = STYLE_ELEMENT_ID;
      const safeCss = selectors
        .map(
          (sel) =>
            `${sel}:not(${PROTECTED_ANCESTOR_OR_SELF_SELECTOR}):not(:has(video)) { display: none !important; }`
        )
        .join('\n');
      this.styleEl.textContent = safeCss;
      (document.head ?? document.documentElement)?.appendChild(this.styleEl);
    }

    const root = document.body ?? document.documentElement;
    if (this.enabled && selectors.length > 0) {
      this.hideMatchingNodesInRoot(root, selectors);
    }
    if (this.overlayNeutralizationEnabled) {
      this.scanForClickOverlays(root);
    }

    if (!this.fullscreenListenerAttached) {
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
      document.addEventListener('webkitfullscreenchange', this.onFullscreenChange);
      this.fullscreenListenerAttached = true;
    }

    if (!this.observer && document.documentElement) {
      this.observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node instanceof HTMLElement) {
              if (this.enabled && selectors.length > 0) {
                this.hideMatchingNodesInRoot(node, selectors);
              }
              if (this.overlayNeutralizationEnabled) {
                this.scanForClickOverlays(node);
              }
            }
          }
        }
      });
      this.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  }

  private disable(): void {
    if (this.fullscreenListenerAttached) {
      document.removeEventListener('fullscreenchange', this.onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', this.onFullscreenChange);
      this.fullscreenListenerAttached = false;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.styleEl) {
      this.styleEl.remove();
      this.styleEl = null;
    }
    document.querySelectorAll(`[${HIDDEN_ATTR}="1"]`).forEach((el) => {
      if (el instanceof HTMLElement) {
        el.style.removeProperty('display');
        el.removeAttribute(HIDDEN_ATTR);
      }
    });
    document.querySelectorAll(`[${NEUTRALIZED_OVERLAY_ATTR}="1"]`).forEach((el) => {
      if (el instanceof HTMLElement) {
        el.style.removeProperty('pointer-events');
        el.removeAttribute(NEUTRALIZED_OVERLAY_ATTR);
      }
    });
  }

  private hideMatchingNodesInRoot(root: Element | null, selectors: string[]): void {
    if (!root) return;
    const combined = selectors.join(',');
    try {
      if (root instanceof HTMLElement && root.matches(combined)) {
        this.hideElementIfSafe(root);
      }
      const matches = root.querySelectorAll(combined);
      matches.forEach((el) => {
        if (el instanceof HTMLElement) {
          this.hideElementIfSafe(el);
        }
      });
    } catch {
      // Ignore invalid selector edge cases cleanly
    }
  }

  private hideElementIfSafe(el: HTMLElement): void {
    if (el.matches(PROTECTED_ANCESTOR_OR_SELF_SELECTOR)) return;
    if (el === document.fullscreenElement || el.contains(document.fullscreenElement)) return;
    if (el.querySelector('video, audio, [role="dialog"], .html5-video-player, :fullscreen')) return;
    if (el.closest('[role="dialog"], nav, .html5-video-player')) return;
    if (
      el.matches('[class*="fullscreen" i], [aria-label*="fullscreen" i], [title*="fullscreen" i]')
    ) {
      return;
    }
    el.setAttribute(HIDDEN_ATTR, '1');
    el.style.setProperty('display', 'none', 'important');
  }

  /**
   * Conservatively neutralizes invisible/empty overlays positioned directly over a <video> player
   * so user clicks reach the real video/controls instead of triggering hidden ad links.
   */
  private scanForClickOverlays(root: Element | null): void {
    if (!root) return;
    const videos = document.getElementsByTagName('video');
    if (videos.length === 0) return;

    const candidates: HTMLElement[] = [];
    if (root instanceof HTMLElement) candidates.push(root);
    root.querySelectorAll('a, div, span, section').forEach((node) => {
      if (node instanceof HTMLElement) candidates.push(node);
    });

    for (const el of candidates) {
      this.neutralizeIfTransparentVideoOverlay(el, videos);
    }
  }

  private neutralizeIfTransparentVideoOverlay(
    el: HTMLElement,
    videos: HTMLCollectionOf<HTMLVideoElement>
  ): void {
    if (el.hasAttribute(NEUTRALIZED_OVERLAY_ATTR)) return;
    if (el.matches(PROTECTED_ANCESTOR_OR_SELF_SELECTOR)) return;
    if (
      el.closest(
        '#cinemaflow-subtitle-host, cinemaflow-subtitles, [role="dialog"], [aria-modal="true"], nav'
      )
    ) {
      return;
    }

    // Never neutralize any container holding video, audio, or player control elements
    if (
      el.querySelector(
        'video, audio, button, [role="button"], input, .vjs-control-bar, .plyr__controls, .jw-controls'
      )
    ) {
      return;
    }

    const isAnchor = el.tagName === 'A';
    const hasInlinePopupAttr =
      el.hasAttribute('onclick') ||
      el.hasAttribute('onmousedown') ||
      el.hasAttribute('data-href') ||
      el.hasAttribute('data-url');

    // Never disable pointer events on interactive player gesture/hover layers (click-to-play,
    // double-click-to-fullscreen, or fullscreen control wake layers) unless they are link/ad traps
    if (!isAnchor && !hasInlinePopupAttr) {
      return;
    }

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.pointerEvents === 'none') return;
    if (style.position !== 'absolute' && style.position !== 'fixed') return;

    const isBlankAnchor = isAnchor && (el as HTMLAnchorElement).target === '_blank';
    const isInvisibleBg =
      style.opacity === '0' ||
      style.backgroundColor === 'rgba(0, 0, 0, 0)' ||
      style.backgroundColor === 'transparent';

    if (!isInvisibleBg && !isBlankAnchor) return;

    // Must have no visible text or media graphics (only empty click-traps)
    const hasVisibleText = (el.innerText ?? '').trim().length > 0;
    const hasVisibleGraphics = Boolean(el.querySelector('img, svg, canvas'));
    if (hasVisibleText || hasVisibleGraphics) return;

    const elRect = el.getBoundingClientRect();
    if (elRect.width < 120 || elRect.height < 80) return;

    for (let i = 0; i < videos.length; i++) {
      const video = videos[i];
      if (!video) continue;
      const vRect = video.getBoundingClientRect();
      if (vRect.width < 100 || vRect.height < 60) continue;

      const overlapX = Math.max(
        0,
        Math.min(elRect.right, vRect.right) - Math.max(elRect.left, vRect.left)
      );
      const overlapY = Math.max(
        0,
        Math.min(elRect.bottom, vRect.bottom) - Math.max(elRect.top, vRect.top)
      );
      const overlapRatio = (overlapX * overlapY) / (vRect.width * vRect.height);

      if (overlapRatio >= 0.5) {
        el.setAttribute(NEUTRALIZED_OVERLAY_ATTR, '1');
        el.style.setProperty('pointer-events', 'none', 'important');
        break;
      }
    }
  }

  public destroy(): void {
    this.disable();
  }
}
