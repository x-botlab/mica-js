import type {
  Dependencies,
  DirectExecution,
  DirectJitLayout,
  Jit,
  JitInstruction,
  ResourceSlot,
} from '../state';
import {
  type DirectJitBinding,
  type DirectJitFrame,
  type DirectJitHost,
  type DirectJitPinSample,
  type DirectJitSession,
  type DirectJitTiming,
  compileDirectJit,
  pinLevelToCode,
} from '@mica-js/compiler';
import type { Instance } from '../instance';
import { hotLoopsFor } from '../hot-loops';
import { PollLoops } from '../poll-loops';
import type { RegionIR, StoreKind } from '@mica-js/device-model';
import type { ElectricalPin, ResistorBranch } from '../../electrical';
import { finite, integer, range } from '../../values';
import { type SwitchedNet, scanRegionPinEffects } from '../board-fusion';
import { createBoardWasmBridge } from '../wasm-bridge';
import { ProfilerBucket } from '../profiler';
import { writeLoopsFor } from '../write-loops';
import {
  DIRECT_SHARD_SIZE,
  type DirectBarriers,
  type DirectCheckpointStats,
  type JitRuntimeHost,
  type RuntimeDirectFrame,
  directArtifactSnapshots,
  directBarriers,
  directCheckpointStats,
  directStats,
  directTimingEligible,
  syncDirectSessionStats,
} from './stats';
import {
  codeRegionFor,
  directAdmitted,
  directDelayLoops,
  directInstruction,
  directTierAdmitted,
  effectiveDelays,
  effectivePolling,
  growDirectLocals,
  releaseDirectSession,
  staleDirectSession,
  syncDirectBarriers,
  updateDirectDelays,
} from './marks';
import { DebugSkipInstruction, DebugTrapInterrupt, handleJitDebugTrap } from './debug';
import { prepareDirectBatches } from './direct-batch';

/** Settle one checkpoint boundary and attribute it to its source when diagnostics are on. */
function checkpointBoundary(
  board: JitRuntimeHost,
  stats: DirectCheckpointStats | undefined,
  source: 'checkpointPublish' | 'checkpointFinish',
): void {
  if (stats !== undefined) stats.boundaryCalls++;
  if (!board.hasBoundaryStats && board.boundaryIsClean()) return;
  board.boundary(source);
}

/** Reverse-map the hook's resource slots; slot values are not bank indices. */
function entryBlockedNames(jit: Jit): {
  readonly states: ReadonlySet<string>;
  readonly memories: ReadonlySet<string>;
} {
  const states = new Set<string>();
  const memories = new Set<string>([jit.options.code]);
  const instance = jit.instance;
  for (const [name, slot] of instance.stateResources)
    if (jit.directHookReads.has(slot)) states.add(name);
  for (const [name, slot] of instance.memoryResources)
    if (jit.directHookReads.has(slot)) memories.add(name);
  return { states, memories };
}

/**
 * Refresh observer masks in place and invalidate the session only when the entry barrier
 * generation changes (the hook discovered a new state or memory dependency). Returns true
 * when the running session must stop after the current instruction.
 */
export function refreshDirectGuards(jit: Jit, hookReads?: Dependencies, running = false): boolean {
  let observersChanged = false;
  let entryChanged = false;
  const instance = jit.instance;
  const hookCount = jit.directHookReads.size;
  if (hookReads) {
    for (const slot of hookReads.keys()) {
      if (jit.directHookReads.has(slot)) continue;
      jit.directHookReads.add(slot);
      // Entry blocks are compiled against the hook's current state/memory dependencies.
      // A newly discovered dependency must rebuild instead of running an old block, while
      // pin/sample reads need no entry change.
      let resource = false;
      for (const candidate of instance.stateResources.values())
        if (candidate === slot) {
          resource = true;
          break;
        }
      if (!resource)
        for (const candidate of instance.memoryResources.values())
          if (candidate === slot) {
            resource = true;
            break;
          }
      if (resource) entryChanged = true;
    }
  }
  if (
    jit.directObserverRevision === instance.observerRevision &&
    hookCount === jit.directHookReads.size &&
    !entryChanged
  )
    return false;
  jit.directObserverRevision = instance.observerRevision;
  jit.directPcObserved = instance.stateResources.get(jit.options.pc)!.subscribers.size > 0;
  for (const [name, slot] of instance.stateResources) {
    // Hook reads are entry barriers; only ordinary subscribers publish dynamically.
    const blocked = slot.subscribers.size > 0;
    if (jit.directStateGuards.has(name) === blocked) continue;
    if (blocked) jit.directStateGuards.add(name);
    else jit.directStateGuards.delete(name);
    observersChanged = true;
  }
  for (const [name, slot] of instance.memoryResources) {
    const blocked = slot.subscribers.size > 0;
    if (jit.directMemoryGuards.has(name) === blocked) continue;
    if (blocked) jit.directMemoryGuards.add(name);
    else jit.directMemoryGuards.delete(name);
    observersChanged = true;
  }
  let invalidated = false;
  if (entryChanged && jit.direct !== undefined) {
    // Entry masks are compile-time facts of every emitted body, so the session cannot be
    // patched. A running frame stops after its current instruction; an idle one is dropped.
    invalidated = staleDirectSession(jit, running);
  }
  if (observersChanged) {
    // Subscriber masks are shared in place: one session survives observer churn.
    syncDirectBarriers(jit);
  }
  if (observersChanged || entryChanged) jit.directSkip = undefined;
  return invalidated;
}

/**
 * Direct programs advance `frame.time` between host calls, while the board only adopts the
 * final time after `run` returns. Publish the current frame time before every host effect so
 * channel publications, electrical intents and diagnostics carry the instruction's time.
 */
class DirectHost implements DirectJitHost {
  private readonly _board: JitRuntimeHost;
  private readonly _jit: Jit;
  private readonly _instance: Instance;
  private readonly _layout: DirectJitLayout;
  private readonly _frame: DirectFrame;

  constructor(
    board: JitRuntimeHost,
    jit: Jit,
    instance: Instance,
    layout: DirectJitLayout,
    frame: DirectFrame,
  ) {
    this._board = board;
    this._jit = jit;
    this._instance = instance;
    this._layout = layout;
    this._frame = frame;
  }

  read(resource: 'property' | 'const' | 'state' | 'derived', name: string): unknown {
    this._board.time = this._frame.time;
    if (resource === 'derived') {
      this._frame.batchFastLimit = -1;
      flushDirect(this._board, this._instance, this._layout, this._frame);
      this._board.flushDeferredElectrical();
    }
    return this._instance.host.read(resource, name);
  }

  send(name: string, value: unknown): void {
    this._board.time = this._frame.time;
    this._frame.batchFastLimit = -1;
    this._frame.invalidateWasmHost();
    this._instance.host.send(name, value);
  }

  sample(pin: unknown): unknown {
    this._board.time = this._frame.time;
    this._frame.batchFastLimit = -1;
    return this._instance.host.sample(pin);
  }

  intent(pin: unknown, value: unknown): void {
    this._board.time = this._frame.time;
    this._frame.batchFastLimit = -1;
    this._frame.invalidateWasmHost();
    let woke = false;
    if (this._board.hasParkedOscillators) {
      const targetPin = this._instance.pin(pin);
      const slot = this._board.electricalSlot(targetPin);
      if (
        (this._board.deadElectricalSlots[slot] !== 0 || targetPin.intent !== value) &&
        this._board.touchPinIntent(slot, value as readonly ResistorBranch[])
      ) {
        woke = true;
        this._frame.stopAfterInstruction = true;
        this._frame.publishPending = true;
      }
    }
    if (this._instance.writeIntent(pin, value, true) || woke) this._frame.publishPending = true;
  }

  resistor(pin: unknown, resistance: unknown): unknown {
    this._board.time = this._frame.time;
    return this._instance.host.resistor(pin, resistance);
  }

  notify(name: string): void {
    this._board.time = this._frame.time;
    this._frame.batchFastLimit = -1;
    this._frame.invalidateWasmHost();
    this._instance.host.notify(name);
  }

  now(): number {
    this._board.time = this._frame.time;
    return this._instance.host.now();
  }

  random(): number {
    this._board.time = this._frame.time;
    return this._instance.host.random();
  }

