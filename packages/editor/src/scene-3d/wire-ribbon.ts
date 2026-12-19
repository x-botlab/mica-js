import { Box3, BufferAttribute, BufferGeometry, Matrix4, Sphere, Vector3 } from 'three';

export interface RibbonObb {
  readonly localBox: Box3;
  readonly matrixWorld: Matrix4;
  readonly invMatrixWorld: Matrix4;
  readonly axisScale: readonly [number, number, number];
  readonly worldAabb: Box3;
}

export type RibbonObstacle = Box3 | RibbonObb;

export interface RibbonAnchor {
  readonly position: Vector3;
  readonly normal: Vector3;
  readonly tangent: Vector3;
  /** Lateral fork offset shared by wires leaving the same contact. */
  readonly fan?: Vector3;
}

export const RIBBON_STUB_MM = 3.2;
export const RIBBON_HALF_WIDTH_MM = 0.62;
export const RIBBON_HALF_THICKNESS_MM = 0.62;
export const RIBBON_PICK_RADIUS_MM = 1.8;

const GRAVITY_MM_S2 = -900;
const ELASTICA_STIFFNESS = 180;
const SUBSTEPS = 3;
const SOLVER_ITERATIONS = 10;
const WARMUP_STEPS = 50;
const DAMPING_PER_SEC = 22.0;
const MAX_NODE_SPEED_MM_S = 380;
const COLLISION_DAMP = 0.45;
const FLOOR_CLEARANCE_MM = RIBBON_HALF_THICKNESS_MM + 0.15;
const CALM_MOTION_SQ = 1e-4;
const CALM_FRAMES_REQUIRED = 8;
/**
 * Settling budget after a wake-up. A ribbon trapped between conflicting constraints may never
 * calm down; forcing it asleep keeps the on-demand viewport from spinning rAF forever.
 */
export const RIBBON_MAX_AWAKE_STEPS = 360;

interface PinTarget {
  readonly index: number;
  readonly target: Vector3;
}

interface RibbonSpan {
  readonly startPinIdx: number;
  readonly endPinIdx: number;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly isStub: boolean;
  restSegLen: number;
}

const _delta = new Vector3();
const _normal = new Vector3();
const _binormal = new Vector3();
const _axis = new Vector3();
const _rot = new Vector3();
const _center = new Vector3();
const _endTan = new Vector3();
const _cross = new Vector3();
const _m0 = new Vector3();
const _m1 = new Vector3();
const _mid = new Vector3();
const _wireBounds = new Box3();
const _activeObstacles: RibbonObstacle[] = [];
const _activeSelfObstacles: RibbonObstacle[] = [];
const _push = new Vector3();
const _localP = new Vector3();
const _localNext = new Vector3();
const _zeroVector = new Vector3();

function isRibbonObb(obs: RibbonObstacle): obs is RibbonObb {
  return 'localBox' in obs;
}

function obstacleWorldAabb(obs: RibbonObstacle): Box3 {
  return isRibbonObb(obs) ? obs.worldAabb : obs;
}

function isStubObstacle(obs: RibbonObstacle, pinPos: Vector3): boolean {
  if (!isRibbonObb(obs)) {
    return (
      pinPos.x >= obs.min.x - 0.1 &&
      pinPos.x <= obs.max.x + 0.1 &&
      pinPos.y >= obs.min.y - 0.1 &&
      pinPos.y <= obs.max.y + 0.1 &&
      pinPos.z >= obs.min.z - 0.1 &&
      pinPos.z <= obs.max.z + 0.1
    );
  }
  const world = obs.worldAabb;
  if (
    pinPos.x < world.min.x - 0.1 ||
    pinPos.x > world.max.x + 0.1 ||
    pinPos.y < world.min.y - 0.1 ||
    pinPos.y > world.max.y + 0.1 ||
    pinPos.z < world.min.z - 0.1 ||
    pinPos.z > world.max.z + 0.1
  ) {
    return false;
  }
  _localP.copy(pinPos).applyMatrix4(obs.invMatrixWorld);
  const mx = 0.1 / obs.axisScale[0];
  const my = 0.1 / obs.axisScale[1];
  const mz = 0.1 / obs.axisScale[2];
  return (
    _localP.x >= obs.localBox.min.x - mx &&
    _localP.x <= obs.localBox.max.x + mx &&
    _localP.y >= obs.localBox.min.y - my &&
    _localP.y <= obs.localBox.max.y + my &&
    _localP.z >= obs.localBox.min.z - mz &&
    _localP.z <= obs.localBox.max.z + mz
  );
}

