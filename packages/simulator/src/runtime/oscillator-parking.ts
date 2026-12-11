import type { DeclarationIR, RegionIR } from '@mica-js/device-model';
import type { ElectricalPin, ResistorBranch } from '../electrical';
import { MAX_TIME } from './execution';
import type { Instance } from './instance';
import type { Jit, Process, ResourceSlot } from './state';

interface OscillatorDescriptor {
  readonly outputPins: readonly ElectricalPin[];
  readonly outputSlots: readonly number[];
  readonly writtenStateNames: readonly string[];
  readonly writtenStateSlots: readonly ResourceSlot[];
  readonly readExternalStateSlots: readonly ResourceSlot[];
  readonly readExternalPinSlots: readonly ResourceSlot[];
  readonly allExternalSlots: readonly ResourceSlot[];
  readonly usesNow: boolean;
}

const SLOPE_INV = 0;
const SLOPE_AFF = 1;
const SLOPE_UNSAFE = 2;
type TimeSlope = typeof SLOPE_INV | typeof SLOPE_AFF | typeof SLOPE_UNSAFE;

const ADDITIVE_OPS = new Set(['add', 'subtract']);
const COMPARE_OPS = new Set([
  'equal',
  'notEqual',
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
]);

function combineAdditiveSlope(left: TimeSlope, right: TimeSlope, isSub: boolean): TimeSlope {
  if (left === SLOPE_UNSAFE || right === SLOPE_UNSAFE) return SLOPE_UNSAFE;
  if (!isSub) {
    if (left === SLOPE_INV) return right;
    if (right === SLOPE_INV) return left;
    return SLOPE_UNSAFE;
  }
  if (right === SLOPE_INV) return left;
  if (left === SLOPE_AFF && right === SLOPE_AFF) return SLOPE_INV;
  return SLOPE_UNSAFE;
}

function combineCompareSlope(left: TimeSlope, right: TimeSlope): TimeSlope {
  if ((left === SLOPE_INV && right === SLOPE_INV) || (left === SLOPE_AFF && right === SLOPE_AFF)) {
    return SLOPE_INV;
  }
  return SLOPE_UNSAFE;
}

function joinSlope(left: TimeSlope | undefined, right: TimeSlope): TimeSlope {
  if (left === undefined) return right;
  if (left === SLOPE_UNSAFE || right === SLOPE_UNSAFE) return SLOPE_UNSAFE;
  if (left === right) return left;
  return SLOPE_AFF;
}