  assert(condition: unknown, message: unknown): void {
    this._board.time = this._frame.time;
    if (condition !== true) this._frame.invalidateWasmHost();
    this._instance.host.assert(condition, message);
  }

  debugTrap(
    filter: string,
    reason: 'software-breakpoint' | 'exception',
    detail?: string,
    pc?: number,
  ): void {
    if (!this._jit.debug.active || !this._jit.debug.trapFilters.has(filter)) return;
    this._board.time = this._frame.time;
    this._frame.batchFastLimit = -1;
    this._frame.invalidateWasmHost();
    handleJitDebugTrap(this._board, this._jit, filter, reason, detail, pc);
  }
}

function directHost(
  board: JitRuntimeHost,
  jit: Jit,
  instance: Instance,
  layout: DirectJitLayout,
  frame: DirectFrame,
): DirectJitHost {
  return new DirectHost(board, jit, instance, layout, frame);
}

/** Build the numeric bank layout once; rebuilds then only need the cached instruction bodies. */
function directLayout(jit: Jit): DirectJitLayout {
  if (jit.directLayout !== undefined) return jit.directLayout;
  const instance = jit.instance;
  const bank = instance.directStateBank();
  const memoryNames = [...instance.memories.keys()];
  const memories = new Map(memoryNames.map((name, index) => [name, index]));
  const memoryBanks = memoryNames.map((name) => instance.memory(name));
  const memoryVersionSlots = memoryNames.map((name) => instance.memoryPlan(name).slot);
  const memoryViews = memoryBanks.map(
    (memory) => new DataView(memory.buffer, memory.byteOffset, memory.byteLength),
  );
  const pinNames = [...instance.pins.keys()];
  const pins = new Map(pinNames.map((name, index) => [name, index]));
  const pinObjects = pinNames.map((name) => instance.pin(name));
  const pinElectricalSlots = Int32Array.from(pinObjects, (pin) =>
    instance.board.electricalSlot(pin),
  );
  jit.directLayout = {
    ...bank,
    memoryNames: Object.freeze(memoryNames),
    memories,
    memoryBanks: Object.freeze(memoryBanks),
    memoryViews: Object.freeze(memoryViews),
    memoryVersionSlots: Object.freeze(memoryVersionSlots),
    pinNames: Object.freeze(pinNames),
    pins,
    pinObjects: Object.freeze(pinObjects),
    pinElectricalSlots,
  };
  return jit.directLayout;
}

function flushDirect(
  board: JitRuntimeHost,
  instance: Instance,
  layout: DirectJitLayout,
  frame: DirectJitFrame,
): boolean {
  board.time = frame.time;
  frame.publishPending = false;
  frame.fusedPending = false;
  frame.wasmStatesValid = false;
  frame.wasmMirrorsValid = false;
  let wrote = instance.commitDirectStates(frame.stateDirty);
  const wasmMemDirty = frame.wasmMemoryDirty;
  const memDirty = frame.memoryDirty;
  if (memDirty.length === 1) {
    let bits = memDirty[0]!;
    if (bits !== 0) {
      memDirty[0] = 0;
      if (wasmMemDirty !== undefined) {
        wasmMemDirty[0] = (wasmMemDirty[0] ?? 0) & ~bits;
      }
      while (bits !== 0) {
        const slot = 31 - Math.clz32(bits & -bits);
        instance.memoryChangedSlotDirect(
          layout.memoryNames[slot]!,
          layout.memoryVersionSlots[slot]!,
        );
        bits &= bits - 1;
        wrote = true;
      }
    }
  } else {
    for (let word = 0; word < memDirty.length; word++) {
      let bits = memDirty[word]!;
      if (bits === 0) continue;
      memDirty[word] = 0;
      if (wasmMemDirty !== undefined) {
        wasmMemDirty[word] = (wasmMemDirty[word] ?? 0) & ~bits;
      }
      while (bits !== 0) {
        const slot = word * 32 + 31 - Math.clz32(bits & -bits);
        instance.memoryChangedSlotDirect(
          layout.memoryNames[slot]!,
          layout.memoryVersionSlots[slot]!,
        );
        bits &= bits - 1;
        wrote = true;
      }
    }
  }
  if (wasmMemDirty !== undefined) {
    const memSlots = frame.memoryVersionSlots;
    const syncedVers = frame.wasmSyncedMemVersions;
    for (let word = 0; word < wasmMemDirty.length; word++) {
      let bits = wasmMemDirty[word]!;
      if (bits === 0) continue;
      wasmMemDirty[word] = 0;
      while (bits !== 0) {
        const slot = word * 32 + 31 - Math.clz32(bits & -bits);
        const vSlot = memSlots?.[slot];
        const prev = syncedVers !== undefined && vSlot !== undefined ? syncedVers[slot]! : -1;
        const wasSynced = syncedVers !== undefined && vSlot !== undefined && prev === vSlot.version;
        instance.memoryChanged(layout.memoryNames[slot]!);
        if (wasSynced && vSlot.version === prev + 1) {
          syncedVers[slot] = vSlot.version;
        }
        bits &= bits - 1;
        wrote = true;
      }
    }
  }
  return wrote;
}

function regionMayWritePin(
  jit: Jit,
  region: RegionIR,
  visitedFns: ReadonlySet<string>,
  mayWritePin?: Map<string, boolean>,
  checking?: Set<string>,
): boolean {
  for (const op of region.operations) {
    switch (op.kind) {
      case 'writeIntent':
        return true;
      case 'call':
      case 'callValue': {
        if (visitedFns.has(op.name) || checking?.has(op.name)) break;
        const cached = mayWritePin?.get(op.name);
        if (cached !== undefined) {
          if (cached) return true;
          break;
        }
        checking ??= new Set();
        checking.add(op.name);
        const decl = jit.functions?.get(op.name) ?? jit.instance.declarations.get(op.name);
        const result =
          decl?.kind === 'function' &&
          regionMayWritePin(jit, decl.body, visitedFns, mayWritePin, checking);
        checking.delete(op.name);
        if (result || checking.size === 0) mayWritePin?.set(op.name, result);
        if (result) return true;
        break;
      }
      case 'if':
        if (
          regionMayWritePin(jit, op.yes, visitedFns, mayWritePin, checking) ||
          (op.no !== undefined && regionMayWritePin(jit, op.no, visitedFns, mayWritePin, checking))
        ) {
          return true;
        }
        break;
      case 'match':
        for (const arm of op.arms) {
          if (regionMayWritePin(jit, arm.body, visitedFns, mayWritePin, checking)) return true;
        }
        if (
          op.otherwise !== undefined &&
          regionMayWritePin(jit, op.otherwise, visitedFns, mayWritePin, checking)
        ) {
          return true;
        }
        break;
      case 'while':
        if (
          regionMayWritePin(jit, op.test.body, visitedFns, mayWritePin, checking) ||
          regionMayWritePin(jit, op.body, visitedFns, mayWritePin, checking)
        ) {
          return true;
        }
        break;
      case 'loop':
        if (regionMayWritePin(jit, op.body, visitedFns, mayWritePin, checking)) return true;
        break;
      case 'and':
      case 'or':
        if (regionMayWritePin(jit, op.right.body, visitedFns, mayWritePin, checking)) return true;
        break;
      case 'select':
        if (
          regionMayWritePin(jit, op.yes.body, visitedFns, mayWritePin, checking) ||
          regionMayWritePin(jit, op.no.body, visitedFns, mayWritePin, checking)
        ) {
          return true;
        }
        break;
      case 'assert':
        if (
          op.message !== undefined &&
          regionMayWritePin(jit, op.message.body, visitedFns, mayWritePin, checking)
        ) {
          return true;
        }
        break;
      default:
        break;
    }
  }
  return false;
}

