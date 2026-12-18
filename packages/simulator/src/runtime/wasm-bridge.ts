import type { DeclarationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import {
  BRIDGE_ERR_INVALID_BOOL,
  BRIDGE_ERR_INVALID_INT,
  BRIDGE_ERR_NONE,
  BRIDGE_ERR_RANGE_OOB,
  BRIDGE_HDR_ANY_DIRTY,
  BRIDGE_HDR_ERROR_CODE,
  BRIDGE_HDR_FUSED_DISPATCHES_DELTA,
  BRIDGE_HDR_FUSED_SKIPS_DELTA,
  BRIDGE_HDR_MCU_PIN_COUNT,
  BRIDGE_HDR_NEED_PUBLISH,
  BRIDGE_HDR_STAGED_NEXT_LEVEL,
  BRIDGE_HDR_STAGED_PIN_IDX,
  BRIDGE_HDR_STAGED_SLOT,
  BRIDGE_HDR_SWITCHED_SOLVES_DELTA,
  BRIDGE_HDR_VERSION_EPOCH_DELTA,
  BRIDGE_MEM_META_STRIDE,
  BRIDGE_PIN_STRIDE,
  BRIDGE_PIN_TABLE_OFFSET,
  type CompiledWasmBridgeTargetLayout,
  type DirectJitFrame,
  PIN_DIRTY_INTENT_BIT,
  PIN_DIRTY_REACT_PREV_BIT,
  PIN_DIRTY_SAMPLE_BIT,
  PIN_LEVEL_UNKNOWN,
  PIN_META_DIFF0_BIT,
  PIN_META_DIFF1_BIT,
  PIN_META_FORBID_CURR_SHIFT,
  PIN_META_HAS_EDGE_GUARD_BIT,
  PIN_META_HAS_FORBID_CURR_BIT,
  PIN_META_HAS_REQ_CURR_BIT,
  PIN_META_HAS_REQ_PREV_BIT,
  PIN_META_REACT_ENABLED_BIT,
  PIN_META_REACT_PIN_IN_NET_BIT,
  PIN_META_REQ_CURR_SHIFT,
  PIN_META_REQ_PREV_SHIFT,
  PIN_META_SLOT0_L0_SHIFT,
  PIN_META_SLOT0_L1_SHIFT,
  PIN_META_SLOT1_L0_SHIFT,
  PIN_META_SLOT1_L1_SHIFT,
  PIN_OFF_CUR_HANDLE,
  PIN_OFF_CUR_LEVEL0,
  PIN_OFF_CUR_LEVEL1,
  PIN_OFF_CUR_SLOT,
  PIN_OFF_DIRTY,
  PIN_OFF_ENABLED,
  PIN_OFF_GUARD_ADDR,
  PIN_OFF_GUARD_UNBLOCK,
  PIN_OFF_HANDLE0,
  PIN_OFF_HANDLE1,
  PIN_OFF_IS_FUSED,
  PIN_OFF_META,
  PIN_OFF_REACT_FN_IDX,
  PIN_OFF_REACT_PREV,
  PIN_OFF_VER_DELTA0,
  PIN_OFF_VER_DELTA1,
  type WasmBridgePinSource,
  type WasmBridgeReactionSpec,
  type WasmBridgeTargetSpec,
  type WasmSwitchedBridge,
  codeToPinLevel,
  compileWasmBoardBridge,
  pinLevelToCode,
} from '@mica-js/compiler';
import type { ElectricalPin, PinSample, ResistorBranch } from '../electrical';
import {
  type FusedFastReaction,
  type ReactionPinLevelGuard,
  type ReactionStateGuard,
  type SwitchedNet,
  resolveSwitchedNetSamplesFast,
  scanRegionPinEffects,
} from './board-fusion';
import type { Instance } from './instance';
import type { JitRuntimeHost } from './jit/stats';
import type { DirectJitLayout, Reaction, ResourceSlot } from './state';

export interface WasmBridgeDiagnostics {
  readonly compiledReactionCount: number;
  readonly compiledReactionIndices: readonly number[];
  readonly admittedMcuPinIndices: readonly number[];
}

export const wasmBridgeDiagnostics = new WeakMap<WasmSwitchedBridge, WasmBridgeDiagnostics>();

interface McuSlotSource {
  readonly mcuPinIdx: number;
  readonly side: 0 | 1;
}

interface SkipReactionEntry {
  readonly reaction: Reaction;
  readonly field: 'sample' | 'level' | 'voltage' | 'status' | undefined;
  readonly pinIdxInNet: number;
  readonly pinLevelGuard?: ReactionPinLevelGuard | undefined;
  readonly stateGuard?: ReactionStateGuard | undefined;
}

interface PinEntry {
  readonly mcuPinIdx: number;
  readonly mcuPin: ElectricalPin;
  readonly net: SwitchedNet;
  readonly isPair: boolean;
  readonly s0Idx: number;
  readonly s1Idx: number;
  readonly peerIndices: readonly number[];
  readonly netSlots: readonly ResourceSlot[];
  readonly s0: ResourceSlot;
  readonly s1: ResourceSlot;
  readonly isFused: boolean;
  readonly fastReaction: FusedFastReaction | undefined;
  readonly skipGuards: readonly ReactionPinLevelGuard[];
  readonly skipStateGuards: readonly ReactionStateGuard[];
  hasMultiTrackedGuards: boolean;
  readonly skipReactions: readonly SkipReactionEntry[];
  readonly origSubs: readonly number[];
  readonly targetIdx: number;
  compiledReactFnIdx: number;
  expectedPeerIntents: (readonly ResistorBranch[])[] | undefined;
  slot0Intent: readonly ResistorBranch[] | undefined;
  slot0Samples: readonly PinSample[] | undefined;
  slot0Epoch: number;
  slot1Intent: readonly ResistorBranch[] | undefined;
  slot1Samples: readonly PinSample[] | undefined;
  slot1Epoch: number;
  lastLearnedSlot: 0 | 1;
  readonly baseGuardBits: number;
}

interface ExtPinEntry {
  readonly pin: ElectricalPin;
  readonly slot: number;
}

interface TargetState {
  readonly instance: Instance;
  readonly bank: ReturnType<Instance['directStateBank']>;
  readonly stateSlots: readonly ResourceSlot[];
  readonly stateKinds: readonly ('number' | 'bool')[];
  readonly memoryNames: readonly string[];
  readonly memoryBytes: readonly Uint8Array[];
  readonly memorySlots: readonly ResourceSlot[];
  readonly layout: CompiledWasmBridgeTargetLayout;
  readonly lastStateVer: Int32Array;
  readonly lastMemVer: Int32Array;
  lastObserverRev: number;
  cleanCodeMemories: boolean;
}

interface ShardHandles {
  readonly handle0: Int32Array;
  readonly handle1: Int32Array;
  readonly epoch0: Int32Array;
  readonly epoch1: Int32Array;
}

function sameSample(a: PinSample, b: PinSample): boolean {
  return a === b || (a.level === b.level && a.voltage === b.voltage && a.status === b.status);
}

function samePeerIntent(a: readonly ResistorBranch[], b: readonly ResistorBranch[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.to !== right.to || left.resistance !== right.resistance) return false;
  }
  return true;
}

