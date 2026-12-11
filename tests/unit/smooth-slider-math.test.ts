import { describe, expect, it } from 'vitest';
import {
  getStepDecimals,
  snapSliderValue,
  valueFromClientX,
} from '../../apps/extension/src/options/slider-math.js';

describe('SmoothSlider math helpers', () => {
  it('computes decimal precision cleanly', () => {
    expect(getStepDecimals(1)).toBe(0);
    expect(getStepDecimals(100)).toBe(0);
    expect(getStepDecimals(0.05)).toBe(2);
    expect(getStepDecimals(1e-3)).toBe(3);
  });

  it('snaps values cleanly without floating-point drift', () => {
    expect(snapSliderValue(1.43, 1.1, 2.0, 0.05)).toBe(1.45);
    expect(snapSliderValue(1.48, 1.1, 2.0, 0.05)).toBe(1.5);
    expect(snapSliderValue(0.5, 1.1, 2.0, 0.05)).toBe(1.1);
    expect(snapSliderValue(3.0, 1.1, 2.0, 0.05)).toBe(2.0);
    expect(snapSliderValue(-5200, -5000, 5000, 100)).toBe(-5000);
    expect(snapSliderValue(Number.NaN, 14, 56, 1)).toBe(14);
  });

  it('maps clientX coordinates accurately and clamps outside track bounds', () => {
    const rect = { left: 100, width: 200 };
    expect(valueFromClientX(100, rect, 14, 56, 1)).toBe(14);
    expect(valueFromClientX(200, rect, 14, 56, 1)).toBe(35);
    expect(valueFromClientX(300, rect, 14, 56, 1)).toBe(56);

    // Dragging past left/right boundaries clamps cleanly
    expect(valueFromClientX(20, rect, 14, 56, 1)).toBe(14);
    expect(valueFromClientX(450, rect, 14, 56, 1)).toBe(56);

    // Zero-width element falls back safely to min
    expect(valueFromClientX(150, { left: 100, width: 0 }, 8, 200, 1)).toBe(8);
  });
});

