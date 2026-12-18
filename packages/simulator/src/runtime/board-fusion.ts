import type { DeclarationIR, OperationIR, RegionIR } from '@mica-js/device-model';
import type { ReactionFrame, SynchronousRunner } from '@mica-js/compiler';
import {
  ElectricalError,
  validateResistance,
  type ElectricalPin,
  type PinSample,
  type ResistorBranch,
} from '../electrical';
import type { NetDescription } from '../types';
import type { Instance } from './instance';
import type { ObservationChain, Reaction, ResourceSlot } from './state';

export const FUSION_PROBE = Symbol.for('mica-js.simulator/board-fusion');

export const FLOATING_SAMPLE: PinSample = Object.freeze({
  voltage: null,
  level: 'unknown',
  status: 'floating',
});

export type NetClassification = 'dead' | 'constant' | 'single-node-switched' | 'residual';

export type IntentPinTargets = readonly (string | null)[] | 'unknown';

export interface PinEffectCallbacks {
  onReadPin(pin: string | null): void;
  onWritePin(pin: string | null, targets: IntentPinTargets): void;
  onCall?(name: string): void;
  onReadDerived?(name: string): void;
  onWriteState?(name: string): void;
  onWriteMemory?(name: string | null): void;
  onSideEffect?(): void;
}

export interface BoardFusionCounts {
  dead: number;
  constant: number;
  singleNodeSwitched: number;
  residual: number;
}

export interface ReactionEdgeGuard {
  readonly hasRequirePrevious: boolean;
  readonly requirePrevious: unknown;
  readonly hasRequireCurrent: boolean;
  readonly requireCurrent: unknown;
  readonly hasForbidCurrent: boolean;
  readonly forbidCurrent: unknown;
}

export type PinLevel = PinSample['level'];

export interface ReactionPinLevelGuard {
  readonly pin: ElectricalPin;
  readonly pinName: string;
  readonly requireLevel?: PinLevel;
  readonly forbidLevel?: PinLevel;
}

export interface ReactionStateGuard {
  readonly instance: Instance;
  readonly stateSlots: readonly ResourceSlot[];
  readonly isBlocking: () => boolean;
}

export type FusedSyncTarget =
  | {
      readonly kind: 'reaction';
      readonly order: number;
      readonly reaction: Reaction;
      readonly pinSlot: number;
      readonly pin: ElectricalPin;
      readonly field: 'sample' | 'level' | 'voltage' | 'status' | undefined;
      readonly edgeGuard: ReactionEdgeGuard | undefined;
      readonly pinLevelGuard?: ReactionPinLevelGuard;
      readonly stateGuard?: ReactionStateGuard;
      runner: SynchronousRunner;
    }
  | {
      readonly kind: 'chain';
      readonly order: number;
      readonly chain: ObservationChain;
      readonly reactions: readonly {
        readonly reaction: Reaction;
        readonly edgeGuard: ReactionEdgeGuard | undefined;
        runner: SynchronousRunner;
      }[];
    };

export type FusedFastCapture =
  | { readonly kind: 'pinLevel'; readonly pin: ElectricalPin }
  | { readonly kind: 'pinSample'; readonly pin: ElectricalPin };

export interface FusedFastReaction {
  readonly reaction: Reaction;
  readonly pin0: ElectricalPin;
  readonly pin1: ElectricalPin;
  readonly sampleSlot0: ResourceSlot;
  readonly sampleSlot1: ResourceSlot;
  readonly pinIndexInNet: 0 | 1;
  readonly field: 'sample' | 'level' | 'voltage' | 'status' | undefined;
  readonly edgeGuard: ReactionEdgeGuard | undefined;
  readonly runner: SynchronousRunner;
  readonly runReaction: (reaction?: ReactionFrame) => unknown;
  readonly targetInstance: Instance;
  readonly frame: { previous: unknown; current: unknown; readonly captures: unknown[] };
  readonly captures?: readonly FusedFastCapture[] | undefined;
}

export interface FusedNetSyncPlan {
  readonly net: SwitchedNet;
  readonly targets: readonly FusedSyncTarget[];
  readonly touchedInstances: ReadonlySet<Instance>;
  readonly writesSwitchedNets: readonly number[];
}

export interface ConstantNetBranch {
  readonly pin: ElectricalPin;
  readonly voltage: number;
  readonly branch: ResistorBranch;
}

const EMPTY_CONSTANT_BRANCHES: readonly ConstantNetBranch[] = Object.freeze([]);

export interface SwitchedNet {
  readonly netIdx: number;
  readonly slots: readonly number[];
  readonly pins: readonly ElectricalPin[];
  readonly pin0: ElectricalPin | undefined;
  readonly pin1: ElectricalPin | undefined;
  readonly floatingSamples: readonly PinSample[];
  readonly constantBranches: readonly ConstantNetBranch[];
  active: boolean;
  pending: boolean;
  fusedPending: boolean;
  cyclic: boolean;
  sampleSlot0: ResourceSlot | undefined;
  sampleSlot1: ResourceSlot | undefined;
  directSync: FusedNetSyncPlan | undefined;
  fastReaction: FusedFastReaction | undefined;
  readonly sampleCache: Map<number, readonly PinSample[]>;
  cachedIntent0: readonly ResistorBranch[] | undefined;
  cachedSamples0: readonly PinSample[] | undefined;
  cachedIntent1: readonly ResistorBranch[] | undefined;
  cachedSamples1: readonly PinSample[] | undefined;
  cacheCursor: 0 | 1;
}

export interface BoardFusionReport {
  readonly enabled: boolean;
  readonly counts: Readonly<BoardFusionCounts>;
  readonly promotions: number;
  readonly demotions: number;
  readonly switchedSolves: number;
  readonly cyclicNets: readonly string[];
  readonly fusedSyncNets: number;
  readonly fusedSyncDispatches: number;
  readonly fusedEdgeSkips: number;
  readonly nets: readonly {
    readonly id: string;
    readonly classification: NetClassification;
    readonly pins: readonly string[];
    readonly voltage?: number;
  }[];
}

export interface BoardFusionPlan {
  readonly enabled: boolean;
  readonly deadSlots: Uint8Array;
  readonly constantSamples: readonly (PinSample | undefined)[];
  readonly constantVoltages: Float64Array;
  readonly switchedNetBySlot: (SwitchedNet | undefined)[];
  readonly switchedNetsByNet: (SwitchedNet | undefined)[];
  readonly constantPinSwitchedNets: readonly (readonly SwitchedNet[] | undefined)[];
  readonly slotNet: Int32Array;
  readonly netSlots: readonly (readonly number[])[];
  readonly netIds: readonly string[];
  readonly netKinds: NetClassification[];
  readonly netVoltages: readonly (number | undefined)[];
  readonly netCoupling: readonly (readonly number[])[];
  readonly counts: BoardFusionCounts;
  promotions: number;
  demotions: number;
  switchedSolves: number;
  cyclicNets: string[];
  fusedSyncNets: number;
  fusedSyncDispatches: number;
  fusedEdgeSkips: number;
}

function mergeIntentTargets(left: IntentPinTargets, right: IntentPinTargets): IntentPinTargets {
  if (left === 'unknown' || right === 'unknown') return 'unknown';
  if (right.length === 0) return left;
  if (left.length === 0) return right;
  const merged = [...left];
  for (const target of right) if (!merged.includes(target)) merged.push(target);
  return merged;
}

/**
 * Scan every operation in `region` and nested value/statement sub-regions for pin sample reads,
 * intent writes (with conservatively resolved resistor targets), and static function calls.
 */
