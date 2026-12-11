import { BUNDLED_POPUP_DOMAINS } from './default-lists.js';

export const SAFE_AUTH_AND_PAYMENT_PATTERNS: readonly RegExp[] = [
  /accounts\.google\.com/i,
  /login\./i,
  /auth\./i,
  /oauth/i,
  /sso\./i,
  /checkout\.stripe\.com/i,
  /paypal\.com/i,
  /appleid\.apple\.com/i,
  /github\.com\/login/i,
  /accounts\.youtube\.com/i,
];

export const INTERNAL_BROWSER_PROTOCOLS = new Set([
  'chrome:',
  'chrome-extension:',
  'edge:',
  'about:',
  'devtools:',
  'view-source:',
]);

export function extractHttpHostname(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isBlankOrEmptyUrl(url: string | undefined): boolean {
  if (!url) return true;
  const trimmed = url.trim().toLowerCase();
  return trimmed === '' || trimmed === 'about:blank' || trimmed === 'about:srcdoc';
}

export function isInternalBrowserUrl(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();
  if (trimmed === 'about:blank' || trimmed === 'about:srcdoc') return false;
  try {
    const parsed = new URL(trimmed);
    return INTERNAL_BROWSER_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function domainMatchesList(domain: string | null, list: readonly string[]): boolean {
  if (!domain) return false;
  const clean = domain.toLowerCase();
  return list.some((entry) => {
    const target = entry.trim().toLowerCase();
    if (!target) return false;
    return clean === target || clean.endsWith(`.${target}`);
  });
}

export function isSameSiteOrSubdomain(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

export function isSafeAuthOrPaymentUrl(url: string | undefined): boolean {
  if (!url) return false;
  return SAFE_AUTH_AND_PAYMENT_PATTERNS.some((re) => re.test(url));
}

export interface PopupClassificationInput {
  targetUrl: string | undefined;
  sourceDomain: string | null;
  strictMode: boolean;
  knownPopupDomains: ReadonlySet<string>;
  allowedDestinations: readonly string[];
  hasExplicitUserLinkMatch: boolean;
}

export interface PopupClassificationResult {
  decision: 'allow' | 'block' | 'defer';
  reason: string;
}

/**
 * Classifies a newly spawned tab / navigation destination under CinemaFlow's popup policy.
 * Never blocks internal browser tabs, auth/payment flows, explicit user links, or allowed destinations.
 */
export function classifyPopupDestination(
  input: PopupClassificationInput
): PopupClassificationResult {
  const {
    targetUrl,
    sourceDomain,
    strictMode,
    knownPopupDomains,
    allowedDestinations,
    hasExplicitUserLinkMatch,
  } = input;

  if (isInternalBrowserUrl(targetUrl)) {
    return { decision: 'allow', reason: 'Internal browser/extension URL' };
  }

  if (isSafeAuthOrPaymentUrl(targetUrl)) {
    return { decision: 'allow', reason: 'Protected auth/payment destination' };
  }

  if (hasExplicitUserLinkMatch) {
    return { decision: 'allow', reason: 'User explicitly clicked visible destination link' };
  }

  if (isBlankOrEmptyUrl(targetUrl)) {
    // Wait briefly for navigation target unless strict pop-under timeout expires
    return { decision: 'defer', reason: 'Initially blank/pending URL' };
  }

  const targetDomain = extractHttpHostname(targetUrl);
  if (!targetDomain) {
    // e.g. javascript:, data: popup
    return strictMode
      ? { decision: 'block', reason: 'Opaque/non-HTTP popup URL under Strict Protection' }
      : { decision: 'allow', reason: 'Non-HTTP target outside Strict Protection' };
  }

  if (domainMatchesList(targetDomain, allowedDestinations)) {
    return { decision: 'allow', reason: 'Explicitly permitted popup destination' };
  }

  if (isSameSiteOrSubdomain(sourceDomain, targetDomain)) {
    return { decision: 'allow', reason: 'Same-site navigation' };
  }

  // Known ad/popunder domains are always blocked (both standard and strict mode)
  for (const adDomain of knownPopupDomains) {
    if (targetDomain === adDomain || targetDomain.endsWith(`.${adDomain}`)) {
      return { decision: 'block', reason: `Known advertising/pop-under domain (${adDomain})` };
    }
  }
  for (const adDomain of BUNDLED_POPUP_DOMAINS) {
    if (targetDomain === adDomain || targetDomain.endsWith(`.${adDomain}`)) {
      return { decision: 'block', reason: `Known advertising/pop-under domain (${adDomain})` };
    }
  }

  if (strictMode) {
    return {
      decision: 'block',
      reason: `Unexpected cross-origin popup (${targetDomain}) blocked by Strict Protection`,
    };
  }

  return { decision: 'allow', reason: 'Unclassified external link outside Strict Protection' };
}