function promoteDeadPinsForRegion(
  board: JitRuntimeHost,
  jit: Jit,
  region: RegionIR,
  visitedFns = new Set<string>(),
  mayWritePin?: Map<string, boolean>,
): void {
  if (!board.boardFusion || !regionMayWritePin(jit, region, visitedFns, mayWritePin)) return;
  const instance = jit.instance;
  const promoteOrDemoteSlot = (slot: number): void => {
    if (board.constantPinSwitchedNets[slot] !== undefined)
      board.demoteConstantPinSwitchedNets(slot, true);
    if (board.deadElectricalSlots[slot] !== 0) board.promoteDeadPin(slot);
    else if (board.switchedNetBySlot[slot] !== undefined)
      board.demoteSwitchedNet(board.fusionSlotNet[slot]!, undefined, true);
  };
  const promoteAllDeadAndDemoteSwitched = (): void => {
    for (const pin of instance.pins.values()) promoteOrDemoteSlot(board.electricalSlot(pin));
  };
  scanRegionPinEffects(region, {
    onReadPin: () => {},
    onWritePin: (pinName, targets) => {
      if (pinName === null) {
        promoteAllDeadAndDemoteSwitched();
        return;
      }
      const srcPin = instance.pins.get(pinName);
      if (srcPin === undefined) return;
      const srcSlot = board.electricalSlot(srcPin);
      if (targets === 'unknown') {
        promoteOrDemoteSlot(srcSlot);
        return;
      }
      if (board.constantPinSwitchedNets[srcSlot] !== undefined)
        board.demoteConstantPinSwitchedNets(srcSlot, true);
      let isDead = board.deadElectricalSlots[srcSlot] !== 0;
      let isSwitched = !isDead && board.switchedNetBySlot[srcSlot] !== undefined;
      const srcNet = board.fusionSlotNet[srcSlot]!;
      for (const target of targets) {
        if (target === null) {
          promoteAllDeadAndDemoteSwitched();
          return;
        }
        const dstPin = instance.pins.get(target);
        if (dstPin === undefined) continue;
        const dstSlot = board.electricalSlot(dstPin);
        if (board.constantPinSamples[dstSlot] !== undefined) continue;
        const dstNet = board.fusionSlotNet[dstSlot]!;
        if (isDead && dstSlot !== srcSlot) {
          board.promoteDeadPin(srcSlot);
          isDead = false;
          if (dstNet !== srcNet) {
            if (board.deadElectricalSlots[dstSlot] !== 0) board.promoteDeadPin(dstSlot);
            else if (board.switchedNetBySlot[dstSlot] !== undefined) {
              board.demoteSwitchedNet(dstNet, undefined, true);
            }
          }
        } else if (isSwitched && dstNet !== srcNet) {
          board.demoteSwitchedNet(srcNet, dstNet, true);
          isSwitched = false;
        } else if (dstNet !== srcNet) {
          if (board.deadElectricalSlots[dstSlot] !== 0) board.promoteDeadPin(dstSlot);
          else if (board.switchedNetBySlot[dstSlot] !== undefined) {
            board.demoteSwitchedNet(dstNet, undefined, true);
          }
        }
      }
    },
    onCall: (name) => {
      if (visitedFns.has(name)) return;
      visitedFns.add(name);
      const decl = jit.functions?.get(name) ?? instance.declarations.get(name);
      if (decl?.kind === 'function') {
        promoteDeadPinsForRegion(board, jit, decl.body, visitedFns, mayWritePin);
      }
    },
  });
}

const fusionScannedFunctions = new WeakMap<
  Jit,
  { source: Jit['functions']; scanned: Set<string>; mayWritePin: Map<string, boolean> }
>();

export function promoteDeadPinsForInstructions(
  board: JitRuntimeHost,
  jit: Jit,
  instructions: Iterable<JitInstruction>,
): void {
  if (!board.boardFusion) return;
  let state = fusionScannedFunctions.get(jit);
  if (state === undefined) {
    state = { source: jit.functions, scanned: new Set(), mayWritePin: new Map() };
    fusionScannedFunctions.set(jit, state);
  } else if (state.source !== jit.functions) {
    state.source = jit.functions;
    state.scanned.clear();
    state.mayWritePin.clear();
  }
  const { scanned: visitedFns, mayWritePin } = state;
  for (const instruction of instructions) {
    promoteDeadPinsForRegion(board, jit, instruction.body, visitedFns, mayWritePin);
  }
}

const EMPTY_JIT_FUNCTIONS = new Map<
  string,
  Extract<import('@mica-js/device-model').DeclarationIR, { kind: 'function' }>
>();
const mergedFunctionsCache = new WeakMap<
  ReadonlyMap<string, import('@mica-js/device-model').DeclarationIR>,
  WeakMap<
    object,
    ReadonlyMap<
      string,
      Extract<import('@mica-js/device-model').DeclarationIR, { kind: 'function' }>
    > | null
  >
>();

/** Merge model-level functions and JIT-appended helper functions (JIT helpers win on conflicts). */
export function mergedDirectFunctions(
  declarations: ReadonlyMap<string, import('@mica-js/device-model').DeclarationIR>,
  jitFunctions: Jit['functions'],
):
  | ReadonlyMap<
      string,
      Extract<import('@mica-js/device-model').DeclarationIR, { kind: 'function' }>
    >
  | undefined {
  let byJit = mergedFunctionsCache.get(declarations);
  if (byJit === undefined) {
    byJit = new WeakMap();
    mergedFunctionsCache.set(declarations, byJit);
  }
  const cacheKey = jitFunctions ?? EMPTY_JIT_FUNCTIONS;
  const cached = byJit.get(cacheKey);
  if (cached !== undefined) return cached ?? undefined;
  const merged = new Map<
    string,
    Extract<import('@mica-js/device-model').DeclarationIR, { kind: 'function' }>
  >();
  for (const decl of declarations.values()) {
    if (decl.kind === 'function') merged.set(decl.name, decl);
  }
  if (jitFunctions !== undefined) {
    for (const [name, fn] of jitFunctions) merged.set(name, fn);
  }
  const result = merged.size === 0 ? null : merged;
  byJit.set(cacheKey, result);
  return result ?? undefined;
}

/** Binding identity of one session; the compiler keys body and shard reuse off it. */
function directBinding(board: JitRuntimeHost, jit: Jit, layout: DirectJitLayout): DirectJitBinding {
  const { states, memories, pins, pinNames, pinElectricalSlots } = layout;
  const entry = entryBlockedNames(jit);
  const functions = mergedDirectFunctions(jit.instance.declarations, jit.functions);
  let directTiming: DirectJitTiming | undefined;
  let timingEligible = true;
  const option = jit.options.directTiming;
  if (option !== undefined) {
    let blocked = option.blocked;
    if (blocked !== undefined) {
      const declaration = functions?.get(blocked);
      if (
        declaration?.kind !== 'function' ||
        declaration.pure !== true ||
        declaration.params.length !== 0 ||
        declaration.returns?.kind !== 'bool'
      ) {
        // Attach validated the declaration; an appended function table may still disagree.
        // Fail closed: keep marked spans/loops out of this session instead of dropping the guard.
        blocked = undefined;
        timingEligible = false;
      }
    }
    const service = option.service;
    if (service !== undefined) {
      const elapsed = states.get(service.elapsed);
      const deadline = states.get(service.deadline);
      // A declared guard that cannot be resolved fails closed: omit `directTiming` entirely
      // so marked spans/loops stay unenrolled instead of running without the quiet guard.
      if (
        (option.blocked === undefined || blocked !== undefined) &&
        elapsed !== undefined &&
        deadline !== undefined
      ) {
        directTiming = {
          elapsed,
          deadline,
          ...(blocked === undefined ? {} : { blocked }),
        };
      }
    }
  }
  const memoryLengths = new Map<string, number>();
  for (const name of layout.memoryNames) memoryLengths.set(name, jit.instance.memory(name).length);
  const codeMemories = new Set(jit.codeRegions.map((region) => region.memory));
  let deadPins: Set<string> | undefined;
  let constantPinSamples: Map<string, DirectJitPinSample> | undefined;
  if (board.boardFusion && jit.options.beforeInstruction === undefined) {
    for (let i = 0; i < pinNames.length; i++) {
      const name = pinNames[i]!;
      const slot = pinElectricalSlots[i]!;
      if (board.deadElectricalSlots[slot] !== 0) {
        (deadPins ??= new Set()).add(name);
      } else {
        const constantSample = board.constantPinSamples[slot];
        if (constantSample !== undefined) {
          (constantPinSamples ??= new Map()).set(name, constantSample);
        }
      }
    }
  }
  const wasmBridge =
    board.wasmShards && board.boardFusion && jit.options.beforeInstruction === undefined
      ? createBoardWasmBridge(board, jit.instance, layout)
      : undefined;
  directTimingEligible.set(jit, timingEligible);
  return {
    states,
    memories,
    pins,
    ...(deadPins === undefined ? {} : { deadPins }),
    ...(constantPinSamples === undefined ? {} : { constantPinSamples }),
    pc: { name: jit.options.pc, index: states.get(jit.options.pc)! },
    host: true,
    ...(board.wasmShards ? { wasmShards: true } : {}),
    ...(wasmBridge === undefined ? {} : { wasmBridge }),
    trackCodeWrites: true,
    trackEntryBlockedStates: true,
    ...(functions === undefined ? {} : { functions }),
    ...(jit.instance.constants.size === 0 ? {} : { constants: jit.instance.constants }),
    split: true,
    shardSize: DIRECT_SHARD_SIZE,
    deferShardPacking:
      jit.options.directTier === undefined && jit.options.shareDirectBodies !== true,
    delayLoops: directDelayLoops(jit, layout),
    entryBlockedStates: entry.states,
    entryBlockedMemories: entry.memories,
    blockedStates: jit.directStateGuards,
    blockedMemories: jit.directMemoryGuards,
    ...(directTiming === undefined ? {} : { directTiming }),
    memoryLengths,
    codeMemories,
  };
}

