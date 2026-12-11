import {
  BUNDLED_POPUP_DOMAINS,
  CHROME_DNR_LIMITS,
  convertAbpFilterListToDnr,
  validateFilterListUpdate,
  type AdBlockerSettings,
  type AdBlockStats,
  type DnrResourceType,
  type DnrRule,
} from '@cinemaflow/shared';
import { loadSettings, loadStats, saveSettings, saveStats } from '../shared/storage.js';
import { configurePopupGuard, registerPopupGuardListeners } from './popup-guard.js';

const DYNAMIC_ALLOWLIST_START_ID = 1;
const DYNAMIC_ALLOWLIST_MAX = 2000;
const DYNAMIC_CUSTOM_START_ID = 3000;
const DYNAMIC_CUSTOM_MAX = 5000;
const DYNAMIC_UPDATED_LIST_START_ID = 10000;
const DYNAMIC_UPDATED_LIST_MAX = 18000; // Total dynamic rules <= 26,000 < 30,000 Chrome limit

const ALL_RESOURCE_TYPES: DnrResourceType[] = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];

const STORAGE_UPDATED_RULES_KEY = 'cinemaflow_updated_dnr_rules';
const STORAGE_POPUP_DOMAINS_KEY = 'cinemaflow_dynamic_popup_domains';

let cachedStats: AdBlockStats | null = null;
let statsFlushTimer: ReturnType<typeof setTimeout> | null = null;
const dynamicPopupDomains: Set<string> = new Set(BUNDLED_POPUP_DOMAINS);

export function getKnownPopupDomains(): Set<string> {
  return dynamicPopupDomains;
}

export function incrementPopupStat(domain: string): void {
  void getAdBlockStats().then((stats) => {
    stats.totalPopupsBlocked += 1;
    const key = domain || 'unknown';
    if (!stats.byDomain[key]) {
      stats.byDomain[key] = { adsBlocked: 0, trackersBlocked: 0, popupsBlocked: 0 };
    }
    stats.byDomain[key].popupsBlocked += 1;
    scheduleStatsFlush();
  });
}

export function extractHostname(url: string | undefined): string | null {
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

export function isDomainAllowlisted(domain: string | null, allowlist: readonly string[]): boolean {
  if (!domain) return false;
  const clean = domain.toLowerCase();
  return allowlist.some((entry) => {
    const target = entry.toLowerCase();
    return clean === target || clean.endsWith(`.${target}`);
  });
}

export async function getAdBlockStats(): Promise<AdBlockStats> {
  if (!cachedStats) {
    cachedStats = await loadStats();
  }
  return cachedStats;
}

function scheduleStatsFlush(): void {
  if (statsFlushTimer !== null) return;
  statsFlushTimer = setTimeout(() => {
    statsFlushTimer = null;
    if (cachedStats) {
      void saveStats(cachedStats);
    }
  }, 1500);
}

export async function syncDnrRulesFromSettings(settings: AdBlockerSettings): Promise<void> {
  const enableRulesetIds: string[] = [];
  const disableRulesetIds: string[] = [];

  if (settings.globalEnabled) {
    enableRulesetIds.push('ruleset_ads');
  } else {
    disableRulesetIds.push('ruleset_ads');
  }

  if (settings.globalEnabled && settings.trackerBlockingEnabled) {
    enableRulesetIds.push('ruleset_privacy');
  } else {
    disableRulesetIds.push('ruleset_privacy');
  }

  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds,
      disableRulesetIds,
    });
  } catch (err) {
    console.error('[CinemaFlow] Failed to update static DNR rulesets:', err);
  }

  // Build dynamic rules (allowlist + custom rules + any downloaded filter list rules)
  const dynamicRules: chrome.declarativeNetRequest.Rule[] = [];

  if (settings.globalEnabled) {
    // 1. Per-site allowlist rules (high priority 100)
    const uniqueDomains = Array.from(
      new Set(settings.allowlistedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean))
    ).slice(0, DYNAMIC_ALLOWLIST_MAX);

    uniqueDomains.forEach((domain, idx) => {
      dynamicRules.push({
        id: DYNAMIC_ALLOWLIST_START_ID + idx,
        priority: 100,
        action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
        condition: {
          initiatorDomains: [domain],
          resourceTypes: ALL_RESOURCE_TYPES.filter(
            (t) => t !== 'object'
          ) as chrome.declarativeNetRequest.ResourceType[],
        },
      });
    });

    // 2. Custom user filter rules
    if (settings.customFilterRules.length > 0) {
      const customText = settings.customFilterRules.join('\n');
      const converted = convertAbpFilterListToDnr(customText, {
        startId: DYNAMIC_CUSTOM_START_ID,
        maxRules: DYNAMIC_CUSTOM_MAX,
        categoryPriorityOffset: 5,
      });
      for (const r of converted.rules) {
        dynamicRules.push(toChromeDnrRule(r));
      }
      for (const d of converted.popupDomains) {
        dynamicPopupDomains.add(d);
      }
    }

    // 3. Previously validated remote filter list rules (if user ran Update Filter Lists)
    const cached = await chrome.storage.local.get([
      STORAGE_UPDATED_RULES_KEY,
      STORAGE_POPUP_DOMAINS_KEY,
    ]);
    const storedRules = cached[STORAGE_UPDATED_RULES_KEY];
    if (Array.isArray(storedRules)) {
      const bounded = storedRules.slice(0, DYNAMIC_UPDATED_LIST_MAX) as DnrRule[];
      for (const r of bounded) {
        dynamicRules.push(toChromeDnrRule(r));
      }
    }
    const storedPopupDomains = cached[STORAGE_POPUP_DOMAINS_KEY];
    if (Array.isArray(storedPopupDomains)) {
      for (const d of storedPopupDomains) {
        if (typeof d === 'string') dynamicPopupDomains.add(d);
      }
    }
  }

  // Enforce Chrome dynamic rules limit cleanly
  const safeDynamicRules = dynamicRules.slice(0, CHROME_DNR_LIMITS.MAX_DYNAMIC_RULES);
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing.map((r) => r.id);

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules: safeDynamicRules,
  });
}

