import { describe, expect, it } from 'vitest';
import { computeVisibleVideoBox } from '../../apps/extension/src/content/subtitle-overlay.js';

describe('computeVisibleVideoBox', () => {
  it('computes pillarboxed video bounds on an ultrawide fullscreen display', () => {
    // 2560x1080 ultrawide container displaying a 16:9 (1920x1080) movie
    const result = computeVisibleVideoBox({
      videoRect: { left: 0, top: 0, width: 2560, height: 1080 },
      videoWidth: 1920,
      videoHeight: 1080,
      objectFit: 'contain',
      boundsRect: { left: 0, top: 0, width: 2560, height: 1080 },
    });

    expect(Math.round(result.width)).toBe(1920);
    expect(Math.round(result.left)).toBe(320);
    expect(Math.round(result.top)).toBe(0);
    expect(Math.round(result.height)).toBe(1080);
  });

  it('computes letterboxed video bounds for cinemascope video inside 16:9 viewport', () => {
    // 1920x1080 screen displaying a 2.40:1 movie (1920x800)
    const result = computeVisibleVideoBox({
      videoRect: { left: 0, top: 0, width: 1920, height: 1080 },
      videoWidth: 1920,
      videoHeight: 800,
      objectFit: 'contain',
      boundsRect: { left: 0, top: 0, width: 1920, height: 1080 },
    });

    expect(Math.round(result.width)).toBe(1920);
    expect(Math.round(result.height)).toBe(800);
    expect(Math.round(result.top)).toBe(140);
  });

  it('preserves full container rect when object-fit is cover or fill', () => {
    const result = computeVisibleVideoBox({
      videoRect: { left: 0, top: 0, width: 2560, height: 1080 },
      videoWidth: 1920,
      videoHeight: 1080,
      objectFit: 'cover',
      boundsRect: { left: 0, top: 0, width: 2560, height: 1080 },
    });

    expect(result).toEqual({ left: 0, top: 0, width: 2560, height: 1080 });
  });

  it('falls back cleanly to boundsRect when videoRect is missing or tiny', () => {
    const fallback = { left: 10, top: 20, width: 1280, height: 720 };
    expect(
      computeVisibleVideoBox({
        videoRect: null,
        videoWidth: 0,
        videoHeight: 0,
        objectFit: 'contain',
        boundsRect: fallback,
      })
    ).toEqual(fallback);
  });
});