const directScannedFunctions = new WeakMap<
  Jit,
  { source: Jit['functions']; scanned: Set<string> }
>();

function resetDirectReadSamples(jit: Jit): void {
  delete jit.readElectricalSlots;
  delete jit.readElectricalSlotSet;
  delete jit.readsUnknownSample;
  directScannedFunctions.delete(jit);
}

function recordDirectReadSamples(
  board: Pick<
    JitRuntimeHost,
    'electricalSlot' | 'parkedPinMask' | 'time' | 'ensurePinFresh' | 'wakeAllParkedOscillators'
  >,
  jit: Jit,
  region: RegionIR,
): void {
  let state = directScannedFunctions.get(jit);
  if (state === undefined || state.source !== jit.functions) {
    state = { source: jit.functions, scanned: new Set() };
    directScannedFunctions.set(jit, state);
  }
  const { scanned } = state;
  const scan = (body: RegionIR): void =>
    scanRegionPinEffects(body, {
      onReadPin: (name) => {
        if (name === null) {
          jit.readsUnknownSample = true;
          board.wakeAllParkedOscillators(board.time);
          return;
        }
        const pin = jit.instance.pins.get(name);
        if (pin === undefined) return;
        // Keep the slot even if fusion currently treats it as dead or constant.
        const slot = board.electricalSlot(pin);
        const slots = (jit.readElectricalSlotSet ??= new Set());
        if (!slots.has(slot)) {
          slots.add(slot);
          (jit.readElectricalSlots ??= []).push(slot);
          if (board.parkedPinMask[slot] !== 0) board.ensurePinFresh(slot);
        }
      },
      onWritePin: () => {},
      onCall: (name) => {
        if (scanned.has(name)) return;
        scanned.add(name);
        const declaration = jit.functions?.get(name) ?? jit.instance.declarations.get(name);
        if (declaration?.kind === 'function') scan(declaration.body);
      },
    });
  scan(region);
}

const sessionsWithDelays = new WeakSet<DirectJitSession>();

export function addDirectInstructions(jit: Jit, instructions: readonly JitInstruction[]): void {
  const direct = jit.direct;
  if (direct === undefined || jit.directStale || direct.frame.resume !== 0) return;
  const admitted: JitInstruction[] = [];
  for (const instruction of instructions)
    if (
      directAdmitted(jit, instruction) &&
      (jit.options.directTier === undefined || directTierAdmitted(jit, instruction))
    )
      admitted.push(instruction);
  // Translation callbacks may append static delay declarations for this same batch.
  const rawDelays = effectiveDelays(jit);
  if (rawDelays.size > 0 || sessionsWithDelays.has(direct.session)) {
    const resolved = directDelayLoops(jit, jit.directLayout!);
    if (resolved.size > 0) sessionsWithDelays.add(direct.session);
    else sessionsWithDelays.delete(direct.session);
    direct.session.updateDelays(resolved);
  }
  if (admitted.length) {
    const scans = directScannedFunctions.get(jit);
    // Replacing a route or its helpers can remove reads from the active session.
    const rebuildReads =
      (scans !== undefined && scans.source !== jit.functions) ||
      admitted.some((instruction) => direct.session.has(instruction.pc));
    direct.session.add(admitted.map((instruction) => directInstruction(jit, instruction)));
    if (rebuildReads) {
      resetDirectReadSamples(jit);
      for (const pc of direct.session.pcs) {
        const instruction = jit.cache.get(pc);
        if (instruction !== undefined)
          recordDirectReadSamples(jit.instance.board, jit, instruction.body);
      }
    } else {
      for (const instruction of admitted)
        recordDirectReadSamples(jit.instance.board, jit, instruction.body);
    }
    if (!direct.writeLoops && direct.writeLoopSelector?.hasHead(admitted))
      direct.writeLoops = direct.writeLoopSelector;
    for (const instruction of admitted)
      jit.directMemories.add(instruction.codeRegion?.memory ?? jit.options.code);
    growDirectLocals(direct);
  }
  syncDirectSessionStats(jit, direct.session);
}

/**
 * Commit one translated block to the active session. Overlapping replacements are handled by
 * the session when idle. While an old suffix is suspended, translation must not retarget it:
 * the session is marked stale so the suffix finishes once and a fresh session rebuilds.
 */
export function commitDirectTranslation(
  jit: Jit,
  instructions: readonly JitInstruction[],
  replaced: boolean,
): void {
  const direct = jit.direct;
  if (direct === undefined || jit.directStale) return;
  if (direct.frame.resume !== 0) {
    // Do not retarget the suspended instruction. Delay declarations outside its route still
    // apply to entries that can be reached after the suffix completes.
    if (replaced) staleDirectSession(jit, false);
    else updateDirectDelays(jit);
    return;
  }
  addDirectInstructions(jit, instructions);
}

/** Install the fixed dispatcher and seed it from every admission-eligible cached entry. */
export function ensureDirectSession(board: JitRuntimeHost, jit: Jit): DirectExecution | undefined {
  if (jit.direct !== undefined) return jit.direct;
  if (jit.directStale) jit.directStale = false;
  resetDirectReadSamples(jit);
  const admitted: JitInstruction[] = [];
  for (const instruction of jit.cache.values())
    if (
      directAdmitted(jit, instruction) &&
      (jit.options.directTier === undefined || directTierAdmitted(jit, instruction))
    )
      admitted.push(instruction);
  // In two-tier mode a session without a promoted route could only report misses and would
  // compile nothing; leave creation to the first actual promotion.
  if (jit.options.directTier !== undefined && admitted.length === 0) return undefined;
  // A new Wasm bridge can start writing a switched net without going through DirectFrame.
  if (board.wasmShards && board.hasParkedOscillators) board.wakeAllParkedOscillators(board.time);
  for (const instruction of admitted) recordDirectReadSamples(board, jit, instruction.body);
  const layout = directLayout(jit);
  promoteDeadPinsForInstructions(board, jit, admitted);
  if (jit.directCacheInvalid) {
    // Bodies from the previous code generation must never resurface through `rebuildAll`.
    // A cache that never existed has nothing to clear and must not consume the write marker
    // that the first real replacement needs.
    if (jit.directCache !== undefined) compileDirectJit.clearCache(jit.directCache);
    jit.directCacheInvalid = false;
  }
  const cache = (jit.directCache ??= compileDirectJit.createCache());
  // Seed this JIT's artifact baseline before the session's first compile so its counters only
  // include work performed after it started observing its selected artifact cache.
  if (!directArtifactSnapshots.has(jit))
    directArtifactSnapshots.set(jit, compileDirectJit.artifactCacheStats(jit.artifactCache));
  const binding = directBinding(board, jit, layout);
  let session: DirectJitSession | undefined;
  try {
    session = compileDirectJit.createSession(binding, cache, jit.artifactCache);
    if (admitted.length)
      session.add(admitted.map((instruction) => directInstruction(jit, instruction)));
    const initialDelays = directDelayLoops(jit, layout);
    if (initialDelays.size > 0) sessionsWithDelays.add(session);
    session.updateDelays(initialDelays);
  } catch (cause) {
    session?.dispose();
    throw cause;
  }
  for (const instruction of admitted)
    jit.directMemories.add(instruction.codeRegion?.memory ?? jit.options.code);

  const barrier = directBarriers(jit);
  barrier.stateIndex = layout.states;
  barrier.memoryIndex = layout.memories;
  const stateMaskWords = Math.ceil(layout.stateNames.length / 32);
  const memoryMaskWords = Math.ceil(layout.memoryNames.length / 32);
  if (barrier.stateMask.length !== stateMaskWords)
    barrier.stateMask = new Int32Array(stateMaskWords);
  if (barrier.memoryMask.length !== memoryMaskWords)
    barrier.memoryMask = new Int32Array(memoryMaskWords);
  syncDirectBarriers(jit);

  const frame = createDirectFrame(board, jit, layout, session, barrier, binding.wasmBridge);
  const disableTraceLoops = jit.debug.breakpoints.size > 0 || jit.debug.stepMode === 'instruction';
  const hotLoops = disableTraceLoops ? undefined : hotLoopsFor(board, jit, layout);
  const writeLoopSelector = disableTraceLoops
    ? undefined
    : writeLoopsFor(board, jit, layout, (probing) => hotLoops?.setSuspendedByWriteLoops(probing));
  const execution: DirectExecution = {
    session,
    pollLoops:
      disableTraceLoops || jit.options.beforeInstruction
        ? undefined
        : new PollLoops(board, jit, layout.states.get(jit.options.pc)!),
    hotLoops,
    writeLoopSelector,
    writeLoops: writeLoopSelector?.hasHead(admitted) ? writeLoopSelector : undefined,
    lastRunElapsedPs: 0,
    frame,
    get pcs(): ReadonlySet<number> {
      return new Set(session.pcs);
    },
  };
  jit.direct = execution;
  jit.directStale = false;
  const stats = directStats(jit);
  stats.directCompiles++;
  stats.directSessions++;
  syncDirectSessionStats(jit, session);
  return execution;
}