export function scanRegionPinEffects(region: RegionIR, callbacks: PinEffectCallbacks): void {
  const intentTargets = new Map<number, IntentPinTargets>();

  const scan = (current: RegionIR, onYield?: (targets: IntentPinTargets) => void): void => {
    for (const op of current.operations) {
      visitOp(op, onYield);
    }
  };

  const scanValueRegion = (body: RegionIR, trackIntentYield: boolean): IntentPinTargets => {
    if (!trackIntentYield) {
      scan(body);
      return [];
    }
    let combined: IntentPinTargets = [];
    let sawYield = false;
    scan(body, (targets) => {
      combined = sawYield ? mergeIntentTargets(combined, targets) : targets;
      sawYield = true;
    });
    return sawYield ? combined : 'unknown';
  };

  const visitOp = (op: OperationIR, onYield?: (targets: IntentPinTargets) => void): void => {
    switch (op.kind) {
      case 'readSample':
        callbacks.onReadPin(op.pin.kind === 'pin' ? op.pin.name : null);
        return;
      case 'resistor':
        intentTargets.set(op.result, [op.to.kind === 'pin' ? op.to.name : null]);
        return;
      case 'combineIntents': {
        let targets: IntentPinTargets = [];
        for (const id of op.values) {
          const entry = intentTargets.get(id);
          if (entry === undefined) {
            targets = 'unknown';
            break;
          }
          targets = mergeIntentTargets(targets, entry);
        }
        intentTargets.set(op.result, targets);
        return;
      }
      case 'writeIntent': {
        const targets = intentTargets.get(op.value) ?? 'unknown';
        callbacks.onWritePin(op.pin.kind === 'pin' ? op.pin.name : null, targets);
        return;
      }
      case 'read':
        if (op.resource === 'derived') callbacks.onReadDerived?.(op.name);
        return;
      case 'write':
        callbacks.onWriteState?.(op.name);
        return;
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
      case 'storeF32le':
      case 'storeF64le':
        callbacks.onWriteMemory?.(op.memory.kind === 'memory' ? op.memory.name : null);
        return;
      case 'send':
      case 'notify':
        callbacks.onSideEffect?.();
        return;
      case 'call':
      case 'callValue':
        callbacks.onCall?.(op.name);
        return;
      case 'yield':
        if (onYield !== undefined) onYield(intentTargets.get(op.value) ?? 'unknown');
        return;
      case 'select': {
        const trackIntent = op.type.kind === 'intent';
        const yesTargets = scanValueRegion(op.yes.body, trackIntent);
        const noTargets = scanValueRegion(op.no.body, trackIntent);
        if (trackIntent) intentTargets.set(op.result, mergeIntentTargets(yesTargets, noTargets));
        return;
      }
      case 'match': {
        for (const arm of op.arms) scan(arm.body, onYield);
        if (op.otherwise) scan(op.otherwise, onYield);
        return;
      }
      case 'if':
        scan(op.yes, onYield);
        if (op.no) scan(op.no, onYield);
        return;
      case 'while':
        scan(op.test.body);
        scan(op.body);
        return;
      case 'loop':
        scan(op.body);
        return;
      case 'and':
      case 'or':
        scan(op.right.body);
        return;
      case 'assert':
        if (op.message) scan(op.message.body);
        return;
      default:
        return;
    }
  };

  scan(region);
}

/** Exact threshold interpretation matching `createElectricalNetwork`. */
export function pinConstantSample(
  pin: Pick<ElectricalPin, 'low' | 'high'>,
  voltage: number,
): ElectricalPin['sample'] {
  const level: ElectricalPin['sample']['level'] =
    pin.low === undefined
      ? 'unknown'
      : voltage <= pin.low
        ? 'low'
        : voltage >= pin.high!
          ? 'high'
          : 'unknown';
  return Object.freeze({ voltage, level, status: 'valid' });
}

