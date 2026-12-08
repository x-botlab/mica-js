import { Box3, BufferAttribute, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  RIBBON_HALF_THICKNESS_MM,
  RIBBON_HALF_WIDTH_MM,
  RIBBON_STUB_MM,
  RibbonWireSim,
  createRibbonBufferGeometry,
  updateRibbonBufferGeometry,
  type RibbonAnchor,
} from './wire-ribbon';

function anchor(
  pos: readonly [number, number, number],
  normal: readonly [number, number, number] = [0, 1, 0],
  tangent: readonly [number, number, number] = [1, 0, 0],
): RibbonAnchor {
  return {
    position: new Vector3(...pos),
    normal: new Vector3(...normal).normalize(),
    tangent: new Vector3(...tangent).normalize(),
  };
}

describe('RibbonWireSim', () => {
  it('pins endpoints + stubs along pad normals, drapes downward, and clamps above floorY', () => {
    const start = anchor([0, 30, 0], [0, 1, 0]);
    const end = anchor([120, 30, 0], [0, 1, 0]);
    const sim = new RibbonWireSim();
    sim.initialize(start, end, [], [], 0);

    expect(sim.isAwake).toBe(false);
    const nodes = sim.nodes;
    expect(nodes[0]!.distanceTo(start.position)).toBeLessThan(1e-5);
    expect(nodes[1]!.distanceTo(new Vector3(0, 30 + RIBBON_STUB_MM, 0))).toBeLessThan(1e-5);
    expect(nodes.at(-1)!.distanceTo(end.position)).toBeLessThan(1e-5);
    expect(nodes.at(-2)!.distanceTo(new Vector3(120, 30 + RIBBON_STUB_MM, 0))).toBeLessThan(1e-5);

    const mid = nodes[Math.floor(nodes.length / 2)]!;
    // Vertical (+Y) headers with 24AWG copper-core flexural stiffness form a firm upward arch.
    expect(mid.y).toBeGreaterThan(30);

    // Horizontal-facing headers retain subtle gravity sag without collapsing limp.
    const horizSim = new RibbonWireSim();
    horizSim.initialize(anchor([0, 30, 0], [1, 0, 0]), anchor([120, 30, 0], [-1, 0, 0]), [], [], 0);
    const horizMid = horizSim.nodes[Math.floor(horizSim.nodes.length / 2)]!;
    expect(horizMid.y).toBeLessThan(30);
    expect(horizMid.y).toBeGreaterThan(20);

    // Draping near floor (starts at y = 2, floorY = 0) stays above floor clearance.
    const lowSim = new RibbonWireSim();
    lowSim.initialize(anchor([0, 2, 0]), anchor([100, 2, 0]), [], [], 0);
    for (const node of lowSim.nodes) {
      expect(node.y).toBeGreaterThanOrEqual(RIBBON_HALF_THICKNESS_MM);
    }
  });

  it('wakes on anchor movement with inertial lag and settles back to rest', () => {
    const start = anchor([0, 40, 0]);
    let end = anchor([100, 40, 0]);
    const sim = new RibbonWireSim();
    sim.initialize(start, end, [], [], 0);

    const midIdx = Math.floor(sim.nodes.length / 2);
    const midBeforeZ = sim.nodes[midIdx]!.z;
    expect(midBeforeZ).toBeCloseTo(0, 3);

    end = anchor([100, 40, 30]);
    sim.setAnchors(start, end, [], [], 0);
    expect(sim.isAwake).toBe(true);

    // One step after sudden lateral move: interior node starts trailing toward the new span.
    sim.step(1 / 60, [], 0);
    const midAfter1Z = sim.nodes[midIdx]!.z;
    expect(midAfter1Z).toBeGreaterThan(midBeforeZ);

    let frames = 0;
    while (sim.step(1 / 60, [], 0) && frames < 240) {
      frames += 1;
    }
    expect(sim.isAwake).toBe(false);
    expect(frames).toBeLessThan(240);
    expect(sim.nodes[midIdx]!.z).toBeGreaterThan(midAfter1Z);
    for (const node of sim.nodes) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
      expect(Number.isFinite(node.z)).toBe(true);
    }
  });

  it('honors manual pin waypoints and pushes free nodes clear of box obstacles', () => {
    const wp = new Vector3(50, 48, 12);
    const sim = new RibbonWireSim();
    const obstacle = new Box3(new Vector3(70, -10, -20), new Vector3(100, 28, 20));
    sim.initialize(anchor([0, 20, 0]), anchor([140, 20, 0]), [wp], [obstacle], 0);

    const closestToWp = Math.min(...sim.nodes.map((node) => node.distanceTo(wp)));
    expect(closestToWp).toBeLessThan(1e-4);

    for (const node of sim.nodes) {
      if (node.x > 70 && node.x < 100 && node.z > -20 && node.z < 20) {
        expect(node.y).toBeGreaterThanOrEqual(28);
      }
    }
  });

  it('shortens smoothly without explosive jitter when dragging endpoints closer together', () => {
    const start = anchor([0, 20, 0]);
    const sim = new RibbonWireSim();
    sim.initialize(start, anchor([140, 20, 0]), [], [], 0);

    // Rapidly push the far endpoint inward from 140 mm down to 25 mm over 15 frames
    for (let f = 1; f <= 15; f += 1) {
      const endX = 140 - ((140 - 25) * f) / 15;
      sim.setAnchors(start, anchor([endX, 20, 0]), [], [], 0);
      sim.step(1 / 60, [], 0);
    }

    // Track per-frame maximum displacement during settling: must decay rapidly without jitter spikes
    let maxMidJump = 0;
    let maxLateJump = 0;
    let frames = 0;
    const prev = sim.nodes.map((n) => n.clone());
    while (sim.step(1 / 60, [], 0) && frames < 180) {
      frames += 1;
      for (let i = 0; i < sim.nodes.length; i += 1) {
        const jump = sim.nodes[i]!.distanceTo(prev[i]!);
        if (frames > 30 && jump > maxMidJump) maxMidJump = jump;
        if (frames > 90 && jump > maxLateJump) maxLateJump = jump;
        prev[i]!.copy(sim.nodes[i]!);
      }
    }

    expect(sim.isAwake).toBe(false);
    expect(frames).toBeLessThan(180);
    expect(maxMidJump).toBeLessThan(0.5);
    expect(maxLateJump).toBeLessThan(0.08);
    for (const node of sim.nodes) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
      expect(Number.isFinite(node.z)).toBe(true);
      expect(node.y).toBeGreaterThanOrEqual(RIBBON_HALF_THICKNESS_MM);
    }
  });

  it('arches mid-span nodes over selfObstacles instead of clipping through start PCB', () => {
    const pcbBox = new Box3(new Vector3(-30, -0.5, -12), new Vector3(30, 5.2, 12));
    const sim = new RibbonWireSim();
    sim.initialize(anchor([-24, 1.6, -7]), anchor([45, 0.5, 10]), [], [], 0, [pcbBox]);
    const n = sim.nodes.length;
    for (let i = 3; i <= n - 4; i += 1) {
      const p = sim.nodes[i]!;
      if (p.x > -30 && p.x < 30 && p.z > -12 && p.z < 12) {
        expect(p.y).toBeGreaterThanOrEqual(5.2);
      }
    }
  });

  it('prevents segment midpoints from cutting diagonally through thin upper deck slot lips', () => {
    const upperDeckBack = new Box3(new Vector3(-53, 96.1, -28), new Vector3(53, 100.37, 14.87));
    const driverBoard = new Box3(new Vector3(-26, 50, 15), new Vector3(26, 53.1, 27));
    const mcuBoard = new Box3(new Vector3(-42, 98.6, -12), new Vector3(11, 101.97, 12));
    const sim = new RibbonWireSim();
    sim.initialize(
      anchor([0, 52.2, 23.5], [0, 1, 0]),
      anchor([0, 101.1, 7.62], [0, 1, 0]),
      [],
      [],
      0,
      [driverBoard, upperDeckBack, mcuBoard],
    );

    const nodes = sim.nodes;
    for (let i = 0; i < nodes.length - 1; i += 1) {
      const mid = new Vector3().addVectors(nodes[i]!, nodes[i + 1]!).multiplyScalar(0.5);
      const insidePlate =
        mid.x > upperDeckBack.min.x &&
        mid.x < upperDeckBack.max.x &&
        mid.y > upperDeckBack.min.y &&
        mid.y < upperDeckBack.max.y &&
        mid.z > upperDeckBack.min.z &&
        mid.z < upperDeckBack.max.z;
      expect(insidePlate).toBe(false);
    }
  });
});

