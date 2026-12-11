import { describe, expect, it } from 'vitest';
import {
  BUNDLED_EASYLIST_ADS_TEXT,
  BUNDLED_EASYPRIVACY_TEXT,
  CHROME_DNR_LIMITS,
  convertAbpFilterListToDnr,
  validateFilterListUpdate,
} from '@cinemaflow/shared';

describe('ABP to Chrome DNR filter converter', () => {
  it('converts ad blocking, tracker blocking, and exception rules with proper priorities', () => {
    const input = `
      ! Comment line
      ||doubleclick.net^
      ||google-analytics.com^$script,third-party
      @@||cdn.example.com^$domain=movies.example.com
    `;
    const result = convertAbpFilterListToDnr(input, { startId: 1 });

    expect(result.rules).toHaveLength(3);
    expect(result.rules[0]).toMatchObject({
      id: 1,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||doubleclick.net^',
        excludedResourceTypes: ['main_frame'],
      },
    });
    expect(result.rules[1]).toMatchObject({
      id: 2,
      priority: 10,
      action: { type: 'block' },
      condition: {
        urlFilter: '||google-analytics.com^',
        domainType: 'thirdParty',
        resourceTypes: ['script'],
      },
    });
    expect(result.rules[2]).toMatchObject({
      id: 3,
      priority: 20,
      action: { type: 'allow' },
      condition: {
        urlFilter: '||cdn.example.com^',
        initiatorDomains: ['movies.example.com'],
      },
    });
  });

  it('safely skips unsupported modifiers and overly broad patterns without turning them into broad blocks', () => {
    const input = `
      *
      ab
      ||example.com^$csp=script-src 'none'
      ||example.com^$redirect=noopjs
      ||example.com^$badfilter
      ||valid-ad-network.example^$script
    `;
    const result = convertAbpFilterListToDnr(input);
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0]?.condition.urlFilter).toBe('||valid-ad-network.example^');
    expect(result.skippedCount).toBeGreaterThanOrEqual(5);
  });

  it('protects video players, navs, and dialogs from dangerous cosmetic selectors', () => {
    const input = `
      ##video
      ##.player
      ##[role="dialog"]
      ##.generic-box
      ##.sponsored-ad-banner
      ##.adsbygoogle
      example.com##.ad-sidebar
    `;
    const result = convertAbpFilterListToDnr(input);
    const selectors = result.cosmeticRules.map((c) => c.selector);
    expect(selectors).not.toContain('video');
    expect(selectors).not.toContain('.player');
    expect(selectors).not.toContain('[role="dialog"]');
    expect(selectors).not.toContain('.generic-box');
    expect(selectors).toContain('.sponsored-ad-banner');
    expect(selectors).toContain('.adsbygoogle');
    expect(selectors).toContain('.ad-sidebar');
  });

  it('enforces Chrome static rule limits and tracks truncation', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `||adserver-${i}.example.com^`).join('\n');
    const result = convertAbpFilterListToDnr(lines, { maxRules: 50 });
    expect(result.rules).toHaveLength(50);
    expect(result.truncatedCount).toBe(70);
  });

  it('converts bundled EasyList & EasyPrivacy rules within Chrome limits', () => {
    const ads = convertAbpFilterListToDnr(BUNDLED_EASYLIST_ADS_TEXT);
    const privacy = convertAbpFilterListToDnr(BUNDLED_EASYPRIVACY_TEXT);

    expect(ads.rules.length).toBeGreaterThan(50);
    expect(ads.rules.every((r) => !r.condition.urlFilter?.startsWith('||*'))).toBe(true);
    expect(ads.rules.length).toBeLessThanOrEqual(CHROME_DNR_LIMITS.MAX_STATIC_RULES_PER_RULESET);
    expect(privacy.rules.length).toBeGreaterThan(40);
    expect(privacy.rules.length).toBeLessThanOrEqual(
      CHROME_DNR_LIMITS.MAX_STATIC_RULES_PER_RULESET
    );
  });

  it('rejects invalid or HTML filter-list updates so existing rules are never destroyed', () => {
    const htmlError = validateFilterListUpdate('<!doctype html><html><body>502 Bad Gateway</body></html>');
    expect(htmlError.valid).toBe(false);

    const emptyUpdate = validateFilterListUpdate('! Only comments\n! Nothing here');
    expect(emptyUpdate.valid).toBe(false);

    const validUpdate = validateFilterListUpdate(BUNDLED_EASYLIST_ADS_TEXT);
    expect(validUpdate.valid).toBe(true);
    expect(validUpdate.conversion?.rules.length).toBeGreaterThan(50);
  });
});