function pinBaseI32(mcuPinIdx: number): number {
  return (BRIDGE_PIN_TABLE_OFFSET + mcuPinIdx * BRIDGE_PIN_STRIDE) >>> 2;
}

const MEM_META_STRIDE_I32 = BRIDGE_MEM_META_STRIDE >>> 2;

function collectReferencedPinNames(
  body: RegionIR,
  functions: ReadonlyMap<string, Extract<DeclarationIR, { kind: 'function' }>>,
  derived: ReadonlyMap<string, Extract<DeclarationIR, { kind: 'derived' }>>,
  captures?: readonly ValueRegionIR[],
): Set<string> | undefined {
  const pins = new Set<string>();
  const visitedFns = new Set<string>();
  const visitedDerived = new Set<string>();
  let unknownPin = false;

  const visitRegion = (region: RegionIR): void => {
    scanRegionPinEffects(region, {
      onReadPin(pin) {
        if (pin === null) unknownPin = true;
        else pins.add(pin);
      },
      onWritePin() {},
      onCall(name) {
        if (visitedFns.has(name)) return;
        const decl = functions.get(name);
        if (decl === undefined) return;
        visitedFns.add(name);
        visitRegion(decl.body);
      },
      onReadDerived(name) {
        if (visitedDerived.has(name)) return;
        const decl = derived.get(name);
        if (decl === undefined) return;
        visitedDerived.add(name);
        visitRegion(decl.value.body);
      },
    });
  };

  if (captures !== undefined) {
    for (const cap of captures) visitRegion(cap.body);
  }
  visitRegion(body);
  return unknownPin ? undefined : pins;
}

function packEntryMeta(entry: PinEntry, reactEnabled: boolean): number {
  const s0 = entry.slot0Samples;
  const s1 = entry.slot1Samples;
  const s0l0 = s0 !== undefined ? pinLevelToCode(s0[entry.s0Idx]!.level) : PIN_LEVEL_UNKNOWN;
  const s0l1 = s0 !== undefined ? pinLevelToCode(s0[entry.s1Idx]!.level) : PIN_LEVEL_UNKNOWN;
  const s1l0 = s1 !== undefined ? pinLevelToCode(s1[entry.s0Idx]!.level) : PIN_LEVEL_UNKNOWN;
  const s1l1 = s1 !== undefined ? pinLevelToCode(s1[entry.s1Idx]!.level) : PIN_LEVEL_UNKNOWN;
  const diff0 =
    s0 !== undefined && s1 !== undefined && !sameSample(s0[entry.s0Idx]!, s1[entry.s0Idx]!);
  const diff1 =
    s0 !== undefined &&
    s1 !== undefined &&
    entry.peerIndices.some((k) => !sameSample(s0[k]!, s1[k]!));
  return (
    entry.baseGuardBits |
    ((s0l0 & 3) << PIN_META_SLOT0_L0_SHIFT) |
    ((s0l1 & 3) << PIN_META_SLOT0_L1_SHIFT) |
    ((s1l0 & 3) << PIN_META_SLOT1_L0_SHIFT) |
    ((s1l1 & 3) << PIN_META_SLOT1_L1_SHIFT) |
    (diff0 ? PIN_META_DIFF0_BIT : 0) |
    (diff1 ? PIN_META_DIFF1_BIT : 0) |
    (reactEnabled ? PIN_META_REACT_ENABLED_BIT : 0)
  );
}

function isSkipGuardBlocking(guard: ReactionPinLevelGuard): boolean {
  const level = guard.pin.sample.level;
  if (guard.requireLevel !== undefined && level === guard.requireLevel) return false;
  if (guard.forbidLevel !== undefined && level !== guard.forbidLevel) return false;
  return true;
}

/**
 * Create a per-MCU-JIT WebAssembly board bridge covering eligible switched nets (2-pin and
 * multi-pin passive/guarded-skip nets) and pure-numeric peripheral edge reactions on the board.
 */
