/**
 * Runs at document_start in world: "MAIN" across all frames (including about:blank / opaque fallback).
 * Intercepts abusive window.open(), programmatic anchor.click(), dynamically injected _blank links,
 * and pop-under blur/focus calls BEFORE page scripts can cache native references.
 *
 * Preserves native click/playback events on <video> and player controls.
 */
(() => {
  const GUARD_FLAG = '__cinemaflowPopupGuardInstalled';
  const winRecord = window as unknown as Record<string, unknown>;
  if (winRecord[GUARD_FLAG]) return;
  try {
    Object.defineProperty(window, GUARD_FLAG, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  } catch {
    winRecord[GUARD_FLAG] = true;
  }

  const nativeOpen = window.open.bind(window);
  const nativeWindowBlur = window.blur ? window.blur.bind(window) : () => {};
  const nativeAnchorClick = HTMLAnchorElement.prototype.click;

  const BUNDLED_AD_DOMAINS = [
    'popads.net',
    'popcash.net',
    'propellerads.com',
    'exoclick.com',
    'juicyads.com',
    'trafficjunky.net',
    'hilltopads.net',
    'adsterra.com',
    'clickadu.com',
    'onclickalgo.com',
    'pushame.com',
    'syndication.realsrv.com',
  ];

  const SAFE_AUTH_PATTERNS = [
    /accounts\.google\.com/i,
    /login\./i,
    /auth\./i,
    /oauth/i,
    /sso\./i,
    /checkout\.stripe\.com/i,
    /paypal\.com/i,
    /appleid\.apple\.com/i,
    /github\.com\/login/i,
  ];

  interface MainPolicy {
    globalEnabled: boolean;
    popupProtectionEnabled: boolean;
    siteAllowlisted: boolean;
    strictEnabled: boolean;
    knownPopupDomains: string[];
    allowedDestinations: string[];
    topHostname: string;
  }

  let policy: MainPolicy = {
    globalEnabled: true,
    popupProtectionEnabled: true,
    siteAllowlisted: false,
    strictEnabled: false,
    knownPopupDomains: BUNDLED_AD_DOMAINS,
    allowedDestinations: [],
    topHostname: window.location.hostname.toLowerCase(),
  };

  let bridgePort: MessagePort | null = null;
  let lastExplicitUserClickTs = 0;
  let lastClickTargetWasVideoOrControl = false;
  const recentInsertedAnchors = new WeakMap<HTMLAnchorElement, number>();

  function emitToBridge(payload: Record<string, unknown>): void {
    if (bridgePort) {
      try {
        bridgePort.postMessage(payload);
        return;
      } catch {
        // fallback below if port closed
      }
    }
    window.dispatchEvent(new CustomEvent('__cf_popup_event', { detail: payload }));
  }

  // One-time handshake to receive isolated MessagePort from popup-guard-bridge.js
  function onBridgeHandshake(ev: MessageEvent): void {
    if (
      ev.source === window &&
      ev.data &&
      typeof ev.data === 'object' &&
      (ev.data as { cfBridgeInit?: boolean }).cfBridgeInit === true &&
      ev.ports &&
      ev.ports[0]
    ) {
      ev.stopImmediatePropagation();
      window.removeEventListener('message', onBridgeHandshake, true);
      bridgePort = ev.ports[0];
      bridgePort.onmessage = (portEv: MessageEvent) => {
        const msg = portEv.data as { type?: string; policy?: MainPolicy } | undefined;
        if (msg?.type === 'POLICY_UPDATE' && msg.policy) {
          policy = msg.policy;
        }
      };
      bridgePort.postMessage({ type: 'MAIN_READY' });
    }
  }
  window.addEventListener('message', onBridgeHandshake, true);

  function extractHost(rawUrl: string | URL | undefined): string | null {
    if (!rawUrl) return null;
    const str = String(rawUrl).trim();
    if (!str || str === 'about:blank' || str === 'about:srcdoc') return null;
    try {
      const resolved = new URL(str, window.location.href);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
      return resolved.hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  function hostMatches(host: string | null, list: readonly string[]): boolean {
    if (!host) return false;
    return list.some((entry) => {
      const clean = entry.toLowerCase().trim();
      return clean !== '' && (host === clean || host.endsWith(`.${clean}`));
    });
  }

  function isSameSite(a: string | null, b: string | null): boolean {
    if (!a || !b) return false;
    return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
  }

  function isSafeAuthUrl(rawUrl: string): boolean {
    return SAFE_AUTH_PATTERNS.some((re) => re.test(rawUrl));
  }

  function shouldBlockDestination(
    rawUrl: string | URL | undefined,
    mechanism: string
  ): { block: boolean; reason: string; resolvedUrl: string } {
    if (!policy.globalEnabled || !policy.popupProtectionEnabled || policy.siteAllowlisted) {
      return { block: false, reason: 'Protection disabled/allowlisted', resolvedUrl: String(rawUrl ?? '') };
    }

    const str = rawUrl === undefined || rawUrl === null ? '' : String(rawUrl).trim();
    const isBlank = str === '' || str === 'about:blank' || str === 'about:srcdoc';
    let resolvedUrl = str;
    if (!isBlank) {
      try {
        resolvedUrl = new URL(str, window.location.href).href;
      } catch {
        resolvedUrl = str;
      }
    }

    if (isSafeAuthUrl(resolvedUrl)) {
      return { block: false, reason: 'Auth/payment destination', resolvedUrl };
    }

    const targetHost = extractHost(resolvedUrl);
    if (hostMatches(targetHost, policy.allowedDestinations)) {
      return { block: false, reason: 'Allowed destination', resolvedUrl };
    }

    if (
      hostMatches(targetHost, policy.knownPopupDomains) ||
      hostMatches(targetHost, BUNDLED_AD_DOMAINS)
    ) {
      return { block: true, reason: `Known ad domain (${targetHost})`, resolvedUrl };
    }

    if (!policy.strictEnabled) {
      return { block: false, reason: 'Strict protection disabled', resolvedUrl };
    }

    // Strict mode policy
    if (isBlank) {
      return {
        block: true,
        reason: `Blank/deferred popup (${mechanism}) blocked under Strict Protection`,
        resolvedUrl: 'about:blank',
      };
    }

    if (!targetHost) {
      return {
        block: true,
        reason: `Non-HTTP popup (${mechanism}) blocked under Strict Protection`,
        resolvedUrl,
      };
    }

    const frameHost = window.location.hostname.toLowerCase();
    const topHost = policy.topHostname || frameHost;
    if (isSameSite(targetHost, frameHost) || isSameSite(targetHost, topHost)) {
      // Allow legitimate same-site navigation unless triggered from a click on <video>
      if (
        lastClickTargetWasVideoOrControl &&
        Date.now() - lastExplicitUserClickTs < 1500 &&
        mechanism !== 'user_anchor_click'
      ) {
        return {
          block: true,
          reason: `Video-click triggered popup (${mechanism}) blocked under Strict Protection`,
          resolvedUrl,
        };
      }
      return { block: false, reason: 'Same-site navigation', resolvedUrl };
    }

    return {
      block: true,
      reason: `Cross-origin popup to ${targetHost} (${mechanism}) blocked under Strict Protection`,
      resolvedUrl,
    };
  }

  function createDummyWindow(mechanism: string): Window {
    const dummyLocation = {
      _href: 'about:blank',
      get href() {
        return this._href;
      },
      set href(nextUrl: string) {
        this._href = String(nextUrl);
        emitToBridge({
          type: 'POPUP_PREVENTED',
          mechanism: `${mechanism}:location_assign`,
          url: String(nextUrl),
          reason: 'Captured deferred location redirect on blocked popup handle',
        });
      },
      assign(nextUrl: string) {
        this.href = nextUrl;
      },
      replace(nextUrl: string) {
        this.href = nextUrl;
      },
    };

    const dummy: Record<string, unknown> = {
      closed: false,
      opener: null,
      location: dummyLocation,
      focus: () => {},
      blur: () => {},
      close: () => {
        dummy.closed = true;
      },
      postMessage: () => {},
      document: {
        write: () => {},
        writeln: () => {},
        open: () => {},
        close: () => {},
      },
    };

    return new Proxy(dummy, {
      set(target, prop, value) {
        if (prop === 'location') {
          dummyLocation.href = String(value);
          return true;
        }
        target[String(prop)] = value;
        return true;
      },
      get(target, prop) {
        if (prop in target) return target[String(prop)];
        return () => {};
      },
    }) as unknown as Window;
  }

  // 1. Intercept window.open() and lock property against overwrite/cache restoration
  const guardedOpen: typeof window.open = function (
    url?: string | URL,
    target?: string,
    features?: string
  ): Window | null {
    const targetStr = (target ?? '').trim().toLowerCase();
    // Same-frame _self navigation is not a new tab unless known ad domain
    const isSameFrameTarget = targetStr === '_self';

    const check = shouldBlockDestination(url, isSameFrameTarget ? 'window.open(_self)' : 'window.open');
    if (check.block && (!isSameFrameTarget || check.reason.includes('Known ad domain'))) {
      emitToBridge({
        type: 'POPUP_PREVENTED',
        mechanism: 'window.open',
        url: check.resolvedUrl,
        reason: check.reason,
      });
      return createDummyWindow('window.open');
    }

    return nativeOpen(url, target, features);
  };

  try {
    Object.defineProperty(window, 'open', {
      value: guardedOpen,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  } catch {
    window.open = guardedOpen;
  }

  // 2. Prevent pop-under window.blur() attempts in Strict Mode
  try {
    Object.defineProperty(window, 'blur', {
      value: function () {
        if (policy.globalEnabled && policy.popupProtectionEnabled && policy.strictEnabled && !policy.siteAllowlisted) {
          return;
        }
        nativeWindowBlur();
      },
      configurable: true,
    });
  } catch {
    // ignore
  }

  // 3. Track dynamically created <a> elements so synthetic popups are recognized
  if (typeof MutationObserver !== 'undefined') {
    const anchorObserver = new MutationObserver((mutations) => {
      const now = Date.now();
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node instanceof HTMLAnchorElement) {
            recentInsertedAnchors.set(node, now);
          } else if (node instanceof HTMLElement) {
            const anchors = node.getElementsByTagName('a');
            for (let i = 0; i < anchors.length; i++) {
              const a = anchors[i];
              if (a) recentInsertedAnchors.set(a, now);
            }
          }
        }
      }
    });
    const root = document.documentElement ?? document;
    anchorObserver.observe(root, { childList: true, subtree: true });
  }

  // 4. Intercept programmatic HTMLAnchorElement.prototype.click()
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
    const isBlankTarget = (this.target || '').toLowerCase() === '_blank';
    const check = shouldBlockDestination(
      this.href || this.getAttribute('href') || '',
      isBlankTarget ? 'programmatic_anchor_blank' : 'programmatic_anchor_click'
    );
    if (check.block && (isBlankTarget || check.reason.includes('Known ad domain'))) {
      emitToBridge({
        type: 'POPUP_PREVENTED',
        mechanism: 'programmatic_anchor.click',
        url: check.resolvedUrl,
        reason: check.reason,
      });
      return;
    }
    nativeAnchorClick.call(this);
  };

  // 5. Capturing-phase click tracking (NEVER cancels <video> or player control clicks!)
  function isVideoOrPlayerControlTarget(el: EventTarget | null): boolean {
    if (!(el instanceof Element)) return false;
    if (
      el.tagName === 'VIDEO' ||
      Boolean(
        el.closest(
          'video, :fullscreen, .html5-video-player, .vjs-control-bar, .vjs-fullscreen-control, .plyr__controls, .jw-controls, [class*="fullscreen" i], [aria-label*="fullscreen" i], [title*="fullscreen" i]'
        )
      )
    ) {
      return true;
    }
    return false;
  }

  function isOverlayAnchorCoveringVideo(anchor: HTMLAnchorElement): boolean {
    const videos = document.getElementsByTagName('video');
    if (videos.length === 0) return false;
    const aRect = anchor.getBoundingClientRect();
    if (aRect.width < 120 || aRect.height < 80) return false;

    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      if (!v) continue;
      const vRect = v.getBoundingClientRect();
      const overlapX = Math.max(0, Math.min(aRect.right, vRect.right) - Math.max(aRect.left, vRect.left));
      const overlapY = Math.max(0, Math.min(aRect.bottom, vRect.bottom) - Math.max(aRect.top, vRect.top));
      const overlapArea = overlapX * overlapY;
      const videoArea = Math.max(1, vRect.width * vRect.height);
      if (overlapArea / videoArea > 0.4 && (anchor.textContent?.trim() ?? '') === '') {
        return true;
      }
    }
    return false;
  }

  function handlePointerOrClickCapture(ev: Event): void {
    lastExplicitUserClickTs = Date.now();
    lastClickTargetWasVideoOrControl = isVideoOrPlayerControlTarget(ev.target);

    if (!policy.globalEnabled || !policy.popupProtectionEnabled || policy.siteAllowlisted) {
      return;
    }

    const target = ev.target instanceof Element ? ev.target : null;
    const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
    if (!anchor) {
      // Do NOT preventDefault on <video> or player clicks — playback/pause/seek/fullscreen must stay intact!
      return;
    }

    const href = anchor.href || anchor.getAttribute('href') || '';
    const rawHrefAttr = (anchor.getAttribute('href') || '').trim();
    const isBlank = (anchor.target || '').toLowerCase() === '_blank';
    const insertedAt = recentInsertedAnchors.get(anchor);
    const isRecentlyInjected = insertedAt !== undefined && Date.now() - insertedAt < 1000;
    const isVideoOverlay = isOverlayAnchorCoveringVideo(anchor);
    const isPseudoControlLink =
      !isBlank &&
      !isVideoOverlay &&
      (rawHrefAttr === '' ||
        rawHrefAttr.startsWith('#') ||
        rawHrefAttr.toLowerCase().startsWith('javascript:') ||
        anchor.getAttribute('role') === 'button');
    const computed = window.getComputedStyle(anchor);
    const isVisibleLegitLink =
      ev.isTrusted &&
      !isRecentlyInjected &&
      !isVideoOverlay &&
      computed.opacity !== '0' &&
      computed.visibility !== 'hidden' &&
      ((anchor.textContent?.trim().length ?? 0) > 0 || Boolean(anchor.querySelector('img, svg')));

    const check = shouldBlockDestination(
      href,
      isVideoOverlay
        ? 'video_overlay_anchor'
        : isRecentlyInjected
          ? 'dynamic_anchor_blank'
          : 'user_anchor_click'
    );

    const isKnownAd = check.reason.includes('Known ad domain');
    // Allow non-_blank player/control UI pseudo-links (e.g. <a href="#"> fullscreen buttons)
    if (isPseudoControlLink && !isKnownAd) {
      return;
    }
    // Allow genuine visible user-clicked links (unless pointing to a known ad domain)
    if (isVisibleLegitLink && !isKnownAd) {
      if (isBlank) {
        emitToBridge({
          type: 'EXPLICIT_USER_LINK',
          url: check.resolvedUrl,
        });
      }
      return;
    }

    if (check.block && (isBlank || isVideoOverlay || isRecentlyInjected || isKnownAd)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      emitToBridge({
        type: 'POPUP_PREVENTED',
        mechanism: isVideoOverlay ? 'overlay_anchor' : 'anchor_click',
        url: check.resolvedUrl,
        reason: check.reason,
      });
      return;
    }
  }

  window.addEventListener(
    'pointerdown',
    (ev: PointerEvent) => {
      if (!ev.isTrusted || !policy.globalEnabled || !policy.popupProtectionEnabled || policy.siteAllowlisted) {
        return;
      }
      const target = ev.target instanceof Element ? ev.target : null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const isBlank = (anchor.target || '').toLowerCase() === '_blank';
      if (!isBlank) return;
      const insertedAt = recentInsertedAnchors.get(anchor);
      const isRecentlyInjected = insertedAt !== undefined && Date.now() - insertedAt < 1000;
      if (isRecentlyInjected || isOverlayAnchorCoveringVideo(anchor)) return;
      const computed = window.getComputedStyle(anchor);
      if (computed.opacity === '0' || computed.visibility === 'hidden') return;
      if ((anchor.textContent?.trim().length ?? 0) === 0 && !anchor.querySelector('img, svg')) return;

      const href = anchor.href || anchor.getAttribute('href') || '';
      const check = shouldBlockDestination(href, 'user_anchor_click');
      if (!check.reason.includes('Known ad domain')) {
        emitToBridge({
          type: 'EXPLICIT_USER_LINK',
          url: check.resolvedUrl,
        });
      }
    },
    true
  );

  window.addEventListener('click', handlePointerOrClickCapture, true);
  window.addEventListener('auxclick', handlePointerOrClickCapture, true);

  // 6. Guard <form target="_blank"> popup abuse
  const nativeFormSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement): void {
    if ((this.target || '').toLowerCase() === '_blank') {
      const check = shouldBlockDestination(this.action || '', 'form.submit');
      if (check.block) {
        emitToBridge({
          type: 'POPUP_PREVENTED',
          mechanism: 'form.submit',
          url: check.resolvedUrl,
          reason: check.reason,
        });
        return;
      }
    }
    nativeFormSubmit.call(this);
  };

  window.addEventListener(
    'submit',
    (ev: SubmitEvent) => {
      const form = ev.target instanceof HTMLFormElement ? ev.target : null;
      if (!form || (form.target || '').toLowerCase() !== '_blank') return;
      const check = shouldBlockDestination(form.action || '', 'form_submit_event');
      if (check.block) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        emitToBridge({
          type: 'POPUP_PREVENTED',
          mechanism: 'form_submit_event',
          url: check.resolvedUrl,
          reason: check.reason,
        });
      }
    },
    true
  );
})();

