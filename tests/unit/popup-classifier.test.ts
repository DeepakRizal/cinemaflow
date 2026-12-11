import { describe, expect, it } from 'vitest';
import {
  classifyPopupDestination,
  convertAbpFilterListToDnr,
  domainMatchesList,
} from '@cinemaflow/shared';

describe('Popup classifier & DNR $popup rule conversion', () => {
  const knownPopupDomains = new Set(['popads.net', 'exoclick.com', 'adsterra.com']);

  it('blocks known ad domains regardless of strict mode and unknown cross-origin popups only in strict mode', () => {
    const adResult = classifyPopupDestination({
      targetUrl: 'https://cdn.popads.net/pop.js',
      sourceDomain: 'movies.example',
      strictMode: false,
      knownPopupDomains,
      allowedDestinations: [],
      hasExplicitUserLinkMatch: false,
    });
    expect(adResult.decision).toBe('block');

    const unknownOutsideStrict = classifyPopupDestination({
      targetUrl: 'https://random-ad-rotator.xyz/offer',
      sourceDomain: 'movies.example',
      strictMode: false,
      knownPopupDomains,
      allowedDestinations: [],
      hasExplicitUserLinkMatch: false,
    });
    expect(unknownOutsideStrict.decision).toBe('allow');

    const unknownInStrict = classifyPopupDestination({
      targetUrl: 'https://random-ad-rotator.xyz/offer',
      sourceDomain: 'movies.example',
      strictMode: true,
      knownPopupDomains,
      allowedDestinations: [],
      hasExplicitUserLinkMatch: false,
    });
    expect(unknownInStrict.decision).toBe('block');
  });

  it('always allows auth/payment URLs, explicit user links, same-site links, and permitted destinations', () => {
    expect(
      classifyPopupDestination({
        targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: [],
        hasExplicitUserLinkMatch: false,
      }).decision
    ).toBe('allow');

    expect(
      classifyPopupDestination({
        targetUrl: 'https://checkout.stripe.com/pay',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: [],
        hasExplicitUserLinkMatch: false,
      }).decision
    ).toBe('allow');

    expect(
      classifyPopupDestination({
        targetUrl: 'https://imdb.com/title/tt123456',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: [],
        hasExplicitUserLinkMatch: true,
      }).decision
    ).toBe('allow');

    expect(
      classifyPopupDestination({
        targetUrl: 'https://trusted-embed.org/player',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: ['trusted-embed.org'],
        hasExplicitUserLinkMatch: false,
      }).decision
    ).toBe('allow');

    expect(
      classifyPopupDestination({
        targetUrl: 'https://sub.movies.example/watch/2',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: [],
        hasExplicitUserLinkMatch: false,
      }).decision
    ).toBe('allow');
  });

  it('defers blank/empty initial URLs and matches domain lists accurately', () => {
    expect(
      classifyPopupDestination({
        targetUrl: 'about:blank',
        sourceDomain: 'movies.example',
        strictMode: true,
        knownPopupDomains,
        allowedDestinations: [],
        hasExplicitUserLinkMatch: false,
      }).decision
    ).toBe('defer');

    expect(domainMatchesList('sub.movies.example', ['movies.example'])).toBe(true);
    expect(domainMatchesList('notmovies.example', ['movies.example'])).toBe(false);
  });

  it('converts $popup rules to main_frame and sub_frame DNR blocking rules', () => {
    const res = convertAbpFilterListToDnr('||onclickalgo.com^$popup\n||popcash.net^$popup,script');
    expect(res.popupDomains).toContain('onclickalgo.com');
    expect(res.rules[0]?.condition.resourceTypes).toEqual(['main_frame', 'sub_frame']);
    expect(res.rules[1]?.condition.resourceTypes).toEqual(['script']);
  });
});