function verifyTimeAffine(
  instance: Instance,
  rootBody: RegionIR,
  writtenStates: ReadonlySet<string>,
): boolean {
  const stateSlope = new Map<string, TimeSlope>();
  let stateChanged = true;

  const analyzeBody = (
    body: RegionIR,
    argSlopes: readonly TimeSlope[],
    visiting: Set<string>,
  ): TimeSlope | undefined => {
    const localSlope = new Map<number, TimeSlope>();
    const valueSlope = new Map<number, TimeSlope>();
    let localChanged = false;
    let bodyOutSlope: TimeSlope | undefined;

    const slopeOf = (id: number): TimeSlope => valueSlope.get(id) ?? SLOPE_INV;

    const visit = (region: RegionIR): boolean => {
      for (const op of region.operations) {
        switch (op.kind) {
          case 'constant':
          case 'bytes':
          case 'record':
          case 'readSample':
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'now':
            valueSlope.set(op.result, SLOPE_AFF);
            break;
          case 'parameter':
            valueSlope.set(op.result, argSlopes[op.index] ?? SLOPE_INV);
            break;
          case 'read': {
            if (op.resource === 'state') {
              valueSlope.set(
                op.result,
                writtenStates.has(op.name) ? (stateSlope.get(op.name) ?? SLOPE_INV) : SLOPE_INV,
              );
            } else if (op.resource === 'derived') {
              const key = `\0derived:${op.name}`;
              if (visiting.has(key)) return false;
              const decl = instance.declarations.get(op.name);
              if (decl?.kind !== 'derived') return false;
              visiting.add(key);
              const out = analyzeBody(decl.value.body, [], visiting);
              visiting.delete(key);
              if (out === undefined || out === SLOPE_UNSAFE) return false;
              valueSlope.set(op.result, out);
            } else {
              valueSlope.set(op.result, SLOPE_INV);
            }
            break;
          }
          case 'write': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) return false;
            if (s === SLOPE_AFF && stateSlope.get(op.name) !== SLOPE_AFF) {
              stateSlope.set(op.name, SLOPE_AFF);
              stateChanged = true;
            }
            break;
          }
          case 'local': {
            const s = slopeOf(op.initial);
            if (s === SLOPE_UNSAFE) return false;
            localSlope.set(op.local, s);
            break;
          }
          case 'localRead':
            valueSlope.set(op.result, localSlope.get(op.local) ?? SLOPE_INV);
            break;
          case 'localWrite': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) return false;
            if (s === SLOPE_AFF && localSlope.get(op.local) !== SLOPE_AFF) {
              localSlope.set(op.local, SLOPE_AFF);
              localChanged = true;
            }
            break;
          }
          case 'field':
          case 'optional':
          case 'nonNull':
            valueSlope.set(op.result, slopeOf(op.value) === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            break;
          case 'index':
            valueSlope.set(
              op.result,
              slopeOf(op.value) === SLOPE_INV && slopeOf(op.index) === SLOPE_INV
                ? SLOPE_INV
                : SLOPE_UNSAFE,
            );
            break;
          case 'refEqual':
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'length':
          case 'isNone':
            valueSlope.set(op.result, slopeOf(op.value) === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            break;
          case 'unary':
            valueSlope.set(
              op.result,
              op.operator === 'positive'
                ? slopeOf(op.value)
                : slopeOf(op.value) === SLOPE_INV
                  ? SLOPE_INV
                  : SLOPE_UNSAFE,
            );
            break;
          case 'binary': {
            const ls = slopeOf(op.left);
            const rs = slopeOf(op.right);
            if (ADDITIVE_OPS.has(op.operator)) {
              valueSlope.set(op.result, combineAdditiveSlope(ls, rs, op.operator === 'subtract'));
            } else if (COMPARE_OPS.has(op.operator)) {
              valueSlope.set(op.result, combineCompareSlope(ls, rs));
            } else {
              valueSlope.set(
                op.result,
                ls === SLOPE_INV && rs === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE,
              );
            }
            break;
          }
          case 'numeric': {
            if (op.builtin === 'min' || op.builtin === 'max') {
              let unified: TimeSlope | undefined;
              for (const argId of op.args) {
                const s = slopeOf(argId);
                if (s === SLOPE_UNSAFE || (unified !== undefined && unified !== s)) {
                  unified = SLOPE_UNSAFE;
                  break;
                }
                unified = s;
              }
              valueSlope.set(op.result, unified ?? SLOPE_INV);
            } else {
              const allInv = op.args.every((argId) => slopeOf(argId) === SLOPE_INV);
              valueSlope.set(op.result, allInv ? SLOPE_INV : SLOPE_UNSAFE);
            }
            break;
          }
          case 'resistor':
            if (slopeOf(op.resistance) !== SLOPE_INV) return false;
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'combineIntents':
            if (op.values.some((id) => slopeOf(id) !== SLOPE_INV)) return false;
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'writeIntent':
            if (slopeOf(op.value) !== SLOPE_INV) return false;
            break;
          case 'wait':
            if (slopeOf(op.duration) !== SLOPE_INV) return false;
            break;
          case 'assert':
            if (slopeOf(op.condition) !== SLOPE_INV) return false;
            if (op.message !== undefined && !visit(op.message.body)) return false;
            break;
          case 'if':
            if (slopeOf(op.condition) !== SLOPE_INV) return false;
            if (!visit(op.yes) || (op.no !== undefined && !visit(op.no))) return false;
            break;
          case 'match':
            if (slopeOf(op.value) !== SLOPE_INV) return false;
            if (
              op.arms.some((arm) => !visit(arm.body)) ||
              (op.otherwise !== undefined && !visit(op.otherwise))
            ) {
              return false;
            }
            break;
          case 'select': {
            if (slopeOf(op.condition) !== SLOPE_INV) return false;
            const prevOut = bodyOutSlope;
            bodyOutSlope = undefined;
            if (!visit(op.yes.body)) return false;
            const ys = bodyOutSlope ?? SLOPE_INV;
            bodyOutSlope = undefined;
            if (!visit(op.no.body)) return false;
            const ns = bodyOutSlope ?? SLOPE_INV;
            bodyOutSlope = prevOut;
            valueSlope.set(op.result, joinSlope(ys, ns));
            break;
          }
          case 'and':
          case 'or': {
            if (slopeOf(op.left) !== SLOPE_INV) return false;
            const prevOut = bodyOutSlope;
            bodyOutSlope = undefined;
            if (!visit(op.right.body)) return false;
            const rs = bodyOutSlope ?? SLOPE_INV;
            bodyOutSlope = prevOut;
            valueSlope.set(op.result, rs === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            break;
          }
          case 'while': {
            const prevOut = bodyOutSlope;
            for (let iter = 0; iter < 16; iter++) {
              localChanged = false;
              bodyOutSlope = undefined;
              if (!visit(op.test.body)) return false;
              if ((bodyOutSlope ?? SLOPE_INV) !== SLOPE_INV) return false;
              bodyOutSlope = prevOut;
              if (!visit(op.body)) return false;
              if (!localChanged) break;
            }
            if (localChanged) return false;
            bodyOutSlope = prevOut;
            break;
          }
          case 'loop': {
            for (let iter = 0; iter < 16; iter++) {
              localChanged = false;
              if (!visit(op.body)) return false;
              if (!localChanged) break;
            }
            if (localChanged) return false;
            break;
          }
          case 'return':
          case 'break':
          case 'continue':
            break;
          case 'returnValue':
          case 'yield': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) return false;
            bodyOutSlope = joinSlope(bodyOutSlope, s);
            break;
          }
          case 'call':
          case 'callValue': {
            if (visiting.has(op.name)) return false;
            const fn = instance.declarations.get(op.name);
            if (fn?.kind !== 'function') return false;
            const nextArgs: TimeSlope[] = [];
            for (const arg of op.args) {
              if (arg.kind !== 'value') return false;
              const s = slopeOf(arg.value);
              if (s === SLOPE_UNSAFE) return false;
              nextArgs.push(s);
            }
            visiting.add(op.name);
            const ret = analyzeBody(fn.body, nextArgs, visiting);
            visiting.delete(op.name);
            if (ret === undefined || ret === SLOPE_UNSAFE) return false;
            if (op.kind === 'callValue') valueSlope.set(op.result, ret);
            break;
          }
          default:
            return false;
        }
      }
      return true;
    };

    if (!visit(body)) return undefined;
    return bodyOutSlope ?? SLOPE_INV;
  };

  const maxPasses = writtenStates.size + 4;
  for (let pass = 0; pass < maxPasses && stateChanged; pass++) {
    stateChanged = false;
    const out = analyzeBody(rootBody, [], new Set());
    if (out === undefined) return false;
  }
  return !stateChanged;
}

