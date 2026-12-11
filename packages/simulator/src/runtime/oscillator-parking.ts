import type { RegionIR } from '@mica-js/device-model';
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
}

export function analyzeOscillatorProcess(
  instance: Instance,
  process: Process,
  electricalSlotOf: (pin: ElectricalPin) => number,
): OscillatorDescriptor | undefined {
  if (process.declaration.kind !== 'start' || !process.resumable || process.batch) return;
  const pins = new Set<ElectricalPin>();
  const written = new Set<string>();
  const read = new Set<string>();
  const visited = new Set<string>();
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
        case 'read':
          if (op.resource === 'state') read.add(op.name);
          else if (op.resource !== 'const' && op.resource !== 'property') return false;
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
  if (!scan(process.declaration.body) || pins.size === 0) return;
  const outputPins = [...pins];
  const writtenStateNames = [...written];
  return {
    outputPins,
    outputSlots: outputPins.map(electricalSlotOf),
    writtenStateNames,
    writtenStateSlots: writtenStateNames.map((name) => instance.stateResources.get(name)!),
    readExternalStateSlots: [...read]
      .filter((name) => !written.has(name))
      .map((name) => instance.stateResources.get(name)!),
  };
}

interface SuspendedPhase {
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
    for (const slot of [...descriptor.writtenStateSlots, ...descriptor.readExternalStateSlots])
      slot.oscillatorState = true;
  }

  tracks(process: Process): boolean {
    return this.trackers.has(process);
  }

  private suspensionIsCurrent(descriptor: OscillatorDescriptor, phase: SuspendedPhase): boolean {
    return (
      descriptor.writtenStateSlots.every((slot, i) => slot.version === phase.ownStateVersions[i]) &&
      descriptor.readExternalStateSlots.every(
        (slot, i) => slot.version === phase.externalVersions[i],
      ) &&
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
      resumePc: frame.pc,
      frameSlots: frame.slots.slice(),
      ownStateValues: descriptor.writtenStateNames.map((name) => process.instance.states.get(name)),
      ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
      pinIntents: descriptor.outputPins.map((pin) => pin.intent),
      duration,
      externalVersions: descriptor.readExternalStateSlots.map((slot) => slot.version),
    };
  }

  /** Admit the suspension only after publication has confirmed its electrical footprint. */
  recordPhase(process: Process, suspended: SuspendedPhase, due: number): boolean {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return false;
    const { descriptor, history } = tracker;
    if (!this.suspensionIsCurrent(descriptor, suspended)) {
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
  ): boolean {
    const period = phases.reduce((sum, phase) => sum + phase.duration, 0);
    // Let the ordinary scheduler report the first out-of-range suspension near MAX_TIME.
    if (this.board.executionEnd > MAX_TIME - period || due > this.board.executionEnd) return false;
    const { descriptor } = tracker;
    const pinSlots = new Set(phases.flatMap((phase) => phase.affected));
    if (!this.board.canDeferAffected([...pinSlots])) return false;
    const resources = new Set([
      ...descriptor.writtenStateSlots,
      ...descriptor.readExternalStateSlots,
      ...[...pinSlots].map((slot) => this.board.sampleSlotsBySlot[slot]!),
    ]);
    // Keep each parked resource under one owner, including dependencies of the cycle.
    for (const slot of resources) if (this.byResource.has(slot)) return false;
    for (const slot of resources) this.byResource.set(slot, tracker);
    for (const slot of pinSlots) {
      this.parkedPinMask[slot] = 1;
      this.parkedPins.add(this.board.pinsBySlot[slot]!);
    }
    tracker.cycle = { phases, period, nextWakeAt: due, pinSlots, resources };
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
    const { nextWakeAt, phases, period, pinSlots, resources } = cycle!;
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
      let remainder = (now - nextWakeAt) % period;
      index = 1 % phases.length;
      while (remainder >= phases[index]!.duration) {
        remainder -= phases[index]!.duration;
        index = (index + 1) % phases.length;
      }
      const phase = phases[index]!;
      due = now + (phase.duration - remainder);
      const frame = process.frame!;
      frame.pc = phase.resumePc;
      frame.duration = phase.duration;
      frame.slots.length = phase.frameSlots.length;
      for (let i = 0; i < phase.frameSlots.length; i++) frame.slots[i] = phase.frameSlots[i];
      const { states } = process.instance;
      for (let i = 0; i < descriptor.writtenStateNames.length; i++) {
        const name = descriptor.writtenStateNames[i]!;
        const value = phase.ownStateValues[i];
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
    // Keep one contiguous cycle of evidence, ending at the restored phase. A later touch
    // of an input, state, or output will invalidate it before the next real resume.
    tracker.history.length = 0;
    for (let i = 1; i < phases.length; i++)
      tracker.history.push(phases[(index + i) % phases.length]!);
    tracker.history.push({
      ...phases[index]!,
      ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
    });
    this.board.events.push(due, process);
  }
}