describe('ribbon geometry builder', () => {
  it('updates positions and unit normals in-place with finite bounds', () => {
    const start = anchor([0, 30, 0], [0, 1, 0], [1, 0, 0]);
    const end = anchor([90, 30, 10], [0, 1, 0], [0, 0, 1]);
    const sim = new RibbonWireSim();
    sim.initialize(start, end, [], [], 0);

    const geometry = createRibbonBufferGeometry(32, 8);
    const initialPosArray = (geometry.getAttribute('position') as BufferAttribute).array;
    const initialNormArray = (geometry.getAttribute('normal') as BufferAttribute).array;

    updateRibbonBufferGeometry(
      geometry,
      sim.nodes,
      start,
      end,
      RIBBON_HALF_WIDTH_MM,
      RIBBON_HALF_THICKNESS_MM,
    );

    const posAttr = geometry.getAttribute('position') as BufferAttribute;
    const normAttr = geometry.getAttribute('normal') as BufferAttribute;
    expect(posAttr.array).toBe(initialPosArray);
    expect(normAttr.array).toBe(initialNormArray);
    expect(geometry.boundingSphere).not.toBeNull();
    expect(geometry.boundingSphere!.radius).toBeGreaterThan(40);

    const normArr = normAttr.array as Float32Array;
    for (let i = 0; i < normArr.length; i += 3) {
      const mag = Math.hypot(normArr[i]!, normArr[i + 1]!, normArr[i + 2]!);
      expect(mag).toBeCloseTo(1, 4);
    }

    // Verify all tube side triangles wind outward (face normal aligns with vertex normals).
    const posArr = posAttr.array as Float32Array;
    const indexArr = geometry.getIndex()!.array;
    const sideIndexCount = 32 * 8 * 6;
    const p0 = new Vector3();
    const p1 = new Vector3();
    const p2 = new Vector3();
    const e1 = new Vector3();
    const e2 = new Vector3();
    const faceNormal = new Vector3();
    const avgVertNormal = new Vector3();
    for (let k = 0; k < sideIndexCount; k += 3) {
      const i0 = indexArr[k]!;
      const i1 = indexArr[k + 1]!;
      const i2 = indexArr[k + 2]!;
      p0.fromArray(posArr, i0 * 3);
      p1.fromArray(posArr, i1 * 3);
      p2.fromArray(posArr, i2 * 3);
      e1.subVectors(p1, p0);
      e2.subVectors(p2, p0);
      faceNormal.crossVectors(e1, e2);
      if (faceNormal.lengthSq() < 1e-10) continue;
      avgVertNormal
        .set(normArr[i0 * 3]!, normArr[i0 * 3 + 1]!, normArr[i0 * 3 + 2]!)
        .add(new Vector3().fromArray(normArr, i1 * 3))
        .add(new Vector3().fromArray(normArr, i2 * 3));
      expect(faceNormal.dot(avgVertNormal)).toBeGreaterThan(0);
    }
    geometry.dispose();
  });
});
