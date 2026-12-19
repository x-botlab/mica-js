import { describe, expect, it } from 'vitest';
import { rectsIntersect, selectMarqueeInstances, topViewRotationDeltaRad } from './viewport-utils';

describe('viewport selection helpers', () => {
  it('computes marquee rect intersections and additive Shift selection', () => {
    expect(
      rectsIntersect(
        { minX: 10, minY: 10, maxX: 50, maxY: 50 },
        { minX: 45, minY: 45, maxX: 80, maxY: 80 },
      ),
    ).toBe(true);
    expect(
      rectsIntersect(
        { minX: 10, minY: 10, maxX: 40, maxY: 40 },
        { minX: 45, minY: 45, maxX: 80, maxY: 80 },
      ),
    ).toBe(false);

    const items = [
      { id: 'a', bounds: { minX: 0, minY: 0, maxX: 30, maxY: 30 } },
      { id: 'b', bounds: { minX: 100, minY: 100, maxX: 140, maxY: 140 } },
      { id: 'c', bounds: undefined },
    ];
    // Inverted drag rectangle (max < min) still matches cleanly.
    expect(selectMarqueeInstances(items, { minX: 120, minY: 120, maxX: 80, maxY: 80 })).toEqual([
      'b',
    ]);
    expect(
      selectMarqueeInstances(items, { minX: 80, minY: 80, maxX: 120, maxY: 120 }, ['a'], true),
    ).toEqual(['a', 'b']);
  });
});

describe('topViewRotationDeltaRad', () => {
  it('computes 1:1 signed +Y polar angle deltas and rejects degenerate zero-radius points', () => {
    expect(topViewRotationDeltaRad(10, 20, 20, 20, 10, 10)).toBeCloseTo(Math.PI / 2);
    expect(topViewRotationDeltaRad(10, 20, 20, 20, 10, 30)).toBeCloseTo(-Math.PI / 2);
    expect(Math.abs(topViewRotationDeltaRad(0, 0, 15, 0, -15, 0)!)).toBeCloseTo(Math.PI);
    expect(topViewRotationDeltaRad(5, 5, 5, 5, 10, 5)).toBeUndefined();
    expect(topViewRotationDeltaRad(5, 5, 10, 5, 5, 5)).toBeUndefined();
  });
});