/** Classify every board net into dead, constant, single-node-switched, or residual. */
export function analyzeBoardFusion(
  instances: readonly Instance[],
  netDescriptions: readonly NetDescription[],
  electricalSlotOf: (pin: ElectricalPin) => number,
  enabled: boolean,
): BoardFusionPlan {
  let totalSlots = 0;
  for (const instance of instances) totalSlots += instance.pins.size;

  const slotPin: ElectricalPin[] = new Array(totalSlots);
  const slotInstance: Instance[] = new Array(totalSlots);
  const slotNet = new Int32Array(totalSlots).fill(-1);
  const netSlots: number[][] = [];
  const netIds: string[] = [];
  const netVoltages: (number | undefined)[] = [];

  for (const instance of instances) {
    for (const pin of instance.pins.values()) {
      const slot = electricalSlotOf(pin);
      slotPin[slot] = pin;
      slotInstance[slot] = instance;
    }
  }

  const byInstanceId = new Map(instances.map((instance) => [instance.id, instance]));
  for (const net of netDescriptions) {
    const netIdx = netIds.length;
    const members: number[] = [];
    for (const endpoint of net.pins) {
      const pin = byInstanceId.get(endpoint.instance)!.pin(endpoint.pin);
      const slot = electricalSlotOf(pin);
      slotNet[slot] = netIdx;
      members.push(slot);
    }
    netIds.push(net.id);
    netSlots.push(members);
    netVoltages.push(Object.hasOwn(net, 'voltage') ? net.voltage : undefined);
  }

  for (let slot = 0; slot < totalSlots; slot++) {
    if (slotNet[slot] !== -1) continue;
    const netIdx = netIds.length;
    slotNet[slot] = netIdx;
    netIds.push(`__unconnected:${slotPin[slot]!.id}`);
    netSlots.push([slot]);
    netVoltages.push(undefined);
  }

  const netCount = netIds.length;
  const deadSlots = new Uint8Array(totalSlots);
  const constantSamples: (PinSample | undefined)[] = new Array(totalSlots).fill(undefined);
  const constantVoltages = new Float64Array(totalSlots).fill(Number.NaN);
  const switchedNetBySlot: (SwitchedNet | undefined)[] = new Array(totalSlots).fill(undefined);
  const switchedNetsByNet: (SwitchedNet | undefined)[] = new Array(netCount).fill(undefined);
  const netKinds: NetClassification[] = new Array(netCount).fill('residual');
  const counts: BoardFusionCounts = {
    dead: 0,
    constant: 0,
    singleNodeSwitched: 0,
    residual: enabled ? 0 : netCount,
  };

  if (!enabled) {
    return {
      enabled: false,
      deadSlots,
      constantSamples,
      constantVoltages,
      switchedNetBySlot,
      switchedNetsByNet,
      constantPinSwitchedNets: [],
      slotNet,
      netSlots,
      netIds,
      netKinds,
      netVoltages,
      netCoupling: Array.from({ length: netCount }, () => []),
      counts,
      promotions: 0,
      demotions: 0,
      switchedSolves: 0,
      cyclicNets: [],
      fusedSyncNets: 0,
      fusedSyncDispatches: 0,
      fusedEdgeSkips: 0,
    };
  }

  const isConstantNet = (netIdx: number): boolean => netVoltages[netIdx] !== undefined;
  const nonConstantNetOf = (instance: Instance, pinName: string): number | undefined => {
    const pin = instance.pins.get(pinName);
    if (pin === undefined) return undefined;
    const netIdx = slotNet[electricalSlotOf(pin)]!;
    return isConstantNet(netIdx) ? undefined : netIdx;
  };

  // Non-constant nets referenced by any pin read in static IR.
  const readNets = new Set<number>();
  // Undirected coupling edges between non-constant nets created by cross-net resistor branches.
  const coupling = Array.from({ length: netCount }, () => new Set<number>());
  // Non-constant nets that observe a cross-net or unknown resistor branch, so not single-node-switched.
  const coupledNets = new Uint8Array(netCount);
  const dynamicWrittenConstSlots = new Uint8Array(totalSlots);
  const constantBranchesByNet: (ConstantNetBranch[] | undefined)[] = new Array(netCount);
  const constantPinSwitchedNets: (SwitchedNet[] | undefined)[] = new Array(totalSlots);

  const instanceNonConstantNets = new Map<Instance, number[]>();
  for (const instance of instances) {
    const list: number[] = [];
    const seen = new Set<number>();
    for (const pin of instance.pins.values()) {
      const netIdx = slotNet[electricalSlotOf(pin)]!;
      if (!isConstantNet(netIdx) && !seen.has(netIdx)) {
        seen.add(netIdx);
        list.push(netIdx);
      }
    }
    instanceNonConstantNets.set(instance, list);
  }

  const couplePair = (a: number, b: number): void => {
    coupledNets[a] = 1;
    coupledNets[b] = 1;
    if (a !== b) {
      coupling[a]!.add(b);
      coupling[b]!.add(a);
    }
  };

  const coupleAllInstanceNonConstant = (instance: Instance): void => {
    const nets = instanceNonConstantNets.get(instance)!;
    for (const n of nets) coupledNets[n] = 1;
    if (nets.length < 2) return;
    const anchor = nets[0]!;
    for (let i = 1; i < nets.length; i++) couplePair(anchor, nets[i]!);
  };

  for (const instance of instances) {
    const onReadPin = (pinName: string | null): void => {
      if (pinName === null) {
        for (const netIdx of instanceNonConstantNets.get(instance)!) readNets.add(netIdx);
        return;
      }
      const netIdx = nonConstantNetOf(instance, pinName);
      if (netIdx !== undefined) readNets.add(netIdx);
    };

    const onWritePin = (pinName: string | null, targets: IntentPinTargets): void => {
      if (pinName === null) {
        for (const pin of instance.pins.values()) {
          const slot = electricalSlotOf(pin);
          if (isConstantNet(slotNet[slot]!)) dynamicWrittenConstSlots[slot] = 1;
        }
        if (targets === 'unknown') {
          coupleAllInstanceNonConstant(instance);
          return;
        }
        for (const target of targets) {
          if (target === null) {
            coupleAllInstanceNonConstant(instance);
            return;
          }
          if (nonConstantNetOf(instance, target) !== undefined) {
            coupleAllInstanceNonConstant(instance);
            return;
          }
        }
        return;
      }
      const srcNet = nonConstantNetOf(instance, pinName);
      if (srcNet === undefined) {
        dynamicWrittenConstSlots[electricalSlotOf(instance.pins.get(pinName)!)] = 1;
        // Writing on a constant net may still attach a resistor to a non-constant target.
        if (targets === 'unknown') {
          coupleAllInstanceNonConstant(instance);
          return;
        }
        for (const target of targets) {
          if (target === null) {
            coupleAllInstanceNonConstant(instance);
            return;
          }
          const dstNet = nonConstantNetOf(instance, target);
          if (dstNet !== undefined) coupledNets[dstNet] = 1;
        }
        return;
      }
      if (targets === 'unknown') {
        coupleAllInstanceNonConstant(instance);
        return;
      }
      for (const target of targets) {
        if (target === null) {
          coupleAllInstanceNonConstant(instance);
          return;
        }
        const dstNet = nonConstantNetOf(instance, target);
        if (dstNet !== undefined && dstNet !== srcNet) {
          couplePair(srcNet, dstNet);
        }
      }
    };

    const scanRegion = (region: RegionIR): void =>
      scanRegionPinEffects(region, { onReadPin, onWritePin });

    for (const declaration of instance.entry.model.declarations) {
      switch (declaration.kind) {
        case 'const':
          scanRegion(declaration.value.body);
          break;
        case 'state':
          scanRegion(declaration.initial.body);
          break;
        case 'derived':
          scanRegion(declaration.value.body);
          break;
        case 'pin':
          if (declaration.initial) {
            // Evaluate static initial intent body and also check materialized initial branches below.
            scanRegion(declaration.initial.body);
          }
          break;
        case 'function':
        case 'start':
        case 'assert':
          scanRegion(declaration.body);
          break;
        case 'reaction': {
          const sourceRoot = declaration.sourcePath[0];
          if (instance.declarations.get(sourceRoot)?.kind === 'pin') onReadPin(sourceRoot);
          for (const capture of declaration.captures) scanRegion(capture.value.body);
          scanRegion(declaration.body);
          break;
        }
        case 'on': {
          const sourceRoot = declaration.sourcePath[0];
          if (sourceRoot !== undefined && instance.declarations.get(sourceRoot)?.kind === 'pin')
            onReadPin(sourceRoot);
          scanRegion(declaration.body);
          break;
        }
        default:
          break;
      }
    }

    // Also include materialized `pin.initial` resistor intents across pins on this instance.
    for (const pin of instance.pins.values()) {
      if (pin.intent.length === 0) continue;
      const srcSlot = electricalSlotOf(pin);
      const srcNet = slotNet[srcSlot]!;
      for (const branch of pin.intent) {
        const dstNet = slotNet[electricalSlotOf(branch.to)]!;
        if (!isConstantNet(srcNet) && !isConstantNet(dstNet) && srcNet !== dstNet) {
          couplePair(srcNet, dstNet);
        } else if (isConstantNet(srcNet) && !isConstantNet(dstNet)) {
          if (dynamicWrittenConstSlots[srcSlot] !== 0) {
            coupledNets[dstNet] = 1;
          } else {
            (constantBranchesByNet[dstNet] ??= []).push({
              pin,
              voltage: netVoltages[srcNet]!,
              branch,
            });
          }
        }
      }
    }
  }

  // BFS backward/undirected from every statically read non-constant net across coupled non-constant edges.
  const live = new Uint8Array(netCount);
  const queue: number[] = [];
  for (const netIdx of readNets) {
    if (isConstantNet(netIdx) || live[netIdx]) continue;
    live[netIdx] = 1;
    queue.push(netIdx);
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const neighbor of coupling[cur]!) {
      if (!isConstantNet(neighbor) && !live[neighbor]) {
        live[neighbor] = 1;
        queue.push(neighbor);
      }
    }
  }

  for (let netIdx = 0; netIdx < netCount; netIdx++) {
    const voltage = netVoltages[netIdx];
    const slots = netSlots[netIdx]!;
    if (voltage !== undefined) {
      netKinds[netIdx] = 'constant';
      counts.constant++;
      for (const slot of slots) {
        constantVoltages[slot] = voltage;
        constantSamples[slot] = pinConstantSample(slotPin[slot]!, voltage);
      }
    } else if (live[netIdx] === 0) {
      netKinds[netIdx] = 'dead';
      counts.dead++;
      for (const slot of slots) deadSlots[slot] = 1;
    } else if (coupledNets[netIdx] === 0) {
      netKinds[netIdx] = 'single-node-switched';
      counts.singleNodeSwitched++;
      const pins = slots.map((slot) => slotPin[slot]!);
      const branches = constantBranchesByNet[netIdx];
      const switched: SwitchedNet = {
        netIdx,
        slots,
        pins,
        pin0: pins.length === 2 ? pins[0] : undefined,
        pin1: pins.length === 2 ? pins[1] : undefined,
        floatingSamples: pins.map(() => FLOATING_SAMPLE),
        constantBranches:
          branches === undefined ? EMPTY_CONSTANT_BRANCHES : Object.freeze(branches),
        active: true,
        pending: false,
        fusedPending: false,
        cyclic: false,
        sampleSlot0: undefined,
        sampleSlot1: undefined,
        directSync: undefined,
        fastReaction: undefined,
        sampleCache: new Map(),
        cachedIntent0: undefined,
        cachedSamples0: undefined,
        cachedIntent1: undefined,
        cachedSamples1: undefined,
        cacheCursor: 0,
      };
      switchedNetsByNet[netIdx] = switched;
      for (const slot of slots) switchedNetBySlot[slot] = switched;
      for (const cb of switched.constantBranches) {
        const dependents = (constantPinSwitchedNets[electricalSlotOf(cb.pin)] ??= []);
        // All branches for one switched net are indexed together.
        if (dependents[dependents.length - 1] !== switched) dependents.push(switched);
      }
    } else {
      netKinds[netIdx] = 'residual';
      counts.residual++;
    }
  }

  return {
    enabled: true,
    deadSlots,
    constantSamples,
    constantVoltages,
    switchedNetBySlot,
    switchedNetsByNet,
    constantPinSwitchedNets,
    slotNet,
    netSlots,
    netIds,
    netKinds,
    netVoltages,
    netCoupling: coupling.map((neighbors) => [...neighbors]),
    counts,
    promotions: 0,
    demotions: 0,
    switchedSolves: 0,
    cyclicNets: [],
    fusedSyncNets: 0,
    fusedSyncDispatches: 0,
    fusedEdgeSkips: 0,
  };
}

export type SwitchedVoltageResult =
  | { readonly kind: 'voltage'; readonly voltage: number | null }
  | { readonly kind: 'demote'; readonly coupledNetIdx: number };

const cleanZero = (value: number): number => (value === 0 ? 0 : value);

/**
 * Evaluate the closed-form nodal voltage of a `single-node-switched` net, validating
 * every branch resistance and checking for dynamic cross-net coupling.
 */
