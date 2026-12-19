import { Box3, BufferAttribute, Matrix4, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  RIBBON_HALF_THICKNESS_MM,
  RIBBON_HALF_WIDTH_MM,
  RIBBON_MAX_AWAKE_STEPS,
  RIBBON_STUB_MM,
  RibbonWireSim,
  createRibbonBufferGeometry,
  updateRibbonBufferGeometry,
  type RibbonAnchor,
  type RibbonObb,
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

  it('fans wires sharing a contact away from a shared stub', () => {
    const start = anchor([0, 20, 0]);
    const end = anchor([60, 20, 0]);
    const plain = new RibbonWireSim();
    plain.initialize(start, end, [], [], 0);
    const mid = Math.floor(plain.nodes.length / 2);

    const fanned = new RibbonWireSim();
    fanned.initialize({ ...start, fan: new Vector3(0, 0, 2) }, end, [], [], 0);
    expect(fanned.nodes[0]!.distanceTo(start.position)).toBeLessThan(1e-5);
    expect(fanned.nodes[1]!.distanceTo(new Vector3(0, 20 + RIBBON_STUB_MM, 0))).toBeLessThan(1e-5);
    expect(fanned.nodes[mid]!.z).toBeGreaterThan(0.5);
    expect(Math.abs(plain.nodes[mid]!.z)).toBeLessThan(0.2);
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

  it('falls asleep within the settling budget even when constraints keep fighting', () => {
    const start = anchor([0, 20, 0]);
    const sim = new RibbonWireSim();
    sim.initialize(start, anchor([140, 20, 0]), [], [], 0);
    sim.setAnchors(start, anchor([140, 20, 40]), [], [], 0);
    expect(sim.isAwake).toBe(true);
    // An obstacle flickering across the span every step never lets the ribbon calm down.
    const blocker = new Box3(new Vector3(40, -10, -40), new Vector3(100, 60, 60));
    let steps = 0;
    while (sim.step(1 / 60, steps % 2 === 0 ? [blocker] : [], 0)) {
      steps += 1;
      if (steps > RIBBON_MAX_AWAKE_STEPS) break;
    }
    expect(sim.isAwake).toBe(false);
    // The flicker defeats the calm detector, so only the settling budget stops the ribbon.
    expect(steps).toBe(RIBBON_MAX_AWAKE_STEPS - 1);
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

  it('arches cleanly in front of a 90-degree pitched vertical deck without vertical spikes', () => {
    // Reproduces a toppled balance robot resting on its back: pads face +Z at y ≈ 25..30,
    // while vertical wheel/frame OBBs sit behind the pads (z < 10) up to y = 78 mm.
    const sim = new RibbonWireSim();
    const start = anchor([-6, 26, 18], [0, 0, 1], [1, 0, 0]);
    const end = anchor([30, 28, 18], [0, 0, 1], [1, 0, 0]);
    const verticalPlateObb: RibbonObb = {
      localBox: new Box3(new Vector3(-53, 8, -28), new Vector3(53, 18, 28)),
      matrixWorld: new Matrix4().compose(
        new Vector3(0, 34, 0),
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2),
        new Vector3(1, 1, 1),
      ),
      invMatrixWorld: new Matrix4(),
      axisScale: [1, 1, 1],
      worldAabb: new Box3(),
    };
    verticalPlateObb.invMatrixWorld.copy(verticalPlateObb.matrixWorld).invert();
    verticalPlateObb.worldAabb
      .copy(verticalPlateObb.localBox)
      .applyMatrix4(verticalPlateObb.matrixWorld);

    const tallWheelObb: RibbonObb = {
      localBox: new Box3(new Vector3(-34, -34, -11), new Vector3(34, 34, 11)),
      matrixWorld: new Matrix4().makeTranslation(-68, 34, 0),
      invMatrixWorld: new Matrix4().makeTranslation(68, -34, 0),
      axisScale: [1, 1, 1],
      worldAabb: new Box3(new Vector3(-102, 0, -11), new Vector3(-34, 68, 11)),
    };

    sim.initialize(start, end, [], [verticalPlateObb, tallWheelObb], 0);
    for (const node of sim.nodes) {
      expect(node.y).toBeLessThanOrEqual(44);
      expect(node.z).toBeGreaterThanOrEqual(17.5);
    }
  });

  it('collides tightly against a 45-degree tilted x1000-scaled OBB without inflated AABB drift', () => {
    const sim = new RibbonWireSim();
    // Simulate a GLB thin plate (in metres: ±0.03m × 0..0.002m × ±0.015m) scaled x1000 and rotated 45° around Z.
    const localBox = new Box3(new Vector3(-0.03, 0, -0.015), new Vector3(0.03, 0.002, 0.015));
    const matrixWorld = new Matrix4().compose(
      new Vector3(0, 35, 0),
      new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 4),
      new Vector3(1000, 1000, 1000),
    );
    const tiltedObb: RibbonObb = {
      localBox,
      matrixWorld,
      invMatrixWorld: matrixWorld.clone().invert(),
      axisScale: [1000, 1000, 1000],
      worldAabb: localBox.clone().applyMatrix4(matrixWorld),
    };

    // Route parallel to the tilted plate at 5 mm normal offset (inside worldAabb, outside OBB!)
    const n45 = new Vector3(-Math.SQRT1_2, Math.SQRT1_2, 0);
    const t45 = new Vector3(Math.SQRT1_2, Math.SQRT1_2, 0);
    const pStart = new Vector3(0, 35, -10).addScaledVector(t45, -20).addScaledVector(n45, 6);
    const pEnd = new Vector3(0, 35, -10).addScaledVector(t45, 20).addScaledVector(n45, 6);
    sim.initialize(
      anchor([pStart.x, pStart.y, pStart.z], [n45.x, n45.y, 0]),
      anchor([pEnd.x, pEnd.y, pEnd.z], [n45.x, n45.y, 0]),
      [],
      [tiltedObb],
      0,
    );

    const mid = sim.nodes[Math.floor(sim.nodes.length / 2)]!;
    expect(mid.distanceTo(new Vector3(0, 35, -10).addScaledVector(n45, 6))).toBeLessThan(12);
  });

  it('bows interior nodes horizontally in the XZ plane while keeping stubs pinned and direction canonical', () => {
    const start = anchor([0, 30, 0]);
    const end = anchor([120, 30, 0]);

    const straightSim = new RibbonWireSim();
    straightSim.initialize(start, end, [], [], 0);
    const straightMid = straightSim.nodes[Math.floor(straightSim.nodes.length / 2)]!;
    expect(Math.abs(straightMid.z)).toBeLessThan(1e-3);

    const posBowSim = new RibbonWireSim();
    posBowSim.initialize(start, end, [], [], 0, [], 10);
    expect(posBowSim.nodes[0]!.distanceTo(start.position)).toBeLessThan(1e-5);
    expect(posBowSim.nodes[1]!.distanceTo(new Vector3(0, 30 + RIBBON_STUB_MM, 0))).toBeLessThan(
      1e-5,
    );
    const posMid = posBowSim.nodes[Math.floor(posBowSim.nodes.length / 2)]!;
    expect(posMid.z).toBeGreaterThan(3);

    // Reversed A->B vs B->A anchors share canonical horizontal axis so opposite signs bow to opposite sides.
    const negBowReversedSim = new RibbonWireSim();
    negBowReversedSim.initialize(end, start, [], [], 0, [], -10);
    const negMid = negBowReversedSim.nodes[Math.floor(negBowReversedSim.nodes.length / 2)]!;
    expect(negMid.z).toBeLessThan(-3);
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
