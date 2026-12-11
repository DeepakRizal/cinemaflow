import { CHROME_DNR_LIMITS } from '../constants.js';

export type DnrResourceType =
  | 'main_frame'
  | 'sub_frame'
  | 'stylesheet'
  | 'script'
  | 'image'
  | 'font'
  | 'object'
  | 'xmlhttprequest'
  | 'ping'
  | 'csp_report'
  | 'media'
  | 'websocket'
  | 'webtransport'
  | 'webbundle'
  | 'other';

export interface DnrRule {
  id: number;
  priority: number;
  action: {
    type: 'block' | 'allow' | 'allowAllRequests';
  };
  condition: {
    urlFilter?: string;
    regexFilter?: string;
    isUrlFilterCaseSensitive?: boolean;
    domainType?: 'firstParty' | 'thirdParty';
    initiatorDomains?: string[];
    excludedInitiatorDomains?: string[];
    requestDomains?: string[];
    excludedRequestDomains?: string[];
    resourceTypes?: DnrResourceType[];
    excludedResourceTypes?: DnrResourceType[];
  };
}

export interface CosmeticSelectorRule {
  domains: string[]; // empty means generic (restricted to safe validated selectors only)
  excludedDomains: string[];
  selector: string;
}

export interface ConversionResult {
  rules: DnrRule[];
  cosmeticRules: CosmeticSelectorRule[];
  popupDomains: string[];
  skippedCount: number;
  truncatedCount: number;
  errors: string[];
}

const RESOURCE_TYPE_MAP: Record<string, DnrResourceType | undefined> = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  object: 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  ping: 'ping',
  beacon: 'ping',
  font: 'font',
  media: 'media',
  websocket: 'websocket',
  other: 'other',
  document: 'main_frame',
};

const UNSUPPORTED_MODIFIERS = new Set([
  'csp',
  'redirect',
  'redirect-rule',
  'rewrite',
  'badfilter',
  'removeparam',
  'replace',
  'header',
  'permissions',
  'webrtc',
  'generichide',
  'genericblock',
  'elemhide',
  'specifichide',
]);

// Generic CSS selectors that must never be applied blindly to avoid hiding video players or UI dialogs
const DANGEROUS_COSMETIC_SELECTORS = new Set([
  'video',
  'iframe',
  'div',
  'span',
  'section',
  'header',
  'footer',
  'nav',
  'dialog',
  '[role="dialog"]',
  '.player',
  '.video',
  '#player',
  '.modal',
  '.overlay',
  '.controls',
]);

function isAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) return false;
  }
  return true;
}

function isValidDomain(domain: string): boolean {
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) && !domain.includes('..');
}

function sanitizeUrlFilterPattern(pattern: string): string | null {
  if (!pattern || !isAscii(pattern)) return null;
  // Normalize EasyList patterns like ||*/path into */path because Chrome DNR forbids '*' directly after '||'
  let normalized = pattern.startsWith('||*') ? pattern.slice(2) : pattern;
  if (normalized.startsWith('||^') || normalized.startsWith('||/')) {
    normalized = normalized.slice(2);
  }
  // Chrome DNR forbids '||' anywhere except the start of urlFilter
  if (normalized.indexOf('||', 1) !== -1) {
    return null;
  }
  // Reject overly broad patterns (e.g., "*" or "ab")
  const stripped = normalized.replace(/[|^*]/g, '');
  if (stripped.length < 4) return null;
  if (normalized.length > 512) return null;
  return normalized;
}

/**
 * Validates and converts Adblock Plus / EasyList / EasyPrivacy filter text
 * into Chrome declarativeNetRequest rules and safe cosmetic rules.
 * Never converts unsupported syntax into overly broad blocking rules.
 */