export function evaluateSwitchedNetVoltage(
  net: SwitchedNet,
  slotOfPin: ReadonlyMap<ElectricalPin, number>,
  slotNet: Int32Array,
  constantVoltages: Float64Array,
): SwitchedVoltageResult {
  const pins = net.pins;
  const constantBranches = net.constantBranches;
  let branchCount = 0;
  let firstVoltage = 0;
  let sameVoltage = true;

  for (let p = 0; p < pins.length; p++) {
    const pin = pins[p]!;
    const intent = pin.intent;
    for (let i = 0; i < intent.length; i++) {
      const branch = intent[i]!;
      const r = branch.resistance;
      if (!Number.isFinite(r) || r < 0.001 || r > 1_000_000_000) {
        validateResistance(r, { instanceId: pin.instance, resource: pin.name });
      }
      const toSlot = slotOfPin.get(branch.to);
      if (toSlot === undefined) {
        throw new ElectricalError(
          'INVALID_ELECTRICAL_PARAMETER',
          'Electrical endpoint is not part of this board.',
          { instanceId: pin.instance, resource: pin.name },
        );
      }
      const v = constantVoltages[toSlot]!;
      if (v !== v) {
        const dstNet = slotNet[toSlot]!;
        if (dstNet === net.netIdx) continue;
        return { kind: 'demote', coupledNetIdx: dstNet };
      }
      if (branchCount === 0) firstVoltage = v;
      else if (v !== firstVoltage) sameVoltage = false;
      branchCount++;
    }
  }
  for (let i = 0; i < constantBranches.length; i++) {
    const cb = constantBranches[i]!;
    const r = cb.branch.resistance;
    if (!Number.isFinite(r) || r < 0.001 || r > 1_000_000_000) {
      validateResistance(r, { instanceId: cb.pin.instance, resource: cb.pin.name });
    }
    if (branchCount === 0) firstVoltage = cb.voltage;
    else if (cb.voltage !== firstVoltage) sameVoltage = false;
    branchCount++;
  }

  if (branchCount === 0) return { kind: 'voltage', voltage: null };
  if (sameVoltage) return { kind: 'voltage', voltage: cleanZero(firstVoltage) };

  let gScale = 0;
  let vScale = 0;
  for (let p = 0; p < pins.length; p++) {
    const intent = pins[p]!.intent;
    for (let i = 0; i < intent.length; i++) {
      const branch = intent[i]!;
      const toSlot = slotOfPin.get(branch.to)!;
      const v = constantVoltages[toSlot]!;
      if (v !== v) continue;
      const g = 1 / branch.resistance;
      if (g > gScale) gScale = g;
      const av = Math.abs(v);
      if (av > vScale) vScale = av;
    }
  }
  for (let i = 0; i < constantBranches.length; i++) {
    const cb = constantBranches[i]!;
    const g = 1 / cb.branch.resistance;
    if (g > gScale) gScale = g;
    const av = Math.abs(cb.voltage);
    if (av > vScale) vScale = av;
  }

  if (vScale === 0) return { kind: 'voltage', voltage: 0 };
  if (!(gScale > 0)) return { kind: 'demote', coupledNetIdx: -1 };

  let gTotal = 0;
  let rhs = 0;
  for (let p = 0; p < pins.length; p++) {
    const intent = pins[p]!.intent;
    for (let i = 0; i < intent.length; i++) {
      const branch = intent[i]!;
      const toSlot = slotOfPin.get(branch.to)!;
      const v = constantVoltages[toSlot]!;
      if (v !== v) continue;
      const gs = 1 / branch.resistance / gScale;
      gTotal += gs;
      rhs += gs * (v / vScale);
    }
  }
  for (let i = 0; i < constantBranches.length; i++) {
    const cb = constantBranches[i]!;
    const gs = 1 / cb.branch.resistance / gScale;
    gTotal += gs;
    rhs += gs * (cb.voltage / vScale);
  }

  if (!(gTotal > 0) || !Number.isFinite(gTotal) || !Number.isFinite(rhs)) {
    return { kind: 'demote', coupledNetIdx: -1 };
  }
  const v0 = cleanZero((rhs / gTotal) * vScale);
  return Number.isFinite(v0)
    ? { kind: 'voltage', voltage: v0 }
    : { kind: 'demote', coupledNetIdx: -1 };
}

/** Resolve cached immutable per-pin `PinSample` tuples for `voltage` on `net`. */
export function switchedNetSamples(net: SwitchedNet, voltage: number | null): readonly PinSample[] {
  if (voltage === null) return net.floatingSamples;
  let samples = net.sampleCache.get(voltage);
  if (samples === undefined) {
    samples = net.pins.map((pin) => pinConstantSample(pin, voltage));
    if (net.sampleCache.size < 16) net.sampleCache.set(voltage, samples);
  }
  return samples;
}

let lastDemoteCoupled = -1;

export function lastDemoteCoupledNetIdx(): number {
  return lastDemoteCoupled;
}

/**
 * Shared 2-slot frozen-intent cache + closed-form nodal sample resolver for `SwitchedNet`.
 * Reused by Phase 2 unsubscribed writes, Phase 3 synchronous waves, and boundary fallback.
 * Returns `null` when dynamic cross-net coupling forces demotion (call `lastDemoteCoupledNetIdx()`).
 */
export function resolveSwitchedNetSamplesFast(
  net: SwitchedNet,
  slotOfPin: ReadonlyMap<ElectricalPin, number>,
  slotNet: Int32Array,
  constantVoltages: Float64Array,
): readonly PinSample[] | null {
  let driverIntent: readonly ResistorBranch[] | undefined;
  if (net.pin1 !== undefined) {
    const p0 = net.pin0!;
    const p1 = net.pin1;
    if (p0.intent.length > 0 && p1.intent.length === 0) driverIntent = p0.intent;
    else if (p1.intent.length > 0 && p0.intent.length === 0) driverIntent = p1.intent;
    if (driverIntent !== undefined) {
      if (driverIntent === net.cachedIntent0) {
        return net.cachedSamples0!;
      }
      if (driverIntent === net.cachedIntent1) {
        return net.cachedSamples1!;
      }
    }
  }
  const result = evaluateSwitchedNetVoltage(net, slotOfPin, slotNet, constantVoltages);
  if (result.kind === 'demote') {
    lastDemoteCoupled = result.coupledNetIdx;
    return null;
  }
  const samples = switchedNetSamples(net, result.voltage);
  if (
    driverIntent !== undefined &&
    driverIntent.length === 1 &&
    Object.isFrozen(driverIntent) &&
    Object.isFrozen(driverIntent[0])
  ) {
    if (net.cacheCursor === 0) {
      net.cachedIntent0 = driverIntent;
      net.cachedSamples0 = samples;
      net.cacheCursor = 1;
    } else {
      net.cachedIntent1 = driverIntent;
      net.cachedSamples1 = samples;
      net.cacheCursor = 0;
    }
  }
  return samples;
}

type StateBinOp =
  | 'bitAnd'
  | 'bitOr'
  | 'bitXor'
  | 'shiftLeft'
  | 'shiftRight'
  | 'shiftRightUnsigned'
  | 'add'
  | 'subtract'
  | 'multiply'
  | 'equal'
  | 'notEqual'
  | 'lessThan'
  | 'lessThanOrEqual'
  | 'greaterThan'
  | 'greaterThanOrEqual';

type GuardExpr =
  | { readonly kind: 'const'; readonly value: number | boolean | string | null }
  | { readonly kind: 'binding'; readonly binding: 'previous' | 'current' }
  | { readonly kind: 'sample'; readonly pinName: string }
  | { readonly kind: 'pinLevel'; readonly pinName: string }
  | {
      readonly kind: 'state';
      readonly resource: 'state' | 'property' | 'const';
      readonly name: string;
    }
  | {
      readonly kind: 'stateUnary';
      readonly op: 'bitNot' | 'negate' | 'positive';
      readonly inner: GuardExpr;
    }
  | {
      readonly kind: 'stateBin';
      readonly op: StateBinOp;
      readonly left: GuardExpr;
      readonly right: GuardExpr;
    }
  | { readonly kind: 'not'; readonly inner: GuardExpr }
  | {
      readonly kind: 'cmp';
      readonly op: 'equal' | 'notEqual';
      readonly binding: 'previous' | 'current';
      readonly value: number | boolean | string | null;
    }
  | {
      readonly kind: 'pinCmp';
      readonly op: 'equal' | 'notEqual';
      readonly pinName: string;
      readonly level: PinLevel;
    }
  | {
      readonly kind: 'logic';
      readonly op: 'and' | 'or';
      readonly left: GuardExpr | undefined;
      readonly leftSafe: boolean;
      readonly right: GuardExpr | undefined;
    };

function isEffectFreePrefixOp(op: OperationIR): boolean {
  switch (op.kind) {
    case 'constant':
    case 'reactionValue':
    case 'reactionCapture':
    case 'parameter':
    case 'unary':
    case 'binary':
    case 'numeric':
    case 'record':
    case 'field':
    case 'bytes':
    case 'length':
    case 'optional':
    case 'isNone':
    case 'nonNull':
    case 'localRead':
    case 'readSample':
    case 'resistor':
    case 'combineIntents':
    case 'refEqual':
    case 'memoryLength':
      return true;
    case 'read':
      return op.resource !== 'derived';
    case 'and':
    case 'or':
      return op.right.body.operations.every((inner) =>
        inner.kind === 'yield' ? true : isEffectFreePrefixOp(inner),
      );
    case 'select':
      return (
        op.yes.body.operations.every((inner) =>
          inner.kind === 'yield' ? true : isEffectFreePrefixOp(inner),
        ) &&
        op.no.body.operations.every((inner) =>
          inner.kind === 'yield' ? true : isEffectFreePrefixOp(inner),
        )
      );
    default:
      return false;
  }
}