class DirectFrame implements RuntimeDirectFrame {
  states: unknown[];
  memories: Uint8Array[];
  readonly memoryViews: readonly DataView[];
  readonly memoryVersionSlots: readonly { readonly version: number }[];
  readonly pins: readonly ElectricalPin[];
  resistors: unknown[];
  locals: unknown[];
  stateDirty: Int32Array;
  memoryDirty: Int32Array;
  readonly wasmMemoryDirty: Int32Array | undefined;
  time: number;
  due: number;
  resume: number;
  stopAfterInstruction: boolean;
  publishPending: boolean;
  fusedPending: boolean;
  running: boolean;
  batchFallbackPc: number | undefined;
  boundarySettled: boolean;
  customWriteIntent: boolean;
  batchFastLimit: number;
  batchFastMinTime: number;
  wasmStatesValid: boolean;
  wasmMirrorsValid: boolean;
  readonly directMetrics: { spanRuns: number; loopRounds: number };
  readonly host: DirectJitHost;
  blockedStates: Int32Array;
  blockedMemories: Int32Array;
  publishCheckpoint?: () => boolean;
  finishCheckpoint?: (deadline: number, emptySuffix: boolean) => boolean;
  private readonly _board: JitRuntimeHost;
  private readonly _jit: Jit;
  private readonly _instance: Instance;
  private readonly _pinNames: readonly string[];
  private readonly _pinObjects: readonly ElectricalPin[];
  private readonly _pinElectricalSlots: Int32Array;
  private readonly _memoryNames: readonly string[];
  private readonly _memorySlots: readonly ResourceSlot[];
  private readonly _memoryCodeBindings: readonly (
    readonly { readonly jit: Jit; readonly size: number }[] | undefined
  )[];
  private readonly _memoryCodeVersionBoxes: readonly ({ value: number } | undefined)[];
  private readonly _primaryCodeMemoryMask: Uint8Array;
  private readonly _entryBlockedMemoryMask: Uint8Array;
  private readonly _memorySingleCodeSize: Int32Array;
  private readonly _deadSlots: Uint8Array;
  private readonly _parkedPinMask: Uint32Array;
  private readonly _switchedBySlot: readonly (SwitchedNet | undefined)[];
  private readonly _versionEpochBox: Float64Array;
  private readonly _fusionPlan: { switchedSolves: number };
  private readonly _wasmBridge: ReturnType<typeof createBoardWasmBridge> | undefined;

  constructor(
    board: JitRuntimeHost,
    jit: Jit,
    layout: DirectJitLayout,
    session: DirectJitSession,
    barrier: DirectBarriers,
    checkpointStats: DirectCheckpointStats | undefined,
    wasmBridge: ReturnType<typeof createBoardWasmBridge> | undefined,
  ) {
    const instance = jit.instance;
    const pcIndex = layout.states.get(jit.options.pc)!;
    this.states = layout.stateValues;
    this.memories = [...layout.memoryBanks];
    this.memoryViews = layout.memoryViews;
    this.memoryVersionSlots = layout.memoryVersionSlots;
    this.pins = layout.pinObjects;
    this.resistors = [];
    this.locals = new Array(session.localCount);
    this.stateDirty = new Int32Array(Math.ceil(layout.stateNames.length / 32));
    const memDirtyWords = Math.ceil(layout.memoryNames.length / 32);
    this.memoryDirty = new Int32Array(memDirtyWords);
    this.wasmMemoryDirty = board.wasmShards ? new Int32Array(memDirtyWords) : undefined;
    this.time = 0.5;
    this.time = board.time;
    this.due = 0.5;
    this.due = board.time;
    this.resume = 0;
    // First resumption must not add a property to a frame already seen by hot shards.
    this.stopAfterInstruction = false;
    this.publishPending = false;
    this.fusedPending = false;
    this.running = false;
    this.batchFallbackPc = undefined;
    this.boundarySettled = false;
    this.customWriteIntent = Object.hasOwn(instance, 'writeIntent');
    this.batchFastLimit = 0.5;
    this.batchFastLimit = -1;
    this.batchFastMinTime = 0.5;
    this.batchFastMinTime = Infinity;
    this.wasmStatesValid = false;
    this.wasmMirrorsValid = false;
    this.directMetrics = { spanRuns: 0, loopRounds: 0 };
    this._board = board;
    this._jit = jit;
    this._instance = instance;
    this._pinNames = layout.pinNames;
    this._pinObjects = layout.pinObjects;
    this._pinElectricalSlots = layout.pinElectricalSlots;
    this._memoryNames = layout.memoryNames;
    this._memorySlots = layout.memoryVersionSlots;
    const memoryCount = layout.memoryNames.length;
    const codeBindings = new Array<
      readonly { readonly jit: Jit; readonly size: number }[] | undefined
    >(memoryCount);
    const codeVersionBoxes = new Array<{ value: number } | undefined>(memoryCount);
    const primaryCodeMemoryMask = new Uint8Array(memoryCount);
    const entryBlockedMemoryMask = new Uint8Array(memoryCount);
    const memorySingleCodeSize = new Int32Array(memoryCount).fill(-1);
    const primaryCode = jit.options.code;
    const hookReads = jit.directHookReads;
    for (let i = 0; i < memoryCount; i++) {
      const memName = layout.memoryNames[i]!;
      const bindings = instance.codeMemories.get(memName);
      codeBindings[i] = bindings;
      if (bindings !== undefined) codeVersionBoxes[i] = instance.mutableCodeVersionBox(memName);
      if (memName === primaryCode) primaryCodeMemoryMask[i] = 1;
      if (hookReads.has(layout.memoryVersionSlots[i]!)) entryBlockedMemoryMask[i] = 1;
      if (
        bindings !== undefined &&
        bindings.length === 1 &&
        bindings[0]!.jit === jit &&
        memName !== primaryCode &&
        jit.metadata === undefined
      ) {
        memorySingleCodeSize[i] = bindings[0]!.size;
      }
    }
    this._memoryCodeBindings = codeBindings;
    this._memoryCodeVersionBoxes = codeVersionBoxes;
    this._primaryCodeMemoryMask = primaryCodeMemoryMask;
    this._entryBlockedMemoryMask = entryBlockedMemoryMask;
    this._memorySingleCodeSize = memorySingleCodeSize;
    this._deadSlots = board.deadElectricalSlots;
    this._parkedPinMask = board.parkedPinMask;
    this._switchedBySlot = board.switchedNetBySlot;
    this._versionEpochBox = board.versionEpochBox;
    this._fusionPlan = board.fusionPlan;
    this._wasmBridge = wasmBridge;
    // Both masks are shared with every frame of this JIT and refreshed in place on guard churn.
    this.blockedStates = barrier.stateMask;
    this.blockedMemories = barrier.memoryMask;
    this.host = directHost(board, jit, instance, layout, this);
    this.publishCheckpoint = () => {
      this.batchFastLimit = -1;
      if (checkpointStats !== undefined) checkpointStats.publications++;
      flushDirect(board, instance, layout, this);
      // Writeback has completed before the boundary observes the published state.
      checkpointBoundary(board, checkpointStats, 'checkpointPublish');
      if (
        jit.directStale ||
        jit.direct?.session !== session ||
        !board.canContinueDirect(jit, this.due)
      ) {
        this.boundarySettled = true;
        if (checkpointStats !== undefined) checkpointStats.exits++;
        return false;
      }
      // The boundary may have run reactions with their own current instance.
      board.flushDeferredElectricalForSlots(
        jit.readElectricalSlots,
        jit.readsUnknownSample === true,
      );
      board.current = instance;
      if (checkpointStats !== undefined) checkpointStats.continues++;
      return true;
    };
    if (jit.options.beforeInstruction === undefined) {
      this.finishCheckpoint = (deadline, emptySuffix) => {
        this.batchFastLimit = -1;
        if (checkpointStats !== undefined) {
          checkpointStats.finishes++;
          if (emptySuffix) checkpointStats.emptySuffixes++;
        }
        // The prefix was flushed and admitted through due. An empty suffix only
        // advances time, so that scheduler admission still holds after its boundary.
        if (emptySuffix) board.time = this.time;
        else flushDirect(board, instance, layout, this);
        checkpointBoundary(board, checkpointStats, 'checkpointFinish');
        if (
          jit.directStale ||
          jit.direct?.session !== session ||
          this.time >= deadline ||
          board.events.time < deadline ||
          (!emptySuffix && !board.canContinueDirect(jit, this.time))
        ) {
          this.boundarySettled = true;
          if (checkpointStats !== undefined) checkpointStats.exits++;
          return false;
        }
        const nextPc = this.states[pcIndex] as number;
        if (
          !session.has(nextPc) ||
          (jit.hasInstructionBatch && jit.cache.get(nextPc)?.batch !== undefined) ||
          jit.directSkip === nextPc
        ) {
          this.boundarySettled = true;
          if (checkpointStats !== undefined) checkpointStats.exits++;
          return false;
        }
        // Route membership excludes polling/secondary-code PCs. Barriers may still have
        // changed during reactions; the next generated block checks the refreshed masks.
        if (jit.directObserverRevision !== instance.observerRevision) {
          // A new entry-barrier dependency can only take effect without running another
          // instruction: the current generated shard function must return first.
          if (refreshDirectGuards(jit, undefined, true)) {
            this.boundarySettled = true;
            if (checkpointStats !== undefined) checkpointStats.exits++;
            return false;
          }
        }
        // Direct tracks the implicit next-PC write as dirty; unlike explicit state writes it
        // does not checkpoint on a subscriber. A newly watched PC needs the scheduler's
        // instruction boundaries. A cooling trace also needs an idle turn before detaching.
        if (jit.directPcObserved || jit.directBatches?.needsIdle) {
          this.boundarySettled = true;
          if (checkpointStats !== undefined) checkpointStats.exits++;
          return false;
        }
        this.stopAfterInstruction = false;
        board.flushDeferredElectricalForSlots(
          jit.readElectricalSlots,
          jit.readsUnknownSample === true,
        );
        board.current = instance;
        if (checkpointStats !== undefined) checkpointStats.continues++;
        return true;
      };
    }
  }

