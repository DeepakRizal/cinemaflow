import {
  BUNDLED_POPUP_DOMAINS,
  classifyPopupDestination,
  domainMatchesList,
  extractHttpHostname,
  isBlankOrEmptyUrl,
  isInternalBrowserUrl,
  type PopupDiagnosticEvent,
} from '@cinemaflow/shared';
import { loadSettings } from '../shared/storage.js';

interface PopupCandidate {
  tabId: number;
  sourceTabId: number;
  sourceFrameId: number | null;
  sourceWindowId: number;
  targetWindowId: number;
  sourceDomain: string | null;
  strictMode: boolean;
  createdAtMs: number;
  currentUrl: string;
  wasInitiallyBlank: boolean;
  stoleFocus: boolean;
  decision: 'pending' | 'allowed' | 'blocked';
  closed: boolean;
  blankTimeoutId?: ReturnType<typeof setTimeout>;
}

interface ExplicitUserLink {
  url: string;
  expiresAtMs: number;
}

const SESSION_STATE_KEY = 'cinemaflow_popup_guard_state';
const MAX_DIAGNOSTICS = 100;

const candidates = new Map<number, PopupCandidate>();
const legitimateActiveTabByWindow = new Map<number, number>();
const explicitUserLinks: ExplicitUserLink[] = [];
const recentDiagnostics: PopupDiagnosticEvent[] = [];
let dynamicPopupDomainsRef: Set<string> = new Set(BUNDLED_POPUP_DOMAINS);
let onPopupBlockedHook: ((domain: string) => void) | null = null;
let hydrated = false;

export function configurePopupGuard(options: {
  knownPopupDomains: Set<string>;
  onPopupBlocked: (domain: string) => void;
}): void {
  dynamicPopupDomainsRef = options.knownPopupDomains;
  onPopupBlockedHook = options.onPopupBlocked;
}

