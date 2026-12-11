import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  TRANSLATION_TARGET_LANGUAGES,
  type ExtensionSettings,
} from '@cinemaflow/shared';
import {
  AlertCircle,
  Captions,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Film,
  Globe,
  Link2,
  Minus,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Upload,
} from 'lucide-react';
import type { PopupStateSnapshot, RuntimeMessage } from '../shared/chrome-messages.js';
import { SUBTITLE_STATUS_META } from '../shared/status-meta.js';

async function sendMessage<T>(msg: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 disabled:cursor-not-allowed disabled:opacity-40 ${
        checked
          ? 'border-amber-500/60 bg-amber-500/90'
          : 'border-white/10 bg-zinc-800'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-zinc-950 transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

export function PopupApp() {
  const [snapshot, setSnapshot] = useState<PopupStateSnapshot | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nativeHostSetupMissing, setNativeHostSetupMissing] = useState(false);
  const [engineBusy, setEngineBusy] = useState<'starting' | 'stopping' | null>(null);
  const [copiedSetupCmd, setCopiedSetupCmd] = useState(false);
  const [showConsentModal, setShowConsentModal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [titleQuery, setTitleQuery] = useState('');
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const refreshState = useCallback(async () => {
    try {
      const res = await sendMessage<{ ok: boolean; state?: PopupStateSnapshot }>({
        type: 'GET_STATE',
      });
      if (res?.ok && res.state) {
        setSnapshot(res.state);
      }
    } catch {
      // ignore transient wakeup error
    }
  }, []);

  useEffect(() => {
    void refreshState();
    const timer = window.setInterval(() => {
      void refreshState();
    }, 900);
    return () => window.clearInterval(timer);
  }, [refreshState]);

  const detectedMovieTitle = snapshot?.subtitleSession.movieIdentity?.title ?? '';
  useEffect(() => {
    setTitleQuery(detectedMovieTitle);
  }, [detectedMovieTitle]);

  const updateSettings = async (patch: Partial<ExtensionSettings>) => {
    setActionError(null);
    await sendMessage({ type: 'UPDATE_SETTINGS', patch });
    await refreshState();
  };

  const openOptions = (hash?: string) => {
    const url = chrome.runtime.getURL(`options.html${hash ? `#${hash}` : ''}`);
    void chrome.tabs.create({ url });
  };

  const handleToggleSubtitles = async () => {
    if (!snapshot) return;
    setActionError(null);

    if (snapshot.subtitleSession.active) {
      setBusy(true);
      try {
        await sendMessage({ type: 'STOP_SUBTITLES' });
        await refreshState();
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!snapshot.settings.subtitles.googleAudioConsentAccepted) {
      setShowConsentModal(true);
      return;
    }

    await startSubtitlesNow();
  };

  const handleFindAndSync = async (confirmedTitle?: string) => {
    if (!snapshot) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendMessage<{
        ok: boolean;
        error?: string;
        needsConfirmation?: boolean;
      }>({
        type: 'FIND_AND_SYNC_SUBTITLES',
        tabId: snapshot.currentTab.id ?? undefined,
        userConfirmedTitle: confirmedTitle || undefined,
      });
      if (!res.ok && res.error) {
        setActionError(res.error);
      }
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleImportFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !snapshot) return;
    if (file.size > 2 * 1024 * 1024) {
      setActionError('Subtitle file must be smaller than 2 MB.');
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'IMPORT_SUBTITLE_FILE',
        fileName: file.name,
        rawBase64: btoa(binary),
        language:
          snapshot.settings.subtitles.targetLanguage !== 'none'
            ? snapshot.settings.subtitles.targetLanguage
            : 'en',
      });
      if (!res.ok && res.error) {
        setActionError(res.error);
      }
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleExportSrt = async () => {
    const res = await sendMessage<{
      ok: boolean;
      content?: string;
      fileName?: string;
      error?: string;
    }>({
      type: 'EXPORT_ACTIVE_SUBTITLES',
      format: 'srt',
    });
    if (!res.ok || !res.content) {
      setActionError(res.error ?? 'Could not export subtitles.');
      return;
    }
    const blob = new Blob([res.content], { type: 'application/x-subrip;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = res.fileName || 'cinemaflow-subtitles.srt';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleSwitchCandidate = async (candidateId: string) => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'SWITCH_SUBTITLE_CANDIDATE',
        candidateId,
      });
      if (!res.ok && res.error) setActionError(res.error);
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyTimingNow = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'VERIFY_SUBTITLE_ALIGNMENT_NOW',
        forceSemantic: true,
      });
      if (!res.ok && res.error) setActionError(res.error);
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const startSubtitlesNow = async () => {
    if (!snapshot) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'START_SUBTITLES',
        tabId: snapshot.currentTab.id ?? undefined,
      });
      if (!res.ok && res.error) {
        setActionError(res.error);
      }
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptConsentAndStart = async () => {
    if (!snapshot) return;
    setShowConsentModal(false);
    await updateSettings({
      subtitles: {
        ...snapshot.settings.subtitles,
        googleAudioConsentAccepted: true,
      },
    });
    await startSubtitlesNow();
  };

  const handlePairServer = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendMessage<{ ok: boolean; message: string }>({ type: 'PAIR_SERVER' });
      if (!res.ok) {
        setActionError(res.message);
      }
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleStartEngine = async () => {
    setEngineBusy('starting');
    setActionError(null);
    setNativeHostSetupMissing(false);
    try {
      const res = await sendMessage<{
        ok: boolean;
        nativeHostMissing?: boolean;
        error?: string;
      }>({ type: 'START_BACKEND_ENGINE' });
      if (!res.ok) {
        if (res.nativeHostMissing) {
          setNativeHostSetupMissing(true);
        }
        setActionError(res.error ?? 'Could not start subtitle engine.');
      }
      await refreshState();
    } finally {
      setEngineBusy(null);
    }
  };

  const handleStopEngine = async () => {
    setEngineBusy('stopping');
    setActionError(null);
    try {
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'STOP_BACKEND_ENGINE',
      });
      if (!res.ok && res.error) {
        setActionError(res.error);
      }
      await refreshState();
    } finally {
      setEngineBusy(null);
    }
  };

  const handleCopySetupCommand = (extensionId: string) => {
    const cmd = `.\\scripts\\install-native-host.ps1 -ExtensionId ${extensionId}`;
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedSetupCmd(true);
      window.setTimeout(() => setCopiedSetupCmd(false), 2000);
    });
  };

  if (!snapshot) {
    return (
      <div className="flex h-[520px] w-[380px] items-center justify-center bg-[#0b0c10] text-xs text-zinc-400">
        Loading CinemaFlow...
      </div>
    );
  }

  const { settings, stats, subtitleSession, serverHealth, nativeEngine, currentTab } = snapshot;
  const domain = currentTab.domain;
  const totalBlockedCount =
    stats.measurementMode === 'unavailable'
      ? null
      : stats.totalAdsBlocked + stats.totalTrackersBlocked + stats.totalPopupsBlocked;
  const isProtected =
    currentTab.supported && settings.adblock.globalEnabled && !currentTab.allowlisted;
  const isEngineStarting = engineBusy === 'starting' || nativeEngine.starting;
  const isEngineStopping = engineBusy === 'stopping';

  const effectiveStatus =
    !serverHealth.online && !subtitleSession.active && subtitleSession.status === 'ready'
      ? 'backend_unavailable'
      : subtitleSession.status;
  const statusMeta = SUBTITLE_STATUS_META[effectiveStatus];

  const engineLabel =
    subtitleSession.sourceKind === 'downloaded_subtitle'
      ? 'OpenSubtitles'
      : subtitleSession.sourceKind === 'imported_subtitle'
        ? 'Imported File'
        : subtitleSession.sourceKind === 'native_track'
          ? 'Movie Track'
          : subtitleSession.sourceKind === 'cache'
            ? 'Cached Sync'
            : subtitleSession.mode === 'precision' ||
                subtitleSession.sourceKind === 'gemini_transcribe'
              ? 'Gemini Transcribe'
              : 'Gemini Live';

  const isExternalSubtitleTrack =
    subtitleSession.sourceKind === 'downloaded_subtitle' ||
    subtitleSession.sourceKind === 'imported_subtitle' ||
    (subtitleSession.sourceKind === 'cache' && Boolean(subtitleSession.movieIdentity));

  const syncStageLabels: Record<string, string> = {
    identifying_movie: 'Identifying movie',
    searching_subtitles: 'Searching subtitles',
    downloading: 'Downloading',
    checking_timing: 'Checking timing',
    synchronizing: 'Synchronizing',
    subtitles_ready: 'Subtitles ready',
    timing_verified: 'Timing verified',
    timing_unverified: 'Exact timing not yet verified',
    no_subtitles_found: 'No suitable subtitles found',
    ai_live_active: 'AI live transcription active',
    needs_title_confirmation: 'Confirm movie title',
  };

  return (
    <div className="w-[380px] bg-[#0b0c10] text-zinc-100 select-none">
      {/* Header */}
      <header className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-400">
            <Film className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-semibold tracking-tight text-zinc-100">CinemaFlow</h1>
              <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
                {subtitleSession.active ? 'Live' : settings.adblock.globalEnabled ? 'Active' : 'Idle'}
              </span>
            </div>
            <p className="text-[11px] text-zinc-500">Personal cinema companion</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => openOptions('general')}
          aria-label="Open settings"
          className="rounded-md border border-white/[0.08] bg-white/[0.03] p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.08] hover:text-zinc-100"
        >
          <Settings className="h-4 w-4" />
        </button>
      </header>

      <main className="space-y-3 p-3.5">
        {/* Current Website */}
        <section className="rounded-lg border border-white/[0.08] bg-[#13151b] px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <Globe className="h-4 w-4 shrink-0 text-zinc-400" />
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-zinc-100">
                  {domain ?? 'Browser page'}
                </div>
                <div className="flex items-center gap-1.5 text-[11px]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      !currentTab.supported
                        ? 'bg-zinc-500'
                        : isProtected
                          ? 'bg-emerald-400'
                          : 'bg-amber-400'
                    }`}
                  />
                  <span className="text-zinc-400">
                    {!currentTab.supported
                      ? 'Unsupported page'
                      : !settings.adblock.globalEnabled
                        ? 'Global protection off'
                        : currentTab.allowlisted
                          ? 'Allowlisted (protection paused)'
                          : 'Protected'}
                  </span>
                </div>
              </div>
            </div>

            {currentTab.supported && domain && (
              <div className="flex shrink-0 items-center gap-1.5">
                {!currentTab.allowlisted && settings.adblock.globalEnabled && (
                  <button
                    type="button"
                    title="Block unexpected script-created tabs and focus hijacking on this website"
                    onClick={() => {
                      void sendMessage({
                        type: 'TOGGLE_SITE_STRICT_POPUPS',
                        domain,
                        enabled: !currentTab.strictPopups,
                      }).then(() => refreshState());
                    }}
                    className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      currentTab.strictPopups
                        ? 'border-amber-500/50 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                        : 'border-white/10 bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200'
                    }`}
                  >
                    {currentTab.strictPopups ? 'Strict: ON' : 'Strict'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    void sendMessage({
                      type: 'TOGGLE_SITE_ALLOWLIST',
                      domain,
                      allowlisted: !currentTab.allowlisted,
                    }).then(() => refreshState());
                  }}
                  className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    currentTab.allowlisted
                      ? 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                      : 'border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.08]'
                  }`}
                >
                  {currentTab.allowlisted ? 'Enable site' : 'Pause site'}
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Ad Protection (compact master control) */}
        <section className="rounded-lg border border-white/[0.08] bg-[#13151b] px-3.5 py-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {settings.adblock.globalEnabled ? (
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
              ) : (
                <ShieldAlert className="h-4 w-4 text-zinc-500" />
              )}
              <span className="text-xs font-semibold text-zinc-100">Ad protection</span>
              {totalBlockedCount !== null && (
                <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-400">
                  {totalBlockedCount} blocked
                </span>
              )}
            </div>
            <Toggle
              label="Toggle global ad blocking"
              checked={settings.adblock.globalEnabled}
              onChange={(globalEnabled) =>
                void updateSettings({
                  adblock: { ...settings.adblock, globalEnabled },
                })
              }
            />
          </div>
        </section>

        {/* Subtitles (minimal, focused) */}
        <section className="rounded-lg border border-white/[0.08] bg-[#13151b] p-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Captions className="h-4 w-4 text-amber-400" />
              <span className="text-xs font-semibold text-zinc-100">AI subtitles</span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
              <span className={statusMeta.textClass}>{statusMeta.label}</span>
            </div>
          </div>

          {/* Language + size + visibility in one clean row */}
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <select
              aria-label="Subtitle language"
              value={settings.subtitles.targetLanguage}
              onChange={(e) =>
                void updateSettings({
                  subtitles: { ...settings.subtitles, targetLanguage: e.target.value },
                })
              }
              className="min-w-0 flex-1 rounded border border-white/10 bg-[#0e1015] px-2 py-1 text-xs text-zinc-200 focus:border-amber-500/60 focus:outline-none"
            >
              {TRANSLATION_TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.name}
                </option>
              ))}
            </select>

            <div className="flex shrink-0 items-center gap-1 text-[11px]">
              <button
                type="button"
                aria-label="Decrease subtitle size"
                onClick={() =>
                  void sendMessage({ type: 'ADJUST_SUBTITLE_SIZE', deltaPx: -2 }).then(() =>
                    refreshState()
                  )
                }
                className="rounded border border-white/10 bg-white/[0.04] p-1 text-zinc-300 hover:bg-white/[0.1]"
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="w-8 text-center tabular-nums text-zinc-200">
                {settings.subtitles.appearance.fontSizePx}px
              </span>
              <button
                type="button"
                aria-label="Increase subtitle size"
                onClick={() =>
                  void sendMessage({ type: 'ADJUST_SUBTITLE_SIZE', deltaPx: 2 }).then(() =>
                    refreshState()
                  )
                }
                className="rounded border border-white/10 bg-white/[0.04] p-1 text-zinc-300 hover:bg-white/[0.1]"
              >
                <Plus className="h-3 w-3" />
              </button>
              <button
                type="button"
                aria-label={settings.subtitles.subtitlesVisible ? 'Hide subtitles' : 'Show subtitles'}
                onClick={() =>
                  void sendMessage({ type: 'TOGGLE_SUBTITLE_VISIBILITY' }).then(() =>
                    refreshState()
                  )
                }
                className="ml-0.5 rounded border border-white/10 bg-white/[0.04] p-1 text-zinc-300 hover:bg-white/[0.1]"
              >
                {settings.subtitles.subtitlesVisible ? (
                  <Eye className="h-3 w-3" />
                ) : (
                  <EyeOff className="h-3 w-3 text-zinc-500" />
                )}
              </button>
            </div>
          </div>

          {/* Unified error or active sync status banner */}
          {(actionError ||
            (subtitleSession.statusMessage &&
              (effectiveStatus === 'error' ||
                effectiveStatus === 'backend_unavailable' ||
                effectiveStatus === 'api_limit_reached' ||
                effectiveStatus === 'no_speech'))) ? (
            <div className="mt-2.5 flex items-start gap-1.5 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span>{actionError ?? subtitleSession.statusMessage}</span>
            </div>
          ) : (
            ((subtitleSession.syncStage && subtitleSession.syncStage !== 'idle') ||
              subtitleSession.active) && (
              <div className="mt-2.5 rounded border border-white/10 bg-[#0e1015] px-2.5 py-1.5 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-amber-300">
                    {subtitleSession.syncStage && subtitleSession.syncStage !== 'idle'
                      ? syncStageLabels[subtitleSession.syncStage] ?? subtitleSession.syncStage
                      : engineLabel}
                  </span>
                  {subtitleSession.movieIdentity?.title && (
                    <span className="truncate text-[10px] text-zinc-400">
                      {subtitleSession.movieIdentity.title}
                    </span>
                  )}
                </div>
                {(subtitleSession.syncDetail || subtitleSession.statusMessage) && (
                  <div className="mt-0.5 text-[10px] text-zinc-400">
                    {subtitleSession.syncDetail ?? subtitleSession.statusMessage}
                  </div>
                )}
              </div>
            )
          )}

          {(subtitleSession.needsTitleConfirmation ||
            subtitleSession.syncStage === 'no_subtitles_found') &&
            !subtitleSession.active && (
            <div className="mt-2 flex items-center gap-1.5">
              <input
                type="text"
                value={titleQuery}
                onChange={(e) => setTitleQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && titleQuery.trim()) {
                    void handleFindAndSync(titleQuery.trim());
                  }
                }}
                placeholder="Confirm movie or series title..."
                className="min-w-0 flex-1 rounded border border-amber-500/40 bg-[#0e1015] px-2 py-1 text-xs text-zinc-100 focus:border-amber-400 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !titleQuery.trim()}
                onClick={() => void handleFindAndSync(titleQuery.trim())}
                className="shrink-0 rounded bg-amber-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
              >
                Search
              </button>
            </div>
          )}

          {/* Primary Start / Stop CTA */}
          {subtitleSession.active ? (
            <div className="mt-3 space-y-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleToggleSubtitles()}
                className="flex w-full items-center justify-center gap-2 rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Stop subtitles
              </button>

              {isExternalSubtitleTrack && (
                <div className="space-y-1.5">
                  {subtitleSession.candidates && subtitleSession.candidates.length > 1 && (
                    <select
                      aria-label="Subtitle release candidate"
                      value={subtitleSession.selectedCandidate?.id ?? ''}
                      disabled={busy}
                      onChange={(e) => void handleSwitchCandidate(e.target.value)}
                      className="w-full rounded border border-white/10 bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-200 focus:border-amber-500/60 focus:outline-none"
                    >
                      {subtitleSession.candidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.releaseName || c.fileName} ({Math.round(c.confidence * 100)}%)
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleVerifyTimingNow()}
                      className="flex items-center justify-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-white/[0.08] disabled:opacity-50"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Verify Sync
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleExportSrt()}
                      className="flex items-center justify-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-white/[0.08] disabled:opacity-50"
                    >
                      <Download className="h-3 w-3" />
                      Export SRT
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="mt-3 space-y-1.5">
              <button
                type="button"
                disabled={busy || !currentTab.supported}
                onClick={() => void handleFindAndSync()}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-amber-500 px-3 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Search className="h-3.5 w-3.5" />
                Find & Sync Subtitles
              </button>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busy || !currentTab.supported}
                  onClick={() => void handleToggleSubtitles()}
                  className="flex items-center justify-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-3 w-3 fill-current" />
                  Generate Subtitles
                </button>
                <button
                  type="button"
                  disabled={busy || !currentTab.supported}
                  onClick={() => importInputRef.current?.click()}
                  className="flex items-center justify-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Upload className="h-3 w-3" />
                  Import Subtitle File
                </button>
              </div>
              <input
                ref={importInputRef}
                type="file"
                accept=".srt,.vtt,.ass,.ssa"
                className="hidden"
                onChange={(e) => void handleImportFileChange(e)}
              />
            </div>
          )}

          {/* Subtitle engine control */}
          <div className="mt-2.5 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    isEngineStarting || isEngineStopping
                      ? 'animate-pulse bg-amber-400'
                      : serverHealth.online && serverHealth.configured
                        ? 'bg-emerald-400'
                        : serverHealth.online
                          ? 'bg-amber-400'
                          : 'bg-rose-400'
                  }`}
                />
                <span className="text-zinc-400">
                  Subtitle engine:{' '}
                  <span className="font-medium text-zinc-200">
                    {isEngineStarting
                      ? 'Starting...'
                      : isEngineStopping
                        ? 'Stopping...'
                        : !serverHealth.online
                          ? 'Offline'
                          : !serverHealth.configured
                            ? 'Missing API key'
                            : !settings.pairingToken
                              ? 'Pairing needed'
                              : 'Running'}
                  </span>
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {!serverHealth.online && (
                  <button
                    type="button"
                    data-testid="start-engine-btn"
                    disabled={isEngineStarting}
                    onClick={() => void handleStartEngine()}
                    className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 transition-colors hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Power className="h-3 w-3" />
                    {isEngineStarting ? 'Starting...' : 'Start Engine'}
                  </button>
                )}

                {serverHealth.online && !settings.pairingToken && (
                  <button
                    type="button"
                    onClick={() => void handlePairServer()}
                    className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300 hover:bg-amber-500/20"
                  >
                    <Link2 className="h-3 w-3" />
                    Pair
                  </button>
                )}

                {serverHealth.online && (
                  <button
                    type="button"
                    data-testid="stop-engine-btn"
                    disabled={isEngineStopping}
                    onClick={() => void handleStopEngine()}
                    className="rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-medium text-zinc-300 transition-colors hover:bg-white/[0.1] hover:text-zinc-100 disabled:opacity-50"
                  >
                    Stop
                  </button>
                )}
              </div>
            </div>

            {!serverHealth.online &&
              (nativeHostSetupMissing ||
                (nativeEngine.hostChecked && !nativeEngine.hostInstalled)) && (
                <div
                  data-testid="native-host-setup-hint"
                  className="rounded border border-white/10 bg-[#0e1015] px-2.5 py-2 text-[10px] text-zinc-400"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span>One-time Windows setup required for 1-click launch:</span>
                    <button
                      type="button"
                      onClick={() => handleCopySetupCommand(nativeEngine.extensionId)}
                      className="flex shrink-0 items-center gap-1 rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-200 hover:bg-white/[0.1]"
                    >
                      {copiedSetupCmd ? (
                        <>
                          <Check className="h-2.5 w-2.5 text-emerald-400" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-2.5 w-2.5" />
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                  <code className="mt-1 block truncate font-mono text-[9.5px] text-amber-300/90">
                    {`.\\scripts\\install-native-host.ps1 -ExtensionId ${nativeEngine.extensionId}`}
                  </code>
                </div>
              )}
          </div>
        </section>
      </main>

      {/* Minimal Footer */}
      <footer className="flex items-center justify-between border-t border-white/[0.08] px-4 py-2 text-[11px] text-zinc-400">
        <span className="text-zinc-500">{isExternalSubtitleTrack ? engineLabel : 'CinemaFlow'}</span>
        <button
          type="button"
          onClick={() => openOptions('appearance')}
          className="flex items-center gap-1.5 transition-colors hover:text-zinc-100"
        >
          <Settings className="h-3.5 w-3.5" />
          <span>Settings & Appearance</span>
        </button>
      </footer>

      {/* First-time audio transmission disclosure modal */}
      {showConsentModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full rounded-lg border border-white/15 bg-[#13151b] p-4 shadow-2xl">
            <div className="flex items-center gap-2 text-amber-400">
              <Shield className="h-4 w-4" />
              <h2 className="text-xs font-semibold text-zinc-100">Audio Processing Notice</h2>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-zinc-300">
              When you generate AI subtitles, CinemaFlow captures audio exclusively from the active
              browser tab and sends it through your local server (`127.0.0.1`) to Google&apos;s Gemini
              API for speech recognition and optional translation.
            </p>
            <p className="mt-2 text-[11px] leading-relaxed text-zinc-400">
              Raw movie audio is never stored to disk, and your Gemini API key stays on your local
              machine. AI transcription is cloud-processed by Google and subject to your API project
              terms.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowConsentModal(false)}
                className="rounded border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/[0.06]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleAcceptConsentAndStart()}
                className="rounded bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
              >
                Continue & Generate
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