function constantGuardValue(op: Extract<OperationIR, { kind: 'constant' }>): {
  ok: boolean;
  value: number | boolean | string | null;
} {
  const c = op.constant;
  switch (c.kind) {
    case 'number':
    case 'bool':
    case 'string':
      return { ok: true, value: c.value };
    case 'none':
      return { ok: true, value: null };
    case 'enum':
      return { ok: true, value: c.member };
    default:
      return { ok: false, value: null };
  }
}

function isPinLevelValue(value: unknown): value is PinLevel {
  return value === 'low' || value === 'high' || value === 'unknown';
}

function evalPurePrefix(
  ops: readonly OperationIR[],
  parentEnv?: ReadonlyMap<number, GuardExpr>,
  captureExprs?: readonly (GuardExpr | undefined)[],
): { env: Map<number, GuardExpr>; safe: boolean; yieldValue: GuardExpr | undefined } {
  const env = new Map<number, GuardExpr>(parentEnv);
  let safe = true;
  let yieldValue: GuardExpr | undefined;
  for (const op of ops) {
    if (op.kind === 'yield' || op.kind === 'returnValue') {
      yieldValue = env.get(op.value);
      continue;
    }
    if (!isEffectFreePrefixOp(op)) safe = false;
    switch (op.kind) {
      case 'constant': {
        const c = constantGuardValue(op);
        if (c.ok) env.set(op.result, { kind: 'const', value: c.value });
        break;
      }
      case 'reactionValue':
        env.set(op.result, { kind: 'binding', binding: op.binding });
        break;
      case 'reactionCapture': {
        const ce = captureExprs?.[op.index];
        if (ce !== undefined) env.set(op.result, ce);
        break;
      }
      case 'readSample':
        if (op.pin.kind === 'pin') {
          env.set(op.result, { kind: 'sample', pinName: op.pin.name });
        }
        break;
      case 'field':
        if (op.field === 'level') {
          const inner = env.get(op.value);
          if (inner?.kind === 'sample') {
            env.set(op.result, { kind: 'pinLevel', pinName: inner.pinName });
          }
        }
        break;
      case 'read':
        if (op.resource === 'state' || op.resource === 'property' || op.resource === 'const') {
          env.set(op.result, { kind: 'state', resource: op.resource, name: op.name });
        }
        break;
      case 'unary': {
        const inner = env.get(op.value);
        if (inner !== undefined) {
          if (op.operator === 'not') {
            env.set(op.result, { kind: 'not', inner });
          } else if (
            op.operator === 'bitNot' ||
            op.operator === 'negate' ||
            op.operator === 'positive'
          ) {
            env.set(op.result, { kind: 'stateUnary', op: op.operator, inner });
          }
        }
        break;
      }
      case 'binary': {
        const l = env.get(op.left);
        const r = env.get(op.right);
        if (op.operator === 'equal' || op.operator === 'notEqual') {
          if (l?.kind === 'binding' && r?.kind === 'const') {
            env.set(op.result, {
              kind: 'cmp',
              op: op.operator,
              binding: l.binding,
              value: r.value,
            });
            break;
          } else if (r?.kind === 'binding' && l?.kind === 'const') {
            env.set(op.result, {
              kind: 'cmp',
              op: op.operator,
              binding: r.binding,
              value: l.value,
            });
            break;
          } else if (l?.kind === 'pinLevel' && r?.kind === 'const' && isPinLevelValue(r.value)) {
            env.set(op.result, {
              kind: 'pinCmp',
              op: op.operator,
              pinName: l.pinName,
              level: r.value,
            });
            break;
          } else if (r?.kind === 'pinLevel' && l?.kind === 'const' && isPinLevelValue(l.value)) {
            env.set(op.result, {
              kind: 'pinCmp',
              op: op.operator,
              pinName: r.pinName,
              level: l.value,
            });
            break;
          }
        }
        if (
          l !== undefined &&
          r !== undefined &&
          (op.operator === 'bitAnd' ||
            op.operator === 'bitOr' ||
            op.operator === 'bitXor' ||
            op.operator === 'shiftLeft' ||
            op.operator === 'shiftRight' ||
            op.operator === 'shiftRightUnsigned' ||
            op.operator === 'add' ||
            op.operator === 'subtract' ||
            op.operator === 'multiply' ||
            op.operator === 'equal' ||
            op.operator === 'notEqual' ||
            op.operator === 'lessThan' ||
            op.operator === 'lessThanOrEqual' ||
            op.operator === 'greaterThan' ||
            op.operator === 'greaterThanOrEqual')
        ) {
          env.set(op.result, { kind: 'stateBin', op: op.operator, left: l, right: r });
        }
        break;
      }
      case 'and':
      case 'or': {
        const leftSafe = safe;
        const left = env.get(op.left);
        const sub = evalPurePrefix(op.right.body.operations, env, captureExprs);
        if (!sub.safe) safe = false;
        env.set(op.result, {
          kind: 'logic',
          op: op.kind,
          left,
          leftSafe,
          right: sub.yieldValue,
        });
        break;
      }
      default:
        break;
    }
  }
  return { env, safe, yieldValue };
}

interface MutableGuard {
  hasRequirePrevious: boolean;
  requirePrevious: unknown;
  hasRequireCurrent: boolean;
  requireCurrent: unknown;
  hasForbidCurrent: boolean;
  forbidCurrent: unknown;
  conflict: boolean;
}

function recordConstraint(
  out: MutableGuard,
  binding: 'previous' | 'current',
  op: 'equal' | 'notEqual',
  value: unknown,
): void {
  if (op === 'equal') {
    if (binding === 'previous') {
      if (out.hasRequirePrevious && !Object.is(out.requirePrevious, value)) out.conflict = true;
      out.hasRequirePrevious = true;
      out.requirePrevious = value;
    } else {
      if (out.hasRequireCurrent && !Object.is(out.requireCurrent, value)) out.conflict = true;
      out.hasRequireCurrent = true;
      out.requireCurrent = value;
    }
  } else if (binding === 'current') {
    if (!out.hasForbidCurrent) {
      out.hasForbidCurrent = true;
      out.forbidCurrent = value;
    }
  }
}

function collectGuardConstraints(
  expr: GuardExpr | undefined,
  truthy: boolean,
  out: MutableGuard,
): void {
  if (expr === undefined || out.conflict) return;
  switch (expr.kind) {
    case 'binding':
      recordConstraint(out, expr.binding, 'equal', truthy);
      return;
    case 'not':
      collectGuardConstraints(expr.inner, !truthy, out);
      return;
    case 'cmp': {
      const effectiveOp = truthy ? expr.op : expr.op === 'equal' ? 'notEqual' : 'equal';
      recordConstraint(out, expr.binding, effectiveOp, expr.value);
      return;
    }
    case 'logic':
      if ((truthy && expr.op === 'and') || (!truthy && expr.op === 'or')) {
        if (expr.left !== undefined) collectGuardConstraints(expr.left, truthy, out);
        if (expr.right !== undefined && expr.leftSafe)
          collectGuardConstraints(expr.right, truthy, out);
      }
      return;
    case 'const':
    case 'sample':
    case 'pinLevel':
    case 'pinCmp':
    case 'state':
    case 'stateUnary':
    case 'stateBin':
      return;
  }
}

interface MutablePinLevelGuard {
  pinName?: string;
  requireLevel?: PinLevel;
  forbidLevel?: PinLevel;
  conflict: boolean;
}

function collectPinLevelConstraints(
  expr: GuardExpr | undefined,
  truthy: boolean,
  sourcePin: string | undefined,
  out: MutablePinLevelGuard,
): void {
  if (expr === undefined || out.conflict) return;
  switch (expr.kind) {
    case 'not':
      collectPinLevelConstraints(expr.inner, !truthy, sourcePin, out);
      return;
    case 'pinCmp': {
      if (expr.pinName === sourcePin) return;
      if (out.pinName !== undefined && out.pinName !== expr.pinName) {
        out.conflict = true;
        return;
      }
      out.pinName = expr.pinName;
      const effectiveOp = truthy ? expr.op : expr.op === 'equal' ? 'notEqual' : 'equal';
      if (effectiveOp === 'equal') {
        if (out.requireLevel !== undefined && out.requireLevel !== expr.level) {
          out.conflict = true;
          return;
        }
        if (out.forbidLevel === expr.level) {
          out.conflict = true;
          return;
        }
        out.requireLevel = expr.level;
      } else {
        if (out.requireLevel === expr.level) {
          out.conflict = true;
          return;
        }
        if (out.forbidLevel === undefined) out.forbidLevel = expr.level;
      }
      return;
    }
    case 'logic':
      if ((truthy && expr.op === 'and') || (!truthy && expr.op === 'or')) {
        if (expr.left !== undefined) collectPinLevelConstraints(expr.left, truthy, sourcePin, out);
        if (expr.right !== undefined && expr.leftSafe) {
          collectPinLevelConstraints(expr.right, truthy, sourcePin, out);
        }
      }
      return;
    default:
      return;
  }
}