async function ensureHydrated(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const res = await chrome.storage.session.get(SESSION_STATE_KEY);
    const saved = res[SESSION_STATE_KEY] as
      | {
          activeTabs?: Array<[number, number]>;
          pending?: Array<[number, Omit<PopupCandidate, 'blankTimeoutId'>]>;
        }
      | undefined;
    if (saved?.activeTabs) {
      for (const [winId, tabId] of saved.activeTabs) {
        if (!legitimateActiveTabByWindow.has(winId)) {
          legitimateActiveTabByWindow.set(winId, tabId);
        }
      }
    }
    if (saved?.pending) {
      const cutoff = Date.now() - 10000;
      for (const [tabId, cand] of saved.pending) {
        if (cand.createdAtMs >= cutoff && !candidates.has(tabId)) {
          candidates.set(tabId, cand);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistSessionSnapshot(): void {
  const pendingEntries = Array.from(candidates.entries())
    .filter(([, c]) => c.decision === 'pending' && !c.closed)
    .map(([id, c]) => {
      const { blankTimeoutId: _t, ...rest } = c;
      return [id, rest] as const;
    });
  chrome.storage.session
    .set({
      [SESSION_STATE_KEY]: {
        activeTabs: Array.from(legitimateActiveTabByWindow.entries()),
        pending: pendingEntries,
      },
    })
    .catch(() => {});
}

export function registerExplicitUserLink(url: string): void {
  const now = Date.now();
  pruneExpiredUserLinks(now);
  explicitUserLinks.push({ url, expiresAtMs: now + 3000 });
}

function pruneExpiredUserLinks(now = Date.now()): void {
  for (let i = explicitUserLinks.length - 1; i >= 0; i--) {
    if ((explicitUserLinks[i]?.expiresAtMs ?? 0) < now) {
      explicitUserLinks.splice(i, 1);
    }
  }
}

function consumeExplicitUserLinkMatch(url: string | undefined): boolean {
  if (!url) return false;
  pruneExpiredUserLinks();
  const idx = explicitUserLinks.findIndex((item) => {
    if (item.url === url) return true;
    try {
      const a = new URL(item.url);
      const b = new URL(url);
      return a.origin === b.origin && a.pathname === b.pathname;
    } catch {
      return false;
    }
  });
  if (idx >= 0) {
    explicitUserLinks.splice(idx, 1);
    return true;
  }
  return false;
}

async function recordDiagnostic(
  enabled: boolean,
  event: PopupDiagnosticEvent
): Promise<void> {
  if (!enabled) return;
  recentDiagnostics.push(event);
  if (recentDiagnostics.length > MAX_DIAGNOSTICS) {
    recentDiagnostics.shift();
  }
}

export function getPopupDiagnostics(): PopupDiagnosticEvent[] {
  return [...recentDiagnostics];
}

export function recordMainWorldPopupBlocked(params: {
  sourceTabId: number | null;
  sourceFrameId: number | null;
  sourceDomain: string | null;
  url: string;
  mechanism: string;
  reason: string;
  diagnosticsEnabled: boolean;
}): void {
  if (params.sourceDomain && onPopupBlockedHook) {
    onPopupBlockedHook(params.sourceDomain);
  }
  void recordDiagnostic(params.diagnosticsEnabled, {
    timestamp: Date.now(),
    layer: 'main_world',
    mechanism: params.mechanism,
    sourceTabId: params.sourceTabId,
    sourceFrameId: params.sourceFrameId,
    targetTabId: null,
    sourceDomain: params.sourceDomain,
    destinationUrl: params.url,
    classification: 'blocked',
    reason: params.reason,
    actionLatencyMs: 0,
    focusRestored: false,
    sourceTabRemainedActive: true,
  });
}

async function restoreFocusToSource(candidate: PopupCandidate): Promise<boolean> {
  try {
    const sourceTab = await chrome.tabs.get(candidate.sourceTabId);
    if (!sourceTab?.id) return false;

    const currentActiveInSourceWin = await chrome.tabs.query({
      active: true,
      windowId: sourceTab.windowId,
    });
    const activeTabId = currentActiveInSourceWin[0]?.id;

    // Never steal focus if the user manually switched to another unrelated legitimate tab
    const userSwitchedElsewhere =
      activeTabId !== undefined &&
      activeTabId !== sourceTab.id &&
      activeTabId !== candidate.tabId &&
      !candidates.has(activeTabId);

    if (userSwitchedElsewhere && !candidate.stoleFocus) {
      return false;
    }

    let restored = false;
    if (activeTabId === candidate.tabId || candidate.stoleFocus || !sourceTab.active) {
      await chrome.tabs.update(sourceTab.id, { active: true });
      restored = true;
    }

    if (candidate.targetWindowId !== sourceTab.windowId || candidate.stoleFocus) {
      try {
        const lastFocused = await chrome.windows.getLastFocused();
        if (lastFocused.id === candidate.targetWindowId || !lastFocused.focused) {
          await chrome.windows.update(sourceTab.windowId, { focused: true });
          restored = true;
        }
      } catch {
        // ignore window focus error
      }
    }

    return restored;
  } catch {
    return false;
  }
}

async function closeBlockedPopup(
  candidate: PopupCandidate,
  reason: string,
  mechanism: string
): Promise<void> {
  if (candidate.closed) return;
  candidate.closed = true;
  candidate.decision = 'blocked';
  if (candidate.blankTimeoutId) {
    clearTimeout(candidate.blankTimeoutId);
    candidate.blankTimeoutId = undefined;
  }

  const settings = await loadSettings();

  // Check if popup currently holds active tab or separate window focus before closing
  try {
    const targetTab = await chrome.tabs.get(candidate.tabId);
    if (targetTab.active) {
      candidate.stoleFocus = true;
    }
    candidate.targetWindowId = targetTab.windowId;
  } catch {
    // Tab may already be closing
  }

  try {
    await chrome.tabs.remove(candidate.tabId);
  } catch {
    // Already closed
  }

  const focusRestored = await restoreFocusToSource(candidate);
  const actionLatencyMs = Math.max(0, Date.now() - candidate.createdAtMs);

  let sourceTabRemainedActive = false;
  try {
    const src = await chrome.tabs.get(candidate.sourceTabId);
    sourceTabRemainedActive = Boolean(src.active);
  } catch {
    // ignore
  }

  const statDomain = candidate.sourceDomain ?? extractHttpHostname(candidate.currentUrl) ?? 'unknown';
  onPopupBlockedHook?.(statDomain);

  await recordDiagnostic(settings.adblock.popupDiagnosticsEnabled, {
    timestamp: Date.now(),
    layer: 'service_worker',
    mechanism,
    sourceTabId: candidate.sourceTabId,
    sourceFrameId: candidate.sourceFrameId,
    targetTabId: candidate.tabId,
    sourceDomain: candidate.sourceDomain,
    destinationUrl: candidate.currentUrl || 'about:blank',
    classification: 'blocked',
    reason,
    actionLatencyMs,
    focusRestored,
    sourceTabRemainedActive,
  });

  candidates.set(candidate.tabId, candidate);
  persistSessionSnapshot();
}

async function evaluateCandidate(
  candidate: PopupCandidate,
  targetUrl: string,
  mechanism: string
): Promise<void> {
  if (candidate.closed || candidate.decision !== 'pending') return;

  candidate.currentUrl = targetUrl;
  const settings = await loadSettings();
  if (!settings.adblock.globalEnabled || !settings.adblock.popupProtectionEnabled) {
    candidate.decision = 'allowed';
    return;
  }

  if (domainMatchesList(candidate.sourceDomain, settings.adblock.allowlistedDomains)) {
    candidate.decision = 'allowed';
    return;
  }

  // Refresh strictMode in case settings changed
  candidate.strictMode = domainMatchesList(
    candidate.sourceDomain,
    settings.adblock.strictPopupDomains
  );

  const result = classifyPopupDestination({
    targetUrl,
    sourceDomain: candidate.sourceDomain,
    strictMode: candidate.strictMode,
    knownPopupDomains: dynamicPopupDomainsRef,
    allowedDestinations: settings.adblock.popupAllowedDestinations,
    hasExplicitUserLinkMatch: consumeExplicitUserLinkMatch(targetUrl),
  });

  if (result.decision === 'block') {
    const isKnownAdDomain = result.reason.includes('Known advertising');
    if (!isKnownAdDomain) {
      // Allow a 30ms micro-yield so REGISTER_EXPLICIT_USER_LINK from the same click tick arrives first
      await new Promise((r) => setTimeout(r, 30));
      if (consumeExplicitUserLinkMatch(targetUrl)) {
        candidate.decision = 'allowed';
        persistSessionSnapshot();
        return;
      }
    }
    await closeBlockedPopup(candidate, result.reason, mechanism);
    return;
  }

  if (result.decision === 'allow') {
    if (candidate.blankTimeoutId) {
      clearTimeout(candidate.blankTimeoutId);
      candidate.blankTimeoutId = undefined;
    }
    candidate.decision = 'allowed';
    persistSessionSnapshot();
    return;
  }

  // Deferred (about:blank or empty pending URL):
  // Under Strict Mode, schedule a fast 550ms pop-under cleanup if no legitimate URL arrives
  if (candidate.strictMode && !candidate.blankTimeoutId) {
    candidate.blankTimeoutId = setTimeout(() => {
      const current = candidates.get(candidate.tabId);
      if (current && !current.closed && current.decision === 'pending') {
        void closeBlockedPopup(
          current,
          'Blank/pop-under tab timed out without permitted navigation under Strict Protection',
          'strict_blank_timeout'
        );
      }
    }, 550);
  }
}

async function createOrUpdateCandidate(params: {
  tabId: number;
  sourceTabId: number;
  sourceFrameId: number | null;
  targetWindowId: number;
  url: string;
  active: boolean;
  mechanism: string;
}): Promise<void> {
  await ensureHydrated();

  // Never track internal browser pages
  if (isInternalBrowserUrl(params.url)) {
    return;
  }

  let existing = candidates.get(params.tabId);
  if (!existing) {
    let sourceDomain: string | null = null;
    let sourceWindowId = params.targetWindowId;
    try {
      const sourceTab = await chrome.tabs.get(params.sourceTabId);
      sourceDomain = extractHttpHostname(sourceTab.url);
      sourceWindowId = sourceTab.windowId;
    } catch {
      return;
    }

    if (!sourceDomain) {
      // Do not intercept tabs spawned from chrome:// or extension pages
      return;
    }

    const settings = await loadSettings();
    const strictMode = domainMatchesList(sourceDomain, settings.adblock.strictPopupDomains);

    existing = {
      tabId: params.tabId,
      sourceTabId: params.sourceTabId,
      sourceFrameId: params.sourceFrameId,
      sourceWindowId,
      targetWindowId: params.targetWindowId,
      sourceDomain,
      strictMode,
      createdAtMs: Date.now(),
      currentUrl: params.url,
      wasInitiallyBlank: isBlankOrEmptyUrl(params.url),
      stoleFocus: params.active,
      decision: 'pending',
      closed: false,
    };
    candidates.set(params.tabId, existing);
    persistSessionSnapshot();
  } else {
    if (params.sourceFrameId !== null && existing.sourceFrameId === null) {
      existing.sourceFrameId = params.sourceFrameId;
    }
    if (params.active) {
      existing.stoleFocus = true;
    }
  }

  await evaluateCandidate(existing, params.url, params.mechanism);
}

async function resolveCreatedTabOpener(tab: chrome.tabs.Tab): Promise<void> {
  if (!tab.id) return;
  const initialUrl = tab.pendingUrl || tab.url || '';
  // Only track tabs.onCreated directly when it already carries a non-blank URL;
  // manual Ctrl+T / newPage() tabs open as about:blank/newtab WITHOUT webNavigation.onCreatedNavigationTarget,
  // whereas webpage window.open('about:blank') ALWAYS fires webNavigation.onCreatedNavigationTarget.
  if (isBlankOrEmptyUrl(initialUrl) || isInternalBrowserUrl(initialUrl)) {
    return;
  }

  let openerTabId = tab.openerTabId;
  let resolvedTab = tab;
  if (!openerTabId) {
    try {
      resolvedTab = await chrome.tabs.get(tab.id);
      openerTabId = resolvedTab.openerTabId;
    } catch {
      return;
    }
  }

  if (!openerTabId) {
    // Genuinely manual tab (Ctrl+T, +, bookmark) — never interfere
    return;
  }

  // If webNavigation.onCreatedNavigationTarget already registered this tabId, skip duplicate
  if (candidates.has(tab.id)) {
    return;
  }

  await createOrUpdateCandidate({
    tabId: tab.id,
    sourceTabId: openerTabId,
    sourceFrameId: null,
    targetWindowId: resolvedTab.windowId,
    url: resolvedTab.pendingUrl || resolvedTab.url || initialUrl,
    active: Boolean(resolvedTab.active),
    mechanism: 'tabs.onCreated',
  });
}

/**
 * Registers all browser-level popup tracking and focus-restoration listeners
 * synchronously at the top level of the MV3 service worker.
 */
export function registerPopupGuardListeners(): void {
  chrome.tabs.onCreated.addListener((tab) => {
    if (!tab.id) return;
    void resolveCreatedTabOpener(tab);
  });

  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    void createOrUpdateCandidate({
      tabId: details.tabId,
      sourceTabId: details.sourceTabId,
      sourceFrameId: details.sourceFrameId,
      targetWindowId: 0,
      url: details.url,
      active: true,
      mechanism: 'webNavigation.onCreatedNavigationTarget',
    });
  });

  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0) return;
    if (
      details.transitionType === 'typed' ||
      details.transitionType === 'auto_bookmark' ||
      details.transitionType === 'generated'
    ) {
      const candidate = candidates.get(details.tabId);
      if (candidate) {
        if (candidate.blankTimeoutId) {
          clearTimeout(candidate.blankTimeoutId);
          candidate.blankTimeoutId = undefined;
        }
        candidate.decision = 'allowed';
        persistSessionSnapshot();
      }
    }
  });

  chrome.webNavigation.onBeforeNavigate.addListener((details) => {
    if (details.frameId !== 0) return;
    void ensureHydrated().then(async () => {
      const candidate = candidates.get(details.tabId);
      if (candidate && !candidate.closed && candidate.decision === 'pending') {
        await evaluateCandidate(candidate, details.url, 'webNavigation.onBeforeNavigate');
      }
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const nextUrl = changeInfo.url ?? tab.pendingUrl;
    if (!nextUrl) return;
    void ensureHydrated().then(async () => {
      const candidate = candidates.get(tabId);
      if (candidate && !candidate.closed && candidate.decision === 'pending') {
        candidate.targetWindowId = tab.windowId;
        await evaluateCandidate(candidate, nextUrl, 'tabs.onUpdated');
      }
    });
  });

  chrome.tabs.onActivated.addListener((activeInfo) => {
    void ensureHydrated().then(() => {
      const candidate = candidates.get(activeInfo.tabId);
      if (candidate && !candidate.closed) {
        candidate.stoleFocus = true;
        candidate.targetWindowId = activeInfo.windowId;
        if (candidate.decision === 'blocked') {
          void restoreFocusToSource(candidate);
        }
        return;
      }
      // Track legitimate user tab switches so focus restoration never overrides intentional switches
      legitimateActiveTabByWindow.set(activeInfo.windowId, activeInfo.tabId);
      persistSessionSnapshot();
    });
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    const cand = candidates.get(tabId);
    if (cand?.blankTimeoutId) {
      clearTimeout(cand.blankTimeoutId);
    }
    candidates.delete(tabId);
  });
}

