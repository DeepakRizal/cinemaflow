import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  MODEL_PRICING_RATES,
  SUPPORTED_LANGUAGES,
  TRANSLATION_TARGET_LANGUAGES,
  convertAbpFilterListToDnr,
  exportTranscriptToSrt,
  exportTranscriptToTxt,
  exportTranscriptToVtt,
  formatVttTimestamp,
  type ExtensionSettings,
  type PopupDiagnosticEvent,
  type SubtitleSettings,
  type TranscriptEntry,
} from '@cinemaflow/shared';
import {
  Activity,
  Check,
  Copy,
  Cpu,
  DollarSign,
  Download,
  Film,
  Globe,
  History,
  KeyRound,
  Languages,
  ListFilter,
  Lock,
  Palette,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Shield,
  Sliders,
  Trash2,
} from 'lucide-react';
import type { PopupStateSnapshot, RuntimeMessage } from '../shared/chrome-messages.js';
import { SubtitleAppearanceEditor } from './SubtitleAppearanceEditor.js';

type SectionId =
  | 'general'
  | 'adblock'
  | 'filterlists'
  | 'appearance'
  | 'languages'
  | 'gemini'
  | 'usage'
  | 'privacy'
  | 'transcripts'
  | 'advanced';

const NAV_ITEMS: Array<{ id: SectionId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'general', label: 'General', icon: Settings },
  { id: 'adblock', label: 'Ad blocking', icon: Shield },
  { id: 'filterlists', label: 'Filter lists', icon: ListFilter },
  { id: 'appearance', label: 'Subtitle appearance', icon: Palette },
  { id: 'languages', label: 'Languages', icon: Languages },
  { id: 'gemini', label: 'Gemini status', icon: Cpu },
  { id: 'usage', label: 'Usage & costs', icon: DollarSign },
  { id: 'privacy', label: 'Privacy', icon: Lock },
  { id: 'transcripts', label: 'Transcript history', icon: History },
  { id: 'advanced', label: 'Advanced settings', icon: Sliders },
];