function analyzeFastReactionCaptures(
  declaration: Extract<DeclarationIR, { kind: 'reaction' }>,
  instance: Instance,
): readonly FusedFastCapture[] | undefined {
  if (declaration.captures.length === 0) return [];
  const out: FusedFastCapture[] = [];
  for (const cap of declaration.captures) {
    const ops = cap.value.body.operations;
    if (
      ops.length === 2 &&
      ops[0]!.kind === 'readSample' &&
      ops[0]!.pin.kind === 'pin' &&
      (ops[1]!.kind === 'yield' || ops[1]!.kind === 'returnValue') &&
      ops[1]!.value === ops[0]!.result
    ) {
      const pin = instance.pins.get(ops[0]!.pin.name);
      if (pin === undefined) return undefined;
      out.push({ kind: 'pinSample', pin });
      continue;
    }
    if (
      ops.length === 3 &&
      ops[0]!.kind === 'readSample' &&
      ops[0]!.pin.kind === 'pin' &&
      ops[1]!.kind === 'field' &&
      ops[1]!.field === 'level' &&
      ops[1]!.value === ops[0]!.result &&
      (ops[2]!.kind === 'yield' || ops[2]!.kind === 'returnValue') &&
      ops[2]!.value === ops[1]!.result
    ) {
      const pin = instance.pins.get(ops[0]!.pin.name);
      if (pin === undefined) return undefined;
      out.push({ kind: 'pinLevel', pin });
      continue;
    }
    return undefined;
  }
  return out;
}

function scanLeadingGuardIf(
  declaration: Extract<DeclarationIR, { kind: 'reaction' }>,
): { cond: GuardExpr; runWhenTruthy: boolean } | undefined {
  let captureExprs: (GuardExpr | undefined)[] | undefined;
  if (declaration.captures.length !== 0) {
    captureExprs = [];
    for (const cap of declaration.captures) {
      const sub = evalPurePrefix(cap.value.body.operations);
      if (!sub.safe) return undefined;
      captureExprs.push(sub.yieldValue);
    }
  }
  const ops = declaration.body.operations;
  const prefix: OperationIR[] = [];
  let ifIndex = -1;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op.kind === 'if') {
      ifIndex = i;
      break;
    }
    if (!isEffectFreePrefixOp(op)) return undefined;
    prefix.push(op);
  }
  if (ifIndex === -1) return undefined;
  const ifOp = ops[ifIndex] as Extract<OperationIR, { kind: 'if' }>;
  if (ifOp.no !== undefined && ifOp.no.operations.length !== 0) return undefined;

  const { env } = evalPurePrefix(prefix, undefined, captureExprs);
  const cond = env.get(ifOp.condition);
  if (cond === undefined) return undefined;

  // Pattern A: trailing or sole `if (guard) { body }` (optional trailing `return`).
  const isPatternA =
    ifIndex === ops.length - 1 ||
    (ifIndex === ops.length - 2 && ops[ops.length - 1]!.kind === 'return');
  if (isPatternA) {
    return { cond, runWhenTruthy: true };
  }
  // Pattern B: leading early-return guard `if (guard) { return; }`.
  const yesOps = ifOp.yes.operations;
  const isPureEarlyReturn =
    yesOps.length > 0 &&
    yesOps[yesOps.length - 1]!.kind === 'return' &&
    yesOps.slice(0, -1).every(isEffectFreePrefixOp);
  return isPureEarlyReturn ? { cond, runWhenTruthy: false } : undefined;
}

/**
 * Prove whether a capture-free `reaction` is gated by a top-level edge or level guard
 * on `previous` / `current`, enabling safe pre-dispatch skipping without calling the body.
 */
export function detectReactionEdgeGuard(
  declaration: Extract<DeclarationIR, { kind: 'reaction' }>,
): ReactionEdgeGuard | undefined {
  const leading = scanLeadingGuardIf(declaration);
  if (leading === undefined) return undefined;

  const out: MutableGuard = {
    hasRequirePrevious: false,
    requirePrevious: undefined,
    hasRequireCurrent: false,
    requireCurrent: undefined,
    hasForbidCurrent: false,
    forbidCurrent: undefined,
    conflict: false,
  };
  collectGuardConstraints(leading.cond, leading.runWhenTruthy, out);

  if (
    out.conflict ||
    (!out.hasRequirePrevious && !out.hasRequireCurrent && !out.hasForbidCurrent)
  ) {
    return undefined;
  }
  return {
    hasRequirePrevious: out.hasRequirePrevious,
    requirePrevious: out.requirePrevious,
    hasRequireCurrent: out.hasRequireCurrent,
    requireCurrent: out.requireCurrent,
    hasForbidCurrent: out.hasForbidCurrent,
    forbidCurrent: out.forbidCurrent,
  };
}

/**
 * Prove whether a capture-free `reaction` is gated by another pin's `sample.level`
 * (e.g. an early-return latch enable check `if le.sample.level != Logic.high { return; }`).
 */
export function detectReactionPinLevelGuard(
  declaration: Extract<DeclarationIR, { kind: 'reaction' }>,
  instance: Instance,
): ReactionPinLevelGuard | undefined {
  const leading = scanLeadingGuardIf(declaration);
  if (leading === undefined) return undefined;

  const out: MutablePinLevelGuard = { conflict: false };
  collectPinLevelConstraints(leading.cond, leading.runWhenTruthy, declaration.sourcePath[0], out);
  if (out.conflict || out.pinName === undefined) return undefined;
  if (out.requireLevel === undefined && out.forbidLevel === undefined) return undefined;
  const pin = instance.pins.get(out.pinName);
  if (pin === undefined) return undefined;
  return {
    pin,
    pinName: out.pinName,
    ...(out.requireLevel === undefined ? {} : { requireLevel: out.requireLevel }),
    ...(out.forbidLevel === undefined ? {} : { forbidLevel: out.forbidLevel }),
  };
}

function isPureStateGuardExpr(expr: GuardExpr | undefined): { ok: boolean; hasState: boolean } {
  if (expr === undefined) return { ok: false, hasState: false };
  switch (expr.kind) {
    case 'const':
      return { ok: true, hasState: false };
    case 'state':
      return { ok: true, hasState: expr.resource === 'state' };
    case 'not':
    case 'stateUnary':
      return isPureStateGuardExpr(expr.inner);
    case 'stateBin': {
      const l = isPureStateGuardExpr(expr.left);
      if (!l.ok) return { ok: false, hasState: false };
      const r = isPureStateGuardExpr(expr.right);
      return { ok: r.ok, hasState: l.hasState || r.hasState };
    }
    case 'logic': {
      const l = isPureStateGuardExpr(expr.left);
      if (!l.ok) return { ok: false, hasState: false };
      const r = isPureStateGuardExpr(expr.right);
      return { ok: r.ok, hasState: l.hasState || r.hasState };
    }
    default:
      return { ok: false, hasState: false };
  }
}

