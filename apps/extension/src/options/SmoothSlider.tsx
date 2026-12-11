import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { snapSliderValue, valueFromClientX } from './slider-math.js';

export interface SmoothSliderProps {
  label: string;
  valueDisplay: string;
  hint?: string;
  headerRight?: ReactNode;
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
}

export function SmoothSlider({
  label,
  valueDisplay,
  hint,
  headerRight,
  min,
  max,
  step = 1,
  value,
  onChange,
  onCommit,
  disabled = false,
  ariaLabel,
  testId,
}: SmoothSliderProps) {
  const labelId = useId();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const latestValueRef = useRef<number>(value);
  const onChangeRef = useRef(onChange);
  const onCommitRef = useRef(onCommit);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  onChangeRef.current = onChange;
  onCommitRef.current = onCommit;

  if (!isDragging) {
    latestValueRef.current = value;
  }

  const computeFromClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el) return latestValueRef.current;
      return valueFromClientX(clientX, el.getBoundingClientRect(), min, max, step);
    },
    [min, max, step]
  );

  const emitChange = useCallback((nextValue: number) => {
    if (nextValue !== latestValueRef.current) {
      latestValueRef.current = nextValue;
      onChangeRef.current(nextValue);
    }
  }, []);

  const finishInteraction = useCallback(() => {
    if (activePointerIdRef.current === null && !cleanupWindowListenersRef.current) return;
    const pointerId = activePointerIdRef.current;
    activePointerIdRef.current = null;
    if (cleanupWindowListenersRef.current) {
      cleanupWindowListenersRef.current();
      cleanupWindowListenersRef.current = null;
    }
    const el = trackRef.current;
    if (el && pointerId !== null) {
      try {
        if (el.hasPointerCapture?.(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if capture was already released
      }
    }
    setIsDragging(false);
    onCommitRef.current?.(latestValueRef.current);
  }, []);

  useEffect(() => {
    return () => {
      if (cleanupWindowListenersRef.current) {
        cleanupWindowListenersRef.current();
        cleanupWindowListenersRef.current = null;
      }
    };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    e.preventDefault();
    const el = trackRef.current;
    if (!el) return;

    el.focus({ preventScroll: true });
    activePointerIdRef.current = e.pointerId;
    setIsDragging(true);

    const next = computeFromClientX(e.clientX);
    emitChange(next);

    let captured = false;
    try {
      if (typeof el.setPointerCapture === 'function') {
        el.setPointerCapture(e.pointerId);
        captured = el.hasPointerCapture ? el.hasPointerCapture(e.pointerId) : true;
      }
    } catch {
      captured = false;
    }

    if (!captured) {
      const onWindowMove = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== activePointerIdRef.current) return;
        emitChange(computeFromClientX(ev.clientX));
      };
      const onWindowUp = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== activePointerIdRef.current) return;
        emitChange(computeFromClientX(ev.clientX));
        finishInteraction();
      };
      window.addEventListener('pointermove', onWindowMove);
      window.addEventListener('pointerup', onWindowUp);
      window.addEventListener('pointercancel', onWindowUp);
      cleanupWindowListenersRef.current = () => {
        window.removeEventListener('pointermove', onWindowMove);
        window.removeEventListener('pointerup', onWindowUp);
        window.removeEventListener('pointercancel', onWindowUp);
      };
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    emitChange(computeFromClientX(e.clientX));
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    emitChange(computeFromClientX(e.clientX));
    finishInteraction();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const largeStep = Math.max(step, snapSliderValue((max - min) * 0.1, 0, max - min, step) || step);
    let next: number | null = null;

    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        next = snapSliderValue(value + step, min, max, step);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        next = snapSliderValue(value - step, min, max, step);
        break;
      case 'PageUp':
        next = snapSliderValue(value + largeStep, min, max, step);
        break;
      case 'PageDown':
        next = snapSliderValue(value - largeStep, min, max, step);
        break;
      case 'Home':
        next = min;
        break;
      case 'End':
        next = max;
        break;
      default:
        return;
    }

    e.preventDefault();
    latestValueRef.current = next;
    if (next !== value) {
      onChangeRef.current(next);
    }
    onCommitRef.current?.(next);
  };

  const safeValue = snapSliderValue(value, min, max, step);
  const percent = max > min ? Math.max(0, Math.min(100, ((safeValue - min) / (max - min)) * 100)) : 0;

  return (
    <div className="select-none text-xs">
      <div className="flex items-center justify-between gap-2">
        <span id={labelId} className="text-zinc-400">
          {label} <span className="tabular-nums text-zinc-200">({valueDisplay})</span>
        </span>
        {headerRight}
      </div>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel ?? label}
        aria-labelledby={ariaLabel ? undefined : labelId}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={safeValue}
        aria-valuetext={valueDisplay}
        aria-disabled={disabled}
        data-testid={testId}
        data-dragging={isDragging ? 'true' : 'false'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={() => {
          if (activePointerIdRef.current !== null && !cleanupWindowListenersRef.current) {
            finishInteraction();
          }
        }}
        onKeyDown={handleKeyDown}
        className={`relative mt-1.5 flex h-6 w-full touch-none items-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 ${
          disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
        }`}
      >
        <div className="pointer-events-none relative h-1.5 w-full overflow-hidden rounded-full bg-white/10">
          <div
            data-slider-fill="true"
            style={{ width: `${percent}%` }}
            className="h-full rounded-full bg-amber-500"
          />
        </div>
        <div
          data-slider-thumb="true"
          style={{ left: `${percent}%` }}
          className={`pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/90 bg-amber-400 shadow ${
            isDragging ? 'scale-110 ring-4 ring-amber-500/25' : ''
          }`}
        />
      </div>

      {hint && <span className="mt-0.5 block text-[10px] text-zinc-500">{hint}</span>}
    </div>
  );
}