export function analyzeOscillatorProcess(
  instance: Instance,
  process: Process,
  electricalSlotOf: (pin: ElectricalPin) => number,
): OscillatorDescriptor | undefined {
  const decl = process.declaration;
  if ((decl.kind !== 'start' && decl.kind !== 'on') || !process.resumable || process.batch) {
    return;
  }
  const pins = new Set<ElectricalPin>();
  const readPinNames = new Set<string>();
  const written = new Set<string>();
  const read = new Set<string>();
  const visited = new Set<string>();
  const visitedDerived = new Set<string>();
  let usesNow = false;

  function scan(region: RegionIR): boolean {
    for (const op of region.operations) {
      switch (op.kind) {
        case 'constant':
        case 'parameter':
        case 'local':
        case 'localRead':
        case 'localWrite':
        case 'field':
        case 'index':
        case 'unary':
        case 'binary':
        case 'numeric':
        case 'length':
        case 'isNone':
        case 'optional':
        case 'nonNull':
        case 'record':
        case 'bytes':
        case 'refEqual':
        case 'combineIntents':
        case 'return':
        case 'returnValue':
        case 'break':
        case 'continue':
        case 'yield':
        case 'wait':
          break;
        case 'now':
          usesNow = true;
          break;
        case 'assert':
          if (op.message && !scan(op.message.body)) return false;
          break;
        case 'readSample':
          if (op.pin.kind !== 'pin') return false;
          readPinNames.add(op.pin.name);
          break;
        case 'read':
          if (op.resource === 'state') {
            read.add(op.name);
          } else if (op.resource === 'derived') {
            if (visitedDerived.has(op.name)) break;
            visitedDerived.add(op.name);
            const d: DeclarationIR | undefined = instance.declarations.get(op.name);
            if (d?.kind !== 'derived' || !scan(d.value.body)) return false;
          } else if (op.resource !== 'const' && op.resource !== 'property') {
            return false;
          }
          break;
        case 'write':
          written.add(op.name);
          break;
        case 'writeIntent':
          if (op.pin.kind !== 'pin') return false;
          pins.add(instance.pin(op.pin.name));
          break;
        case 'resistor':
          if (op.to.kind !== 'pin') return false;
          break;
        case 'call':
        case 'callValue': {
          if (visited.has(op.name)) break;
          visited.add(op.name);
          const fn = instance.declarations.get(op.name);
          if (fn?.kind !== 'function' || !scan(fn.body)) return false;
          break;
        }
        case 'if':
          if (!scan(op.yes) || (op.no && !scan(op.no))) return false;
          break;
        case 'match':
          if (op.arms.some((arm) => !scan(arm.body)) || (op.otherwise && !scan(op.otherwise)))
            return false;
          break;
        case 'while':
          if (!scan(op.test.body) || !scan(op.body)) return false;
          break;
        case 'loop':
          if (!scan(op.body)) return false;
          break;
        case 'and':
        case 'or':
          if (!scan(op.right.body)) return false;
          break;
        case 'select':
          if (!scan(op.yes.body) || !scan(op.no.body)) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  }

  if (decl.kind === 'on') {
    const root = decl.sourcePath[0];
    const sourceDecl = root !== undefined ? instance.declarations.get(root) : undefined;
    if (sourceDecl?.kind === 'state') {
      read.add(sourceDecl.name);
    } else if (sourceDecl?.kind === 'pin') {
      readPinNames.add(sourceDecl.name);
    } else if (sourceDecl?.kind === 'derived') {
      visitedDerived.add(sourceDecl.name);
      if (!scan(sourceDecl.value.body)) return;
    } else {
      return;
    }
  }

  if (!scan(decl.body) || pins.size === 0) return;

  const readPins: ElectricalPin[] = [];
  for (const name of readPinNames) {
    const pin = instance.pin(name);
    if (pins.has(pin)) return;
    readPins.push(pin);
  }

  if (usesNow && !verifyTimeAffine(instance, decl.body, written)) return;

  const outputPins = [...pins];
  const writtenStateNames = [...written];
  const writtenStateSlots = writtenStateNames.map((name) => instance.stateResources.get(name)!);
  const readExternalStateSlots = [...read]
    .filter((name) => !written.has(name))
    .map((name) => instance.stateResources.get(name)!);
  const readExternalPinSlots = readPins.map((pin) => instance.sampleResources.get(pin.name)!);
  const allExternalSlots = [
    ...new Set<ResourceSlot>([...readExternalStateSlots, ...readExternalPinSlots]),
  ];
  return {
    outputPins,
    outputSlots: outputPins.map(electricalSlotOf),
    writtenStateNames,
    writtenStateSlots,
    readExternalStateSlots,
    readExternalPinSlots,
    allExternalSlots,
    usesNow,
  };
}

interface SuspendedPhase {
  readonly at: number;
  readonly resumePc: number;
  readonly frameSlots: readonly unknown[];
  readonly ownStateValues: readonly unknown[];
  readonly ownStateVersions: readonly number[];
  readonly pinIntents: readonly (readonly ResistorBranch[])[];
  readonly duration: number;
  readonly externalVersions: readonly number[];
}

interface PhaseSnapshot extends SuspendedPhase {
  readonly affected: readonly number[];
}

interface ParkedCycle {
  readonly phases: readonly PhaseSnapshot[];
  readonly period: number;
  /** The first phase is already active, through (but excluding) nextWakeAt. */
  readonly nextWakeAt: number;
  readonly pinSlots: ReadonlySet<number>;
  readonly resources: ReadonlySet<ResourceSlot>;
  readonly affineOwnStates?: readonly (readonly boolean[])[];
  readonly affineFrameSlots?: readonly (readonly boolean[])[];
}

interface OscillatorTracker {
  readonly process: Process;
  readonly descriptor: OscillatorDescriptor;
  readonly history: PhaseSnapshot[];
  cycle?: ParkedCycle;
}

interface ParkingBoard {
  readonly time: number;
  readonly executionEnd: number;
  readonly jits: readonly Jit[];
  readonly pinsBySlot: readonly ElectricalPin[];
  readonly sampleSlotsBySlot: readonly ResourceSlot[];
  readonly events: { push(at: number, process: Process): void };
  electricalSlot(pin: ElectricalPin): number;
  affectedOscillatorSlots(slot: number): readonly number[] | undefined;
  canDeferAffected(slots: readonly number[]): boolean;
  markOscillatorPin(slot: number): void;
  invalidate(slot: ResourceSlot): void;
}

const HISTORY_LENGTH = 4;
const HISTORY_LENGTH_AFFINE = 10;

function equal<T>(a: readonly T[], b: readonly T[], compare = Object.is): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!compare(a[i]!, b[i]!)) return false;
  return true;
}