function compileStateGuardExpr(
  expr: GuardExpr,
  instance: Instance,
  stateSlotMap: Map<string, ResourceSlot>,
): (() => number | boolean | string | null) | undefined {
  switch (expr.kind) {
    case 'const': {
      const v = expr.value;
      return () => v;
    }
    case 'state': {
      if (expr.resource === 'state') {
        const slot = instance.stateResources.get(expr.name);
        if (slot === undefined) return undefined;
        stateSlotMap.set(expr.name, slot);
        const stateName = expr.name;
        return () => {
          const val = instance.states.get(stateName);
          return typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string'
            ? val
            : null;
        };
      }
      const val = instance.read(expr.resource, expr.name);
      const frozen =
        typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string' ? val : null;
      return () => frozen;
    }
    case 'not': {
      const inner = compileStateGuardExpr(expr.inner, instance, stateSlotMap);
      return inner === undefined ? undefined : () => !inner();
    }
    case 'stateUnary': {
      const inner = compileStateGuardExpr(expr.inner, instance, stateSlotMap);
      if (inner === undefined) return undefined;
      if (expr.op === 'bitNot') return () => ~Number(inner());
      if (expr.op === 'negate') return () => -Number(inner());
      return () => +Number(inner());
    }
    case 'stateBin': {
      const l = compileStateGuardExpr(expr.left, instance, stateSlotMap);
      const r = compileStateGuardExpr(expr.right, instance, stateSlotMap);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case 'bitAnd':
          return () => Number(l()) & Number(r());
        case 'bitOr':
          return () => Number(l()) | Number(r());
        case 'bitXor':
          return () => Number(l()) ^ Number(r());
        case 'shiftLeft':
          return () => Number(l()) << Number(r());
        case 'shiftRight':
          return () => Number(l()) >> Number(r());
        case 'shiftRightUnsigned':
          return () => Number(l()) >>> Number(r());
        case 'add':
          return () => Number(l()) + Number(r());
        case 'subtract':
          return () => Number(l()) - Number(r());
        case 'multiply':
          return () => Number(l()) * Number(r());
        case 'equal':
          return () => Object.is(l(), r());
        case 'notEqual':
          return () => !Object.is(l(), r());
        case 'lessThan':
          return () => Number(l()) < Number(r());
        case 'lessThanOrEqual':
          return () => Number(l()) <= Number(r());
        case 'greaterThan':
          return () => Number(l()) > Number(r());
        case 'greaterThanOrEqual':
          return () => Number(l()) >= Number(r());
      }
      return undefined;
    }
    case 'logic': {
      if (expr.left === undefined || expr.right === undefined) return undefined;
      const l = compileStateGuardExpr(expr.left, instance, stateSlotMap);
      const r = compileStateGuardExpr(expr.right, instance, stateSlotMap);
      if (l === undefined || r === undefined) return undefined;
      return expr.op === 'and'
        ? () => Boolean(l()) && Boolean(r())
        : () => Boolean(l()) || Boolean(r());
    }
    default:
      return undefined;
  }
}

function collectStateGuardConjuncts(
  expr: GuardExpr | undefined,
  truthy: boolean,
  out: { readonly expr: GuardExpr; readonly requireTruthy: boolean }[],
): void {
  if (expr === undefined) return;
  if (expr.kind === 'not') {
    collectStateGuardConjuncts(expr.inner, !truthy, out);
    return;
  }
  if (expr.kind === 'logic' && ((truthy && expr.op === 'and') || (!truthy && expr.op === 'or'))) {
    if (expr.left !== undefined) collectStateGuardConjuncts(expr.left, truthy, out);
    if (expr.right !== undefined && expr.leftSafe) {
      collectStateGuardConjuncts(expr.right, truthy, out);
    }
    return;
  }
  const pure = isPureStateGuardExpr(expr);
  if (pure.ok && pure.hasState) {
    out.push({ expr, requireTruthy: truthy });
  }
}

/**
 * Prove whether a reaction is gated by one or more pure scalar state-expression conjuncts
 * (e.g. an AF-mux / enable check like `((gpioPort2Moder >> 10) & 3) == 2`), enabling
 * WasmSwitchedBridge to skip the reaction while those state guards block it.
 */
export function detectReactionStateGuard(
  declaration: Extract<DeclarationIR, { kind: 'reaction' }>,
  instance: Instance,
): ReactionStateGuard | undefined {
  const leading = scanLeadingGuardIf(declaration);
  if (leading === undefined) return undefined;

  const conjuncts: { readonly expr: GuardExpr; readonly requireTruthy: boolean }[] = [];
  collectStateGuardConjuncts(leading.cond, leading.runWhenTruthy, conjuncts);
  if (conjuncts.length === 0) return undefined;

  const stateSlotMap = new Map<string, ResourceSlot>();
  const checks: {
    readonly evalFn: () => number | boolean | string | null;
    readonly requireTruthy: boolean;
  }[] = [];
  for (let i = 0; i < conjuncts.length; i++) {
    const c = conjuncts[i]!;
    const evalFn = compileStateGuardExpr(c.expr, instance, stateSlotMap);
    if (evalFn !== undefined) {
      checks.push({ evalFn, requireTruthy: c.requireTruthy });
    }
  }
  if (checks.length === 0 || stateSlotMap.size === 0) return undefined;
  const stateSlots = [...stateSlotMap.values()];
  return {
    instance,
    stateSlots,
    isBlocking: () => {
      for (let i = 0; i < checks.length; i++) {
        const c = checks[i]!;
        const val = Boolean(c.evalFn());
        if (val !== c.requireTruthy) return true;
      }
      return false;
    },
  };
}

function hasReactionSubscriber(slot: ResourceSlot): boolean {
  for (const obs of slot.subscribers) {
    if ('plan' in obs) {
      for (const member of obs.members) {
        if (member.declaration.kind === 'reaction') return true;
      }
    } else if (obs.declaration.kind === 'reaction') {
      return true;
    }
  }
  return false;
}

/**
 * Analyze active `single-node-switched` nets for Phase 3 synchronous cross-device DAG
 * propagation and exclude any combinational feedback SCC via Tarjan's algorithm.
 */
