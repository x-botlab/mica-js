import { describe, expect, it } from 'vitest';
import {
  orthoFrustum,
  orthoHeightFromPerspective,
  orthoVisibleHeight,
  perspectiveDistanceFromOrthoHeight,
} from './viewport-utils';

describe('viewport orthographic conversion helpers', () => {
  it('round-trips perspective distance and orthographic visible height within 1e-6', () => {
    for (const fovDeg of [28, 42, 60, 75]) {
      for (const distance of [15, 180, 640, 2_500]) {
        const height = orthoHeightFromPerspective(distance, fovDeg);
        const recovered = perspectiveDistanceFromOrthoHeight(height, fovDeg);
        expect(Math.abs(recovered - distance)).toBeLessThan(1e-6);
      }
    }
  });

  it('computes centered orthographic frustum across resize aspects with fallbacks', () => {
    expect(orthoFrustum(200, 16 / 9)).toEqual({
      left: (-100 * 16) / 9,
      right: (100 * 16) / 9,
      top: 100,
      bottom: -100,
    });
    expect(orthoFrustum(120, 0)).toEqual({
      left: -60,
      right: 60,
      top: 60,
      bottom: -60,
    });
    expect(orthoFrustum(120, Number.NaN)).toEqual({
      left: -60,
      right: 60,
      top: 60,
      bottom: -60,
    });
  });

  it('accounts for zoom in orthoVisibleHeight', () => {
    expect(orthoVisibleHeight({ top: 90, bottom: -90, zoom: 1 })).toBe(180);
    expect(orthoVisibleHeight({ top: 90, bottom: -90, zoom: 2.5 })).toBeCloseTo(72, 10);
  });
});