  invalidateWasmHost(): void {
    this._wasmBridge?.flushOut(undefined, true);
    this.wasmStatesValid = false;
    this.wasmMirrorsValid = false;
  }

  writeCode(memory: number, kind: StoreKind, offset: unknown, value: unknown): void {
    this._board.time = this.time;
    this._wasmBridge?.flushOut(undefined, true);
    this.wasmMirrorsValid = false;
    const bytes = this.memories[memory]!;
    const isFloat = kind === 'storeF32le' || kind === 'storeF64le';
    const size =
      kind === 'store8'
        ? 1
        : kind === 'store16le' || kind === 'store16be'
          ? 2
          : kind === 'storeF64le'
            ? 8
            : 4;
    const at =
      typeof offset === 'number' && offset >>> 0 === offset && offset <= bytes.length - size
        ? offset
        : range(bytes, offset, size);
    if (isFloat) {
      if (typeof value !== 'number') throw new TypeError('stored value must be a number');
      const view = this.memoryViews[memory]!;
      if (kind === 'storeF32le') {
        if (value === value) view.setFloat32(at, value, true);
        else view.setUint32(at, 0x7fc00000, true);
      } else if (value === value) {
        view.setFloat64(at, value, true);
      } else {
        view.setUint32(at, 0, true);
        view.setUint32(at + 4, 0x7ff80000, true);
      }
    } else {
      const n =
        typeof value === 'number' && Number.isSafeInteger(value)
          ? value
          : integer(value, 'stored value');
      if (size === 1) bytes[at] = n;
      else if (size === 2) this.memoryViews[memory]!.setUint16(at, n, kind === 'store16le');
      else this.memoryViews[memory]!.setUint32(at, n, kind === 'store32le');
    }
    const slot = this._memorySlots[memory]!;
    const singleSize = this._memorySingleCodeSize[memory]!;
    if (
      singleSize >= 0 &&
      !this._jit.hasSecondaryCodeCache &&
      this._entryBlockedMemoryMask[memory] === 0 &&
      slot.subscribers.size === 0 &&
      (slot.waiters === undefined || slot.waiters.size === 0) &&
      !slot.oscillatorState
    ) {
      slot.version++;
      this._versionEpochBox[0]!++;
      if (at < singleSize) this._memoryCodeVersionBoxes[memory]!.value++;
      if (this._jit.directStale || !this._board.boundaryIsClean()) {
        this.publishPending = true;
        this.batchFastLimit = -1;
      }
      return;
    }
    this.batchFastLimit = -1;
    const codeInvalidated = this._instance.memoryChangedDirect(
      this._memoryNames[memory]!,
      slot,
      at,
      size,
      this._memoryCodeBindings[memory],
      this._memoryCodeVersionBoxes[memory],
    );
    if (
      codeInvalidated ||
      this._primaryCodeMemoryMask[memory] !== 0 ||
      this._entryBlockedMemoryMask[memory] !== 0 ||
      slot.subscribers.size !== 0 ||
      (this.blockedMemories[memory >>> 5]! & (1 << (memory & 31))) !== 0 ||
      this._jit.directStale ||
      slot.oscillatorState ||
      (slot.waiters !== undefined && slot.waiters.size !== 0) ||
      !this._board.boundaryIsClean()
    ) {
      this.publishPending = true;
    }
  }