export function createBoardWasmBridge(
  board: JitRuntimeHost,
  mcuInstance: Instance,
  layout: DirectJitLayout,
): WasmSwitchedBridge | undefined {
  const mcuPinCount = layout.pinNames.length;
  if (mcuPinCount === 0) return undefined;

  const pinEntries: (PinEntry | undefined)[] = new Array(mcuPinCount);
  const trackedPins: PinEntry[] = [];
  const pinSlotToMcuSource = new Map<number, McuSlotSource>();
  const targetIndexByInstance = new Map<Instance, number>();
  const targetDrafts: {
    readonly instance: Instance;
    readonly bank: ReturnType<Instance['directStateBank']>;
    readonly stateKinds: ('number' | 'bool')[];
    readonly constValues: Map<string, number | boolean>;
    readonly memoryNames: string[];
    readonly memoryLengths: number[];
    readonly memoryBytes: Uint8Array[];
    readonly memorySlots: ResourceSlot[];
    readonly functions: Map<string, Extract<DeclarationIR, { kind: 'function' }>>;
    readonly derived: Map<string, Extract<DeclarationIR, { kind: 'derived' }>>;
  }[] = [];

  const getOrCreateTargetDraft = (instance: Instance): number => {
    const existing = targetIndexByInstance.get(instance);
    if (existing !== undefined) return existing;

    const bank = instance.directStateBank();
    const stateKinds: ('number' | 'bool')[] = [];
    for (const name of bank.stateNames) {
      const decl = instance.declarations.get(name);
      stateKinds.push(decl?.kind === 'state' && decl.type.kind === 'bool' ? 'bool' : 'number');
    }

    const constValues = new Map<string, number | boolean>();
    const memoryNames: string[] = [];
    const memoryLengths: number[] = [];
    const memoryBytes: Uint8Array[] = [];
    const memorySlots: ResourceSlot[] = [];
    const functions = new Map<string, Extract<DeclarationIR, { kind: 'function' }>>();
    const derived = new Map<string, Extract<DeclarationIR, { kind: 'derived' }>>();

    for (const [name, decl] of instance.declarations) {
      if (decl.kind === 'const' || decl.kind === 'property') {
        if (decl.type.kind !== 'number' && decl.type.kind !== 'bool') continue;
        const val = instance.read(decl.kind, name);
        if (typeof val === 'number' || typeof val === 'boolean') {
          constValues.set(name, val);
        }
      } else if (decl.kind === 'memory') {
        if (instance.codeMemories.has(name)) continue;
        const slot = instance.memoryResources.get(name);
        if (slot === undefined) continue;
        const bytes = instance.memory(name);
        memoryNames.push(name);
        memoryLengths.push(bytes.length);
        memoryBytes.push(bytes);
        memorySlots.push(slot);
      } else if (decl.kind === 'function') {
        functions.set(name, decl);
      } else if (decl.kind === 'derived') {
        derived.set(name, decl);
      }
    }

    const idx = targetDrafts.length;
    targetIndexByInstance.set(instance, idx);
    targetDrafts.push({
      instance,
      bank,
      stateKinds,
      constValues,
      memoryNames,
      memoryLengths,
      memoryBytes,
      memorySlots,
      functions,
      derived,
    });
    return idx;
  };

  interface ReactionCandidate {
    readonly mcuPinIdx: number;
    readonly targetIdx: number;
    readonly body: RegionIR;
    readonly captures: readonly ValueRegionIR[];
    readonly fastReaction: FusedFastReaction;
  }
  const reactionCandidates: ReactionCandidate[] = [];

  for (let i = 0; i < mcuPinCount; i++) {
    const mcuPin = layout.pinObjects[i];
    const slot = layout.pinElectricalSlots[i];
    if (mcuPin === undefined || slot === undefined) continue;
    const net = board.switchedNetBySlot[slot];
    if (net === undefined || !net.active || net.pins.length < 2 || net.cyclic) {
      continue;
    }

    const mcuIdxInNet = net.pins.indexOf(mcuPin);
    if (mcuIdxInNet < 0) continue;

    const netSlots: ResourceSlot[] = [];
    let missingSlot = false;
    for (let k = 0; k < net.slots.length; k++) {
      const sampleSlot = board.sampleSlotsBySlot[net.slots[k]!];
      if (sampleSlot === undefined) {
        missingSlot = true;
        break;
      }
      netSlots.push(sampleSlot);
    }
    if (missingSlot || netSlots.length !== net.pins.length) continue;

    const isPair = net.pins.length === 2;
    const peerIndices: number[] = [];
    for (let k = 0; k < net.pins.length; k++) {
      if (k !== mcuIdxInNet) peerIndices.push(k);
    }
    const s0Idx = isPair ? 0 : mcuIdxInNet;
    const s1Idx = isPair ? 1 : peerIndices[0]!;
    const s0 = netSlots[s0Idx]!;
    const s1 = netSlots[s1Idx]!;

    const fast = net.fastReaction;
    const isFused =
      isPair &&
      net.directSync !== undefined &&
      fast !== undefined &&
      fast.targetInstance !== mcuInstance &&
      fast.field === 'level';

    let skipGuards: ReactionPinLevelGuard[] = [];
    let skipStateGuards: ReactionStateGuard[] = [];
    let skipReactions: SkipReactionEntry[] = [];
    if (!isFused && net.directSync !== undefined) {
      let allGuardedReactions = net.directSync.targets.length > 0;
      const guards: ReactionPinLevelGuard[] = [];
      const stateGuards: ReactionStateGuard[] = [];
      const reactions: SkipReactionEntry[] = [];
      for (const target of net.directSync.targets) {
        if (target.kind !== 'reaction') {
          allGuardedReactions = false;
          break;
        }
        const pinGuard = target.pinLevelGuard;
        const stGuard = target.stateGuard;
        if (pinGuard === undefined && stGuard === undefined) {
          allGuardedReactions = false;
          break;
        }
        const pinIdxInNet = net.pins.indexOf(target.pin);
        if (pinIdxInNet < 0) {
          allGuardedReactions = false;
          break;
        }
        if (pinGuard !== undefined) guards.push(pinGuard);
        if (stGuard !== undefined) stateGuards.push(stGuard);
        reactions.push({
          reaction: target.reaction,
          field: target.field,
          pinIdxInNet,
          pinLevelGuard: pinGuard,
          stateGuard: stGuard,
        });
      }
      if (!allGuardedReactions) continue;
      skipGuards = guards;
      skipStateGuards = stateGuards;
      skipReactions = reactions;
    }

    if (isPair) {
      pinSlotToMcuSource.set(net.slots[0]!, { mcuPinIdx: i, side: 0 });
      pinSlotToMcuSource.set(net.slots[1]!, { mcuPinIdx: i, side: 1 });
    } else {
      pinSlotToMcuSource.set(net.slots[s0Idx]!, { mcuPinIdx: i, side: 0 });
      const primaryPeer = net.pins[s1Idx]!;
      for (const k of peerIndices) {
        const peer = net.pins[k]!;
        if (peer.low === primaryPeer.low && peer.high === primaryPeer.high) {
          pinSlotToMcuSource.set(net.slots[k]!, { mcuPinIdx: i, side: 1 });
        }
      }
    }

    let baseGuardBits = 0;
    let targetIdx = -1;
    if (isFused) {
      baseGuardBits |= fast!.pinIndexInNet === 1 ? PIN_META_REACT_PIN_IN_NET_BIT : 0;
      const guard = fast!.edgeGuard;
      if (guard !== undefined) {
        baseGuardBits |=
          PIN_META_HAS_EDGE_GUARD_BIT |
          (guard.hasRequirePrevious
            ? PIN_META_HAS_REQ_PREV_BIT |
              ((pinLevelToCode(guard.requirePrevious) & 3) << PIN_META_REQ_PREV_SHIFT)
            : 0) |
          (guard.hasRequireCurrent
            ? PIN_META_HAS_REQ_CURR_BIT |
              ((pinLevelToCode(guard.requireCurrent) & 3) << PIN_META_REQ_CURR_SHIFT)
            : 0) |
          (guard.hasForbidCurrent
            ? PIN_META_HAS_FORBID_CURR_BIT |
              ((pinLevelToCode(guard.forbidCurrent) & 3) << PIN_META_FORBID_CURR_SHIFT)
            : 0);
      }
      targetIdx = getOrCreateTargetDraft(fast!.targetInstance);
      reactionCandidates.push({
        mcuPinIdx: i,
        targetIdx,
        body: fast!.reaction.declaration.body,
        captures: fast!.reaction.declaration.captures.map((c) => c.value),
        fastReaction: fast!,
      });
    }

    const entry: PinEntry = {
      mcuPinIdx: i,
      mcuPin,
      net,
      isPair,
      s0Idx,
      s1Idx,
      peerIndices,
      netSlots,
      s0,
      s1,
      isFused,
      fastReaction: isFused ? fast : undefined,
      skipGuards,
      skipStateGuards,
      hasMultiTrackedGuards: false,
      skipReactions,
      origSubs: netSlots.map((slotEntry) => slotEntry.subscribers.size),
      targetIdx,
      compiledReactFnIdx: -1,
      expectedPeerIntents: undefined,
      slot0Intent: undefined,
      slot0Samples: undefined,
      slot0Epoch: 0,
      slot1Intent: undefined,
      slot1Samples: undefined,
      slot1Epoch: 0,
      lastLearnedSlot: 1,
      baseGuardBits,
    };
    pinEntries[i] = entry;
    trackedPins.push(entry);
  }

  if (trackedPins.length === 0) return undefined;

  const trackedNets = new Set<SwitchedNet>();
  for (let i = 0; i < trackedPins.length; i++) {
    trackedNets.add(trackedPins[i]!.net);
  }

  const readSourcePinIdx = new Int32Array(mcuPinCount).fill(-1);
  const readSourceSide = new Int32Array(mcuPinCount).fill(-1);
  for (let i = 0; i < mcuPinCount; i++) {
    const slot = layout.pinElectricalSlots[i];
    if (slot === undefined) continue;
    const src = pinSlotToMcuSource.get(slot);
    if (src !== undefined) {
      readSourcePinIdx[i] = src.mcuPinIdx;
      readSourceSide[i] = src.side;
    }
  }

  // Map peripheral reaction pin reads to MCU pins, constant pins, or extPins.
  const extPins: ExtPinEntry[] = [];
  const extIdxBySlot = new Map<number, number>();
  const reactionSpecs: WasmBridgeReactionSpec[] = [];
  const reactionSpecMcuPins: number[] = [];

  for (const cand of reactionCandidates) {
    const draft = targetDrafts[cand.targetIdx]!;
    const refPinNames = collectReferencedPinNames(
      cand.body,
      draft.functions,
      draft.derived,
      cand.captures,
    );
    if (refPinNames === undefined) continue;

    const pinSources = new Map<string, WasmBridgePinSource>();
    for (const pinName of refPinNames) {
      const tPin = draft.instance.pins.get(pinName);
      const tSlot = tPin === undefined ? undefined : board.electricalSlots.get(tPin);
      if (tPin === undefined || tSlot === undefined) continue;
      const constSample = board.constantPinSamples[tSlot];
      if (constSample !== undefined) {
        pinSources.set(pinName, { kind: 'const', levelCode: pinLevelToCode(constSample.level) });
        continue;
      }
      const mcuSrc = pinSlotToMcuSource.get(tSlot);
      if (mcuSrc !== undefined) {
        pinSources.set(pinName, {
          kind: 'mcuPin',
          mcuPinIdx: mcuSrc.mcuPinIdx,
          side: mcuSrc.side,
        });
        continue;
      }
      const slotNet = board.switchedNetBySlot[tSlot];
      if (slotNet !== undefined && trackedNets.has(slotNet)) {
        // Pin belongs to a bridge-tracked switched net but did not map via pinSlotToMcuSource
        // (e.g. mismatched logic thresholds on a multi-pin net). Never fall back to extPins,
        // which only refreshes on syncIn and would read stale levels after in-bridge MCU writes.
        continue;
      }
      if (board.deadElectricalSlots[tSlot] === 0) {
        let extIdx = extIdxBySlot.get(tSlot);
        if (extIdx === undefined) {
          extIdx = extPins.length;
          extIdxBySlot.set(tSlot, extIdx);
          extPins.push({ pin: tPin, slot: tSlot });
        }
        pinSources.set(pinName, { kind: 'ext', extIdx });
        continue;
      }
      // Dead non-constant pin: omit from pinSources so non-bailout reads decline Wasm cleanly.
    }

    reactionSpecMcuPins.push(cand.mcuPinIdx);
    reactionSpecs.push({
      mcuPinIdx: cand.mcuPinIdx,
      targetIdx: cand.targetIdx,
      body: cand.body,
      ...(cand.captures.length > 0 ? { captures: cand.captures } : {}),
      pinSources,
    });
  }

  const targetSpecs: WasmBridgeTargetSpec[] = targetDrafts.map((d) => ({
    stateNames: d.bank.stateNames,
    stateKinds: d.stateKinds,
    constValues: d.constValues,
    memoryNames: d.memoryNames,
    memoryLengths: d.memoryLengths,
    functions: d.functions,
    derived: d.derived,
  }));

  const compiled: CompiledWasmBridgeResult | undefined = compileWasmBoardBridge({
    mcuPinCount,
    extPinCount: extPins.length,
    targets: targetSpecs,
    reactions: reactionSpecs,
  });
  type CompiledWasmBridgeResult = ReturnType<typeof compileWasmBoardBridge>;
  if (compiled === undefined) return undefined;

  const instance = new globalThis.WebAssembly.Instance(compiled.module, {});
  const exports = instance.exports as unknown as {
    memory: { buffer: ArrayBuffer };
    writePinWasm: (pinIdx: number, handle: number, singleWrite: number) => number;
    settleFusedWasm: (time: number) => number;
  };
  const bMem = exports.memory;
  const bI32 = new Int32Array(bMem.buffer);
  const bF64 = new Float64Array(bMem.buffer);
  const bU8 = new Uint8Array(bMem.buffer);

  bI32[BRIDGE_HDR_MCU_PIN_COUNT >>> 2] = mcuPinCount;
  bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
  bI32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;

  for (let i = 0; i < trackedPins.length; i++) {
    const entry = trackedPins[i]!;
    const base = pinBaseI32(entry.mcuPinIdx);
    bI32[base + (PIN_OFF_IS_FUSED >>> 2)] = entry.isFused ? 1 : 0;
    bI32[base + (PIN_OFF_HANDLE0 >>> 2)] = -1;
    bI32[base + (PIN_OFF_HANDLE1 >>> 2)] = -1;
    bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = -1;
    bI32[base + (PIN_OFF_CUR_SLOT >>> 2)] = -1;
    bI32[base + (PIN_OFF_REACT_FN_IDX >>> 2)] = -1;
    bI32[base + (PIN_OFF_REACT_PREV >>> 2)] = -1;
    let guardAddr = 0;
    let guardUnblock = 0;
    if (!entry.isFused && entry.skipGuards.length > 0) {
      for (let g = 0; g < entry.skipGuards.length; g++) {
        const guard = entry.skipGuards[g]!;
        if (guard.requireLevel === undefined && guard.forbidLevel === undefined) continue;
        const gSlot = board.electricalSlots.get(guard.pin);
        const gSrc = gSlot !== undefined ? pinSlotToMcuSource.get(gSlot) : undefined;
        if (gSrc === undefined) {
          const gNet = gSlot !== undefined ? board.switchedNetBySlot[gSlot] : undefined;
          if (gNet !== undefined && trackedNets.has(gNet)) {
            entry.hasMultiTrackedGuards = true;
            break;
          }
          continue;
        }
        const addr =
          BRIDGE_PIN_TABLE_OFFSET +
          gSrc.mcuPinIdx * BRIDGE_PIN_STRIDE +
          (gSrc.side === 0 ? PIN_OFF_CUR_LEVEL0 : PIN_OFF_CUR_LEVEL1);
        const unblock =
          guard.requireLevel !== undefined
            ? pinLevelToCode(guard.requireLevel) & 3
            : 4 | (pinLevelToCode(guard.forbidLevel) & 3);
        if (guardAddr === 0) {
          guardAddr = addr;
          guardUnblock = unblock;
        } else if (guardAddr !== addr || guardUnblock !== unblock) {
          entry.hasMultiTrackedGuards = true;
          break;
        }
      }
    }
    bI32[base + (PIN_OFF_GUARD_ADDR >>> 2)] = entry.hasMultiTrackedGuards ? 0 : guardAddr;
    bI32[base + (PIN_OFF_GUARD_UNBLOCK >>> 2)] = entry.hasMultiTrackedGuards ? 0 : guardUnblock;
  }

  const compiledReactionMcuPins: number[] = [];
  for (let specIdx = 0; specIdx < compiled.compiledReactionIndices.length; specIdx++) {
    const fnIdx = compiled.compiledReactionIndices[specIdx]!;
    if (fnIdx < 0) continue;
    const mcuPinIdx = reactionSpecMcuPins[specIdx]!;
    pinEntries[mcuPinIdx]!.compiledReactFnIdx = fnIdx;
    compiledReactionMcuPins.push(mcuPinIdx);
  }

  const targets: TargetState[] = [];
  const targetsByIdx: (TargetState | undefined)[] = new Array(compiled.targets.length);
  for (let tIdx = 0; tIdx < compiled.targets.length; tIdx++) {
    const tLayout = compiled.targets[tIdx]!;
    if (!tLayout.admitted) continue;
    const draft = targetDrafts[tIdx]!;
    const tState: TargetState = {
      instance: draft.instance,
      bank: draft.bank,
      stateSlots: draft.bank.stateSlots,
      stateKinds: draft.stateKinds,
      memoryNames: draft.memoryNames,
      memoryBytes: draft.memoryBytes,
      memorySlots: draft.memorySlots,
      layout: tLayout,
      lastStateVer: new Int32Array(tLayout.stateCount).fill(-1),
      lastMemVer: new Int32Array(tLayout.memoryCount).fill(-1),
      lastObserverRev: -1,
      cleanCodeMemories: false,
    };
    targets.push(tState);
    targetsByIdx[tIdx] = tState;
    draft.instance.isWasmBridgeTarget = true;
    for (let m = 0; m < tLayout.memoryCount; m++) {
      if (tLayout.memDataOffsets[m]! < 0) continue;
      const metaBase = (tLayout.memMetaOffset >>> 2) + m * MEM_META_STRIDE_I32;
      bI32[metaBase] = tLayout.memoryLengths[m]!;
      bI32[metaBase + 1] = 0;
      bI32[metaBase + 2] = 0;
    }
  }

  const stateGuardSlotSet = new Set<ResourceSlot>();
  for (let i = 0; i < trackedPins.length; i++) {
    const sgList = trackedPins[i]!.skipStateGuards;
    for (let g = 0; g < sgList.length; g++) {
      const slots = sgList[g]!.stateSlots;
      for (let s = 0; s < slots.length; s++) stateGuardSlotSet.add(slots[s]!);
    }
  }
  const stateGuardSlots = [...stateGuardSlotSet];
  const stateGuardLastVers = new Int32Array(stateGuardSlots.length).fill(-1);

  const singleTarget = targets.length === 1 ? targets[0]! : undefined;
  const DEFAULT_SHARD_KEY = {};
  const shardTables = new WeakMap<object, ShardHandles>();
  let activeShardKey: object | undefined;
  let activeShardTable: ShardHandles | undefined;
  let lastStructuralEpoch = -1;
  let lastBridgeEpoch = -1;
  let globalSlotEpoch = 0;
  let lastGlobalSlotEpoch = -1;
  let lastSyncSucceeded = false;

  const getShardTable = (key: object): ShardHandles => {
    let table = shardTables.get(key);
    if (table === undefined) {
      table = {
        handle0: new Int32Array(mcuPinCount).fill(-1),
        handle1: new Int32Array(mcuPinCount).fill(-1),
        epoch0: new Int32Array(mcuPinCount),
        epoch1: new Int32Array(mcuPinCount),
      };
      shardTables.set(key, table);
    }
    return table;
  };

  const syncTargetObserverMasks = (t: TargetState): boolean => {
    const tLayout = t.layout;
    const stateMaskBase = tLayout.stateBlockedOffset >>> 2;
    for (let w = 0; w < tLayout.stateDirtyWords; w++) bI32[stateMaskBase + w] = 0;
    for (let s = 0; s < t.stateSlots.length; s++) {
      const slot = t.stateSlots[s]!;
      if (slot.subscribers.size !== 0 || (slot.waiters !== undefined && slot.waiters.size !== 0)) {
        bI32[stateMaskBase + (s >>> 5)]! |= 1 << (s & 31);
      }
    }

    const memBlockedWords = Math.max(1, Math.ceil(tLayout.memoryCount / 32));
    const memMaskBase = tLayout.memBlockedOffset >>> 2;
    for (let w = 0; w < memBlockedWords; w++) bI32[memMaskBase + w] = 0;
    for (let m = 0; m < t.memorySlots.length; m++) {
      if (tLayout.memDataOffsets[m]! < 0) continue;
      if (t.instance.codeMemories.has(t.memoryNames[m]!)) return false;
      const slot = t.memorySlots[m]!;
      if (slot.subscribers.size !== 0 || (slot.waiters !== undefined && slot.waiters.size !== 0)) {
        bI32[memMaskBase + (m >>> 5)]! |= 1 << (m & 31);
      }
    }
    return true;
  };

  const syncIn = (_frame: DirectJitFrame, shardKey: object = DEFAULT_SHARD_KEY): boolean => {
    if (!board.isWasmBridgeClean()) {
      lastSyncSucceeded = false;
      return false;
    }

    const structChanged = board.bridgeStructuralEpoch !== lastStructuralEpoch;
    const slotEpochChanged = globalSlotEpoch !== lastGlobalSlotEpoch;
    const bridgeEpoch = board.versionEpochBox[0]! - board.directNonTargetVersionBumps;
    let stateGuardsChanged = false;
    for (let i = 0; i < stateGuardSlots.length; i++) {
      if (stateGuardSlots[i]!.version !== stateGuardLastVers[i]) {
        stateGuardsChanged = true;
        break;
      }
    }
    if (
      lastSyncSucceeded &&
      shardKey === activeShardKey &&
      !slotEpochChanged &&
      !structChanged &&
      !stateGuardsChanged &&
      bridgeEpoch === lastBridgeEpoch
    ) {
      if (singleTarget !== undefined) {
        if (singleTarget.instance.observerRevision === singleTarget.lastObserverRev) return true;
      } else {
        let observersStable = true;
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i]!;
          if (t.instance.observerRevision !== t.lastObserverRev) {
            observersStable = false;
            break;
          }
        }
        if (observersStable) return true;
      }
    }

    const shardTable = getShardTable(shardKey);
    const shardChanged = shardKey !== activeShardKey;
    if (shardChanged) {
      activeShardKey = shardKey;
      activeShardTable = shardTable;
    }

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      if (structChanged || t.instance.observerRevision !== t.lastObserverRev) {
        t.cleanCodeMemories = syncTargetObserverMasks(t);
        t.lastObserverRev = t.instance.observerRevision;
      }
      if (t.cleanCodeMemories) {
        const statesBase = t.layout.statesOffset >>> 3;
        const values = t.bank.stateValues;
        for (let s = 0; s < t.stateSlots.length; s++) {
          const ver = t.stateSlots[s]!.version;
          if (ver !== t.lastStateVer[s]!) {
            const raw = values[s];
            bF64[statesBase + s] =
              t.stateKinds[s] === 'bool' ? (raw ? 1 : 0) : typeof raw === 'number' ? raw : 0;
            t.lastStateVer[s] = ver;
          }
        }
        for (let m = 0; m < t.memorySlots.length; m++) {
          if (t.layout.memDataOffsets[m]! < 0) continue;
          const ver = t.memorySlots[m]!.version;
          if (ver !== t.lastMemVer[m]!) {
            bU8.set(t.memoryBytes[m]!, t.layout.memDataOffsets[m]!);
            const metaBase = (t.layout.memMetaOffset >>> 2) + m * MEM_META_STRIDE_I32;
            bI32[metaBase] = t.layout.memoryLengths[m]!;
            bI32[metaBase + 1] = 0;
            bI32[metaBase + 2] = 0;
            t.lastMemVer[m] = ver;
          }
        }
      }
    }

    const extBase = compiled.extLevelsOffset >>> 2;
    for (let i = 0; i < extPins.length; i++) {
      bI32[extBase + i] = pinLevelToCode(extPins[i]!.pin.sample.level);
    }

    for (let i = 0; i < trackedPins.length; i++) {
      const entry = trackedPins[i]!;
      const pIdx = entry.mcuPinIdx;
      const base = pinBaseI32(pIdx);
      if (shardChanged || slotEpochChanged) {
        if (shardTable.epoch0[pIdx] !== entry.slot0Epoch) {
          shardTable.handle0[pIdx] = -1;
          shardTable.epoch0[pIdx] = entry.slot0Epoch;
        }
        if (shardTable.epoch1[pIdx] !== entry.slot1Epoch) {
          shardTable.handle1[pIdx] = -1;
          shardTable.epoch1[pIdx] = entry.slot1Epoch;
        }
        bI32[base + (PIN_OFF_HANDLE0 >>> 2)] = shardTable.handle0[pIdx]!;
        bI32[base + (PIN_OFF_HANDLE1 >>> 2)] = shardTable.handle1[pIdx]!;
      }
      const net = entry.net;
      const intent = entry.mcuPin.intent;
      const curSlot = intent === entry.slot0Intent ? 0 : intent === entry.slot1Intent ? 1 : -1;

      let peersValid = entry.expectedPeerIntents !== undefined;
      if (peersValid) {
        for (let j = 0; j < entry.peerIndices.length; j++) {
          const peerIntent = net.pins[entry.peerIndices[j]!]!.intent;
          if (!samePeerIntent(peerIntent, entry.expectedPeerIntents![j]!)) {
            peersValid = false;
            break;
          }
        }
      }

      let noWaiters = true;
      for (let k = 0; k < entry.netSlots.length; k++) {
        const slot = entry.netSlots[k]!;
        if (
          (slot.waiters !== undefined && slot.waiters.size !== 0) ||
          (board.hasParkedOscillators && slot.oscillatorState)
        ) {
          noWaiters = false;
          break;
        }
      }

      let netValid =
        net.active && !net.pending && !net.fusedPending && !net.cyclic && peersValid && noWaiters;
      if (netValid) {
        if (entry.isFused) {
          netValid =
            net.fastReaction === entry.fastReaction &&
            entry.netSlots[0]!.subscribers.size === entry.origSubs[0] &&
            entry.netSlots[1]!.subscribers.size === entry.origSubs[1];
        } else if (entry.skipGuards.length > 0 || entry.skipStateGuards.length > 0) {
          netValid = net.directSync !== undefined && !entry.hasMultiTrackedGuards;
          for (let k = 0; netValid && k < entry.netSlots.length; k++) {
            if (entry.netSlots[k]!.subscribers.size !== entry.origSubs[k]) netValid = false;
          }
          for (let r = 0; netValid && r < entry.skipReactions.length; r++) {
            const sr = entry.skipReactions[r]!;
            const blockedByPin =
              sr.pinLevelGuard !== undefined && isSkipGuardBlocking(sr.pinLevelGuard);
            const blockedByState =
              sr.stateGuard !== undefined &&
              !sr.stateGuard.instance.isWasmBridgeTarget &&
              sr.stateGuard.isBlocking();
            if (!blockedByPin && !blockedByState) netValid = false;
          }
        } else {
          netValid = net.directSync === undefined;
          for (let k = 0; netValid && k < entry.netSlots.length; k++) {
            if (entry.netSlots[k]!.subscribers.size !== 0) netValid = false;
          }
        }
      }

      bI32[base + (PIN_OFF_CUR_LEVEL0 >>> 2)] = pinLevelToCode(net.pins[entry.s0Idx]!.sample.level);
      bI32[base + (PIN_OFF_CUR_LEVEL1 >>> 2)] = pinLevelToCode(net.pins[entry.s1Idx]!.sample.level);

      const pinEnabled = netValid && (curSlot === 0 || curSlot === 1);
      bI32[base + (PIN_OFF_ENABLED >>> 2)] = pinEnabled ? 1 : 0;
      if (!pinEnabled) continue;

      const curHandle = curSlot === 0 ? shardTable.handle0[pIdx]! : shardTable.handle1[pIdx]!;
      bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)] = curHandle;
      bI32[base + (PIN_OFF_CUR_SLOT >>> 2)] = curSlot;

      let reactEnabled = false;
      if (entry.isFused) {
        const prev = entry.fastReaction!.reaction.previous;
        bI32[base + (PIN_OFF_REACT_PREV >>> 2)] =
          typeof prev === 'string' ? pinLevelToCode(prev) : -1;
        reactEnabled =
          entry.compiledReactFnIdx >= 0 &&
          targetsByIdx[entry.targetIdx]?.cleanCodeMemories === true;
        bI32[base + (PIN_OFF_REACT_FN_IDX >>> 2)] = reactEnabled ? entry.compiledReactFnIdx : -1;
      } else {
        bI32[base + (PIN_OFF_REACT_FN_IDX >>> 2)] = -1;
      }
      bI32[base + (PIN_OFF_META >>> 2)] = packEntryMeta(entry, reactEnabled);
    }

    lastStructuralEpoch = board.bridgeStructuralEpoch;
    lastBridgeEpoch = board.versionEpochBox[0]! - board.directNonTargetVersionBumps;
    lastGlobalSlotEpoch = globalSlotEpoch;
    for (let i = 0; i < stateGuardSlots.length; i++) {
      stateGuardLastVers[i] = stateGuardSlots[i]!.version;
    }
    lastSyncSucceeded = true;
    return true;
  };

  const flushOut = (frame?: DirectJitFrame, invalidateSync = false): void => {
    if (invalidateSync) lastSyncSucceeded = false;
    if (bI32[BRIDGE_HDR_ANY_DIRTY >>> 2] === 0) return;
    bI32[BRIDGE_HDR_ANY_DIRTY >>> 2] = 0;

    board.fusionPlan.switchedSolves += bI32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2]!;
    board.fusionPlan.fusedSyncDispatches += bI32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2]!;
    board.fusionPlan.fusedEdgeSkips += bI32[BRIDGE_HDR_FUSED_SKIPS_DELTA >>> 2]!;
    board.versionEpochBox[0]! += bI32[BRIDGE_HDR_VERSION_EPOCH_DELTA >>> 2]!;
    const needPublish = bI32[BRIDGE_HDR_NEED_PUBLISH >>> 2]!;
    bI32[BRIDGE_HDR_SWITCHED_SOLVES_DELTA >>> 2] = 0;
    bI32[BRIDGE_HDR_FUSED_DISPATCHES_DELTA >>> 2] = 0;
    bI32[BRIDGE_HDR_FUSED_SKIPS_DELTA >>> 2] = 0;
    bI32[BRIDGE_HDR_VERSION_EPOCH_DELTA >>> 2] = 0;
    bI32[BRIDGE_HDR_NEED_PUBLISH >>> 2] = 0;
    let invalidatedAny = false;

    const curHandles = activeShardTable;
    for (let i = 0; i < trackedPins.length; i++) {
      const entry = trackedPins[i]!;
      const pIdx = entry.mcuPinIdx;
      const base = pinBaseI32(pIdx);
      const dirty = bI32[base + (PIN_OFF_DIRTY >>> 2)]!;
      if (dirty === 0) continue;
      bI32[base + (PIN_OFF_DIRTY >>> 2)] = 0;

      if ((dirty & PIN_DIRTY_INTENT_BIT) !== 0 && curHandles !== undefined) {
        const h = bI32[base + (PIN_OFF_CUR_HANDLE >>> 2)]!;
        const intent =
          h === curHandles.handle0[pIdx]
            ? entry.slot0Intent
            : h === curHandles.handle1[pIdx]
              ? entry.slot1Intent
              : undefined;
        if (intent !== undefined) entry.mcuPin.intent = intent;
      }

      if ((dirty & PIN_DIRTY_SAMPLE_BIT) !== 0) {
        const slot = bI32[base + (PIN_OFF_CUR_SLOT >>> 2)]!;
        const samples = slot === 0 ? entry.slot0Samples : entry.slot1Samples;
        if (samples !== undefined) {
          for (let k = 0; k < entry.net.pins.length; k++) {
            entry.net.pins[k]!.sample = samples[k]!;
          }
          for (let s = 0; s < entry.skipReactions.length; s++) {
            const sr = entry.skipReactions[s]!;
            const sample = samples[sr.pinIdxInNet]!;
            sr.reaction.previous =
              sr.field === undefined || sr.field === 'sample'
                ? sample
                : sr.field === 'level'
                  ? sample.level
                  : sr.field === 'voltage'
                    ? sample.voltage
                    : sample.status;
          }
        }
        const vd0 = bI32[base + (PIN_OFF_VER_DELTA0 >>> 2)]!;
        if (vd0 !== 0) {
          entry.s0.version += vd0;
          bI32[base + (PIN_OFF_VER_DELTA0 >>> 2)] = 0;
        }
        const vd1 = bI32[base + (PIN_OFF_VER_DELTA1 >>> 2)]!;
        if (vd1 !== 0) {
          if (entry.isPair) {
            entry.s1.version += vd1;
          } else {
            for (const k of entry.peerIndices) {
              entry.netSlots[k]!.version += vd1;
            }
          }
          bI32[base + (PIN_OFF_VER_DELTA1 >>> 2)] = 0;
        }
      }

      if ((dirty & PIN_DIRTY_REACT_PREV_BIT) !== 0 && entry.fastReaction !== undefined) {
        entry.fastReaction.reaction.previous = codeToPinLevel(
          bI32[base + (PIN_OFF_REACT_PREV >>> 2)]!,
        );
      }
    }

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      const tLayout = t.layout;
      const dirtyBase = tLayout.stateDirtyOffset >>> 2;
      const statesBase = tLayout.statesOffset >>> 3;
      const verDeltaBase = tLayout.stateVerDeltaOffset >>> 2;
      const values = t.bank.stateValues;

      for (let w = 0; w < tLayout.stateDirtyWords; w++) {
        let bits = bI32[dirtyBase + w]!;
        if (bits === 0) continue;
        bI32[dirtyBase + w] = 0;
        t.instance.states.markDirectDirty(w, bits);
        const wordBase = w << 5;
        while (bits !== 0) {
          const lsb = bits & -bits;
          const idx = wordBase + 31 - Math.clz32(lsb);
          bits ^= lsb;
          const raw = bF64[statesBase + idx]!;
          values[idx] = t.stateKinds[idx] === 'bool' ? raw !== 0 : raw;
          const vd = bI32[verDeltaBase + idx]!;
          if (vd !== 0) {
            bI32[verDeltaBase + idx] = 0;
            const slot = t.stateSlots[idx]!;
            if (
              slot.subscribers.size !== 0 ||
              (slot.waiters !== undefined && slot.waiters.size !== 0)
            ) {
              if (vd > 1) slot.version += vd - 1;
              board.versionEpochBox[0]!--;
              board.invalidate(slot);
              invalidatedAny = true;
            } else {
              slot.version += vd;
            }
            t.lastStateVer[idx] = slot.version;
          }
        }
      }

      for (let m = 0; m < tLayout.memoryCount; m++) {
        if (tLayout.memDataOffsets[m]! < 0) continue;
        const metaBase = (tLayout.memMetaOffset >>> 2) + m * MEM_META_STRIDE_I32;
        const dMin = bI32[metaBase]!;
        const dMax = bI32[metaBase + 1]!;
        const vd = bI32[metaBase + 2]!;
        if (dMax > dMin || vd !== 0) {
          if (dMax > dMin) {
            const memOff = tLayout.memDataOffsets[m]!;
            t.memoryBytes[m]!.set(bU8.subarray(memOff + dMin, memOff + dMax), dMin);
          }
          bI32[metaBase] = tLayout.memoryLengths[m]!;
          bI32[metaBase + 1] = 0;
          bI32[metaBase + 2] = 0;
          if (vd !== 0) {
            const slot = t.memorySlots[m]!;
            if (
              slot.subscribers.size !== 0 ||
              (slot.waiters !== undefined && slot.waiters.size !== 0)
            ) {
              if (vd > 1) slot.version += vd - 1;
              board.versionEpochBox[0]!--;
              board.invalidate(slot);
              invalidatedAny = true;
            } else {
              slot.version += vd;
            }
            t.lastMemVer[m] = slot.version;
          }
        }
      }
    }

    if (needPublish !== 0 || invalidatedAny) {
      if (frame !== undefined) frame.publishPending = true;
    }

    const stagedIdx = bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2]!;
    if (stagedIdx >= 0) {
      const stagedSlot = bI32[BRIDGE_HDR_STAGED_SLOT >>> 2]!;
      const stagedNextLevel = bI32[BRIDGE_HDR_STAGED_NEXT_LEVEL >>> 2]!;
      bI32[BRIDGE_HDR_STAGED_PIN_IDX >>> 2] = -1;
      const entry = pinEntries[stagedIdx];
      if (entry !== undefined) {
        const samples = stagedSlot === 0 ? entry.slot0Samples : entry.slot1Samples;
        if (samples !== undefined) {
          board.stagePendingFromWasmBridge(entry.net, samples, codeToPinLevel(stagedNextLevel));
          if (frame !== undefined) frame.fusedPending = true;
        }
      }
      lastSyncSucceeded = false;
    } else if (invalidatedAny || needPublish !== 0) {
      lastSyncSucceeded = false;
    } else {
      lastBridgeEpoch = board.versionEpochBox[0]! - board.directNonTargetVersionBumps;
    }
  };

  const learnPinHandle = (
    pinIdx: number,
    handle: number,
    intentObj: unknown,
    shardKey: object = DEFAULT_SHARD_KEY,
  ): void => {
    const entry = pinEntries[pinIdx];
    if (entry === undefined || !entry.net.active || entry.net.cyclic || handle < 0) {
      return;
    }
    const peerIntents: (readonly ResistorBranch[])[] = [];
    let peersChanged = entry.expectedPeerIntents === undefined;
    for (let j = 0; j < entry.peerIndices.length; j++) {
      const peerIntent = entry.net.pins[entry.peerIndices[j]!]!.intent;
      if (!peersChanged && !samePeerIntent(peerIntent, entry.expectedPeerIntents![j]!)) {
        peersChanged = true;
      }
      peerIntents.push(peerIntent);
    }

    const intent = intentObj as readonly ResistorBranch[];
    let slot: 0 | 1;
    if (peersChanged) {
      if (entry.mcuPin.intent !== intent) return;
      const samples = resolveSwitchedNetSamplesFast(
        entry.net,
        board.electricalSlots,
        board.fusionPlan.slotNet,
        board.fusionPlan.constantVoltages,
      );
      if (samples === null) return;
      entry.expectedPeerIntents = peerIntents;
      entry.slot0Intent = intent;
      entry.slot0Samples = samples;
      entry.slot0Epoch++;
      entry.slot1Intent = undefined;
      entry.slot1Samples = undefined;
      entry.slot1Epoch++;
      globalSlotEpoch++;
      entry.lastLearnedSlot = 0;

      const shardTable = getShardTable(shardKey);
      shardTable.handle0[pinIdx] = handle;
      shardTable.epoch0[pinIdx] = entry.slot0Epoch;
      shardTable.handle1[pinIdx] = -1;
      shardTable.epoch1[pinIdx] = entry.slot1Epoch;
      if (shardKey === activeShardKey) {
        const base = pinBaseI32(pinIdx);
        bI32[base + (PIN_OFF_HANDLE0 >>> 2)] = handle;
        bI32[base + (PIN_OFF_HANDLE1 >>> 2)] = -1;
        const reactEnabled =
          entry.isFused &&
          entry.compiledReactFnIdx >= 0 &&
          targetsByIdx[entry.targetIdx]?.cleanCodeMemories === true;
        bI32[base + (PIN_OFF_META >>> 2)] = packEntryMeta(entry, reactEnabled);
      }
      lastSyncSucceeded = false;
      return;
    } else if (entry.slot0Intent === intent) {
      slot = 0;
      entry.lastLearnedSlot = 0;
    } else if (entry.slot1Intent === intent) {
      slot = 1;
      entry.lastLearnedSlot = 1;
    } else {
      if (entry.mcuPin.intent !== intent) return;
      const samples = resolveSwitchedNetSamplesFast(
        entry.net,
        board.electricalSlots,
        board.fusionPlan.slotNet,
        board.fusionPlan.constantVoltages,
      );
      if (samples === null) return;
      if (entry.slot0Intent === undefined) {
        slot = 0;
      } else if (entry.slot1Intent === undefined) {
        slot = 1;
      } else {
        slot = entry.lastLearnedSlot === 0 ? 1 : 0;
      }
      if (slot === 0) {
        entry.slot0Intent = intent;
        entry.slot0Samples = samples;
        entry.slot0Epoch++;
      } else {
        entry.slot1Intent = intent;
        entry.slot1Samples = samples;
        entry.slot1Epoch++;
      }
      globalSlotEpoch++;
      entry.lastLearnedSlot = slot;
    }

    const shardTable = getShardTable(shardKey);
    if (slot === 0) {
      shardTable.handle0[pinIdx] = handle;
      shardTable.epoch0[pinIdx] = entry.slot0Epoch;
      if (shardKey === activeShardKey) {
        bI32[pinBaseI32(pinIdx) + (PIN_OFF_HANDLE0 >>> 2)] = handle;
      }
    } else {
      shardTable.handle1[pinIdx] = handle;
      shardTable.epoch1[pinIdx] = entry.slot1Epoch;
      if (shardKey === activeShardKey) {
        bI32[pinBaseI32(pinIdx) + (PIN_OFF_HANDLE1 >>> 2)] = handle;
      }
    }

    if (shardKey === activeShardKey) {
      const reactEnabled =
        entry.isFused &&
        entry.compiledReactFnIdx >= 0 &&
        targetsByIdx[entry.targetIdx]?.cleanCodeMemories === true;
      bI32[pinBaseI32(pinIdx) + (PIN_OFF_META >>> 2)] = packEntryMeta(entry, reactEnabled);
    }
    lastSyncSucceeded = false;
  };

  const NO_BRIDGE_ERROR = Object.freeze({ hasError: false, error: undefined });

  const takePendingError = (): { readonly hasError: boolean; readonly error: unknown } => {
    const code = bI32[BRIDGE_HDR_ERROR_CODE >>> 2]!;
    if (code === BRIDGE_ERR_NONE) return NO_BRIDGE_ERROR;
    bI32[BRIDGE_HDR_ERROR_CODE >>> 2] = BRIDGE_ERR_NONE;
    if (code === BRIDGE_ERR_RANGE_OOB) {
      return { hasError: true, error: new RangeError('Memory range is out of bounds') };
    }
    if (code === BRIDGE_ERR_INVALID_INT) {
      return { hasError: true, error: new TypeError('value must be a safe integer') };
    }
    if (code === BRIDGE_ERR_INVALID_BOOL) {
      return { hasError: true, error: new TypeError('Expected boolean') };
    }
    return { hasError: true, error: new RangeError(`Wasm bridge error ${code}`) };
  };

  const readPinLevel = (pinIdx: number): number => {
    if (pinIdx < 0 || pinIdx >= mcuPinCount) return -1;
    const srcIdx = readSourcePinIdx[pinIdx]!;
    if (srcIdx < 0) return -1;
    const base = pinBaseI32(srcIdx);
    if (
      bI32[base + (PIN_OFF_ENABLED >>> 2)] === 0 ||
      (bI32[base + (PIN_OFF_DIRTY >>> 2)]! & PIN_DIRTY_SAMPLE_BIT) === 0
    ) {
      return -1;
    }
    const levelOff = readSourceSide[pinIdx] === 0 ? PIN_OFF_CUR_LEVEL0 : PIN_OFF_CUR_LEVEL1;
    return bI32[base + (levelOff >>> 2)]!;
  };

  const bridge: WasmSwitchedBridge = {
    writePinWasm: exports.writePinWasm,
    settleFusedWasm: exports.settleFusedWasm,
    readPinLevel,
    syncIn,
    flushOut,
    learnPinHandle,
    takePendingError,
  };

  wasmBridgeDiagnostics.set(bridge, {
    compiledReactionCount: compiledReactionMcuPins.length,
    compiledReactionIndices: compiledReactionMcuPins,
    admittedMcuPinIndices: trackedPins.map((p) => p.mcuPinIdx),
  });

  return bridge;
}