function pushPointOutOfObstacle(
  p: Vector3,
  obs: RibbonObstacle,
  topWeight: number,
  outPush: Vector3,
): boolean {
  if (!isRibbonObb(obs)) {
    if (
      p.x <= obs.min.x ||
      p.x >= obs.max.x ||
      p.y <= obs.min.y ||
      p.y >= obs.max.y ||
      p.z <= obs.min.z ||
      p.z >= obs.max.z
    ) {
      return false;
    }
    const dxMin = p.x - obs.min.x;
    const dxMax = obs.max.x - p.x;
    const dyMin = p.y - obs.min.y;
    const dyMax = obs.max.y - p.y;
    const dzMin = p.z - obs.min.z;
    const dzMax = obs.max.z - p.z;
    // Bias toward lifting onto thin horizontal top faces without catapulting out of tall boxes.
    const topScore = dyMax <= 14 ? dyMax * topWeight : dyMax;
    const minPen = Math.min(dxMin, dxMax, dyMin, topScore, dzMin, dzMax);
    if (minPen === topScore) outPush.set(0, dyMax, 0);
    else if (minPen === dyMin) outPush.set(0, -dyMin, 0);
    else if (minPen === dxMin) outPush.set(-dxMin, 0, 0);
    else if (minPen === dxMax) outPush.set(dxMax, 0, 0);
    else if (minPen === dzMin) outPush.set(0, 0, -dzMin);
    else outPush.set(0, 0, dzMax);
    return true;
  }

  const world = obs.worldAabb;
  if (
    p.x <= world.min.x ||
    p.x >= world.max.x ||
    p.y <= world.min.y ||
    p.y >= world.max.y ||
    p.z <= world.min.z ||
    p.z >= world.max.z
  ) {
    return false;
  }

  _localP.copy(p).applyMatrix4(obs.invMatrixWorld);
  const { min, max } = obs.localBox;
  if (
    _localP.x <= min.x ||
    _localP.x >= max.x ||
    _localP.y <= min.y ||
    _localP.y >= max.y ||
    _localP.z <= min.z ||
    _localP.z >= max.z
  ) {
    return false;
  }

  const [sx, sy, sz] = obs.axisScale;
  const dxMin = (_localP.x - min.x) * sx;
  const dxMax = (max.x - _localP.x) * sx;
  const dyMin = (_localP.y - min.y) * sy;
  const dyMax = (max.y - _localP.y) * sy;
  const dzMin = (_localP.z - min.z) * sz;
  const dzMax = (max.z - _localP.z) * sz;

  const topScore = dyMax <= 14 ? dyMax * topWeight : dyMax;
  const minPen = Math.min(dxMin, dxMax, dyMin, topScore, dzMin, dzMax);
  _localNext.copy(_localP);
  if (minPen === topScore) _localNext.y = max.y;
  else if (minPen === dyMin) _localNext.y = min.y;
  else if (minPen === dxMin) _localNext.x = min.x;
  else if (minPen === dxMax) _localNext.x = max.x;
  else if (minPen === dzMin) _localNext.z = min.z;
  else _localNext.z = max.z;

  _localNext.applyMatrix4(obs.matrixWorld);
  outPush.subVectors(_localNext, p);
  return true;
}

