import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SUBTITLE_APPEARANCE,
  splitSubtitleLines,
  type SubtitleAppearance,
  type SubtitleSettings,
} from '@cinemaflow/shared';
import { SmoothSlider } from './SmoothSlider.js';

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

const FONT_WEIGHT_LABELS: Record<400 | 500 | 600 | 700, string> = {
  400: 'Regular · 400',
  500: 'Medium · 500',
  600: 'Semibold · 600',
  700: 'Bold · 700',
};

interface SubtitleAppearanceEditorProps {
  persistedSubtitles: SubtitleSettings;
  onPreviewAppearance: (appearance: SubtitleAppearance, timingOffsetMs: number) => void;
  onPersistSubtitles: (subtitles: SubtitleSettings, toastMsg?: string) => Promise<void>;
}

export const SubtitleAppearanceEditor = memo(function SubtitleAppearanceEditor({
  persistedSubtitles,
  onPreviewAppearance,
  onPersistSubtitles,
}: SubtitleAppearanceEditorProps) {
  const [draft, setDraft] = useState<SubtitleSettings>(persistedSubtitles);
  const draftRef = useRef<SubtitleSettings>(persistedSubtitles);
  const dirtySeqRef = useRef(0);
  const lastCommittedSeqRef = useRef(0);
  const inFlightCommitRef = useRef(false);
  const pendingCommitToastRef = useRef<string | undefined>(undefined);
  const debounceTimerRef = useRef<number | null>(null);
  const previewRafRef = useRef<number | null>(null);
  const lastNonZeroShadowRef = useRef<number>(
    persistedSubtitles.appearance.textShadowIntensity > 0
      ? persistedSubtitles.appearance.textShadowIntensity
      : 1
  );

  // Sync from persisted props only when there are no pending local mutations
  useEffect(() => {
    if (dirtySeqRef.current === lastCommittedSeqRef.current && !inFlightCommitRef.current) {
      draftRef.current = persistedSubtitles;
      setDraft(persistedSubtitles);
    }
  }, [persistedSubtitles]);

  const schedulePreview = useCallback(() => {
    if (previewRafRef.current !== null) return;
    previewRafRef.current = requestAnimationFrame(() => {
      previewRafRef.current = null;
      const latest = draftRef.current;
      onPreviewAppearance(latest.appearance, latest.timingOffsetMs);
    });
  }, [onPreviewAppearance]);

  const flushPersist = useCallback(
    async (toastMsg?: string) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      if (toastMsg) {
        pendingCommitToastRef.current = toastMsg;
      }

      if (inFlightCommitRef.current) {
        return;
      }

      while (lastCommittedSeqRef.current < dirtySeqRef.current) {
        const targetSeq = dirtySeqRef.current;
        const snapshot = draftRef.current;
        const msg = pendingCommitToastRef.current;
        pendingCommitToastRef.current = undefined;
        inFlightCommitRef.current = true;
        try {
          await onPersistSubtitles(snapshot, msg);
          lastCommittedSeqRef.current = targetSeq;
        } finally {
          inFlightCommitRef.current = false;
        }
      }
    },
    [onPersistSubtitles]
  );

  useEffect(() => {
    const handleFlushOnExit = () => {
      if (lastCommittedSeqRef.current < dirtySeqRef.current) {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        void onPersistSubtitles(draftRef.current);
        lastCommittedSeqRef.current = dirtySeqRef.current;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleFlushOnExit();
      }
    };

    window.addEventListener('pagehide', handleFlushOnExit);
    window.addEventListener('beforeunload', handleFlushOnExit);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handleFlushOnExit);
      window.removeEventListener('beforeunload', handleFlushOnExit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (previewRafRef.current !== null) {
        cancelAnimationFrame(previewRafRef.current);
        previewRafRef.current = null;
      }
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [onPersistSubtitles]);

  const applyDraftUpdate = useCallback(
    (
      updater: (prev: SubtitleSettings) => SubtitleSettings,
      mode: 'drag' | 'commit',
      toastMsg?: string
    ) => {
      const next = updater(draftRef.current);
      draftRef.current = next;
      dirtySeqRef.current += 1;
      setDraft(next);
      schedulePreview();

      if (mode === 'commit') {
        void flushPersist(toastMsg);
        return;
      }

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void flushPersist();
      }, 150);
    },
    [flushPersist, schedulePreview]
  );

  const commitCurrentDraft = useCallback(() => {
    schedulePreview();
    void flushPersist();
  }, [flushPersist, schedulePreview]);

  const appearance = draft.appearance;
  const shadowIntensity = appearance.textShadow
    ? Math.max(0, Math.min(1, appearance.textShadowIntensity ?? 1))
    : 0;

  if (shadowIntensity > 0) {
    lastNonZeroShadowRef.current = shadowIntensity;
  }

  const previewOffsetPx = Math.max(
    6,
    Math.min(72, Math.round((appearance.verticalOffsetPx / 200) * 64 + 4))
  );

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-zinc-100">Subtitle appearance</h2>
        <p className="mt-1 text-xs text-zinc-400">
          Customize typography, background, positioning, and manual timing offset.
        </p>
      </div>

      {/* Live Preview */}
      <div
        data-testid="subtitle-live-preview-stage"
        style={{
          alignItems: appearance.position === 'top-center' ? 'flex-start' : 'flex-end',
          paddingTop: appearance.position === 'top-center' ? `${previewOffsetPx}px` : '16px',
          paddingBottom: appearance.position === 'bottom-center' ? `${previewOffsetPx}px` : '16px',
        }}
        className="relative flex h-48 justify-center overflow-hidden rounded-lg border border-white/[0.08] bg-gradient-to-b from-zinc-900 via-[#101218] to-black px-6"
      >
        <div className="pointer-events-none absolute top-3 left-3 rounded bg-black/50 px-2 py-0.5 text-[10px] text-zinc-400">
          Live Appearance Preview
        </div>
        <div
          data-testid="subtitle-live-preview-box"
          style={{
            fontFamily: appearance.fontFamily,
            fontSize: `${appearance.fontSizePx}px`,
            fontWeight: appearance.fontWeight,
            lineHeight: appearance.lineHeight,
            color: hexToRgba(appearance.textColor, appearance.textOpacity),
            backgroundColor: hexToRgba(appearance.backgroundColor, appearance.backgroundOpacity),
            textShadow:
              shadowIntensity > 0
                ? `0 1px ${Math.round(2 + shadowIntensity * 4)}px rgba(0, 0, 0, ${(0.92 * shadowIntensity).toFixed(2)}), 0 0 ${Math.round(shadowIntensity * 3)}px rgba(0, 0, 0, ${(0.85 * shadowIntensity).toFixed(2)})`
                : 'none',
            maxWidth: `${appearance.maxWidthPercent}%`,
          }}
          className="rounded-md px-3.5 py-1.5 text-center whitespace-pre-line"
        >
          {splitSubtitleLines('I wish we could stay here forever.', appearance.maxLines).join('\n')}
        </div>
      </div>

      <div className="grid gap-4 rounded-lg border border-white/[0.08] bg-[#12141a] p-5 sm:grid-cols-2">
        <SmoothSlider
          label="Font size"
          valueDisplay={`${appearance.fontSizePx}px`}
          min={14}
          max={56}
          step={1}
          value={appearance.fontSizePx}
          testId="slider-font-size"
          onChange={(fontSizePx) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, fontSizePx },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Font weight"
          valueDisplay={FONT_WEIGHT_LABELS[appearance.fontWeight] ?? String(appearance.fontWeight)}
          min={400}
          max={700}
          step={100}
          value={appearance.fontWeight}
          testId="slider-font-weight"
          onChange={(nextWeight) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: {
                  ...prev.appearance,
                  fontWeight: nextWeight as 400 | 500 | 600 | 700,
                },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Background opacity"
          valueDisplay={`${Math.round(appearance.backgroundOpacity * 100)}%`}
          min={0}
          max={100}
          step={1}
          value={Math.round(appearance.backgroundOpacity * 100)}
          testId="slider-bg-opacity"
          onChange={(pct) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, backgroundOpacity: pct / 100 },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Text opacity"
          valueDisplay={`${Math.round(appearance.textOpacity * 100)}%`}
          min={20}
          max={100}
          step={1}
          value={Math.round(appearance.textOpacity * 100)}
          testId="slider-text-opacity"
          onChange={(pct) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, textOpacity: pct / 100 },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Vertical offset"
          valueDisplay={`${appearance.verticalOffsetPx}px`}
          min={8}
          max={200}
          step={1}
          value={appearance.verticalOffsetPx}
          testId="slider-vertical-offset"
          onChange={(verticalOffsetPx) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, verticalOffsetPx },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Max width"
          valueDisplay={`${appearance.maxWidthPercent}%`}
          min={35}
          max={95}
          step={1}
          value={appearance.maxWidthPercent}
          testId="slider-max-width"
          onChange={(maxWidthPercent) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, maxWidthPercent },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Text shadow intensity"
          valueDisplay={shadowIntensity === 0 ? 'Off' : `${Math.round(shadowIntensity * 100)}%`}
          min={0}
          max={100}
          step={1}
          value={Math.round(shadowIntensity * 100)}
          testId="slider-text-shadow"
          onChange={(pct) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: {
                  ...prev.appearance,
                  textShadow: pct > 0,
                  textShadowIntensity: pct / 100,
                },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Line spacing"
          valueDisplay={`${appearance.lineHeight.toFixed(2)}×`}
          min={1.1}
          max={2.0}
          step={0.05}
          value={appearance.lineHeight}
          testId="slider-line-spacing"
          onChange={(lineHeight) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, lineHeight },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Max lines"
          valueDisplay={`${appearance.maxLines}`}
          min={1}
          max={4}
          step={1}
          value={appearance.maxLines}
          testId="slider-max-lines"
          onChange={(maxLines) =>
            applyDraftUpdate(
              (prev) => ({
                ...prev,
                appearance: { ...prev.appearance, maxLines },
              }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <SmoothSlider
          label="Timing sync"
          valueDisplay={draft.timingOffsetMs === 0 ? 'Automatic' : `${draft.timingOffsetMs} ms`}
          hint="In live mode, an earlier offset cannot show captions before Gemini generates them; in precision mode, offsets shift buffered cues."
          min={-5000}
          max={5000}
          step={100}
          value={draft.timingOffsetMs}
          testId="slider-timing-sync"
          headerRight={
            <button
              type="button"
              onClick={() =>
                applyDraftUpdate(
                  (prev) => ({ ...prev, timingOffsetMs: 0 }),
                  'commit'
                )
              }
              className="text-[11px] text-amber-400 hover:underline"
            >
              Reset to automatic
            </button>
          }
          onChange={(timingOffsetMs) =>
            applyDraftUpdate(
              (prev) => ({ ...prev, timingOffsetMs }),
              'drag'
            )
          }
          onCommit={commitCurrentDraft}
        />

        <label className="text-xs">
          <span className="text-zinc-400">Position</span>
          <select
            value={appearance.position}
            onChange={(e) =>
              applyDraftUpdate(
                (prev) => ({
                  ...prev,
                  appearance: {
                    ...prev.appearance,
                    position: e.target.value as 'bottom-center' | 'top-center',
                  },
                }),
                'commit'
              )
            }
            className="mt-1 w-full rounded border border-white/10 bg-[#090a0d] px-2.5 py-1.5 text-zinc-200"
          >
            <option value="bottom-center">Bottom center</option>
            <option value="top-center">Top center</option>
          </select>
        </label>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-2">
            <span className="text-zinc-400">Text</span>
            <input
              type="color"
              value={appearance.textColor}
              onChange={(e) =>
                applyDraftUpdate(
                  (prev) => ({
                    ...prev,
                    appearance: { ...prev.appearance, textColor: e.target.value },
                  }),
                  'drag'
                )
              }
              onBlur={commitCurrentDraft}
              className="h-7 w-10 rounded border border-white/10 bg-transparent"
            />
          </label>
          <label className="flex items-center gap-2">
            <span className="text-zinc-400">Background</span>
            <input
              type="color"
              value={appearance.backgroundColor}
              onChange={(e) =>
                applyDraftUpdate(
                  (prev) => ({
                    ...prev,
                    appearance: { ...prev.appearance, backgroundColor: e.target.value },
                  }),
                  'drag'
                )
              }
              onBlur={commitCurrentDraft}
              className="h-7 w-10 rounded border border-white/10 bg-transparent"
            />
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={appearance.textShadow}
              onChange={(e) =>
                applyDraftUpdate(
                  (prev) => ({
                    ...prev,
                    appearance: {
                      ...prev.appearance,
                      textShadow: e.target.checked,
                      textShadowIntensity: e.target.checked
                        ? lastNonZeroShadowRef.current > 0
                          ? lastNonZeroShadowRef.current
                          : 1
                        : 0,
                    },
                  }),
                  'commit'
                )
              }
              className="accent-amber-500"
            />
            <span className="text-zinc-300">Drop shadow</span>
          </label>
        </div>

        <div className="flex items-end justify-end sm:col-span-2">
          <button
            type="button"
            onClick={() =>
              applyDraftUpdate(
                (prev) => ({
                  ...prev,
                  timingOffsetMs: 0,
                  appearance: DEFAULT_SUBTITLE_APPEARANCE,
                }),
                'commit',
                'Reset subtitle appearance to defaults.'
              )
            }
            className="rounded border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/[0.06]"
          >
            Reset appearance
          </button>
        </div>
      </div>
    </section>
  );
});