  writePinIntent(
    pinIndex: number,
    value: unknown,
    deferSample?: boolean,
    singleWrite?: boolean,
  ): void {
    const board = this._board;
    const slot = this._pinElectricalSlots[pinIndex]!;
    if (!this.customWriteIntent) {
      const pin = this._pinObjects[pinIndex]!;
      if (this._deadSlots[slot] !== 0) {
        if (
          (this._parkedPinMask[slot] !== 0 ||
            (board.hasParkedOscillators &&
              (pin.intent.length !== 0 || (value as readonly ResistorBranch[]).length !== 0))) &&
          board.touchPinIntent(slot, value as readonly ResistorBranch[], this.time)
        ) {
          this.stopAfterInstruction = true;
          this.publishPending = true;
          this.batchFastLimit = -1;
        }
        if (deferSample === true) {
          board.stageDeferredDeadWrite(pin, slot, value as readonly ResistorBranch[]);
          this.publishPending = true;
          this.batchFastLimit = -1;
        } else if (pin.intent !== value) {
          pin.intent = value as never;
        }
        return;
      }
      if (pin.intent === value) return;
      const switched = this._switchedBySlot[slot];
      const isCachedSwitched =
        switched !== undefined &&
        switched.active &&
        this._parkedPinMask[slot] === 0 &&
        (value === switched.cachedIntent0 || value === switched.cachedIntent1) &&
        (pin.intent === switched.cachedIntent0 ||
          pin.intent === switched.cachedIntent1 ||
          pin.intent.length === 0);
      if (
        !isCachedSwitched &&
        (this._parkedPinMask[slot] !== 0 || board.hasParkedOscillators) &&
        board.touchPinIntent(slot, value as readonly ResistorBranch[], this.time)
      ) {
        this.stopAfterInstruction = true;
        this.publishPending = true;
        this.batchFastLimit = -1;
      }
      this._wasmBridge?.flushOut(undefined, true);
      pin.intent = value as never;
      if (switched !== undefined && deferSample !== true) {
        if (switched.directSync === undefined) {
          if (
            switched.active &&
            !switched.pending &&
            switched.pin1 !== undefined &&
            switched.sampleSlot0 !== undefined
          ) {
            const slot0 = switched.sampleSlot0;
            const slot1 = switched.sampleSlot1!;
            if (
              slot0.subscribers.size === 0 &&
              slot1.subscribers.size === 0 &&
              (slot0.waiters === undefined || slot0.waiters.size === 0) &&
              (slot1.waiters === undefined || slot1.waiters.size === 0)
            ) {
              const p0 = switched.pin0!;
              const p1 = switched.pin1;
              const other = p0 === pin ? p1 : p0;
              if (other.intent.length === 0) {
                const samples =
                  value === switched.cachedIntent0
                    ? switched.cachedSamples0
                    : value === switched.cachedIntent1
                      ? switched.cachedSamples1
                      : undefined;
                if (samples !== undefined) {
                  let changed = false;
                  const s0 = samples[0]!;
                  const prev0 = p0.sample;
                  if (
                    prev0 !== s0 &&
                    !(
                      prev0.level === s0.level &&
                      prev0.voltage === s0.voltage &&
                      prev0.status === s0.status
                    )
                  ) {
                    p0.sample = s0;
                    slot0.version++;
                    changed = true;
                  }
                  const s1 = samples[1]!;
                  const prev1 = p1.sample;
                  if (
                    prev1 !== s1 &&
                    !(
                      prev1.level === s1.level &&
                      prev1.voltage === s1.voltage &&
                      prev1.status === s1.status
                    )
                  ) {
                    p1.sample = s1;
                    slot1.version++;
                    changed = true;
                  }
                  if (changed) this._versionEpochBox[0]!++;
                  this._fusionPlan.switchedSolves++;
                  return;
                }
              }
            }
          }
          this.batchFastLimit = -1;
          try {
            if (board.settleSwitchedNetInPlace(switched)) {
              return;
            }
          } catch (cause) {
            board.time = this.time;
            throw cause;
          }
        } else {
          this.batchFastLimit = -1;
          const tryFastSkip = singleWrite === true && switched.fastReaction !== undefined;
          const cachedSamples = tryFastSkip
            ? value === switched.cachedIntent0
              ? switched.cachedSamples0
              : value === switched.cachedIntent1
                ? switched.cachedSamples1
                : undefined
            : undefined;
          if (cachedSamples !== undefined) {
            const res = board.trySkipSingleWriteFusedEdge(
              switched,
              pin,
              value as readonly ResistorBranch[],
              cachedSamples,
            );
            if (res === 1) return;
            if (res === 2) {
              this.fusedPending = true;
              return;
            }
          }
          try {
            if (tryFastSkip && cachedSamples === undefined) {
              const res = board.trySkipSingleWriteFusedEdge(
                switched,
                pin,
                value as readonly ResistorBranch[],
                undefined,
              );
              if (res === 1) return;
              if (res === 2) {
                this.fusedPending = true;
                return;
              }
            }
            if (board.stageFusedSwitched(switched)) {
              this.fusedPending = true;
              return;
            }
          } catch (cause) {
            board.time = this.time;
            throw cause;
          }
        }
      }
      // This also demotes switched nets that depend on a written constant pin's initial intent.
      this.batchFastLimit = -1;
      this._instance.board.markElectricalDirty(slot);
      this.publishPending = true;
      return;
    }
    this.batchFastLimit = -1;
    if (
      (this._parkedPinMask[slot] !== 0 || board.hasParkedOscillators) &&
      board.touchPinIntent(slot, value as readonly ResistorBranch[], this.time)
    ) {
      this.stopAfterInstruction = true;
      this.publishPending = true;
    }
    board.time = this.time;
    this._wasmBridge?.flushOut(undefined, true);
    const wrote = this._instance.writeIntent(this._pinNames[pinIndex]!, value, true);
    if (
      wrote ||
      (deferSample === true && this._deadSlots[this._pinElectricalSlots[pinIndex]!] !== 0)
    )
      this.publishPending = true;
  }

  readPinLevel(pinIdx: number): number {
    if (this._wasmBridge !== undefined) {
      const level = this._wasmBridge.readPinLevel?.(pinIdx) ?? -1;
      if (level >= 0) return level;
    }
    const slot = this._pinElectricalSlots[pinIdx]!;
    if (this._deadSlots[slot] !== 0) {
      this.batchFastLimit = -1;
      this._board.promoteDeadPin(slot);
    }
    if (this._parkedPinMask[slot] !== 0 || this._board.deferredSampleMask[slot] !== 0) {
      this.batchFastLimit = -1;
      this._board.ensurePinFresh(slot);
    }
    return pinLevelToCode(this._pinObjects[pinIdx]!.sample.level);
  }

  // Direct routes use the primary code generation, whose aliases are refreshed together.
  // Code writes mark the active session stale before this checkpoint can resume it.
  settleFused(time: number): boolean {
    if (!this.fusedPending) return true;
    this.batchFastLimit = -1;
    this.fusedPending = false;
    this._wasmBridge?.flushOut(undefined, true);
    this.wasmMirrorsValid = false;
    if (this.publishPending || this._jit.options.beforeInstruction !== undefined) return false;
    return this._board.settleFusedSwitched(time, this._instance);
  }
}

function createDirectFrame(
  board: JitRuntimeHost,
  jit: Jit,
  layout: DirectJitLayout,
  session: DirectJitSession,
  barrier: DirectBarriers,
  wasmBridge: ReturnType<typeof createBoardWasmBridge> | undefined,
): RuntimeDirectFrame {
  // Both diagnostic readers use the same opt-in checkpoint counts.
  const checkpointStats =
    board.checkpointDiagnostics || board.directBatchDiagnostics
      ? directCheckpointStats(jit)
      : undefined;
  return new DirectFrame(board, jit, layout, session, barrier, checkpointStats, wasmBridge);
}

type DirectOutcome = 'ran' | 'fallback' | 'assembly' | 'assembly-progressed' | 'declined';

/**
 * Run the fixed dispatcher. `untranslated`/`pending` return to `runJit` as an assembly
 * request; `fallback` means the compiler rejected a PC and the interpreter must take it.
 */