async function sendMsg<T>(msg: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

export function OptionsApp() {
  const initialHash = (window.location.hash.replace('#', '') as SectionId) || 'general';
  const [activeSection, setActiveSection] = useState<SectionId>(
    NAV_ITEMS.some((n) => n.id === initialHash) ? initialHash : 'general'
  );
  const [snapshot, setSnapshot] = useState<PopupStateSnapshot | null>(null);
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [newAllowlistDomain, setNewAllowlistDomain] = useState('');
  const [newStrictDomain, setNewStrictDomain] = useState('');
  const [newAllowedDest, setNewAllowedDest] = useState('');
  const [popupDiagnostics, setPopupDiagnostics] = useState<PopupDiagnosticEvent[]>([]);
  const [customRulesText, setCustomRulesText] = useState('');
  const [manualTokenInput, setManualTokenInput] = useState('');
  const [calcDurationMin, setCalcDurationMin] = useState(120);
  const [calcMoviesPerMonth, setCalcMoviesPerMonth] = useState(10);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [updatingLists, setUpdatingLists] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const [stateRes, txRes, diagRes] = await Promise.all([
      sendMsg<{ ok: boolean; state?: PopupStateSnapshot }>({ type: 'GET_STATE' }),
      sendMsg<{ ok: boolean; entries?: TranscriptEntry[] }>({ type: 'GET_TRANSCRIPTS' }),
      sendMsg<{ ok: boolean; events?: PopupDiagnosticEvent[] }>({ type: 'GET_POPUP_DIAGNOSTICS' }),
    ]);
    if (stateRes?.ok && stateRes.state) {
      setSnapshot(stateRes.state);
      setCustomRulesText(stateRes.state.settings.adblock.customFilterRules.join('\n'));
    }
    if (txRes?.ok && txRes.entries) {
      setTranscripts(txRes.entries);
    }
    if (diagRes?.ok && diagRes.events) {
      setPopupDiagnostics(diagRes.events);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    window.location.hash = activeSection;
  }, [activeSection]);

  const showToast = useCallback((kind: 'success' | 'error', text: string) => {
    setFeedback({ kind, text });
    window.setTimeout(() => setFeedback(null), 4000);
  }, []);

  const updateSettings = async (patch: Partial<ExtensionSettings>, toastMsg?: string) => {
    const res = await sendMsg<{ ok: boolean; settings?: ExtensionSettings }>({
      type: 'UPDATE_SETTINGS',
      patch,
    });
    if (res?.ok && res.settings) {
      setSnapshot((prev) => (prev ? { ...prev, settings: res.settings! } : prev));
    } else {
      await loadAll();
    }
    if (toastMsg) showToast('success', toastMsg);
  };

  const previewSubtitleAppearance = useCallback(
    (appearance: SubtitleSettings['appearance'], timingOffsetMs: number) => {
      chrome.runtime
        .sendMessage({
          type: 'PREVIEW_SUBTITLE_APPEARANCE',
          appearance,
          timingOffsetMs,
        } satisfies RuntimeMessage)
        .catch(() => {});
    },
    []
  );

  const persistSubtitlesSilently = useCallback(
    async (subtitles: SubtitleSettings, toastMsg?: string) => {
      const res = await sendMsg<{ ok: boolean; settings?: ExtensionSettings }>({
        type: 'UPDATE_SETTINGS',
        patch: { subtitles },
      });
      if (res?.ok && res.settings) {
        setSnapshot((prev) => (prev ? { ...prev, settings: res.settings! } : prev));
      }
      if (toastMsg) showToast('success', toastMsg);
    },
    [showToast]
  );

  const filteredTranscripts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return transcripts;
    return transcripts.filter(
      (t) =>
        t.text.toLowerCase().includes(q) ||
        (t.translatedText?.toLowerCase().includes(q) ?? false) ||
        t.domain.toLowerCase().includes(q)
    );
  }, [transcripts, searchQuery]);

  const downloadFile = (filename: string, content: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyText = async (text: string, id: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1500);
  };

  if (!snapshot) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090a0d] text-sm text-zinc-400">
        Loading CinemaFlow settings...
      </div>
    );
  }

  const { settings, stats, serverHealth, subtitleSession } = snapshot;
  const activeRate =
    MODEL_PRICING_RATES[serverHealth.transcriptionModel] ??
    MODEL_PRICING_RATES['gemini-3.5-transcribe-live']!;
  const estPerMovie = calcDurationMin * activeRate.estimatedBlendedPerMinuteUsd;
  const estPerMonth = estPerMovie * calcMoviesPerMonth;

  return (
    <div className="min-h-screen bg-[#090a0d] text-zinc-100">
      <div className="mx-auto flex max-w-6xl flex-col md:flex-row">
        {/* Sidebar */}
        <aside className="w-full shrink-0 border-b border-white/[0.08] bg-[#0c0e13] p-5 md:min-h-screen md:w-64 md:border-r md:border-b-0">
          <div className="flex items-center gap-2.5 px-2 pb-5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-400">
              <Film className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold text-zinc-100">CinemaFlow</h1>
              <p className="text-[11px] text-zinc-500">Settings & Transcripts</p>
            </div>
          </div>

          <nav aria-label="Settings sections" className="space-y-1">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeSection === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveSection(id)}
                  className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-xs font-medium transition-colors ${
                    active
                      ? 'bg-amber-500/15 text-amber-300'
                      : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Main content */}
        <main className="flex-1 p-6 md:p-8">
          {feedback && (
            <div
              role="status"
              className={`mb-5 rounded-md border px-4 py-2.5 text-xs ${
                feedback.kind === 'success'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* GENERAL */}
          {activeSection === 'general' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">General</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Local server connection, pairing status, and keyboard shortcuts.
                </p>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-medium text-zinc-100">Local Backend Server</h3>
                    <p className="text-xs text-zinc-400">
                      Runs on http://{settings.serverHost}:{settings.serverPort}
                    </p>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                      serverHealth.online
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {serverHealth.online ? 'Connected' : 'Offline'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 border-t border-white/[0.06] pt-4">
                  <div className="text-xs text-zinc-300">
                    Pairing status:{' '}
                    <span className="font-medium text-zinc-100">
                      {settings.pairingToken ? 'Paired' : 'Not paired'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void sendMsg<{ ok: boolean; message: string }>({ type: 'PAIR_SERVER' }).then(
                        (r) => {
                          void loadAll();
                          showToast(r.ok ? 'success' : 'error', r.message);
                        }
                      )
                    }
                    className="rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
                  >
                    {settings.pairingToken ? 'Re-pair Local Server' : 'Pair Local Server'}
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3">
                <h3 className="text-sm font-medium text-zinc-100">Keyboard Shortcuts</h3>
                <p className="text-xs text-zinc-400">
                  Customize shortcuts anytime at{' '}
                  <code className="rounded bg-white/[0.06] px-1.5 py-0.5 text-zinc-200">
                    chrome://extensions/shortcuts
                  </code>
                </p>
                <div className="grid gap-2 sm:grid-cols-2 text-xs">
                  {[
                    ['Start / stop subtitles', 'Alt + Shift + S'],
                    ['Increase subtitle size', 'Alt + Shift + Up'],
                    ['Decrease subtitle size', 'Alt + Shift + Down'],
                    ['Toggle subtitle visibility', 'Alt + Shift + V'],
                  ].map(([label, keys]) => (
                    <div
                      key={label}
                      className="flex items-center justify-between rounded border border-white/[0.06] bg-[#0c0e13] px-3 py-2"
                    >
                      <span className="text-zinc-300">{label}</span>
                      <kbd className="rounded border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[11px] text-amber-300">
                        {keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* AD BLOCKING */}
          {activeSection === 'adblock' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Ad blocking</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Control network blocking, cosmetic filtering, website allowlist, and custom ABP rules.
                </p>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-4">
                {[
                  {
                    key: 'globalEnabled' as const,
                    title: 'Global ad blocking',
                    desc: 'Enable Chrome declarativeNetRequest blocking rules across websites.',
                  },
                  {
                    key: 'trackerBlockingEnabled' as const,
                    title: 'Tracker protection (EasyPrivacy)',
                    desc: 'Block analytics scripts, tracking beacons, and third-party pixels.',
                  },
                  {
                    key: 'popupProtectionEnabled' as const,
                    title: 'Pop-up & ad redirect protection',
                    desc: 'Close known advertising pop-under tabs without interrupting auth or payments.',
                  },
                  {
                    key: 'cosmeticFilteringEnabled' as const,
                    title: 'Safe cosmetic filtering',
                    desc: 'Hide ad banners and empty containers while protecting video players.',
                  },
                ].map((item) => (
                  <label key={item.key} className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-xs font-medium text-zinc-100">{item.title}</div>
                      <div className="text-[11px] text-zinc-400">{item.desc}</div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.adblock[item.key]}
                      onChange={(e) =>
                        void updateSettings({
                          adblock: { ...settings.adblock, [item.key]: e.target.checked },
                        })
                      }
                      className="h-4 w-4 accent-amber-500"
                    />
                  </label>
                ))}
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3">
                <h3 className="text-sm font-medium text-zinc-100">Website Allowlist</h3>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="example.com"
                    value={newAllowlistDomain}
                    onChange={(e) => setNewAllowlistDomain(e.target.value)}
                    className="flex-1 rounded-md border border-white/10 bg-[#090a0d] px-3 py-1.5 text-xs text-zinc-100 focus:border-amber-500/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const clean = newAllowlistDomain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
                      if (!clean) return;
                      setNewAllowlistDomain('');
                      void sendMsg({
                        type: 'TOGGLE_SITE_ALLOWLIST',
                        domain: clean,
                        allowlisted: true,
                      }).then(() => {
                        void loadAll();
                        showToast('success', `Added ${clean} to allowlist.`);
                      });
                    }}
                    className="rounded-md bg-white/10 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/15"
                  >
                    Add domain
                  </button>
                </div>

                {settings.adblock.allowlistedDomains.length === 0 ? (
                  <p className="text-xs text-zinc-500">No allowlisted domains.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {settings.adblock.allowlistedDomains.map((d) => (
                      <span
                        key={d}
                        className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-[#0c0e13] px-2.5 py-1 text-xs text-zinc-200"
                      >
                        <Globe className="h-3 w-3 text-zinc-400" />
                        {d}
                        <button
                          type="button"
                          aria-label={`Remove ${d}`}
                          onClick={() =>
                            void sendMsg({
                              type: 'TOGGLE_SITE_ALLOWLIST',
                              domain: d,
                              allowlisted: false,
                            }).then(() => loadAll())
                          }
                          className="text-zinc-500 hover:text-rose-400"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3">
                <h3 className="text-sm font-medium text-zinc-100">Strict Popup Protection Websites</h3>
                <p className="text-xs text-zinc-400">
                  Aggressively blocks unexpected script-created tabs, <code>about:blank</code> pop-unders, and focus hijacking on these websites.
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="streaming-site.example"
                    value={newStrictDomain}
                    onChange={(e) => setNewStrictDomain(e.target.value)}
                    className="flex-1 rounded-md border border-white/10 bg-[#090a0d] px-3 py-1.5 text-xs text-zinc-100 focus:border-amber-500/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const clean = newStrictDomain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
                      if (!clean) return;
                      setNewStrictDomain('');
                      void sendMsg({
                        type: 'TOGGLE_SITE_STRICT_POPUPS',
                        domain: clean,
                        enabled: true,
                      }).then(() => {
                        void loadAll();
                        showToast('success', `Enabled Strict Popup Protection for ${clean}.`);
                      });
                    }}
                    className="rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
                  >
                    Enable strict
                  </button>
                </div>

                {settings.adblock.strictPopupDomains.length === 0 ? (
                  <p className="text-xs text-zinc-500">No websites configured for Strict Popup Protection.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {settings.adblock.strictPopupDomains.map((d) => (
                      <span
                        key={d}
                        className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs text-amber-200"
                      >
                        <Shield className="h-3 w-3 text-amber-400" />
                        {d}
                        <button
                          type="button"
                          aria-label={`Disable strict popups for ${d}`}
                          onClick={() =>
                            void sendMsg({
                              type: 'TOGGLE_SITE_STRICT_POPUPS',
                              domain: d,
                              enabled: false,
                            }).then(() => loadAll())
                          }
                          className="text-amber-300/70 hover:text-rose-400"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="border-t border-white/[0.06] pt-3 space-y-2">
                  <div className="text-xs font-medium text-zinc-200">Permitted Popup Destinations</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder="trusted-player.example"
                      value={newAllowedDest}
                      onChange={(e) => setNewAllowedDest(e.target.value)}
                      className="flex-1 rounded-md border border-white/10 bg-[#090a0d] px-3 py-1.5 text-xs text-zinc-100 focus:border-amber-500/60 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const clean = newAllowedDest.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
                        if (!clean) return;
                        setNewAllowedDest('');
                        const next = Array.from(new Set([...settings.adblock.popupAllowedDestinations, clean]));
                        void updateSettings(
                          { adblock: { ...settings.adblock, popupAllowedDestinations: next } },
                          `Permitted popup destination ${clean}.`
                        );
                      }}
                      className="rounded-md bg-white/10 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/15"
                    >
                      Allow destination
                    </button>
                  </div>
                  {settings.adblock.popupAllowedDestinations.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {settings.adblock.popupAllowedDestinations.map((d) => (
                        <span
                          key={d}
                          className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-[#0c0e13] px-2.5 py-1 text-xs text-zinc-200"
                        >
                          {d}
                          <button
                            type="button"
                            onClick={() =>
                              void updateSettings({
                                adblock: {
                                  ...settings.adblock,
                                  popupAllowedDestinations: settings.adblock.popupAllowedDestinations.filter(
                                    (x) => x !== d
                                  ),
                                },
                              })
                            }
                            className="text-zinc-500 hover:text-rose-400"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <label className="flex items-center justify-between border-t border-white/[0.06] pt-3 text-xs">
                  <div>
                    <div className="font-medium text-zinc-200">Popup guard diagnostics</div>
                    <div className="text-[11px] text-zinc-500">
                      Record recent popup blocking & focus restoration diagnostics (disabled by default).
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.adblock.popupDiagnosticsEnabled}
                    onChange={(e) =>
                      void updateSettings({
                        adblock: { ...settings.adblock, popupDiagnosticsEnabled: e.target.checked },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>

                {settings.adblock.popupDiagnosticsEnabled && (
                  <div className="max-h-48 overflow-y-auto rounded border border-white/[0.06] bg-[#090a0d] p-2.5 font-mono text-[10px] text-zinc-300 space-y-1">
                    {popupDiagnostics.length === 0 ? (
                      <div className="text-zinc-500">No popup events recorded yet.</div>
                    ) : (
                      popupDiagnostics.slice(-20).reverse().map((ev, i) => (
                        <div key={`${ev.timestamp}-${i}`} className="border-b border-white/[0.04] pb-1">
                          [{ev.layer}] {ev.mechanism} → {ev.classification.toUpperCase()} ({ev.actionLatencyMs}ms, focusRestored={String(ev.focusRestored)}): {ev.reason}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3">
                <h3 className="text-sm font-medium text-zinc-100">Custom Blocking Rules (ABP syntax)</h3>
                <p className="text-xs text-zinc-400">
                  Example: <code className="text-zinc-300">||ads.example.com^$third-party</code> or exception{' '}
                  <code className="text-zinc-300">@@||cdn.example.com^</code>
                </p>
                <textarea
                  rows={5}
                  value={customRulesText}
                  onChange={(e) => setCustomRulesText(e.target.value)}
                  placeholder="||adserver.example.com^"
                  className="w-full rounded-md border border-white/10 bg-[#090a0d] p-3 font-mono text-xs text-zinc-200 focus:border-amber-500/60 focus:outline-none"
                />
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-500">
                    Measured total blocks: {stats.totalAdsBlocked} ads, {stats.totalTrackersBlocked} trackers, {stats.totalPopupsBlocked} pop-ups
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const lines = customRulesText
                        .split(/\r?\n/)
                        .map((l) => l.trim())
                        .filter(Boolean);
                      const check = convertAbpFilterListToDnr(lines.join('\n'));
                      if (lines.length > 0 && check.rules.length === 0) {
                        showToast('error', 'No valid declarativeNetRequest rules found in custom input.');
                        return;
                      }
                      void updateSettings(
                        { adblock: { ...settings.adblock, customFilterRules: lines } },
                        `Applied ${check.rules.length} custom DNR rules.`
                      );
                    }}
                    className="rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
                  >
                    Save custom rules
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* FILTER LISTS */}
          {activeSection === 'filterlists' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Filter lists</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Bundled EasyList & EasyPrivacy rulesets with verified upstream update support.
                </p>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-zinc-100">EasyList & EasyPrivacy</div>
                    <div className="text-xs text-zinc-400">
                      Status: <span className="text-zinc-200">{settings.adblock.lastFilterUpdateMessage}</span>
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      Last updated:{' '}
                      {settings.adblock.lastFilterUpdateAt
                        ? new Date(settings.adblock.lastFilterUpdateAt).toLocaleString()
                        : 'Bundled default ruleset'}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={updatingLists}
                    onClick={() => {
                      setUpdatingLists(true);
                      void sendMsg<{ ok: boolean; message: string }>({ type: 'UPDATE_FILTER_LISTS' })
                        .then((r) => {
                          void loadAll();
                          showToast(r.ok ? 'success' : 'error', r.message);
                        })
                        .finally(() => setUpdatingLists(false));
                    }}
                    className="flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${updatingLists ? 'animate-spin' : ''}`} />
                    {updatingLists ? 'Updating...' : 'Update filter lists'}
                  </button>
                </div>

                <div className="border-t border-white/[0.06] pt-3 text-[11px] text-zinc-400">
                  Attribution: Filter rules compatible with EasyList and EasyPrivacy (
                  <a
                    href="https://easylist.to"
                    target="_blank"
                    rel="noreferrer"
                    className="text-amber-400 hover:underline"
                  >
                    easylist.to
                  </a>
                  ), licensed under GPLv3 and CC BY-SA 3.0. Invalid updates are automatically rejected
                  without modifying existing working rules.
                </div>
              </div>
            </section>
          )}

          {/* SUBTITLE APPEARANCE */}
          {activeSection === 'appearance' && (
            <SubtitleAppearanceEditor
              persistedSubtitles={settings.subtitles}
              onPreviewAppearance={previewSubtitleAppearance}
              onPersistSubtitles={persistSubtitlesSilently}
            />
          )}

          {/* LANGUAGES */}
          {activeSection === 'languages' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Languages</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Configure spoken language detection, subtitle translation, and bilingual captions.
                </p>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="text-xs">
                    <span className="text-zinc-400">Spoken movie language</span>
                    <select
                      value={settings.subtitles.sourceLanguage}
                      onChange={(e) =>
                        void updateSettings({
                          subtitles: { ...settings.subtitles, sourceLanguage: e.target.value },
                        })
                      }
                      className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-2 text-zinc-200"
                    >
                      {SUPPORTED_LANGUAGES.map((l) => (
                        <option key={l.code} value={l.code}>
                          {l.name} ({l.nativeName})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs">
                    <span className="text-zinc-400">Target subtitle language</span>
                    <select
                      value={settings.subtitles.targetLanguage}
                      onChange={(e) =>
                        void updateSettings({
                          subtitles: { ...settings.subtitles, targetLanguage: e.target.value },
                        })
                      }
                      className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-2 text-zinc-200"
                    >
                      {TRANSLATION_TARGET_LANGUAGES.map((l) => (
                        <option key={l.code} value={l.code}>
                          {l.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className="flex items-center justify-between border-t border-white/[0.06] pt-4 text-xs">
                  <div>
                    <div className="font-medium text-zinc-100">Bilingual subtitles</div>
                    <div className="text-[11px] text-zinc-400">
                      Show both the original spoken transcription and translated subtitle together.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.subtitles.bilingualMode}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: { ...settings.subtitles, bilingualMode: e.target.checked },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>

                <div className="border-t border-white/[0.06] pt-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-zinc-100">Subtitle presentation mode</div>
                      <div className="text-[11px] text-zinc-400">
                        Balances immediate caption appearance against smooth phrase stability.
                      </div>
                    </div>
                    <select
                      aria-label="Subtitle presentation mode"
                      value={settings.subtitles.presentationMode}
                      onChange={(e) =>
                        void updateSettings({
                          subtitles: {
                            ...settings.subtitles,
                            presentationMode: e.target.value as 'fast' | 'balanced' | 'smooth',
                          },
                        })
                      }
                      className="rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-200"
                    >
                      <option value="fast">Fast (Lowest latency)</option>
                      <option value="balanced">Balanced (Recommended)</option>
                      <option value="smooth">Smooth (Minimal flicker)</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center justify-between border-t border-white/[0.06] pt-4 text-xs">
                  <div>
                    <div className="font-medium text-zinc-100">Prefer Gemini Live streaming model</div>
                    <div className="text-[11px] text-zinc-400">
                      Uses low-latency Live API first, falling back to chunked transcription only if unavailable.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.subtitles.preferLiveMode}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: { ...settings.subtitles, preferLiveMode: e.target.checked },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>

                <label className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-4 text-xs">
                  <div>
                    <div className="font-medium text-zinc-100">Synchronization mode</div>
                    <div className="text-[11px] text-zinc-400">
                      Live streams tab audio immediately; Precision buffers up to 10s ahead when CORS-accessible prerecorded media permits, falling back to Live automatically.
                    </div>
                  </div>
                  <select
                    value={settings.subtitles.syncMode}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: {
                          ...settings.subtitles,
                          syncMode: e.target.value as 'live' | 'precision',
                        },
                      })
                    }
                    className="rounded border border-white/10 bg-[#090a0d] px-2.5 py-1.5 text-zinc-200"
                  >
                    <option value="live">Low-latency live (default)</option>
                    <option value="precision">Precision lookahead (when supported)</option>
                  </select>
                </label>
              </div>
            </section>
          )}

          {/* GEMINI STATUS */}
          {activeSection === 'gemini' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Gemini configuration status</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  API credentials are stored strictly in the local server <code>.env</code> file.
                </p>
              </div>

              <div className="grid gap-3 rounded-lg border border-white/[0.08] bg-[#12141a] p-5 sm:grid-cols-2 text-xs">
                <div>
                  <div className="text-zinc-500">Local server status</div>
                  <div className="mt-0.5 font-medium text-zinc-100">
                    {serverHealth.online ? 'Running on 127.0.0.1' : 'Offline'}
                  </div>
                </div>
                <div>
                  <div className="text-zinc-500">GEMINI_API_KEY</div>
                  <div className="mt-0.5 font-medium text-zinc-100">
                    {serverHealth.configured ? 'Configured on local backend' : 'Missing in .env'}
                  </div>
                </div>
                <div>
                  <div className="text-zinc-500">Primary transcription model</div>
                  <div className="mt-0.5 font-mono text-amber-300">
                    {serverHealth.transcriptionModel}
                  </div>
                </div>
                <div>
                  <div className="text-zinc-500">Fallback / Translation model</div>
                  <div className="mt-0.5 font-mono text-zinc-200">
                    {serverHealth.fallbackModel} / {serverHealth.translationModel}
                  </div>
                </div>
                <div>
                  <div className="text-zinc-500">OpenSubtitles API</div>
                  <div className="mt-0.5 font-medium text-zinc-100">
                    {snapshot.openSubtitlesStatus?.configured
                      ? snapshot.openSubtitlesStatus.authenticated
                        ? `Authenticated (${snapshot.openSubtitlesStatus.remainingDownloads ?? '?'} downloads left)`
                        : 'API key configured'
                      : serverHealth.openSubtitlesConfigured
                        ? 'Configured on local backend'
                        : 'Not configured in .env'}
                  </div>
                </div>
                <div className="flex items-end">
                  <button
                    type="button"
                    onClick={() =>
                      void sendMsg({ type: 'CLEAR_SYNCED_SUBTITLE_CACHE' }).then(() => {
                        showToast('success', 'Cleared cached synced subtitles.');
                      })
                    }
                    className="rounded border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.08]"
                  >
                    Clear synced subtitle cache
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* USAGE & COSTS */}
          {activeSection === 'usage' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Usage & costs</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Estimated local usage based on published Gemini Developer API rates. Estimates are not
                  guaranteed billing caps at Google&apos;s infrastructure level.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-4">
                  <div className="text-[11px] text-zinc-500">Current session</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums text-zinc-100">
                    ${(subtitleSession.usage?.estimatedSessionCostUsd ?? 0).toFixed(4)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    {subtitleSession.usage?.audioSecondsProcessed ?? 0}s audio processed
                  </div>
                </div>
                <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-4">
                  <div className="text-[11px] text-zinc-500">Estimated daily total</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums text-zinc-100">
                    ${(subtitleSession.usage?.estimatedDailyCostUsd ?? 0).toFixed(4)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    Limit: ${settings.usageLimits.dailySpendingLimitUsd.toFixed(2)}
                  </div>
                </div>
                <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-4">
                  <div className="text-[11px] text-zinc-500">Estimated monthly total</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums text-zinc-100">
                    ${(subtitleSession.usage?.estimatedMonthlyCostUsd ?? 0).toFixed(4)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    Limit: ${settings.usageLimits.monthlySpendingLimitUsd.toFixed(2)}
                  </div>
                </div>
              </div>

              {/* Local Limits */}
              <div className="grid gap-4 rounded-lg border border-white/[0.08] bg-[#12141a] p-5 sm:grid-cols-2 text-xs">
                <label>
                  <span className="text-zinc-400">Max session duration (minutes)</span>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    value={settings.usageLimits.maxSessionDurationMinutes}
                    onChange={(e) =>
                      void updateSettings({
                        usageLimits: {
                          ...settings.usageLimits,
                          maxSessionDurationMinutes: Number(e.target.value) || 180,
                        },
                      })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
                <label>
                  <span className="text-zinc-400">Daily spending limit (USD estimate)</span>
                  <input
                    type="number"
                    min={0.1}
                    step={0.5}
                    value={settings.usageLimits.dailySpendingLimitUsd}
                    onChange={(e) =>
                      void updateSettings({
                        usageLimits: {
                          ...settings.usageLimits,
                          dailySpendingLimitUsd: Number(e.target.value) || 2.5,
                        },
                      })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
                <label>
                  <span className="text-zinc-400">Monthly spending limit (USD estimate)</span>
                  <input
                    type="number"
                    min={0.5}
                    step={1}
                    value={settings.usageLimits.monthlySpendingLimitUsd}
                    onChange={(e) =>
                      void updateSettings({
                        usageLimits: {
                          ...settings.usageLimits,
                          monthlySpendingLimitUsd: Number(e.target.value) || 20,
                        },
                      })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
                <label>
                  <span className="text-zinc-400">Warning threshold (%)</span>
                  <input
                    type="number"
                    min={10}
                    max={100}
                    value={settings.usageLimits.warningThresholdPercent}
                    onChange={(e) =>
                      void updateSettings({
                        usageLimits: {
                          ...settings.usageLimits,
                          warningThresholdPercent: Number(e.target.value) || 80,
                        },
                      })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
              </div>

              {/* Cost calculator */}
              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3 text-xs">
                <div className="flex items-center gap-2 font-medium text-zinc-100">
                  <Activity className="h-4 w-4 text-amber-400" />
                  <span>Gemini Subtitle Cost Estimator ({activeRate.modelId})</span>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <label>
                    <span className="text-zinc-400">Average movie duration: {calcDurationMin} min</span>
                    <input
                      type="range"
                      min={30}
                      max={240}
                      step={15}
                      value={calcDurationMin}
                      onChange={(e) => setCalcDurationMin(Number(e.target.value))}
                      className="mt-1 w-full accent-amber-500"
                    />
                  </label>
                  <label>
                    <span className="text-zinc-400">Movies per month: {calcMoviesPerMonth}</span>
                    <input
                      type="range"
                      min={1}
                      max={60}
                      value={calcMoviesPerMonth}
                      onChange={(e) => setCalcMoviesPerMonth(Number(e.target.value))}
                      className="mt-1 w-full accent-amber-500"
                    />
                  </label>
                </div>
                <div className="flex flex-wrap gap-6 border-t border-white/[0.06] pt-3">
                  <div>
                    <span className="text-zinc-400">Estimated per movie: </span>
                    <span className="font-semibold text-amber-300">${estPerMovie.toFixed(2)}</span>
                  </div>
                  <div>
                    <span className="text-zinc-400">Estimated monthly: </span>
                    <span className="font-semibold text-amber-300">${estPerMonth.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* PRIVACY */}
          {activeSection === 'privacy' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Privacy</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Control audio consent and local transcript retention.
                </p>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-4 text-xs">
                <label className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium text-zinc-100">
                      Save local transcript history (disabled by default)
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      When enabled, finalized subtitles are saved locally in browser storage for search and SRT/VTT export.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.subtitles.saveTranscriptHistory}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: {
                          ...settings.subtitles,
                          saveTranscriptHistory: e.target.checked,
                        },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>

                <label className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-4">
                  <div>
                    <div className="font-medium text-zinc-100">Google Gemini audio transmission consent</div>
                    <div className="text-[11px] text-zinc-400">
                      Captured tab audio is transmitted to Google Gemini when subtitles are active. Raw audio is never stored.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.subtitles.googleAudioConsentAccepted}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: {
                          ...settings.subtitles,
                          googleAudioConsentAccepted: e.target.checked,
                        },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>
              </div>
            </section>
          )}

          {/* TRANSCRIPTS */}
          {activeSection === 'transcripts' && (
            <section className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-zinc-100">Transcript history</h2>
                  <p className="mt-1 text-xs text-zinc-400">
                    Timestamps are estimated from live playback/capture and may not be frame-accurate.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={transcripts.length === 0}
                    onClick={() =>
                      void copyText(
                        exportTranscriptToTxt(transcripts, { includeTimestamps: false }),
                        'all'
                      )
                    }
                    className="flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40"
                  >
                    {copiedId === 'all' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    Copy all
                  </button>
                  <button
                    type="button"
                    disabled={transcripts.length === 0}
                    onClick={() =>
                      downloadFile('cinemaflow-subtitles.srt', exportTranscriptToSrt(transcripts), 'application/x-subrip')
                    }
                    className="flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5" />
                    SRT
                  </button>
                  <button
                    type="button"
                    disabled={transcripts.length === 0}
                    onClick={() =>
                      downloadFile('cinemaflow-subtitles.vtt', exportTranscriptToVtt(transcripts), 'text/vtt')
                    }
                    className="flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5" />
                    WebVTT
                  </button>
                  <button
                    type="button"
                    disabled={transcripts.length === 0}
                    onClick={() =>
                      downloadFile('cinemaflow-transcript.txt', exportTranscriptToTxt(transcripts), 'text/plain')
                    }
                    className="flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.08] disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5" />
                    TXT
                  </button>
                  <button
                    type="button"
                    disabled={transcripts.length === 0}
                    onClick={() =>
                      void sendMsg({ type: 'CLEAR_TRANSCRIPTS' }).then(() => {
                        void loadAll();
                        showToast('success', 'Cleared transcript history.');
                      })
                    }
                    className="flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-200 hover:bg-rose-500/20 disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear
                  </button>
                </div>
              </div>

              <div className="relative">
                <Search className="absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-500" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search dialogue or domain..."
                  className="w-full rounded-md border border-white/10 bg-[#12141a] py-2 pr-3 pl-8 text-xs text-zinc-100 focus:border-amber-500/60 focus:outline-none"
                />
              </div>

              {filteredTranscripts.length === 0 ? (
                <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-8 text-center text-xs text-zinc-500">
                  {settings.subtitles.saveTranscriptHistory
                    ? 'No transcript entries yet.'
                    : 'Transcript persistence is disabled by default. Enable it under Privacy to keep dialogue history.'}
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredTranscripts.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start justify-between gap-3 rounded-lg border border-white/[0.08] bg-[#12141a] px-4 py-3 text-xs"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 text-[10px] text-zinc-500">
                          <span className="font-mono text-amber-400">
                            {formatVttTimestamp(entry.startMs)}
                          </span>
                          <span>{entry.domain}</span>
                        </div>
                        <p className="text-zinc-100">{entry.text}</p>
                        {entry.translatedText && (
                          <p className="text-zinc-400">{entry.translatedText}</p>
                        )}
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <button
                          type="button"
                          aria-label="Copy subtitle"
                          onClick={() => void copyText(entry.text, entry.id)}
                          className="rounded p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                        >
                          {copiedId === entry.id ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label="Delete subtitle"
                          onClick={() =>
                            void sendMsg({ type: 'DELETE_TRANSCRIPT_ENTRY', id: entry.id }).then(() =>
                              loadAll()
                            )
                          }
                          className="rounded p-1.5 text-zinc-500 hover:bg-white/[0.06] hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* ADVANCED */}
          {activeSection === 'advanced' && (
            <section className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-zinc-100">Advanced settings</h2>
                <p className="mt-1 text-xs text-zinc-400">
                  Local server binding, manual pairing token entry, and factory reset.
                </p>
              </div>

              <div className="grid gap-4 rounded-lg border border-white/[0.08] bg-[#12141a] p-5 sm:grid-cols-2 text-xs">
                <label>
                  <span className="text-zinc-400">Server host (loopback only)</span>
                  <input
                    type="text"
                    value={settings.serverHost}
                    onChange={(e) =>
                      void updateSettings({ serverHost: e.target.value || '127.0.0.1' })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
                <label>
                  <span className="text-zinc-400">Server port</span>
                  <input
                    type="number"
                    min={1024}
                    max={65535}
                    value={settings.serverPort}
                    onChange={(e) =>
                      void updateSettings({
                        serverPort: Number(e.target.value) || 47831,
                      })
                    }
                    className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 text-zinc-100"
                  />
                </label>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3 text-xs">
                <div className="flex items-center gap-2 font-medium text-zinc-100">
                  <KeyRound className="h-4 w-4 text-amber-400" />
                  <span>Manual Pairing Token</span>
                </div>
                <p className="text-zinc-400">
                  Optional: paste the token from <code>.cinemaflow-token</code> if automatic pairing was
                  restricted.
                </p>
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={manualTokenInput}
                    onChange={(e) => setManualTokenInput(e.target.value)}
                    placeholder="Paste 64-character hex pairing token"
                    className="flex-1 rounded border border-white/10 bg-[#090a0d] px-3 py-1.5 font-mono text-zinc-100"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void sendMsg<{ ok: boolean; message: string }>({
                        type: 'PAIR_SERVER',
                        manualToken: manualTokenInput,
                      }).then((r) => {
                        setManualTokenInput('');
                        void loadAll();
                        showToast(r.ok ? 'success' : 'error', r.message);
                      })
                    }
                    className="rounded bg-white/10 px-3 py-1.5 font-medium text-zinc-100 hover:bg-white/15"
                  >
                    Save token
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-[#12141a] p-5 space-y-3 text-xs">
                <label className="flex items-center justify-between">
                  <div>
                    <div className="font-medium text-zinc-100">Developer latency diagnostics</div>
                    <div className="text-[11px] text-zinc-400">
                      Display rolling median and p95 latency stages during active subtitle sessions (disabled by default).
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.subtitles.diagnosticsEnabled}
                    onChange={(e) =>
                      void updateSettings({
                        subtitles: {
                          ...settings.subtitles,
                          diagnosticsEnabled: e.target.checked,
                        },
                      })
                    }
                    className="h-4 w-4 accent-amber-500"
                  />
                </label>

                {settings.subtitles.diagnosticsEnabled && (
                  <div className="grid grid-cols-2 gap-2 border-t border-white/[0.06] pt-3 sm:grid-cols-3 text-[11px]">
                    <div>
                      <span className="text-zinc-500">Model / Mode: </span>
                      <span className="font-mono text-zinc-200">
                        {subtitleSession.diagnostics?.model || serverHealth.transcriptionModel} ({subtitleSession.diagnostics?.syncMode ?? settings.subtitles.syncMode})
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Chunk / Queue: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.chunkDurationMs ?? 100}ms / {subtitleSession.diagnostics?.audioQueueDurationMs ?? 0}ms
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Transport p50/p95: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.browserToBackendMedianMs ?? '—'} / {subtitleSession.diagnostics?.browserToBackendP95Ms ?? '—'} ms
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">First interim p50/p95: </span>
                      <span className="tabular-nums text-amber-300">
                        {subtitleSession.diagnostics?.firstInterimMedianMs ?? '—'} / {subtitleSession.diagnostics?.firstInterimP95Ms ?? '—'} ms
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Finalization p50/p95: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.finalizationMedianMs ?? '—'} / {subtitleSession.diagnostics?.finalizationP95Ms ?? '—'} ms
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Translation / Reconnects: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.translationMedianMs ?? '—'} ms / {subtitleSession.diagnostics?.reconnectCount ?? 0}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Render / Stabilization: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.renderMedianMs ?? '—'} / {subtitleSession.diagnostics?.stabilizationMedianMs ?? '—'} ms
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Updates / Revisions: </span>
                      <span className="tabular-nums text-zinc-200">
                        {subtitleSession.diagnostics?.captionUpdatesCount ?? 0} / {subtitleSession.diagnostics?.textRevisionCount ?? 0} ({subtitleSession.diagnostics?.previouslyVisibleWordsReplaced ?? 0} words)
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Audio Graph (Ctx/Out/Dup): </span>
                      <span className="tabular-nums text-emerald-300">
                        {subtitleSession.audioDiagnostics?.activeAudioContexts ?? 0} / {subtitleSession.audioDiagnostics?.audibleOutputPaths ?? 0} / {subtitleSession.audioDiagnostics?.duplicateStreamsDetected ?? 0}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between rounded-lg border border-rose-500/20 bg-rose-500/5 p-5 text-xs">
                <div>
                  <div className="font-medium text-rose-200">Reset all settings</div>
                  <div className="text-zinc-400">
                    Restores default ad-blocker rules, appearance settings, and usage statistics.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void sendMsg({ type: 'RESET_SETTINGS' }).then(() => {
                      void loadAll();
                      showToast('success', 'Settings reset to defaults.');
                    })
                  }
                  className="flex items-center gap-1.5 rounded border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 font-medium text-rose-200 hover:bg-rose-500/25"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset settings
                </button>
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}