function sameIntent(a: readonly ResistorBranch[], b: readonly ResistorBranch[]): boolean {
  return (
    a === b ||
    equal(a, b, (left, right) => left.to === right.to && left.resistance === right.resistance)
  );
}

function samePhase(a: PhaseSnapshot, b: PhaseSnapshot): boolean {
  return (
    a.resumePc === b.resumePc &&
    a.duration === b.duration &&
    equal(a.frameSlots, b.frameSlots) &&
    equal(a.ownStateValues, b.ownStateValues) &&
    equal(a.pinIntents, b.pinIntents, sameIntent) &&
    equal(a.affected, b.affected)
  );
}

function samePhaseStructure(a: PhaseSnapshot, b: PhaseSnapshot): boolean {
  return (
    a.resumePc === b.resumePc &&
    a.duration === b.duration &&
    a.frameSlots.length === b.frameSlots.length &&
    a.ownStateValues.length === b.ownStateValues.length &&
    equal(a.pinIntents, b.pinIntents, sameIntent) &&
    equal(a.affected, b.affected)
  );
}

function classifyAffineSeries(
  a: readonly unknown[],
  b: readonly unknown[],
  c: readonly unknown[] | undefined,
  period: number,
): boolean[] | undefined {
  const mask = new Array<boolean>(a.length);
  for (let i = 0; i < a.length; i++) {
    const v0 = a[i];
    const v1 = b[i];
    const v2 = c?.[i];
    if (Object.is(v0, v1) && (c === undefined || Object.is(v1, v2))) {
      mask[i] = false;
      continue;
    }
    if (
      typeof v0 === 'number' &&
      typeof v1 === 'number' &&
      Number.isSafeInteger(v0) &&
      Number.isSafeInteger(v1) &&
      v1 - v0 === period &&
      (c === undefined ||
        (typeof v2 === 'number' && Number.isSafeInteger(v2) && v2 - v1 === period))
    ) {
      mask[i] = true;
      continue;
    }
    return undefined;
  }
  return mask;
}

