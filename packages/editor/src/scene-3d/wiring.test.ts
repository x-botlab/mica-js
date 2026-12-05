import { Box3, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { buildWirePath } from './wiring';

const from = { position: new Vector3(0, 0, 0), normal: new Vector3(0, 0, 1) };
const to = { position: new Vector3(100, 0, 0), normal: new Vector3(0, 0, 1) };

describe('wire routing', () => {
  it('lifts the wire above an obstacle footprint instead of cutting through it', () => {
    const box = new Box3(new Vector3(40, -10, -20), new Vector3(60, 20, 20));
    const curve = buildWirePath(from, to, 'route-1', 100, [{ instance: 'block', box }], 'a', 'b');
    for (const point of curve.getPoints(96)) {
      if (point.x <= 40 || point.x >= 60 || point.z <= -20 || point.z >= 20) continue;
      expect(point.y).toBeGreaterThanOrEqual(20);
    }
    expect(curve.getPoint(0).distanceTo(from.position)).toBeLessThan(0.01);
    expect(curve.getPoint(1).distanceTo(to.position)).toBeLessThan(0.01);
  });

  it('leaves the wire untouched when the obstacle is not under its footprint', () => {
    const box = new Box3(new Vector3(40, 100, -20), new Vector3(60, 140, 20));
    const curve = buildWirePath(from, to, 'route-2', 100, [{ instance: 'block', box }], 'a', 'b');
    expect(curve.getPoint(0.5).y).toBeLessThan(0);
  });
});
