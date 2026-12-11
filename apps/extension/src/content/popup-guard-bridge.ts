import { BUNDLED_POPUP_DOMAINS, type ExtensionSettings } from '@cinemaflow/shared';

interface BridgePolicy {
  globalEnabled: boolean;
  popupProtectionEnabled: boolean;
  siteAllowlisted: boolean;
  strictEnabled: boolean;
  knownPopupDomains: string[];
  allowedDestinations: string[];
  topHostname: string;
}

const channel = new MessageChannel();
const mainPort = channel.port1;

function sendPolicyToMain(policy: BridgePolicy): void {
  try {
    mainPort.postMessage({ type: 'POLICY_UPDATE', policy });
  } catch {
    // ignore if frame torn down
  }
}

mainPort.onmessage = (ev: MessageEvent) => {
  const data = ev.data as {
    type?: string;
    mechanism?: string;
    url?: string;
    reason?: string;
  };
  if (!data?.type) return;

  if (data.type === 'MAIN_READY') {
    void refreshAndPushPolicy();
    return;
  }

  if (data.type === 'POPUP_PREVENTED') {
    chrome.runtime
      .sendMessage({
        type: 'POPUP_GUARD_EVENT',
        event: 'prevented',
        mechanism: data.mechanism ?? 'unknown',
        url: data.url ?? '',
        reason: data.reason ?? 'Blocked by page-level popup guard',
        frameUrl: window.location.href,
      })
      .catch(() => {});
    return;
  }

  if (data.type === 'EXPLICIT_USER_LINK' && data.url) {
    chrome.runtime
      .sendMessage({
        type: 'REGISTER_EXPLICIT_USER_LINK',
        url: data.url,
      })
      .catch(() => {});
  }
};

// Transfer port2 to MAIN world once at document_start before page scripts run
window.postMessage({ cfBridgeInit: true }, '*', [channel.port2]);

function hostMatches(host: string, list: readonly string[]): boolean {
  const clean = host.toLowerCase();
  return list.some((entry) => {
    const target = entry.trim().toLowerCase();
    return target !== '' && (clean === target || clean.endsWith(`.${target}`));
  });
}

async function refreshAndPushPolicy(): Promise<void> {
  try {
    // Ask background for resolved tab-level policy (crucial for cross-origin iframes!)
    const res = (await chrome.runtime.sendMessage({
      type: 'GET_POPUP_POLICY',
      frameHost: window.location.hostname.toLowerCase(),
    })) as { ok?: boolean; policy?: BridgePolicy } | undefined;

    if (res?.ok && res.policy) {
      sendPolicyToMain(res.policy);
      return;
    }
  } catch {
    // Fallback to direct storage read if SW is waking up
  }

  try {
    const stored = await chrome.storage.local.get('cinemaflow_settings');
    const settings = stored.cinemaflow_settings as ExtensionSettings | undefined;
    const host = window.location.hostname.toLowerCase();
    if (settings?.adblock) {
      sendPolicyToMain({
        globalEnabled: settings.adblock.globalEnabled,
        popupProtectionEnabled: settings.adblock.popupProtectionEnabled,
        siteAllowlisted: hostMatches(host, settings.adblock.allowlistedDomains),
        strictEnabled: hostMatches(host, settings.adblock.strictPopupDomains ?? []),
        knownPopupDomains: [...BUNDLED_POPUP_DOMAINS],
        allowedDestinations: settings.adblock.popupAllowedDestinations ?? [],
        topHostname: host,
      });
    }
  } catch {
    // ignore
  }
}

void refreshAndPushPolicy();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.cinemaflow_settings) {
    void refreshAndPushPolicy();
  }
});

chrome.runtime.onMessage.addListener((msg: { type?: string }) => {
  if (msg?.type === 'CONTENT_APPLY_SETTINGS') {
    void refreshAndPushPolicy();
  }
});