interface AffineMatch {
  readonly phases: readonly PhaseSnapshot[];
  readonly period: number;
  readonly affineOwnStates: readonly (readonly boolean[])[];
  readonly affineFrameSlots: readonly (readonly boolean[])[];
}

function tryMatchAffineCycle(
  history: readonly PhaseSnapshot[],
  current: PhaseSnapshot,
): AffineMatch | undefined {
  const repeat = history.findLastIndex((old) => samePhaseStructure(old, current));
  if (repeat === -1) return undefined;
  const cycleLen = history.length - repeat;
  const prevStart = repeat - cycleLen;
  if (prevStart < 0) return undefined;

  const cycle1 = history.slice(prevStart, repeat);
  const cycle2 = history.slice(repeat);
  const period = cycle2.reduce((sum, p) => sum + p.duration, 0);
  if (!(period > 0) || cycle1.reduce((sum, p) => sum + p.duration, 0) !== period) {
    return undefined;
  }
  if (current.at - cycle2[0]!.at !== period || cycle2[0]!.at - cycle1[0]!.at !== period) {
    return undefined;
  }

  const affineOwnStates: boolean[][] = [];
  const affineFrameSlots: boolean[][] = [];
  for (let k = 0; k < cycleLen; k++) {
    const p1 = cycle1[k]!;
    const p2 = cycle2[k]!;
    const p3 = k === 0 ? current : undefined;
    if (!samePhaseStructure(p1, p2) || !equal(p1.externalVersions, p2.externalVersions)) {
      return undefined;
    }
    if (p2.at - p1.at !== period) return undefined;
    const stateMask = classifyAffineSeries(
      p1.ownStateValues,
      p2.ownStateValues,
      p3?.ownStateValues,
      period,
    );
    const frameMask = classifyAffineSeries(p1.frameSlots, p2.frameSlots, p3?.frameSlots, period);
    if (stateMask === undefined || frameMask === undefined) return undefined;
    affineOwnStates.push(stateMask);
    affineFrameSlots.push(frameMask);
  }
  return { phases: cycle2, period, affineOwnStates, affineFrameSlots };
}

