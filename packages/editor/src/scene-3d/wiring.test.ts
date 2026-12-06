import { Box3, Vector3, type Curve } from 'three';
import { describe, expect, it } from 'vitest';
import { buildWirePath, shiftSegment } from './wiring';

const from = { position: new Vector3(0, 0, 0), normal: new Vector3(0, 0, 1) };
const to = { position: new Vector3(100, 0, 0), normal: new Vector3(0, 0, 1) };
const obstacle = {
  instance: 'block',
  box: new Box3(new Vector3(40, -10, -20), new Vector3(60, 20, 20)),
};

function sample(curve: Curve<Vector3>, count: number): Vector3[] {
  return Array.from({ length: count + 1 }, (_, index) => curve.getPointAt(index / count));
}

describe('wire routing', () => {
  it('lifts a right-angle route above obstacles and keeps both ends fixed', () => {
    const curve = buildWirePath(from, to, 'route-1', 100, [obstacle], 'a', 'b');
    for (const point of sample(curve, 400)) {
      if (point.x <= 40 || point.x >= 60 || point.z <= -20 || point.z >= 20) continue;
      expect(point.y).toBeGreaterThanOrEqual(20);
    }
    expect(curve.getPointAt(0).distanceTo(from.position)).toBeLessThan(0.01);
    expect(curve.getPointAt(1).distanceTo(to.position)).toBeLessThan(0.01);
  });

  it('runs horizontal legs along one height instead of sagging', () => {
    const curve = buildWirePath(from, to, 'route-2', 100, [], 'a', 'b');
    const middle = sample(curve, 400)
      .filter((point) => point.x > 3 && point.x < 97)
      .map((point) => point.y);
    expect(middle.length).toBeGreaterThan(0);
    for (const height of middle) expect(height).toBeCloseTo(middle[0] ?? 0, 2);
    expect(middle[0]).toBeGreaterThan(0);
  });

  it('passes under a floating obstacle instead of climbing over it', () => {
    const floating = {
      instance: 'block',
      box: new Box3(new Vector3(40, 100, -20), new Vector3(60, 140, 20)),
    };
    const curve = buildWirePath(from, to, 'route-3', 100, [floating], 'a', 'b');
    expect(curve.getPointAt(0.5).y).toBeLessThan(100);
  });

  it('keeps every manual waypoint and skips automatic avoidance', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 30, 10)];
    const tall = {
      instance: 'block',
      box: new Box3(new Vector3(40, -10, -20), new Vector3(60, 60, 20)),
    };
    const curve = buildWirePath(from, to, 'route-4', 100, [tall], 'a', 'b', waypoints);
    const points = sample(curve, 600);
    for (const waypoint of waypoints)
      expect(Math.min(...points.map((point) => point.distanceTo(waypoint)))).toBeLessThan(2.5);
    expect(Math.max(...points.map((point) => point.y))).toBeLessThan(40);
    expect(curve.getPointAt(0).distanceTo(from.position)).toBeLessThan(0.01);
    expect(curve.getPointAt(1).distanceTo(to.position)).toBeLessThan(0.01);
  });

  it('folds offsets smaller than the minimum plane width', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 32, 10)];
    const curve = buildWirePath(from, to, 'route-5', 100, [], 'a', 'b', waypoints);
    const middle = sample(curve, 400)
      .filter((point) => point.x > 5 && point.x < 55)
      .map((point) => point.y);
    expect(middle.length).toBeGreaterThan(0);
    for (const height of middle) expect(height).toBeCloseTo(middle[0] ?? 0, 1);
  });

  it('keeps offsets wider than the minimum plane width', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 40, 10)];
    const curve = buildWirePath(from, to, 'route-6', 100, [], 'a', 'b', waypoints);
    const middle = sample(curve, 400)
      .filter((point) => point.x > 5 && point.x < 95)
      .map((point) => point.y);
    expect(Math.max(...middle) - Math.min(...middle)).toBeGreaterThan(5);
  });
});

describe('segment dragging', () => {
  const corners = [
    new Vector3(0, 0, 0),
    new Vector3(0, 0, 10),
    new Vector3(10, 0, 10),
    new Vector3(10, 0, 20),
    new Vector3(0, 0, 20),
  ];

  it('moves a segment and absorbs the offset into parallel neighbours', () => {
    const moved = shiftSegment(corners, 1, 'z', 5);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [0, 0, 15],
      [10, 0, 15],
      [10, 0, 20],
      [0, 0, 20],
    ]);
  });

  it('inserts elbows when perpendicular neighbours cannot absorb the offset', () => {
    const shape = [
      new Vector3(0, 0, 0),
      new Vector3(10, 0, 0),
      new Vector3(10, 5, 0),
      new Vector3(10, 5, 10),
      new Vector3(0, 5, 10),
    ];
    const moved = shiftSegment(shape, 2, 'x', 3);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [10, 0, 0],
      [10, 5, 0],
      [13, 5, 0],
      [13, 5, 10],
      [0, 5, 10],
    ]);
  });

  it('inserts a node on both sides of a drag that has no parallel neighbour', () => {
    const shape = [
      new Vector3(0, 0, 0),
      new Vector3(0, 0, 10),
      new Vector3(10, 0, 10),
      new Vector3(10, 0, 20),
    ];
    const moved = shiftSegment(shape, 1, 'y', 5);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [0, 0, 10],
      [0, 5, 10],
      [10, 5, 10],
      [10, 0, 10],
      [10, 0, 20],
    ]);
  });

  it('rejects a drag that would move a fixed pad', () => {
    expect(shiftSegment(corners, 0, 'x', 5)).toBeUndefined();
    expect(shiftSegment(corners, 1, 'x', 5)).toBeUndefined();
  });
});