function toChromeDnrRule(rule: DnrRule): chrome.declarativeNetRequest.Rule {
  return {
    id: rule.id,
    priority: rule.priority,
    action: {
      type:
        rule.action.type === 'allow'
          ? chrome.declarativeNetRequest.RuleActionType.ALLOW
          : chrome.declarativeNetRequest.RuleActionType.BLOCK,
    },
    condition: {
      ...(rule.condition.urlFilter ? { urlFilter: rule.condition.urlFilter } : {}),
      ...(rule.condition.regexFilter ? { regexFilter: rule.condition.regexFilter } : {}),
      ...(rule.condition.isUrlFilterCaseSensitive !== undefined
        ? { isUrlFilterCaseSensitive: rule.condition.isUrlFilterCaseSensitive }
        : {}),
      ...(rule.condition.domainType
        ? {
            domainType:
              rule.condition.domainType === 'firstParty'
                ? chrome.declarativeNetRequest.DomainType.FIRST_PARTY
                : chrome.declarativeNetRequest.DomainType.THIRD_PARTY,
          }
        : {}),
      ...(rule.condition.initiatorDomains?.length
        ? { initiatorDomains: rule.condition.initiatorDomains }
        : {}),
      ...(rule.condition.excludedInitiatorDomains?.length
        ? { excludedInitiatorDomains: rule.condition.excludedInitiatorDomains }
        : {}),
      ...(rule.condition.resourceTypes?.length
        ? {
            resourceTypes: rule.condition
              .resourceTypes as chrome.declarativeNetRequest.ResourceType[],
          }
        : {}),
      ...(rule.condition.excludedResourceTypes?.length
        ? {
            excludedResourceTypes: rule.condition
              .excludedResourceTypes as chrome.declarativeNetRequest.ResourceType[],
          }
        : {}),
    },
  };
}