export class OscillatorParking {
  private readonly trackers = new WeakMap<Process, OscillatorTracker>();
  private readonly parked = new Set<OscillatorTracker>();
  private readonly parkedPins = new Set<ElectricalPin>();
  private readonly byResource = new Map<ResourceSlot, OscillatorTracker>();
  parks = 0;
  wakes = 0;

  constructor(
    private readonly board: ParkingBoard,
    readonly parkedPinMask: Uint32Array,
  ) {}

  get parkedCount(): number {
    return this.parked.size;
  }

  register(process: Process, descriptor: OscillatorDescriptor): void {
    this.trackers.set(process, { process, descriptor, history: [] });
    for (const slot of [...descriptor.writtenStateSlots, ...descriptor.allExternalSlots]) {
      slot.oscillatorState = true;
    }
  }

  tracks(process: Process): boolean {
    return this.trackers.has(process);
  }

  resetHistory(process: Process): void {
    const tracker = this.trackers.get(process);
    if (tracker !== undefined) tracker.history.length = 0;
  }

  wakeForProcess(process: Process, now: number): boolean {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return false;
    tracker.history.length = 0;
    if (tracker.cycle === undefined) return false;
    this.wake(tracker, now);
    return true;
  }

  private suspensionIsCurrent(descriptor: OscillatorDescriptor, phase: SuspendedPhase): boolean {
    return (
      descriptor.writtenStateSlots.every((slot, i) => slot.version === phase.ownStateVersions[i]) &&
      descriptor.allExternalSlots.every((slot, i) => slot.version === phase.externalVersions[i]) &&
      descriptor.outputPins.every((pin, i) => sameIntent(pin.intent, phase.pinIntents[i]!))
    );
  }

  /** Discard a partial proof if another writer touched the suspension before it resumed. */
  beforeResume(process: Process): void {
    const tracker = this.trackers.get(process);
    const previous = tracker?.history.at(-1);
    if (
      tracker !== undefined &&
      previous !== undefined &&
      !this.suspensionIsCurrent(tracker.descriptor, previous)
    )
      tracker.history.length = 0;
  }

  capturePhase(process: Process, duration: number): SuspendedPhase | undefined {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return;
    if (duration <= 0) {
      tracker.history.length = 0;
      return;
    }
    const { descriptor } = tracker;
    const frame = process.frame!;
    return {
      at: this.board.time,
      resumePc: frame.pc,
      frameSlots: frame.slots.slice(),
      ownStateValues: descriptor.writtenStateNames.map((name) => process.instance.states.get(name)),
      ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
      pinIntents: descriptor.outputPins.map((pin) => pin.intent),
      duration,
      externalVersions: descriptor.allExternalSlots.map((slot) => slot.version),
    };
  }

  /** Admit the suspension only after publication has confirmed its electrical footprint. */
  recordPhase(process: Process, suspended: SuspendedPhase, due: number): boolean {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return false;
    const { descriptor, history } = tracker;
    if (process.pending || !this.suspensionIsCurrent(descriptor, suspended)) {
      history.length = 0;
      return false;
    }
    const affected = new Set<number>();
    for (const slot of descriptor.outputSlots) {
      const slots = this.board.affectedOscillatorSlots(slot);
      if (slots === undefined) {
        history.length = 0;
        return false;
      }
      affected.add(slot);
      for (const output of slots) affected.add(output);
    }
    const affectedSlots = [...affected];
    if (
      !this.board.canDeferAffected(affectedSlots) ||
      descriptor.writtenStateSlots.some(
        (slot) => slot.subscribers.size !== 0 || (slot.waiters?.size ?? 0) !== 0,
      ) ||
      this.board.jits.some(
        (jit) =>
          jit.readsUnknownSample ||
          affectedSlots.some((slot) => jit.readElectricalSlotSet?.has(slot)) ||
          // Compiled instructions can access their instance's numeric state bank directly.
          (jit.active &&
            !jit.stopped &&
            jit.instance === process.instance &&
            (descriptor.writtenStateSlots.length !== 0 ||
              descriptor.readExternalStateSlots.length !== 0)),
      )
    ) {
      history.length = 0;
      return false;
    }
    const phase: PhaseSnapshot = {
      ...suspended,
      affected: affectedSlots,
    };
    const previous = history.at(-1);
    if (
      previous &&
      (!equal(previous.externalVersions, phase.externalVersions) ||
        !equal(previous.affected, phase.affected))
    )
      history.length = 0;

    if (descriptor.usesNow) {
      const affine = tryMatchAffineCycle(history, phase);
      if (
        affine !== undefined &&
        this.tryPark(tracker, affine.phases, due, affine.affineOwnStates, affine.affineFrameSlots)
      ) {
        return true;
      }
      if (history.length === HISTORY_LENGTH_AFFINE) history.shift();
      history.push(phase);
      return false;
    }

    const repeat = history.findLastIndex((old) => samePhase(old, phase));
    if (repeat !== -1 && this.tryPark(tracker, history.slice(repeat), due)) return true;
    if (history.length === HISTORY_LENGTH) history.shift();
    history.push(phase);
    return false;
  }