export function runDirect(
  board: JitRuntimeHost,
  jit: Jit,
  hookReads?: Dependencies,
  batchFallbackPc?: number,
): DirectOutcome {
  const instance = jit.instance;
  let pending = Boolean(jit.direct?.frame.resume);
  if (!pending) {
    if (jit.directStale) {
      releaseDirectSession(jit);
      jit.directStale = false;
    }
    const pc = finite(instance.states.get(jit.options.pc), 'pc');
    if (jit.debug.active && (jit.debug.stepMode === 'instruction' || jit.debug.breakpoints.has(pc)))
      return 'declined';
    const region = codeRegionFor(jit, pc);
    const current = jit.cache.get(pc);
    if (
      board.execution !== 'throughput' ||
      board.jits.length !== 1 ||
      board.cpuCores.length !== 0 ||
      (region !== undefined && region.memory !== jit.options.code) ||
      effectivePolling(jit).has(pc) ||
      current?.polling ||
      // A marked batch head must be dispatched by `runJit` so the batch admission runs
      // before the implicit next-PC write, even when a compiled route would still exist.
      (current?.batch !== undefined && pc !== batchFallbackPc)
    )
      return 'declined';
    refreshDirectGuards(jit, hookReads);
    if (jit.directPcObserved) return 'declined';
    if (jit.directSkip === pc) return 'declined';
    if (jit.options.directTier !== undefined && !directTierAdmitted(jit, jit.cache.get(pc))) {
      // The PC has not reached its promotion threshold yet. Only a translated, admitted
      // entry is an actual two-tier fallback; an untranslated PC still needs its first
      // generic turn and a polling/declined entry never reaches this gate.
      if (jit.cache.has(pc)) directStats(jit).directTierFallbacks++;
      return 'declined';
    }
    if (jit.direct === undefined && ensureDirectSession(board, jit) === undefined)
      return 'declined';
  } else if (jit.directObserverRevision !== instance.observerRevision) {
    // The old suffix must finish once. Refresh the flag so its final checkpoint yields if
    // an observer began watching PC while this instruction was suspended.
    refreshDirectGuards(jit);
  }
  const direct = jit.direct!;
  const frame = direct.frame as RuntimeDirectFrame;
  frame.customWriteIntent = Object.hasOwn(instance, 'writeIntent');
  frame.batchFallbackPc = batchFallbackPc;
  if (direct.pollLoops && board.time >= direct.pollLoops.nextSample)
    direct.pollLoops.sample(direct.session, frame);
  if (direct.writeLoops && board.time >= direct.writeLoops.nextReview)
    direct.writeLoops.review(direct.session, frame);
  if (
    direct.hotLoops &&
    board.time >= direct.hotLoops.nextSample &&
    direct.hotLoops.sample(direct.session, frame, direct.lastRunElapsedPs, direct.pollLoops)
  ) {
    direct.lastRunElapsedPs = 0;
  }
  const layout = jit.directLayout!;
  const batchDeadline =
    jit.directBatches === undefined
      ? Infinity
      : prepareDirectBatches(board, jit, direct, layout, mergedDirectFunctions);
  for (;;) {
    if (jit.options.beforeInstruction !== undefined) board.flushDeferredElectrical();
    else
      board.flushDeferredElectricalForSlots(
        jit.readElectricalSlots,
        jit.readsUnknownSample === true,
      );
    if (pending) frame.stopAfterInstruction = true;
    frame.time = board.time;
    // The frame starts clean and flushDirect clears both banks, including the fault path.
    const start = board.time;
    let reason: ReturnType<DirectJitSession['run']>;
    let wrote: boolean;
    let trapError: DebugTrapInterrupt | undefined;
    let skipped = false;
    const stats = directStats(jit);
    const metrics = frame.directMetrics;
    const beforeSpanRuns = metrics?.spanRuns ?? 0;
    const beforeLoopRounds = metrics?.loopRounds ?? 0;
    stats.directCalls++;
    frame.running = true;
    try {
      // Resource barriers exclude intermediate observers; real events retain exact deadlines.
      const sampleDeadline = direct.hotLoops?.sampleDeadline(board.time) ?? Infinity;
      const runDeadline = Math.min(board.executionEnd, board.events.time, sampleDeadline);
      const effectiveDeadline =
        batchDeadline === Infinity ? runDeadline : Math.min(runDeadline, batchDeadline);
      if (jit.directBatches !== undefined && jit.directBatches.leases.size !== 0) {
        const fastEnd =
          !jit.debug.active &&
          jit.execution === undefined &&
          jit.pollingReservation === undefined &&
          !jit.directStale &&
          jit.direct === direct
            ? board.directBatchLimit(jit, board.time, effectiveDeadline)
            : undefined;
        frame.batchFastLimit = fastEnd ?? -1;
        frame.batchFastMinTime = board.time;
      } else {
        frame.batchFastLimit = -1;
      }
      try {
        reason = direct.session.run(frame, effectiveDeadline);
      } catch (cause) {
        if (cause instanceof DebugTrapInterrupt) {
          trapError = cause;
          reason = 'invalidated';
        } else if (cause instanceof DebugSkipInstruction) {
          skipped = true;
          reason = 'invalidated';
        } else {
          throw cause;
        }
      }
    } finally {
      frame.running = false;
      frame.batchFallbackPc = undefined;
      frame.batchFastLimit = -1;
      const prof = board.profiler;
      const prevFlushBucket = prof !== undefined ? prof.enter(ProfilerBucket.JsBridge) : -1;
      try {
        wrote = flushDirect(board, instance, layout, frame);
      } finally {
        if (prof !== undefined) prof.leave(prevFlushBucket);
        if (metrics !== undefined) {
          // The compiler accumulates these counters; take a delta instead of resetting them.
          stats.directSpanRuns += metrics.spanRuns - beforeSpanRuns;
          stats.directLoopRounds += metrics.loopRounds - beforeLoopRounds;
        }
        if (direct.session.shardCount !== stats.directShards) {
          syncDirectSessionStats(jit, direct.session);
        }
      }
    }
    if (trapError !== undefined) {
      frame.resume = 0;
      frame.stopAfterInstruction = false;
      instance.host.write(jit.options.pc, trapError.trap.pc);
      if (frame.boundarySettled) frame.boundarySettled = false;
      else board.boundary('runDirect');
      board.recordTrap(trapError.trap);
      return 'ran';
    }
    if (skipped) {
      frame.resume = 0;
      frame.stopAfterInstruction = false;
      if (board.time > start) direct.lastRunElapsedPs += board.time - start;
      if (frame.boundarySettled) frame.boundarySettled = false;
      else board.boundary('runDirect');
      board.queueJit(jit);
      return 'ran';
    }
    const progressed = wrote || board.time !== start;
    if (board.time > start) direct.lastRunElapsedPs += board.time - start;
    // An assembly request that executed nothing is not a settled boundary; the scheduler
    // translates and retries in the same turn. A fallback with no progress is likewise left
    // for the interpreter without a boundary.
    if (frame.boundarySettled) frame.boundarySettled = false;
    else if (
      reason === 'fallback' || reason === 'untranslated' || reason === 'pending' ? progressed : true
    )
      board.boundary('runDirect');
    if (reason === 'untranslated' || reason === 'pending') {
      stats.directDispatchMisses++;
      if (jit.directStale && frame.resume === 0) {
        releaseDirectSession(jit);
        jit.directStale = false;
      }
      return progressed ? 'assembly-progressed' : 'assembly';
    }
    if (reason === 'fallback') {
      const nextPc = finite(instance.states.get(jit.options.pc), 'pc');
      // Polling PCs are deliberately absent from direct sessions. Reaching one is a normal
      // shard boundary, not a failed direct dispatch, so it must neither compound fallback
      // statistics nor poison the next interpreter attempt for this PC.
      const polling = effectivePolling(jit).has(nextPc) || jit.cache.get(nextPc)?.polling;
      if (!polling) {
        stats.directFallbacks++;
        jit.directSkip = nextPc;
      }
      if (!progressed && board.time < board.executionEnd) return 'fallback';
    } else if (reason === 'stopped') {
      stats.directStopped++;
      jit.stopped = true;
      if (jit.directStale && frame.resume === 0) {
        releaseDirectSession(jit);
        jit.directStale = false;
      }
      return 'ran';
    } else if (reason === 'invalidated') {
      frame.stopAfterInstruction = false;
      // The old suffix completed after its inputs changed; drop the session before a new
      // turn rebuilds it from the current translation cache.
      if (jit.directStale && frame.resume === 0) {
        releaseDirectSession(jit);
        jit.directStale = false;
      }
    } else stats.directDeadlines++;
    if (jit.direct === undefined) {
      board.queueJit(jit);
      return 'ran';
    }
    // Publish and settle the whole boundary first. Without intervening scheduler work,
    // an already-started suffix can resume at its wake time without a queue round trip.
    // The pending suffix belongs to the admitted instruction. Code invalidation
    // marks the session stale before a successor can use the new generation.
    if (frame.resume) {
      const wake = Math.max(frame.due, board.time);
      if (!jit.directStale && wake < batchDeadline && board.canContinueDirect(jit, wake)) {
        board.time = wake;
        board.current = instance;
        pending = true;
        continue;
      }
      if (wake > board.time) {
        board.scheduleJitWake(jit, wake);
        return 'ran';
      }
    }
    board.queueJit(jit);
    return 'ran';
  }
}

/** A PC is ready for direct execution when its translation is not polling or secondary. */
export function directPcAdmitted(jit: Jit, pc: number): boolean {
  if (jit.debug.active && (jit.debug.stepMode === 'instruction' || jit.debug.breakpoints.has(pc)))
    return false;
  const region = codeRegionFor(jit, pc);
  if (region !== undefined && region.memory !== jit.options.code) return false;
  if (effectivePolling(jit).has(pc)) return false;
  const instruction = jit.cache.get(pc);
  return instruction?.polling !== true && instruction?.batch === undefined;
}