export function buildSyncPropagationPlan(
  plan: BoardFusionPlan,
  instances: readonly Instance[],
  sampleSlotsBySlot: readonly (ResourceSlot | undefined)[],
  electricalSlotOf: (pin: ElectricalPin) => number,
  compileSynchronous: (reaction: Reaction) => SynchronousRunner | null,
): void {
  plan.cyclicNets = [];
  plan.fusedSyncNets = 0;
  plan.fusedSyncDispatches = 0;
  plan.fusedEdgeSkips = 0;
  for (const net of plan.switchedNetsByNet) {
    if (net !== undefined) {
      net.cyclic = false;
      net.directSync = undefined;
      net.fastReaction = undefined;
      if (net.pin1 !== undefined && net.slots.length === 2) {
        net.sampleSlot0 = sampleSlotsBySlot[net.slots[0]!];
        net.sampleSlot1 = sampleSlotsBySlot[net.slots[1]!];
      }
    }
  }
  if (!plan.enabled) return;

  const functionsByInstance = new Map<
    Instance,
    ReadonlyMap<string, Extract<DeclarationIR, { kind: 'function' }>>
  >();
  const derivedByInstance = new Map<
    Instance,
    ReadonlyMap<string, Extract<DeclarationIR, { kind: 'derived' }>>
  >();
  for (const instance of instances) {
    const fns = new Map<string, Extract<DeclarationIR, { kind: 'function' }>>();
    const derivs = new Map<string, Extract<DeclarationIR, { kind: 'derived' }>>();
    for (const decl of instance.entry.model.declarations) {
      if (decl.kind === 'function') fns.set(decl.name, decl);
      else if (decl.kind === 'derived') derivs.set(decl.name, decl);
    }
    functionsByInstance.set(instance, fns);
    derivedByInstance.set(instance, derivs);
  }

  interface CandidateInfo {
    readonly net: SwitchedNet;
    readonly targets: FusedSyncTarget[];
    readonly touchedInstances: Set<Instance>;
    readonly writesSwitchedNets: Set<number>;
  }
  const candidates = new Map<number, CandidateInfo>();

  for (const net of plan.switchedNetsByNet) {
    if (net === undefined || !net.active) continue;
    const seenObs = new Set<ObservationChain | Reaction>();
    let totalSubs = 0;
    let eligible = true;
    const targets: FusedSyncTarget[] = [];
    const touchedInstances = new Set<Instance>();
    const reactionsToScan: Reaction[] = [];

    for (const slot of net.slots) {
      const sampleSlot = sampleSlotsBySlot[slot];
      if (sampleSlot === undefined || sampleSlot.subscribers.size === 0) continue;
      for (const obs of sampleSlot.subscribers) {
        totalSubs++;
        if (seenObs.has(obs as ObservationChain | Reaction)) continue;
        seenObs.add(obs as ObservationChain | Reaction);
        if ('plan' in obs) {
          if (obs.plan.readMask !== undefined || obs.members.length === 0) {
            eligible = false;
            break;
          }
          const chainReactions: {
            reaction: Reaction;
            edgeGuard: ReactionEdgeGuard | undefined;
            runner: SynchronousRunner;
          }[] = [];
          for (const member of obs.members) {
            if (member.declaration.kind !== 'reaction') {
              eligible = false;
              break;
            }
            const reaction = member as Reaction;
            const runner = compileSynchronous(reaction);
            if (runner === null) {
              eligible = false;
              break;
            }
            chainReactions.push({
              reaction,
              edgeGuard: detectReactionEdgeGuard(reaction.declaration),
              runner,
            });
            touchedInstances.add(reaction.instance);
            reactionsToScan.push(reaction);
          }
          if (!eligible) break;
          touchedInstances.add(obs.instance);
          targets.push({
            kind: 'chain',
            order: obs.order,
            chain: obs,
            reactions: chainReactions,
          });
        } else {
          if (obs.declaration.kind !== 'reaction') {
            eligible = false;
            break;
          }
          const reaction = obs as Reaction;
          const path = reaction.declaration.sourcePath;
          const pinName = path[0];
          const pin = pinName === undefined ? undefined : reaction.instance.pins.get(pinName);
          if (pin === undefined) {
            eligible = false;
            break;
          }
          const pinSlot = electricalSlotOf(pin);
          if (plan.slotNet[pinSlot] !== net.netIdx) {
            eligible = false;
            break;
          }
          let field: 'sample' | 'level' | 'voltage' | 'status' | undefined;
          if (path.length === 1) field = undefined;
          else if (path.length === 2 && path[1] === 'sample') field = 'sample';
          else if (
            path.length === 3 &&
            path[1] === 'sample' &&
            (path[2] === 'level' || path[2] === 'voltage' || path[2] === 'status')
          ) {
            field = path[2];
          } else {
            eligible = false;
            break;
          }
          const runner = compileSynchronous(reaction);
          if (runner === null) {
            eligible = false;
            break;
          }
          touchedInstances.add(reaction.instance);
          reactionsToScan.push(reaction);
          const pinLevelGuard = detectReactionPinLevelGuard(
            reaction.declaration,
            reaction.instance,
          );
          const stateGuard = detectReactionStateGuard(reaction.declaration, reaction.instance);
          targets.push({
            kind: 'reaction',
            order: reaction.order ?? 0,
            reaction,
            pinSlot,
            pin,
            field,
            edgeGuard: detectReactionEdgeGuard(reaction.declaration),
            ...(pinLevelGuard === undefined ? {} : { pinLevelGuard }),
            ...(stateGuard === undefined ? {} : { stateGuard }),
            runner,
          });
        }
      }
      if (!eligible) break;
    }

    if (!eligible || totalSubs === 0 || targets.length === 0) continue;

    // Scan pin writes, calls, and observed resource mutations for all reactions on this net.
    const writesSwitchedNets = new Set<number>();
    for (const reaction of reactionsToScan) {
      const instance = reaction.instance;
      const fns = functionsByInstance.get(instance)!;
      const derivs = derivedByInstance.get(instance)!;
      const visitedFns = new Set<string>();
      const visitedDerivs = new Set<string>();
      const scanWithCalls = (region: RegionIR): void => {
        if (!eligible) return;
        scanRegionPinEffects(region, {
          onReadPin: () => {},
          onReadDerived: (name) => {
            if (visitedDerivs.has(name)) return;
            visitedDerivs.add(name);
            const d = derivs.get(name);
            if (d !== undefined) scanWithCalls(d.value.body);
          },
          onWritePin: (pinName) => {
            if (pinName === null) {
              eligible = false;
              return;
            }
            const writtenPin = instance.pins.get(pinName);
            if (writtenPin === undefined) {
              eligible = false;
              return;
            }
            const dstSlot = electricalSlotOf(writtenPin);
            const dstNet = plan.slotNet[dstSlot]!;
            const dstKind = plan.netKinds[dstNet];
            if (dstKind === 'residual') {
              eligible = false;
              return;
            }
            if (dstKind === 'single-node-switched') {
              writesSwitchedNets.add(dstNet);
            }
          },
          onWriteState: (stateName) => {
            const slot = instance.stateResources.get(stateName);
            if (slot !== undefined && slot.subscribers.size > 0 && hasReactionSubscriber(slot)) {
              eligible = false;
            }
          },
          onWriteMemory: (memName) => {
            if (memName === null) {
              for (const slot of instance.memoryResources.values()) {
                if (slot.subscribers.size > 0 && hasReactionSubscriber(slot)) {
                  eligible = false;
                  return;
                }
              }
              return;
            }
            const slot = instance.memoryResources.get(memName);
            if (slot !== undefined && slot.subscribers.size > 0 && hasReactionSubscriber(slot)) {
              eligible = false;
            }
          },
          onSideEffect: () => {
            // Channels/notifications wake external listeners; keep normal boundary handling or allow dynamic fallback.
          },
          onCall: (name) => {
            if (visitedFns.has(name)) return;
            visitedFns.add(name);
            const fn = fns.get(name);
            if (fn !== undefined) scanWithCalls(fn.body);
          },
        });
      };
      for (const cap of reaction.declaration.captures) scanWithCalls(cap.value.body);
      scanWithCalls(reaction.declaration.body);
      if (!eligible) break;
    }

    if (!eligible) continue;
    targets.sort((a, b) => a.order - b.order);
    candidates.set(net.netIdx, {
      net,
      targets,
      touchedInstances,
      writesSwitchedNets,
    });
  }

  // Tarjan's strongly connected components over candidate SwitchedNet -> SwitchedNet edges.
  let nextIndex = 0;
  const indexMap = new Map<number, number>();
  const lowLink = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const cyclicSet = new Set<number>();

  const strongConnect = (u: number): void => {
    indexMap.set(u, nextIndex);
    lowLink.set(u, nextIndex);
    nextIndex++;
    stack.push(u);
    onStack.add(u);

    const edges = candidates.get(u)?.writesSwitchedNets;
    if (edges !== undefined) {
      for (const v of edges) {
        if (!candidates.has(v)) continue;
        if (!indexMap.has(v)) {
          strongConnect(v);
          const lowU = lowLink.get(u)!;
          const lowV = lowLink.get(v)!;
          if (lowV < lowU) lowLink.set(u, lowV);
        } else if (onStack.has(v)) {
          const lowU = lowLink.get(u)!;
          const idxV = indexMap.get(v)!;
          if (idxV < lowU) lowLink.set(u, idxV);
        }
      }
    }

    if (lowLink.get(u) === indexMap.get(u)) {
      const scc: number[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === u) break;
      }
      if (scc.length > 1 || (scc.length === 1 && edges?.has(u))) {
        for (const n of scc) cyclicSet.add(n);
      }
    }
  };

  for (const netIdx of candidates.keys()) {
    if (!indexMap.has(netIdx)) strongConnect(netIdx);
  }

  for (const netIdx of cyclicSet) {
    const net = plan.switchedNetsByNet[netIdx]!;
    net.cyclic = true;
    net.directSync = undefined;
    net.fastReaction = undefined;
    plan.cyclicNets.push(plan.netIds[netIdx]!);
  }

  for (const [netIdx, info] of candidates) {
    if (cyclicSet.has(netIdx)) continue;
    info.net.directSync = {
      net: info.net,
      targets: info.targets,
      touchedInstances: info.touchedInstances,
      writesSwitchedNets: [...info.writesSwitchedNets],
    };
    if (
      info.targets.length === 1 &&
      info.net.pin0 !== undefined &&
      info.net.pin1 !== undefined &&
      info.net.sampleSlot0 !== undefined &&
      info.net.sampleSlot1 !== undefined
    ) {
      const target = info.targets[0]!;
      if (target.kind === 'reaction') {
        const fastCaptures = analyzeFastReactionCaptures(
          target.reaction.declaration,
          target.reaction.instance,
        );
        if (fastCaptures !== undefined) {
          info.net.fastReaction = {
            reaction: target.reaction,
            pin0: info.net.pin0,
            pin1: info.net.pin1,
            sampleSlot0: info.net.sampleSlot0,
            sampleSlot1: info.net.sampleSlot1,
            pinIndexInNet: target.pin === info.net.pin0 ? 0 : 1,
            field: target.field,
            edgeGuard: target.edgeGuard,
            runner: target.runner,
            runReaction: target.runner.runReaction ?? ((rf) => target.runner(undefined, rf)),
            targetInstance: target.reaction.instance,
            frame: { previous: undefined, current: undefined, captures: [] },
            ...(fastCaptures.length > 0 ? { captures: fastCaptures } : {}),
          };
        }
      }
    }
    plan.fusedSyncNets++;
  }
}

export function buildFusionReport(
  plan: BoardFusionPlan,
  pinIdsBySlot: readonly string[],
): BoardFusionReport {
  return {
    enabled: plan.enabled,
    counts: { ...plan.counts },
    promotions: plan.promotions,
    demotions: plan.demotions,
    switchedSolves: plan.switchedSolves,
    cyclicNets: [...plan.cyclicNets],
    fusedSyncNets: plan.fusedSyncNets,
    fusedSyncDispatches: plan.fusedSyncDispatches,
    fusedEdgeSkips: plan.fusedEdgeSkips,
    nets: plan.netIds.map((id, netIdx) => ({
      id,
      classification: plan.netKinds[netIdx]!,
      pins: plan.netSlots[netIdx]!.map((slot) => pinIdsBySlot[slot]!),
      ...(plan.netVoltages[netIdx] !== undefined ? { voltage: plan.netVoltages[netIdx] } : {}),
    })),
  };
}