  private tryPark(
    tracker: OscillatorTracker,
    phases: readonly PhaseSnapshot[],
    due: number,
    affineOwnStates?: readonly (readonly boolean[])[],
    affineFrameSlots?: readonly (readonly boolean[])[],
  ): boolean {
    const period = phases.reduce((sum, phase) => sum + phase.duration, 0);
    // Let the ordinary scheduler report the first out-of-range suspension near MAX_TIME.
    if (
      !(period > 0) ||
      this.board.executionEnd > MAX_TIME - period ||
      due > this.board.executionEnd
    ) {
      return false;
    }
    if (affineOwnStates !== undefined && affineFrameSlots !== undefined) {
      for (let i = 0; i < phases.length; i++) {
        const phase = phases[i]!;
        const maxShift = Math.max(0, this.board.executionEnd - phase.at) + period;
        const sMask = affineOwnStates[i]!;
        for (let s = 0; s < sMask.length; s++) {
          if (!sMask[s]) continue;
          const v = phase.ownStateValues[s] as number;
          if (!Number.isSafeInteger(v + maxShift)) return false;
        }
        const fMask = affineFrameSlots[i]!;
        for (let f = 0; f < fMask.length; f++) {
          if (!fMask[f]) continue;
          const v = phase.frameSlots[f] as number;
          if (!Number.isSafeInteger(v + maxShift)) return false;
        }
      }
    }
    const { descriptor } = tracker;
    const pinSlots = new Set(phases.flatMap((phase) => phase.affected));
    if (!this.board.canDeferAffected([...pinSlots])) return false;
    const resources = new Set([
      ...descriptor.writtenStateSlots,
      ...descriptor.allExternalSlots,
      ...[...pinSlots].map((slot) => this.board.sampleSlotsBySlot[slot]!),
    ]);
    // Keep each parked resource under one owner, including dependencies of the cycle.
    for (const slot of resources) if (this.byResource.has(slot)) return false;
    for (const slot of resources) this.byResource.set(slot, tracker);
    for (const slot of pinSlots) {
      this.parkedPinMask[slot] = 1;
      this.parkedPins.add(this.board.pinsBySlot[slot]!);
    }
    tracker.cycle = {
      phases,
      period,
      nextWakeAt: due,
      pinSlots,
      resources,
      ...(affineOwnStates !== undefined && affineFrameSlots !== undefined
        ? { affineOwnStates, affineFrameSlots }
        : {}),
    };
    this.parked.add(tracker);
    this.parks++;
    return true;
  }

  wakeForResource(slot: ResourceSlot, now: number): boolean {
    const tracker = this.byResource.get(slot);
    if (tracker === undefined) return false;
    this.wake(tracker, now);
    return true;
  }

  wakeForPin(slot: number, now: number): boolean {
    return (
      this.parkedPinMask[slot] === 1 &&
      this.wakeForResource(this.board.sampleSlotsBySlot[slot]!, now)
    );
  }