function catmullRomPoint(nodes: readonly Vector3[], u: number, out: Vector3): void {
  const count = nodes.length;
  if (count === 0) {
    out.set(0, 0, 0);
    return;
  }
  if (count === 1) {
    out.copy(nodes[0]!);
    return;
  }
  const scaled = Math.max(0, Math.min(1, u)) * (count - 1);
  const i1 = Math.min(count - 2, Math.floor(scaled));
  const t = scaled - i1;
  const p0 = nodes[Math.max(0, i1 - 1)]!;
  const p1 = nodes[i1]!;
  const p2 = nodes[i1 + 1]!;
  const p3 = nodes[Math.min(count - 1, i1 + 2)]!;

  const t2 = t * t;
  const t3 = t2 * t;

  out.x =
    0.5 *
    (2 * p1.x +
      (-p0.x + p2.x) * t +
      (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
      (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
  out.y =
    0.5 *
    (2 * p1.y +
      (-p0.y + p2.y) * t +
      (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
      (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
  out.z =
    0.5 *
    (2 * p1.z +
      (-p0.z + p2.z) * t +
      (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * t2 +
      (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * t3);
}

/**
 * Simulates one flexible DuPont-style wire as a pinned XPBD chain with
 * directional exit stubs, non-conflicting bending elasticity, gravity drape,
 * and AABB obstacle avoidance.
 */
export class RibbonWireSim {
  readonly #curr: Vector3[] = [];
  readonly #prev: Vector3[] = [];
  readonly #vel: Vector3[] = [];
  readonly #restTarget: Vector3[] = [];
  readonly #collided: boolean[] = [];
  readonly #edgeRest: number[] = [];
  readonly #startNormal = new Vector3(0, 1, 0);
  readonly #endNormal = new Vector3(0, 1, 0);
  readonly #startFan = new Vector3();
  readonly #endFan = new Vector3();
  #pins: PinTarget[] = [];
  #pinSet = new Set<number>();
  #spans: RibbonSpan[] = [];
  #waypointCount = -1;
  #lateralBowMm = 0;
  #awake = false;
  #calmFrames = 0;
  #awakeSteps = 0;

  get nodes(): readonly Vector3[] {
    return this.#curr;
  }

  /** Shifts warm ribbon positions rigidly into a moved carrier's world frame without resetting slack. */
  transformBy(matrix: Matrix4): void {
    if (this.#curr.length === 0) return;
    for (let i = 0; i < this.#curr.length; i += 1) {
      this.#curr[i]!.applyMatrix4(matrix);
      this.#prev[i]!.applyMatrix4(matrix);
      this.#vel[i]!.set(0, 0, 0);
    }
    for (const pin of this.#pins) {
      pin.target.applyMatrix4(matrix);
    }
  }

  get isAwake(): boolean {
    return this.#awake;
  }

  initialize(
    start: RibbonAnchor,
    end: RibbonAnchor,
    waypoints: readonly Vector3[],
    obstacles: readonly RibbonObstacle[],
    floorY: number,
    selfObstacles: readonly RibbonObstacle[] = [],
    lateralBowMm = 0,
    warmupSteps = WARMUP_STEPS,
  ): void {
    const m = waypoints.length;
    const nodeCount = Math.max(20, (m + 1) * 6 + 2);
    this.#waypointCount = m;
    this.#lateralBowMm = lateralBowMm;
    this.#startNormal.copy(start.normal);
    if (this.#startNormal.lengthSq() > 1e-6) this.#startNormal.normalize();
    else this.#startNormal.set(0, 1, 0);
    this.#endNormal.copy(end.normal);
    if (this.#endNormal.lengthSq() > 1e-6) this.#endNormal.normalize();
    else this.#endNormal.set(0, 1, 0);
    this.#startFan.copy(start.fan ?? _zeroVector);
    this.#endFan.copy(end.fan ?? _zeroVector);

    this.#curr.length = 0;
    this.#prev.length = 0;
    this.#vel.length = 0;
    this.#restTarget.length = 0;
    this.#collided.length = 0;
    for (let i = 0; i < nodeCount; i += 1) {
      this.#curr.push(new Vector3());
      this.#prev.push(new Vector3());
      this.#vel.push(new Vector3());
      this.#restTarget.push(new Vector3());
      this.#collided.push(false);
    }

    const startStub = start.position.clone().addScaledVector(this.#startNormal, RIBBON_STUB_MM);
    const endStub = end.position.clone().addScaledVector(this.#endNormal, RIBBON_STUB_MM);

    const pins: PinTarget[] = [
      { index: 0, target: start.position.clone() },
      { index: 1, target: startStub },
    ];
    let prevIndex = 1;
    for (let k = 0; k < m; k += 1) {
      const ideal = Math.round(((k + 1) / (m + 1)) * (nodeCount - 3)) + 1;
      const maxAllowed = nodeCount - 3 - (m - 1 - k);
      const index = Math.max(prevIndex + 1, Math.min(maxAllowed, ideal));
      pins.push({ index, target: waypoints[k]!.clone() });
      prevIndex = index;
    }
    pins.push({ index: nodeCount - 2, target: endStub });
    pins.push({ index: nodeCount - 1, target: end.position.clone() });

    this.#pins = pins;
    this.#pinSet = new Set(pins.map((pin) => pin.index));
    this.#spans = [];
    this.#edgeRest.length = Math.max(0, nodeCount - 1);

    for (let s = 0; s < pins.length - 1; s += 1) {
      const a = pins[s]!;
      const b = pins[s + 1]!;
      const isStub = s === 0 || s === pins.length - 2;
      const chord = a.target.distanceTo(b.target);
      const spanLen = isStub ? RIBBON_STUB_MM : Math.max(1, chord);
      const segCount = Math.max(1, b.index - a.index);
      const restSegLen = spanLen / segCount;
      this.#spans.push({
        startPinIdx: s,
        endPinIdx: s + 1,
        startIdx: a.index,
        endIdx: b.index,
        isStub,
        restSegLen,
      });
    }

    this.#updateRestTargets(floorY);

    for (const span of this.#spans) {
      const a = pins[span.startPinIdx]!;
      const b = pins[span.endPinIdx]!;
      const segCount = Math.max(1, span.endIdx - span.startIdx);
      if (!span.isStub) {
        span.restSegLen = this.#restSpanArcLength(span) / segCount;
      }

      // Seed from the Hermite elastica rest curve, lifting over low intersecting horizontal obstacles.
      let liftY = Number.NEGATIVE_INFINITY;
      if (!span.isStub) {
        const minX = Math.min(a.target.x, b.target.x);
        const maxX = Math.max(a.target.x, b.target.x);
        const minZ = Math.min(a.target.z, b.target.z);
        const maxZ = Math.max(a.target.z, b.target.z);
        const spanMaxY = Math.max(a.target.y, b.target.y);
        for (const obs of obstacles) {
          const box = obstacleWorldAabb(obs);
          if (box.max.x < minX || box.min.x > maxX || box.max.z < minZ || box.min.z > maxZ) {
            continue;
          }
          if (box.min.y > spanMaxY + 24 || box.max.y > spanMaxY + 20) continue;
          liftY = Math.max(liftY, box.max.y + 4);
        }
        for (const obs of selfObstacles) {
          const box = obstacleWorldAabb(obs);
          if (box.max.x < minX || box.min.x > maxX || box.max.z < minZ || box.min.z > maxZ) {
            continue;
          }
          if (box.min.y > spanMaxY + 24 || box.max.y > spanMaxY + 20) continue;
          liftY = Math.max(liftY, box.max.y + 3);
        }
      }

      for (let i = span.startIdx; i <= span.endIdx; i += 1) {
        const t = (i - span.startIdx) / segCount;
        const pos = this.#curr[i]!;
        pos.copy(this.#restTarget[i]!);
        if (!span.isStub && i !== span.startIdx && i !== span.endIdx && liftY > pos.y) {
          const arch = 4 * t * (1 - t);
          pos.y = pos.y + (liftY - pos.y) * arch * 0.75;
        }
        pos.y = Math.max(pos.y, floorY + FLOOR_CLEARANCE_MM);
        this.#prev[i]!.copy(pos);
      }
    }
    this.#syncEdgeRest();

    this.#awake = true;
    this.#calmFrames = 0;
    for (let w = 0; w < warmupSteps; w += 1) {
      this.#integrateAndSolve(1 / 60, obstacles, floorY, selfObstacles);
    }
    for (let i = 0; i < this.#curr.length; i += 1) {
      this.#prev[i]!.copy(this.#curr[i]!);
      this.#vel[i]!.set(0, 0, 0);
    }
    this.#awake = false;
    this.#calmFrames = 0;
  }

  setAnchors(
    start: RibbonAnchor,
    end: RibbonAnchor,
    waypoints: readonly Vector3[],
    obstacles: readonly RibbonObstacle[],
    floorY: number,
    selfObstacles: readonly RibbonObstacle[] = [],
    lateralBowMm = 0,
    warmupSteps = WARMUP_STEPS,
  ): void {
    if (this.#curr.length === 0 || waypoints.length !== this.#waypointCount) {
      this.initialize(
        start,
        end,
        waypoints,
        obstacles,
        floorY,
        selfObstacles,
        lateralBowMm,
        warmupSteps,
      );
      return;
    }

    let movedSq = 0;
    if (Math.abs(lateralBowMm - this.#lateralBowMm) > 1e-4) {
      this.#lateralBowMm = lateralBowMm;
      movedSq = 1;
    }

    this.#startNormal.copy(start.normal);
    if (this.#startNormal.lengthSq() > 1e-6) this.#startNormal.normalize();
    else this.#startNormal.set(0, 1, 0);
    this.#endNormal.copy(end.normal);
    if (this.#endNormal.lengthSq() > 1e-6) this.#endNormal.normalize();
    else this.#endNormal.set(0, 1, 0);
    const nextStartFan = start.fan ?? _zeroVector;
    const nextEndFan = end.fan ?? _zeroVector;
    if (
      nextStartFan.distanceToSquared(this.#startFan) > 1e-8 ||
      nextEndFan.distanceToSquared(this.#endFan) > 1e-8
    ) {
      this.#startFan.copy(nextStartFan);
      this.#endFan.copy(nextEndFan);
      movedSq = 1;
    }

    const setPin = (pinIdx: number, x: number, y: number, z: number) => {
      const target = this.#pins[pinIdx]!.target;
      const dx = x - target.x;
      const dy = y - target.y;
      const dz = z - target.z;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq > movedSq) movedSq = dSq;
      target.set(x, y, z);
    };

    setPin(0, start.position.x, start.position.y, start.position.z);
    setPin(
      1,
      start.position.x + this.#startNormal.x * RIBBON_STUB_MM,
      start.position.y + this.#startNormal.y * RIBBON_STUB_MM,
      start.position.z + this.#startNormal.z * RIBBON_STUB_MM,
    );
    for (let k = 0; k < waypoints.length; k += 1) {
      const wp = waypoints[k]!;
      setPin(2 + k, wp.x, wp.y, wp.z);
    }
    const lastIdx = this.#pins.length - 1;
    setPin(
      lastIdx - 1,
      end.position.x + this.#endNormal.x * RIBBON_STUB_MM,
      end.position.y + this.#endNormal.y * RIBBON_STUB_MM,
      end.position.z + this.#endNormal.z * RIBBON_STUB_MM,
    );
    setPin(lastIdx, end.position.x, end.position.y, end.position.z);

    this.#updateRestTargets(floorY);

    // Keep span rest length synced to the Hermite elastica arc length so spring and constraints agree.
    for (const span of this.#spans) {
      if (span.isStub) {
        span.restSegLen = RIBBON_STUB_MM;
        continue;
      }
      const segCount = Math.max(1, span.endIdx - span.startIdx);
      const a = this.#pins[span.startPinIdx]!.target;
      const b = this.#pins[span.endPinIdx]!.target;
      const chord = a.distanceTo(b);
      const idealLen = this.#restSpanArcLength(span);
      let curLen = span.restSegLen * segCount;
      if (chord > curLen * 1.01 || idealLen > curLen * 1.02) {
        curLen = Math.max(chord * 1.015, idealLen);
      } else if (curLen > idealLen * 1.04) {
        curLen += (idealLen - curLen) * 0.35;
      }
      span.restSegLen = curLen / segCount;
    }
    this.#syncEdgeRest();

    if (movedSq > 1e-4) {
      this.#awake = true;
      this.#calmFrames = 0;
      this.#awakeSteps = 0;
    }
  }

  step(
    dtSec: number,
    obstacles: readonly RibbonObstacle[],
    floorY: number,
    selfObstacles: readonly RibbonObstacle[] = [],
  ): boolean {
    if (!this.#awake || this.#curr.length === 0) return false;
    const clampedDt = Math.min(1 / 25, Math.max(1 / 240, dtSec));
    const maxMotionSq = this.#integrateAndSolve(clampedDt, obstacles, floorY, selfObstacles);
    if (maxMotionSq < CALM_MOTION_SQ) {
      this.#calmFrames += 1;
      if (this.#calmFrames >= CALM_FRAMES_REQUIRED) {
        this.#awake = false;
      }
    } else {
      this.#calmFrames = 0;
    }
    this.#awakeSteps += 1;
    if (this.#awakeSteps >= RIBBON_MAX_AWAKE_STEPS) this.#awake = false;
    return this.#awake;
  }

  /** Advances a transient preview toward equilibrium without keeping the wire awake. */
  relax(
    steps: number,
    obstacles: readonly RibbonObstacle[],
    floorY: number,
    selfObstacles: readonly RibbonObstacle[] = [],
  ): void {
    if (this.#curr.length === 0 || steps <= 0) return;
    for (let i = 0; i < steps; i += 1) {
      this.#integrateAndSolve(1 / 60, obstacles, floorY, selfObstacles);
    }
    for (let i = 0; i < this.#curr.length; i += 1) {
      this.#prev[i]!.copy(this.#curr[i]!);
      this.#vel[i]!.set(0, 0, 0);
    }
    this.#awake = false;
    this.#calmFrames = 0;
    this.#awakeSteps = 0;
  }

  closestSpanIndex(point: Vector3): number {
    let bestSpan = 0;
    let bestDistSq = Number.POSITIVE_INFINITY;
    let freeIndex = 0;
    for (const span of this.#spans) {
      if (span.isStub) continue;
      for (let i = span.startIdx; i <= span.endIdx; i += 1) {
        const dSq = this.#curr[i]!.distanceToSquared(point);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestSpan = freeIndex;
        }
      }
      freeIndex += 1;
    }
    return bestSpan;
  }

  #updateRestTargets(floorY: number): void {
    const nodeCount = this.#curr.length;
    const minY = floorY + FLOOR_CLEARANCE_MM;
    for (const pin of this.#pins) {
      this.#restTarget[pin.index]!.copy(pin.target);
    }
    for (const span of this.#spans) {
      if (span.isStub) continue;
      const a = this.#pins[span.startPinIdx]!.target;
      const b = this.#pins[span.endPinIdx]!.target;
      const d = a.distanceTo(b);
      const segCount = Math.max(1, span.endIdx - span.startIdx);
      const tanLen = Math.min(48, Math.min(d * 0.65, Math.max(12, d * 0.42)));

      if (span.startIdx === 1) {
        _m0.copy(this.#startNormal).multiplyScalar(tanLen);
      } else {
        const prev = this.#pins[span.startPinIdx - 1]!.target;
        _m0.subVectors(b, prev);
        if (_m0.lengthSq() < 1e-6) _m0.subVectors(b, a);
        const wpTanLen = Math.min(44, Math.min(d * 0.65, Math.max(10, d * 0.4)));
        if (_m0.lengthSq() > 1e-6) _m0.normalize().multiplyScalar(wpTanLen);
      }

      if (span.endIdx === nodeCount - 2) {
        _m1.copy(this.#endNormal).multiplyScalar(-tanLen);
      } else {
        const next = this.#pins[span.endPinIdx + 1]!.target;
        _m1.subVectors(next, a);
        if (_m1.lengthSq() < 1e-6) _m1.subVectors(b, a);
        const wpTanLen = Math.min(44, Math.min(d * 0.65, Math.max(10, d * 0.4)));
        if (_m1.lengthSq() > 1e-6) _m1.normalize().multiplyScalar(wpTanLen);
      }

      let sideX = 0;
      let sideZ = 0;
      let effectiveBow = 0;
      if (this.#waypointCount === 0 && Math.abs(this.#lateralBowMm) > 1e-4) {
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const horizLen = Math.hypot(dx, dz);
        if (horizLen > 1e-3) {
          const flip = dx < -1e-4 || (Math.abs(dx) <= 1e-4 && dz < 0);
          const cdx = flip ? -dx : dx;
          const cdz = flip ? -dz : dz;
          sideX = -cdz / horizLen;
          sideZ = cdx / horizLen;
          effectiveBow =
            Math.sign(this.#lateralBowMm) * Math.min(Math.abs(this.#lateralBowMm), horizLen * 0.28);
        }
      }

      for (let i = span.startIdx + 1; i < span.endIdx; i += 1) {
        const t = (i - span.startIdx) / segCount;
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        const target = this.#restTarget[i]!;
        target.set(
          h00 * a.x + h10 * _m0.x + h01 * b.x + h11 * _m1.x,
          h00 * a.y + h10 * _m0.y + h01 * b.y + h11 * _m1.y,
          h00 * a.z + h10 * _m0.z + h01 * b.z + h11 * _m1.z,
        );
        if (effectiveBow !== 0) {
          const s = Math.sin(Math.PI * t);
          const bell = s * s;
          target.x += sideX * effectiveBow * bell;
          target.z += sideZ * effectiveBow * bell;
        }
        if (span.startIdx === 1 && this.#startFan.lengthSq() > 1e-6) {
          const s = Math.sin(Math.PI * t);
          target.addScaledVector(this.#startFan, s * s);
        }
        if (span.endIdx === nodeCount - 2 && this.#endFan.lengthSq() > 1e-6) {
          const s = Math.sin(Math.PI * t);
          target.addScaledVector(this.#endFan, s * s);
        }
        if (target.y < minY) target.y = minY;
      }
    }
  }

  #restSpanArcLength(span: RibbonSpan): number {
    let arcLen = 0;
    for (let i = span.startIdx; i < span.endIdx; i += 1) {
      arcLen += this.#restTarget[i]!.distanceTo(this.#restTarget[i + 1]!);
    }
    const chord = this.#restTarget[span.startIdx]!.distanceTo(this.#restTarget[span.endIdx]!);
    return Math.max(chord * 1.015, arcLen);
  }

  #syncEdgeRest(): void {
    for (const span of this.#spans) {
      for (let i = span.startIdx; i < span.endIdx; i += 1) {
        this.#edgeRest[i] = span.restSegLen;
      }
    }
  }

  #solveDistancePair(i: number, restSegLen: number): void {
    const p0 = this.#curr[i]!;
    const p1 = this.#curr[i + 1]!;
    const pin0 = this.#pinSet.has(i);
    const pin1 = this.#pinSet.has(i + 1);
    if (pin0 && pin1) return;
    _delta.subVectors(p1, p0);
    const dist = _delta.length();
    if (dist < 1e-6) return;
    const diff = (dist - restSegLen) / dist;
    if (pin0) {
      p1.addScaledVector(_delta, -diff);
    } else if (pin1) {
      p0.addScaledVector(_delta, diff);
    } else {
      p0.addScaledVector(_delta, diff * 0.5);
      p1.addScaledVector(_delta, -diff * 0.5);
    }
  }

  #solveBendPair(i: number, nodeCount: number): void {
    const pin0 = this.#pinSet.has(i);
    const pin2 = this.#pinSet.has(i + 2);
    if (pin0 && pin2) return;
    const p0 = this.#curr[i]!;
    const p2 = this.#curr[i + 2]!;
    _delta.subVectors(p2, p0);
    const dist = _delta.length();
    if (dist < 1e-6) return;
    const rest2 =
      ((this.#edgeRest[i] ?? RIBBON_STUB_MM) + (this.#edgeRest[i + 1] ?? RIBBON_STUB_MM)) * 0.995;
    if (dist >= rest2) return;
    const stiffness = i === 0 || i === nodeCount - 3 ? 0.25 : 0.08;
    const diff = ((dist - rest2) / dist) * stiffness;
    if (pin0) {
      p2.addScaledVector(_delta, -diff);
    } else if (pin2) {
      p0.addScaledVector(_delta, diff);
    } else {
      p0.addScaledVector(_delta, diff * 0.5);
      p2.addScaledVector(_delta, -diff * 0.5);
    }
  }

  #integrateAndSolve(
    dtSec: number,
    obstacles: readonly RibbonObstacle[],
    floorY: number,
    selfObstacles: readonly RibbonObstacle[],
  ): number {
    const subDt = dtSec / SUBSTEPS;
    const invSubDt = 1 / subDt;
    const damping = Math.exp(-DAMPING_PER_SEC * subDt);
    const nodeCount = this.#curr.length;

    // Broadphase cull distant obstacle OBBs once per step rather than in 30 inner solver sweeps.
    _wireBounds.makeEmpty();
    for (let i = 0; i < nodeCount; i += 1) _wireBounds.expandByPoint(this.#curr[i]!);
    for (const pin of this.#pins) _wireBounds.expandByPoint(pin.target);
    _wireBounds.expandByScalar(25);
    _activeObstacles.length = 0;
    for (const obs of obstacles) {
      const obsBox = obs instanceof Box3 ? obs : obs.worldAabb;
      if (obsBox.intersectsBox(_wireBounds)) _activeObstacles.push(obs);
    }
    _activeSelfObstacles.length = 0;
    for (const obs of selfObstacles) {
      const obsBox = obs instanceof Box3 ? obs : obs.worldAabb;
      if (obsBox.intersectsBox(_wireBounds)) _activeSelfObstacles.push(obs);
    }

    let frameMaxMotionSq = 0;

    for (let s = 0; s < SUBSTEPS; s += 1) {
      // 1. Semi-implicit XPBD prediction with Cubic Hermite elastica restoring spring
      for (let i = 0; i < nodeCount; i += 1) {
        this.#collided[i] = false;
        if (this.#pinSet.has(i)) continue;
        const curr = this.#curr[i]!;
        const rest = this.#restTarget[i]!;
        const vel = this.#vel[i]!;
        this.#prev[i]!.copy(curr);
        vel.x += (rest.x - curr.x) * ELASTICA_STIFFNESS * subDt;
        vel.y += ((rest.y - curr.y) * ELASTICA_STIFFNESS + GRAVITY_MM_S2) * subDt;
        vel.z += (rest.z - curr.z) * ELASTICA_STIFFNESS * subDt;
        vel.multiplyScalar(damping);
        curr.addScaledVector(vel, subDt);
      }

      // 2. Alternating-sweep Gauss-Seidel constraint projection
      for (let iter = 0; iter < SOLVER_ITERATIONS; iter += 1) {
        for (const pin of this.#pins) {
          this.#curr[pin.index]!.copy(pin.target);
        }

        const forward = iter % 2 === 0;
        for (const span of this.#spans) {
          if (span.isStub) continue;
          if (forward) {
            for (let i = span.startIdx; i < span.endIdx; i += 1) {
              this.#solveDistancePair(i, span.restSegLen);
            }
          } else {
            for (let i = span.endIdx - 1; i >= span.startIdx; i -= 1) {
              this.#solveDistancePair(i, span.restSegLen);
            }
          }
        }

        // Non-conflicting 2-hop bending stiffness (prevents sharp kinks without fighting length)
        if (forward) {
          for (let i = 0; i < nodeCount - 2; i += 1) {
            this.#solveBendPair(i, nodeCount);
          }
        } else {
          for (let i = nodeCount - 3; i >= 0; i -= 1) {
            this.#solveBendPair(i, nodeCount);
          }
        }

        // Floor and obstacle collisions on free nodes
        const minY = floorY + FLOOR_CLEARANCE_MM;
        const startPos = this.#pins[0]!.target;
        const endPos = this.#pins.at(-1)!.target;
        for (let i = 0; i < nodeCount; i += 1) {
          if (this.#pinSet.has(i)) continue;
          const p = this.#curr[i]!;
          if (p.y < minY) {
            p.y = minY;
            this.#collided[i] = true;
          }
          for (const obs of _activeObstacles) {
            if (pushPointOutOfObstacle(p, obs, 0.45, _push)) {
              p.add(_push);
              this.#collided[i] = true;
            }
          }
          // Avoid self-parts (only exempt stub-adjacent node from the specific PCB holding that pad)
          for (const obs of _activeSelfObstacles) {
            if (
              (i <= 2 && isStubObstacle(obs, startPos)) ||
              (i >= nodeCount - 3 && isStubObstacle(obs, endPos))
            ) {
              continue;
            }
            if (pushPointOutOfObstacle(p, obs, 0.35, _push)) {
              p.add(_push);
              this.#collided[i] = true;
            }
          }
        }

        // Segment-midpoint anti-tunneling pass prevents segments from cutting across thin deck plates/slot lips
        for (let i = 0; i < nodeCount - 1; i += 1) {
          const pin0 = this.#pinSet.has(i);
          const pin1 = this.#pinSet.has(i + 1);
          if (pin0 && pin1) continue;
          const p0 = this.#curr[i]!;
          const p1 = this.#curr[i + 1]!;
          const resolveMid = (obs: RibbonObstacle, topWeight: number) => {
            _mid.addVectors(p0, p1).multiplyScalar(0.5);
            if (!pushPointOutOfObstacle(_mid, obs, topWeight, _push)) return;
            if (!pin0 && !pin1) {
              p0.add(_push);
              p1.add(_push);
              this.#collided[i] = true;
              this.#collided[i + 1] = true;
            } else if (!pin0) {
              p0.addScaledVector(_push, 2);
              this.#collided[i] = true;
            } else {
              p1.addScaledVector(_push, 2);
              this.#collided[i + 1] = true;
            }
          };
          for (const obs of _activeObstacles) resolveMid(obs, 0.45);
          for (const obs of _activeSelfObstacles) {
            if (
              (i <= 1 && isStubObstacle(obs, startPos)) ||
              (i + 1 >= nodeCount - 2 && isStubObstacle(obs, endPos))
            ) {
              continue;
            }
            resolveMid(obs, 0.35);
          }
        }
      }

      for (const pin of this.#pins) {
        this.#curr[pin.index]!.copy(pin.target);
      }

      // 3. XPBD velocity derivation with collision damping & stability cap
      for (let i = 0; i < nodeCount; i += 1) {
        if (this.#pinSet.has(i)) continue;
        const curr = this.#curr[i]!;
        const prev = this.#prev[i]!;
        const vel = this.#vel[i]!;
        vel.subVectors(curr, prev);
        if (s === SUBSTEPS - 1) {
          const dSq = vel.lengthSq();
          if (dSq > frameMaxMotionSq) frameMaxMotionSq = dSq;
        }
        vel.multiplyScalar(invSubDt);
        if (this.#collided[i]) vel.multiplyScalar(COLLISION_DAMP);
        const speedSq = vel.lengthSq();
        if (speedSq > MAX_NODE_SPEED_MM_S * MAX_NODE_SPEED_MM_S) {
          vel.multiplyScalar(MAX_NODE_SPEED_MM_S / Math.sqrt(speedSq));
        }
      }
    }

    return frameMaxMotionSq;
  }
}

/**
 * Allocates a fixed-topology ribbon `BufferGeometry` updated in-place every frame without GC churn.
 */
export function createRibbonBufferGeometry(
  lengthSamples: number,
  radialSegments: number,
): BufferGeometry {
  const ringCount = lengthSamples + 1;
  const startCapIdx = ringCount * radialSegments;
  const endCapIdx = startCapIdx + 1;
  const vertexCount = endCapIdx + 1;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const indices: number[] = [];

  for (let i = 0; i < lengthSamples; i += 1) {
    const ring0 = i * radialSegments;
    const ring1 = (i + 1) * radialSegments;
    for (let j = 0; j < radialSegments; j += 1) {
      const nextJ = (j + 1) % radialSegments;
      const a = ring0 + j;
      const b = ring1 + j;
      const c = ring1 + nextJ;
      const d = ring0 + nextJ;
      // Right-handed frame (T, N, B = T x N): B x T = +N outward.
      indices.push(a, d, b, b, d, c);
    }
  }

  // Watertight end caps at i = 0 (outward -T) and i = lengthSamples (outward +T)
  const lastRing = lengthSamples * radialSegments;
  for (let j = 0; j < radialSegments; j += 1) {
    const nextJ = (j + 1) % radialSegments;
    indices.push(startCapIdx, nextJ, j);
    indices.push(endCapIdx, lastRing + j, lastRing + nextJ);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  geometry.userData['ribbonMeta'] = { lengthSamples, radialSegments };
  geometry.boundingSphere = new Sphere(new Vector3(), 1);
  geometry.boundingBox = new Box3();
  return geometry;
}

const _sampleCenters: Vector3[] = [];
const _sampleTangents: Vector3[] = [];
const _sampleNormals: Vector3[] = [];

function ensureScratchCapacity(ringCount: number): void {
  while (_sampleCenters.length < ringCount) {
    _sampleCenters.push(new Vector3());
    _sampleTangents.push(new Vector3());
    _sampleNormals.push(new Vector3());
  }
}

function projectPerp(vec: Vector3, unitAxis: Vector3, out: Vector3): boolean {
  out.copy(vec).addScaledVector(unitAxis, -vec.dot(unitAxis));
  const lenSq = out.lengthSq();
  if (lenSq < 1e-8) return false;
  out.multiplyScalar(1 / Math.sqrt(lenSq));
  return true;
}

function rotateAroundUnitAxis(vec: Vector3, unitAxis: Vector3, angle: number, out: Vector3): void {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dot = unitAxis.dot(vec);
  _cross.crossVectors(unitAxis, vec);
  out.set(
    vec.x * cos + _cross.x * sin + unitAxis.x * dot * (1 - cos),
    vec.y * cos + _cross.y * sin + unitAxis.y * dot * (1 - cos),
    vec.z * cos + _cross.z * sin + unitAxis.z * dot * (1 - cos),
  );
}

/**
 * Updates vertex positions and smooth Bishop-frame elliptical ribbon normals in-place.
 */
export function updateRibbonBufferGeometry(
  geometry: BufferGeometry,
  nodes: readonly Vector3[],
  start: RibbonAnchor,
  end: RibbonAnchor,
  halfWidth: number,
  halfThickness: number,
): void {
  const meta = geometry.userData['ribbonMeta'] as
    { readonly lengthSamples: number; readonly radialSegments: number } | undefined;
  if (meta === undefined || nodes.length < 2) return;

  const { lengthSamples, radialSegments } = meta;
  const ringCount = lengthSamples + 1;
  ensureScratchCapacity(ringCount);

  for (let i = 0; i < ringCount; i += 1) {
    catmullRomPoint(nodes, i / lengthSamples, _sampleCenters[i]!);
  }

  for (let i = 0; i < ringCount; i += 1) {
    const prev = _sampleCenters[Math.max(0, i - 1)]!;
    const next = _sampleCenters[Math.min(lengthSamples, i + 1)]!;
    const tan = _sampleTangents[i]!;
    tan.subVectors(next, prev);
    const len = tan.length();
    if (len < 1e-6) {
      tan.copy(start.normal);
      if (tan.lengthSq() < 1e-6) tan.set(0, 1, 0);
      else tan.normalize();
    } else {
      tan.multiplyScalar(1 / len);
    }
  }

  // Initial orthogonal ribbon width axis aligned with contact pad tangent
  const n0 = _sampleNormals[0]!;
  if (
    !projectPerp(start.tangent, _sampleTangents[0]!, n0) &&
    !projectPerp(end.tangent, _sampleTangents[0]!, n0)
  ) {
    _axis.set(1, 0, 0);
    if (!projectPerp(_axis, _sampleTangents[0]!, n0)) {
      _axis.set(0, 1, 0);
      projectPerp(_axis, _sampleTangents[0]!, n0);
    }
  }

  // Parallel transport along tangent chain
  for (let i = 1; i < ringCount; i += 1) {
    const tPrev = _sampleTangents[i - 1]!;
    const tCurr = _sampleTangents[i]!;
    const nPrev = _sampleNormals[i - 1]!;
    const nCurr = _sampleNormals[i]!;
    _axis.crossVectors(tPrev, tCurr);
    const sinTheta = _axis.length();
    const cosTheta = Math.max(-1, Math.min(1, tPrev.dot(tCurr)));
    if (sinTheta < 1e-5) {
      if (cosTheta < -0.99) {
        nCurr.copy(nPrev);
      } else {
        projectPerp(nPrev, tCurr, nCurr);
      }
    } else {
      _axis.multiplyScalar(1 / sinTheta);
      const angle = Math.atan2(sinTheta, cosTheta);
      rotateAroundUnitAxis(nPrev, _axis, angle, nCurr);
      projectPerp(nCurr, tCurr, nCurr);
    }
  }

  // Distribute shortest symmetric twist ([-pi/2, pi/2]) toward end pad tangent
  const tEnd = _sampleTangents[lengthSamples]!;
  const nEnd = _sampleNormals[lengthSamples]!;
  let totalTwist = 0;
  if (projectPerp(end.tangent, tEnd, _endTan)) {
    _cross.crossVectors(nEnd, _endTan);
    let angle = Math.atan2(_cross.dot(tEnd), Math.max(-1, Math.min(1, nEnd.dot(_endTan))));
    if (angle > Math.PI / 2) angle -= Math.PI;
    else if (angle < -Math.PI / 2) angle += Math.PI;
    totalTwist = angle;
  }

  const posAttr = geometry.getAttribute('position') as BufferAttribute;
  const normAttr = geometry.getAttribute('normal') as BufferAttribute;
  const posArr = posAttr.array as Float32Array;
  const normArr = normAttr.array as Float32Array;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  const invW = 1 / halfWidth;
  const invT = 1 / halfThickness;

  for (let i = 0; i < ringCount; i += 1) {
    const center = _sampleCenters[i]!;
    const tan = _sampleTangents[i]!;
    rotateAroundUnitAxis(_sampleNormals[i]!, tan, (i / lengthSamples) * totalTwist, _rot);
    _normal.copy(_rot);
    _binormal.crossVectors(tan, _normal).normalize();

    const ringOffset = i * radialSegments * 3;
    for (let j = 0; j < radialSegments; j += 1) {
      const phi = (j / radialSegments) * Math.PI * 2;
      const cos = Math.cos(phi);
      const sin = Math.sin(phi);
      const wOff = cos * halfWidth;
      const tOff = sin * halfThickness;

      const px = center.x + _normal.x * wOff + _binormal.x * tOff;
      const py = center.y + _normal.y * wOff + _binormal.y * tOff;
      const pz = center.z + _normal.z * wOff + _binormal.z * tOff;

      const idx = ringOffset + j * 3;
      posArr[idx] = px;
      posArr[idx + 1] = py;
      posArr[idx + 2] = pz;

      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (pz < minZ) minZ = pz;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
      if (pz > maxZ) maxZ = pz;

      const nw = cos * invW;
      const nt = sin * invT;
      const nx = _normal.x * nw + _binormal.x * nt;
      const ny = _normal.y * nw + _binormal.y * nt;
      const nz = _normal.z * nw + _binormal.z * nt;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      normArr[idx] = nx / nLen;
      normArr[idx + 1] = ny / nLen;
      normArr[idx + 2] = nz / nLen;
    }
  }

  const startCenter = _sampleCenters[0]!;
  const startTan = _sampleTangents[0]!;
  const startCapOffset = ringCount * radialSegments * 3;
  posArr[startCapOffset] = startCenter.x;
  posArr[startCapOffset + 1] = startCenter.y;
  posArr[startCapOffset + 2] = startCenter.z;
  normArr[startCapOffset] = -startTan.x;
  normArr[startCapOffset + 1] = -startTan.y;
  normArr[startCapOffset + 2] = -startTan.z;

  const endCenter = _sampleCenters[lengthSamples]!;
  const endTan = _sampleTangents[lengthSamples]!;
  const endCapOffset = startCapOffset + 3;
  posArr[endCapOffset] = endCenter.x;
  posArr[endCapOffset + 1] = endCenter.y;
  posArr[endCapOffset + 2] = endCenter.z;
  normArr[endCapOffset] = endTan.x;
  normArr[endCapOffset + 1] = endTan.y;
  normArr[endCapOffset + 2] = endTan.z;

  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;

  if (geometry.boundingBox === null) geometry.boundingBox = new Box3();
  geometry.boundingBox.min.set(minX, minY, minZ);
  geometry.boundingBox.max.set(maxX, maxY, maxZ);

  if (geometry.boundingSphere === null) geometry.boundingSphere = new Sphere();
  _center.set((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
  const rx = (maxX - minX) * 0.5;
  const ry = (maxY - minY) * 0.5;
  const rz = (maxZ - minZ) * 0.5;
  geometry.boundingSphere.center.copy(_center);
  geometry.boundingSphere.radius = Math.hypot(rx, ry, rz);
}