export function convertAbpFilterListToDnr(
  filterText: string,
  options: {
    startId?: number;
    maxRules?: number;
    categoryPriorityOffset?: number;
  } = {}
): ConversionResult {
  const startId = options.startId ?? 1;
  const maxRules = Math.min(
    options.maxRules ?? CHROME_DNR_LIMITS.MAX_STATIC_RULES_PER_RULESET,
    CHROME_DNR_LIMITS.MAX_STATIC_RULES_PER_RULESET
  );
  const priorityOffset = options.categoryPriorityOffset ?? 0;

  const rules: DnrRule[] = [];
  const cosmeticRules: CosmeticSelectorRule[] = [];
  const popupDomains: string[] = [];
  const errors: string[] = [];

  let skippedCount = 0;
  let truncatedCount = 0;
  let nextId = startId;

  const lines = filterText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) {
      continue;
    }

    // Cosmetic / element hiding rules: domain##selector or ##selector
    if (line.includes('##') || line.includes('#@#') || line.includes('#?#')) {
      if (line.includes('#@#') || line.includes('#?#')) {
        // Extended / exception cosmetic selectors skipped for safety in basic CSS hiding
        skippedCount++;
        continue;
      }
      const sepIndex = line.indexOf('##');
      const domainPart = line.slice(0, sepIndex).trim();
      const selector = line.slice(sepIndex + 2).trim();

      if (!selector || selector.length > 250 || DANGEROUS_COSMETIC_SELECTORS.has(selector.toLowerCase())) {
        skippedCount++;
        continue;
      }

      // Only allow generic cosmetic selectors if they are unmistakably ad-specific
      if (
        !domainPart &&
        !/(ad[-_]|advert|sponsored|banner|popunder|adsbox|adunit|adsbygoogle|gpt-ad|ad-slot|google-query-id)/i.test(
          selector
        )
      ) {
        skippedCount++;
        continue;
      }

      const domains: string[] = [];
      const excludedDomains: string[] = [];
      if (domainPart) {
        for (const d of domainPart.split(',')) {
          const clean = d.trim().toLowerCase();
          if (!clean) continue;
          if (clean.startsWith('~')) {
            const target = clean.slice(1);
            if (isValidDomain(target)) excludedDomains.push(target);
          } else if (isValidDomain(clean)) {
            domains.push(clean);
          }
        }
        if (domains.length === 0 && excludedDomains.length === 0) {
          skippedCount++;
          continue;
        }
      }

      cosmeticRules.push({ domains, excludedDomains, selector });
      continue;
    }

    // Network rule parsing
    let isException = false;
    let body = line;
    if (body.startsWith('@@')) {
      isException = true;
      body = body.slice(2);
    }

    // Split pattern and $options
    const dollarIndex = findOptionsDelimiter(body);
    const patternPart = dollarIndex >= 0 ? body.slice(0, dollarIndex) : body;
    const optionsPart = dollarIndex >= 0 ? body.slice(dollarIndex + 1) : '';

    // Parse options first to reject unsupported modifiers safely
    const parsedOpts = parseFilterOptions(optionsPart);
    if (!parsedOpts.supported) {
      skippedCount++;
      continue;
    }

    // Capture popup-only domain rules for both popup guard and main_frame DNR blocking
    if (parsedOpts.hasPopup) {
      const extracted = extractDomainFromPattern(patternPart);
      if (extracted) {
        popupDomains.push(extracted);
      }
      if (parsedOpts.resourceTypes.length === 0) {
        parsedOpts.resourceTypes = ['main_frame', 'sub_frame'];
      }
    }

    // Regex filter (/.../) — only keep simple ASCII regexes without lookarounds/backreferences
    let urlFilter: string | undefined;
    let regexFilter: string | undefined;

    if (patternPart.startsWith('/') && patternPart.endsWith('/') && patternPart.length > 2) {
      const inner = patternPart.slice(1, -1);
      if (!isAscii(inner) || /(\(\?=|\(\?!|\(\?<=|\(\?<!|\\[1-9])/.test(inner) || inner.length > 180) {
        skippedCount++;
        continue;
      }
      try {
        new RegExp(inner);
        regexFilter = inner;
      } catch {
        skippedCount++;
        continue;
      }
    } else {
      const cleanFilter = sanitizeUrlFilterPattern(patternPart);
      if (!cleanFilter) {
        skippedCount++;
        continue;
      }
      urlFilter = cleanFilter;
    }

    if (rules.length >= maxRules) {
      truncatedCount++;
      continue;
    }

    const condition: DnrRule['condition'] = {};
    if (urlFilter) condition.urlFilter = urlFilter;
    if (regexFilter) condition.regexFilter = regexFilter;
    if (parsedOpts.matchCase) condition.isUrlFilterCaseSensitive = true;
    if (parsedOpts.domainType) condition.domainType = parsedOpts.domainType;
    if (parsedOpts.initiatorDomains.length > 0) {
      condition.initiatorDomains = parsedOpts.initiatorDomains;
    }
    if (parsedOpts.excludedInitiatorDomains.length > 0) {
      condition.excludedInitiatorDomains = parsedOpts.excludedInitiatorDomains;
    }
    if (parsedOpts.resourceTypes.length > 0) {
      condition.resourceTypes = parsedOpts.resourceTypes;
    } else if (parsedOpts.excludedResourceTypes.length > 0) {
      condition.excludedResourceTypes = parsedOpts.excludedResourceTypes;
    }

    // Prevent blocking main_frame unless explicitly targeted or exception
    if (!isException && !condition.resourceTypes && !condition.excludedResourceTypes) {
      condition.excludedResourceTypes = ['main_frame'];
    }

    const basePriority = isException ? 20 : 10;
    const rule: DnrRule = {
      id: nextId++,
      priority: basePriority + priorityOffset,
      action: {
        type: isException ? 'allow' : 'block',
      },
      condition,
    };

    rules.push(rule);
  }

  return {
    rules,
    cosmeticRules,
    popupDomains: Array.from(new Set(popupDomains)),
    skippedCount,
    truncatedCount,
    errors,
  };
}

function findOptionsDelimiter(ruleBody: string): number {
  // For regex rules /pattern/$options, look after the closing slash
  if (ruleBody.startsWith('/')) {
    const lastSlash = ruleBody.lastIndexOf('/');
    if (lastSlash > 0) {
      const after = ruleBody.indexOf('$', lastSlash + 1);
      return after;
    }
  }
  return ruleBody.lastIndexOf('$');
}

interface ParsedOptions {
  supported: boolean;
  domainType?: 'firstParty' | 'thirdParty';
  initiatorDomains: string[];
  excludedInitiatorDomains: string[];
  resourceTypes: DnrResourceType[];
  excludedResourceTypes: DnrResourceType[];
  matchCase: boolean;
  hasPopup: boolean;
}

function parseFilterOptions(optionsPart: string): ParsedOptions {
  const result: ParsedOptions = {
    supported: true,
    initiatorDomains: [],
    excludedInitiatorDomains: [],
    resourceTypes: [],
    excludedResourceTypes: [],
    matchCase: false,
    hasPopup: false,
  };

  if (!optionsPart.trim()) return result;

  const tokens = optionsPart.split(',').map((t) => t.trim()).filter(Boolean);

  for (const token of tokens) {
    const eqIndex = token.indexOf('=');
    const rawKey = (eqIndex >= 0 ? token.slice(0, eqIndex) : token).toLowerCase();
    const value = eqIndex >= 0 ? token.slice(eqIndex + 1) : '';
    const negated = rawKey.startsWith('~');
    const key = negated ? rawKey.slice(1) : rawKey;

    if (UNSUPPORTED_MODIFIERS.has(key)) {
      result.supported = false;
      return result;
    }

    if (key === 'third-party' || key === '3p') {
      result.domainType = negated ? 'firstParty' : 'thirdParty';
      continue;
    }

    if (key === 'first-party' || key === '1p') {
      result.domainType = negated ? 'thirdParty' : 'firstParty';
      continue;
    }

    if (key === 'match-case') {
      result.matchCase = !negated;
      continue;
    }

    if (key === 'popup') {
      if (!negated) result.hasPopup = true;
      continue;
    }

    if (key === 'domain') {
      const domains = value.split('|').map((d) => d.trim().toLowerCase()).filter(Boolean);
      for (const d of domains) {
        if (d.startsWith('~')) {
          const clean = d.slice(1);
          if (isValidDomain(clean)) result.excludedInitiatorDomains.push(clean);
        } else if (isValidDomain(d)) {
          result.initiatorDomains.push(d);
        }
      }
      if (result.initiatorDomains.length === 0 && result.excludedInitiatorDomains.length === 0) {
        result.supported = false;
        return result;
      }
      continue;
    }

    const mappedType = RESOURCE_TYPE_MAP[key];
    if (mappedType) {
      if (negated) {
        result.excludedResourceTypes.push(mappedType);
      } else {
        result.resourceTypes.push(mappedType);
      }
      continue;
    }

    if (key === 'all' || key === 'important') {
      // 'important' handled cleanly without failing; 'all' applies across resource types
      continue;
    }

    // Unknown modifier: safely skip rule instead of risking overly broad blocking
    result.supported = false;
    return result;
  }

  return result;
}

function extractDomainFromPattern(pattern: string): string | null {
  const cleaned = pattern.replace(/^[|]+/, '').replace(/\^.*$/, '').replace(/\/.*$/, '');
  return isValidDomain(cleaned) ? cleaned.toLowerCase() : null;
}

/**
 * Validates raw custom filter rules before applying them as Chrome DNR rules.
 * Returns null if valid, or a human-readable validation error message.
 */
export function validateFilterListUpdate(content: string): {
  valid: boolean;
  reason?: string;
  conversion?: ConversionResult;
} {
  const trimmed = content.trim();
  if (!trimmed || trimmed.length < 16) {
    return { valid: false, reason: 'Filter list response is empty or too short.' };
  }

  // Reject HTML error pages returned instead of filter lists
  if (/^\s*<!doctype\s+html|<html/i.test(trimmed)) {
    return { valid: false, reason: 'Downloaded content appears to be an HTML page rather than a filter list.' };
  }

  const conversion = convertAbpFilterListToDnr(trimmed, { maxRules: 25000 });
  if (conversion.rules.length === 0 && conversion.cosmeticRules.length === 0) {
    return { valid: false, reason: 'No valid declarativeNetRequest rules were found in the filter list.' };
  }

  return { valid: true, conversion };
}