  touchPinIntent(
    slot: number,
    previous: readonly ResistorBranch[],
    next: readonly ResistorBranch[],
    now: number,
  ): boolean {
    if (this.parked.size === 0) return false;
    let woke = false;
    if (this.parkedPinMask[slot] !== 0 && this.wakeForPin(slot, now)) {
      woke = true;
      if (this.parked.size === 0) return true;
    }
    // A resistor can be owned by the other end of an edge. Include both endpoints
    // when it is added, moved, or removed.
    for (let i = 0; i < previous.length; i++) {
      const target = previous[i]!.to;
      if (!this.parkedPins.has(target)) continue;
      if (this.wakeForPin(this.board.electricalSlot(target), now)) {
        woke = true;
        if (this.parked.size === 0) return true;
      }
    }
    for (let i = 0; i < next.length; i++) {
      const target = next[i]!.to;
      if (!this.parkedPins.has(target)) continue;
      if (this.wakeForPin(this.board.electricalSlot(target), now)) {
        woke = true;
        if (this.parked.size === 0) return true;
      }
    }
    return woke;
  }

  wakeForBatch(instance: Instance, writes: ReadonlySet<ResourceSlot>, now: number): boolean {
    let woke = false;
    for (const slot of writes) if (this.wakeForResource(slot, now)) woke = true;
    // A bound batch can also load phase-owned state without calling Instance.read.
    for (const tracker of [...this.parked]) {
      if (tracker.process.instance !== instance || !tracker.descriptor.writtenStateSlots.length)
        continue;
      this.wake(tracker, now);
      woke = true;
    }
    return woke;
  }

  wakeAll(now: number): boolean {
    if (this.parked.size === 0) return false;
    for (const tracker of [...this.parked]) this.wake(tracker, now);
    return true;
  }

  private wake(tracker: OscillatorTracker, now: number): void {
    const { cycle, descriptor, process } = tracker;
    const { nextWakeAt, phases, period, pinSlots, resources, affineOwnStates, affineFrameSlots } =
      cycle!;
    // Unregister before publishing anything so the catch-up cannot wake itself.
    this.parked.delete(tracker);
    delete tracker.cycle;
    for (const slot of pinSlots) {
      this.parkedPinMask[slot] = 0;
      this.parkedPins.delete(this.board.pinsBySlot[slot]!);
    }
    for (const slot of resources) this.byResource.delete(slot);
    this.wakes++;

    let due = nextWakeAt;
    let index = 0;
    if (now >= nextWakeAt) {
      const elapsed = now - nextWakeAt;
      const fullCycles = Math.floor(elapsed / period);
      let remainder = elapsed - fullCycles * period;
      let phaseOffset = 0;
      index = 1 % phases.length;
      while (remainder >= phases[index]!.duration) {
        const dur = phases[index]!.duration;
        remainder -= dur;
        phaseOffset += dur;
        index = (index + 1) % phases.length;
      }
      const phase = phases[index]!;
      const phaseStart = nextWakeAt + fullCycles * period + phaseOffset;
      due = phaseStart + phase.duration;
      const shift = phaseStart - phase.at;
      const frameMask = affineFrameSlots?.[index];
      const stateMask = affineOwnStates?.[index];
      const frame = process.frame!;
      frame.pc = phase.resumePc;
      frame.duration = phase.duration;
      frame.slots.length = phase.frameSlots.length;
      for (let i = 0; i < phase.frameSlots.length; i++) {
        const raw = phase.frameSlots[i];
        frame.slots[i] = frameMask?.[i] ? (raw as number) + shift : raw;
      }
      const { states } = process.instance;
      for (let i = 0; i < descriptor.writtenStateNames.length; i++) {
        const name = descriptor.writtenStateNames[i]!;
        const raw = phase.ownStateValues[i];
        const value = stateMask?.[i] ? (raw as number) + shift : raw;
        if (Object.is(states.get(name), value)) continue;
        states.set(name, value);
        this.board.invalidate(descriptor.writtenStateSlots[i]!);
      }
      for (let i = 0; i < descriptor.outputPins.length; i++) {
        const pin = descriptor.outputPins[i]!;
        const intent = phase.pinIntents[i]!;
        if (sameIntent(pin.intent, intent)) continue;
        pin.intent = intent;
        this.board.markOscillatorPin(descriptor.outputSlots[i]!);
      }
    }
    if (descriptor.usesNow) {
      tracker.history.length = 0;
    } else {
      // Keep one contiguous cycle of evidence, ending at the restored phase. A later touch
      // of an input, state, or output will invalidate it before the next real resume.
      tracker.history.length = 0;
      for (let i = 1; i < phases.length; i++)
        tracker.history.push(phases[(index + i) % phases.length]!);
      tracker.history.push({
        ...phases[index]!,
        ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
      });
    }
    this.board.events.push(due, process);
  }
}