export async function updateRemoteFilterLists(): Promise<{
  ok: boolean;
  message: string;
  ruleCount: number;
}> {
  const settings = await loadSettings();
  const urls = [settings.adblock.filterListUrls.easylist, settings.adblock.filterListUrls.easyprivacy];

  try {
    const responses = await Promise.all(
      urls.map(async (url) => {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} fetching ${url}`);
        }
        return res.text();
      })
    );

    const combinedText = responses.join('\n');
    const validation = validateFilterListUpdate(combinedText);
    if (!validation.valid || !validation.conversion) {
      settings.adblock.lastFilterUpdateStatus = 'failed';
      settings.adblock.lastFilterUpdateMessage =
        validation.reason ?? 'Filter list validation failed. Existing rules preserved.';
      await saveSettings(settings);
      return {
        ok: false,
        message: settings.adblock.lastFilterUpdateMessage,
        ruleCount: 0,
      };
    }

    // Re-number rules safely into dynamic update range
    const updatedRules = validation.conversion.rules
      .slice(0, DYNAMIC_UPDATED_LIST_MAX)
      .map((rule, idx) => ({
        ...rule,
        id: DYNAMIC_UPDATED_LIST_START_ID + idx,
      }));

    await chrome.storage.local.set({
      [STORAGE_UPDATED_RULES_KEY]: updatedRules,
      [STORAGE_POPUP_DOMAINS_KEY]: validation.conversion.popupDomains.slice(0, 500),
    });

    settings.adblock.lastFilterUpdateAt = Date.now();
    settings.adblock.lastFilterUpdateStatus = 'success';
    settings.adblock.lastFilterUpdateMessage = `Updated ${updatedRules.length.toLocaleString()} rules (EasyList & EasyPrivacy)`;
    await saveSettings(settings);
    await syncDnrRulesFromSettings(settings.adblock);

    return {
      ok: true,
      message: settings.adblock.lastFilterUpdateMessage,
      ruleCount: updatedRules.length,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Network error updating filter lists.';
    settings.adblock.lastFilterUpdateStatus = 'failed';
    settings.adblock.lastFilterUpdateMessage = `Update failed (${reason}). Existing rules preserved.`;
    await saveSettings(settings);
    return {
      ok: false,
      message: settings.adblock.lastFilterUpdateMessage,
      ruleCount: 0,
    };
  }
}

export function registerAdBlockerListeners(): void {
  // Enable native Chrome badge counter per tab where supported
  try {
    void chrome.declarativeNetRequest.setExtensionActionOptions({
      displayActionCountAsBadgeText: true,
    });
  } catch {
    // Ignore if unsupported
  }

  // Real rule-match feedback in unpacked Developer Mode extensions (never fabricated)
  if (chrome.declarativeNetRequest.onRuleMatchedDebug) {
    chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
      void handleRuleMatched(info);
    });
  } else {
    void getAdBlockStats().then((stats) => {
      stats.measurementMode = 'unavailable';
      scheduleStatsFlush();
    });
  }

  // Multi-layer browser-level popup, redirect, and focus-restoration guard
  configurePopupGuard({
    knownPopupDomains: dynamicPopupDomains,
    onPopupBlocked: incrementPopupStat,
  });
  registerPopupGuardListeners();
}

async function handleRuleMatched(
  info: chrome.declarativeNetRequest.MatchedRuleInfoDebug
): Promise<void> {
  if (info.rule.rulesetId === '_dynamic' && info.rule.ruleId < DYNAMIC_CUSTOM_START_ID) {
    // Allowlist rule match, not a block
    return;
  }

  const stats = await getAdBlockStats();
  stats.measurementMode = 'rule_match_debug';

  const initiatorDomain =
    extractHostname(info.request.initiator) ??
    extractHostname(info.request.url) ??
    'unknown';

  if (!stats.byDomain[initiatorDomain]) {
    stats.byDomain[initiatorDomain] = {
      adsBlocked: 0,
      trackersBlocked: 0,
      popupsBlocked: 0,
    };
  }

  if (info.rule.rulesetId === 'ruleset_privacy') {
    stats.totalTrackersBlocked += 1;
    stats.byDomain[initiatorDomain].trackersBlocked += 1;
  } else {
    stats.totalAdsBlocked += 1;
    stats.byDomain[initiatorDomain].adsBlocked += 1;
  }

  scheduleStatsFlush();
}
