export function getStepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const text = step.toString().toLowerCase();
  if (text.includes('e-')) {
    const exp = Number.parseInt(text.split('e-')[1] ?? '0', 10);
    return Number.isFinite(exp) ? exp : 0;
  }
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

export function snapSliderValue(raw: number, min: number, max: number, step: number): number {
  if (!Number.isFinite(raw)) return min;
  const clamped = Math.max(min, Math.min(max, raw));
  const safeStep = step > 0 ? step : 1;
  const stepped = min + Math.round((clamped - min) / safeStep) * safeStep;
  const bounded = Math.max(min, Math.min(max, stepped));
  const decimals = Math.max(getStepDecimals(safeStep), getStepDecimals(min));
  if (decimals === 0) return Math.round(bounded);
  const factor = 10 ** Math.min(6, decimals);
  return Math.round(bounded * factor) / factor;
}

export function valueFromClientX(
  clientX: number,
  rect: { left: number; width: number },
  min: number,
  max: number,
  step: number
): number {
  if (rect.width <= 0 || max <= min) return min;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return snapSliderValue(min + ratio * (max - min), min, max, step);
}

