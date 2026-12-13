import {
  BB_EXIT_DEADLINE,
  BB_EXIT_MISS,
  compileWasmBasicBlock,
  CORE_EXECUTED_CYCLES_OFFSET,
  createWasmBlockSession,
  optimizeWasmBasicBlock,
  type WasmBlockMemoryBacking,
  type WasmBlockSession,
  type WasmBlockStateKind,
  type WasmBlockStateSlot,
} from '@mica-js/compiler';
import type { Instance } from '../instance';
import type { Jit, ResourceSlot } from '../state';
import type { JitWasmBlockCoreSpec, JitWasmBlockProvider } from '../../types';
import type { JitRuntimeHost } from './stats';

interface SyncedStateEntry {
  readonly name: string;
  readonly slot: ResourceSlot;
  readonly backingSlot: WasmBlockStateSlot;
  lastSyncedValue: unknown;
}

interface CoreRuntime {
  readonly spec: JitWasmBlockCoreSpec;
  readonly prefix: string;
  readonly session: WasmBlockSession;
  readonly pcSlot: ResourceSlot;
  readonly pcBackingSlot: WasmBlockStateSlot;
  readonly taggedPcSlot: ResourceSlot;
  readonly readyAtPsSlot: ResourceSlot;
  readonly syncEntries: readonly SyncedStateEntry[];
  readonly zeroStateNames: readonly string[];
  readonly writableCodeMemories: readonly string[];
  readonly declinedPcs: Set<number>;
  readonly bounceCounts: Map<number, number>;
  readonly compiledCodeVersion: Map<string, number>;
  readonly readMemory: (name: string) => Uint8Array | undefined;
  compiledCyclePs: number;
}

interface WasmBlockJitRuntime {
  readonly provider: JitWasmBlockProvider;
  readonly coresByIndex: Map<number, CoreRuntime>;
  readonly lastCoreSlot: ResourceSlot;
  readonly jitPcSlot: ResourceSlot;
}

const wasmBlockRuntimes = new WeakMap<Jit, WasmBlockJitRuntime>();

function writeBackingSlot(
  backing: WasmBlockMemoryBacking,
  slot: WasmBlockStateSlot,
  value: unknown,
): void {
  switch (slot.kind) {
    case 'bool':
      backing.i32[slot.offset >> 2] = value ? 1 : 0;
      return;
    case 'i32':
      backing.i32[slot.offset >> 2] = Number(value) | 0;
      return;
    case 'u32':
      backing.u32[slot.offset >> 2] = Number(value) >>> 0;
      return;
    case 'f64':
      backing.f64[slot.offset >> 3] = Number(value);
      return;
  }
}

function readBackingSlot(
  backing: WasmBlockMemoryBacking,
  slot: WasmBlockStateSlot,
): number | boolean {
  switch (slot.kind) {
    case 'bool':
      return backing.i32[slot.offset >> 2] !== 0;
    case 'i32':
      return backing.i32[slot.offset >> 2]!;
    case 'u32':
      return backing.u32[slot.offset >> 2]!;
    case 'f64':
      return backing.f64[slot.offset >> 3]!;
  }
}

function resolveStateSlot(instance: Instance, name: string): ResourceSlot {
  const slot = instance.stateResources.get(name);
  if (slot === undefined) {
    throw new Error(`Unknown state '${name}' in wasmBlocks configuration for '${instance.id}'`);
  }
  return slot;
}

function resolveBackingSlot(
  backing: WasmBlockMemoryBacking,
  prefixedName: string,
): WasmBlockStateSlot {
  const slot = backing.layout.stateByName.get(prefixedName);
  if (slot === undefined) {
    throw new Error(`Missing wasm-bb backing slot for state '${prefixedName}'`);
  }
  return slot;
}

function initWasmBlockRuntime(
  board: JitRuntimeHost,
  jit: Jit,
  provider: JitWasmBlockProvider,
  backing: WasmBlockMemoryBacking,
): WasmBlockJitRuntime {
  const instance = jit.instance;
  const prefix = `${instance.id}\0`;

  // Reclassify requested architectural scalar states from f64 -> u32 in place
  const kinds = new Map<string, WasmBlockStateKind>();
  for (const core of provider.cores) {
    for (const stateName of core.u32States) {
      if (instance.stateResources.has(stateName)) {
        kinds.set(`${prefix}${stateName}`, 'u32');
      }
    }
  }
  if (kinds.size > 0) {
    backing.reclassifyStates(kinds);
  }

  const readMemory = (name: string) => instance.memories.get(name);
  const coresByIndex = new Map<number, CoreRuntime>();

  for (const spec of provider.cores) {
    const session = createWasmBlockSession(backing, {
      selfLoop: board.wasmBlockSelfLoop,
      coreIndex: spec.coreIndex,
    });
    const syncEntries: SyncedStateEntry[] = [];
    for (const name of spec.syncStates) {
      if (name === spec.pcState) continue;
      if (!instance.stateResources.has(name)) continue;
      syncEntries.push({
        name,
        slot: resolveStateSlot(instance, name),
        backingSlot: resolveBackingSlot(backing, `${prefix}${name}`),
        lastSyncedValue: undefined,
      });
    }
    coresByIndex.set(spec.coreIndex, {
      spec,
      prefix,
      session,
      pcSlot: resolveStateSlot(instance, spec.pcState),
      pcBackingSlot: resolveBackingSlot(backing, `${prefix}${spec.pcState}`),
      taggedPcSlot: resolveStateSlot(instance, spec.taggedPcState),
      readyAtPsSlot: resolveStateSlot(instance, spec.readyAtPsState),
      syncEntries,
      zeroStateNames: spec.zeroStates ?? [],
      writableCodeMemories: spec.writableCodeMemories ?? [],
      declinedPcs: new Set(),
      bounceCounts: new Map(),
      compiledCodeVersion: new Map(),
      readMemory,
      compiledCyclePs: Number.NaN,
    });
  }

  const runtime: WasmBlockJitRuntime = {
    provider,
    coresByIndex,
    lastCoreSlot: resolveStateSlot(instance, provider.lastCoreState),
    jitPcSlot: resolveStateSlot(instance, jit.options.pc),
  };
  wasmBlockRuntimes.set(jit, runtime);
  return runtime;
}

/**
 * Attempts to execute a solo runnable CPU core directly in `wasm-bb` up to the earliest
 * scheduler deadline or trap boundary.
 * Returns `'fallback'` untouched when any admission guard fails or nothing ran,
 * `'deadline-straddle'` when the next Wasm block cannot fit in the remaining picoseconds before deadlinePs,
 * or `'ran'` after advancing state and time.
 */
export function runWasmBlockSolo(
  board: JitRuntimeHost,
  jit: Jit,
  pc: number,
): 'ran' | 'deadline-straddle' | 'fallback' {
  if (!board.wasmBlockJit) return 'fallback';
  const backing = board.wasmBlockBacking;
  const provider = jit.options.wasmBlocks;
  if (backing === undefined || provider === undefined) return 'fallback';
  if (
    jit.debug.active ||
    jit.options.beforeInstruction !== undefined ||
    jit.execution !== undefined ||
    jit.pollingReservation !== undefined
  ) {
    return 'fallback';
  }
  if (
    board.jits.length !== 1 ||
    !board.canContinueDirect(jit, board.time) ||
    !board.boundaryIsClean()
  ) {
    return 'fallback';
  }

  const active = provider.decodeActivePc(pc);
  if (active === undefined) return 'fallback';

  let runtime = wasmBlockRuntimes.get(jit);
  if (runtime === undefined) {
    runtime = initWasmBlockRuntime(board, jit, provider, backing);
  }
  const coreRt = runtime.coresByIndex.get(active.coreIndex);
  if (coreRt === undefined) return 'fallback';
  if (coreRt.declinedPcs.has(active.guestPc)) return 'fallback';

  const instance = jit.instance;
  const states = instance.states;
  const spec = coreRt.spec;

  // Fail-closed solo scheduler guards
  if (states.get(provider.runnableMaskState) !== 1 << spec.runnableBit) return 'fallback';
  if (states.get(provider.wakeMaskState) !== 0) return 'fallback';
  if (states.get(provider.rescheduleState) !== false) return 'fallback';
  if (states.get(provider.resetRequestState) !== 0) return 'fallback';
  if (states.get(provider.resetHeldState) !== false) return 'fallback';
  if (states.get(provider.padsChangedState) !== false) return 'fallback';
  if (states.get(spec.irqDirtyState) !== false) return 'fallback';
  if (states.get(spec.readyRemainderState) !== 0) return 'fallback';
  for (const zeroName of coreRt.zeroStateNames) {
    if (states.get(zeroName) !== 0) return 'fallback';
  }

  const cyclePs = states.get(spec.cyclePsState);
  if (typeof cyclePs !== 'number' || !Number.isSafeInteger(cyclePs) || cyclePs <= 0) {
    return 'fallback';
  }

  const readyAtPs = states.get(spec.readyAtPsState);
  if (typeof readyAtPs !== 'number' || readyAtPs > board.time) return 'fallback';

  const eventAtPs = states.get(provider.eventAtPsState);
  if (typeof eventAtPs !== 'number' || eventAtPs <= board.time) return 'fallback';

  const deadlinePs = Math.min(board.executionEnd, board.events.time, eventAtPs);
  if (!Number.isSafeInteger(deadlinePs) || deadlinePs < board.time + cyclePs) {
    return 'fallback';
  }

  // Invalidate block cache on dynamic clock change or code memory modification
  const codeVersion = instance.codeVersion(active.codeMemory);
  if (
    coreRt.compiledCyclePs !== cyclePs ||
    coreRt.compiledCodeVersion.get(active.codeMemory) !== codeVersion
  ) {
    coreRt.session.invalidateAll();
    coreRt.declinedPcs.clear();
    coreRt.bounceCounts.clear();
    coreRt.compiledCyclePs = cyclePs;
    coreRt.compiledCodeVersion.set(active.codeMemory, codeVersion);
  }

  // Sync only active core's architectural scalar states into Wasm backing
  for (let i = 0; i < coreRt.syncEntries.length; i++) {
    const entry = coreRt.syncEntries[i]!;
    const val = states.get(entry.name);
    entry.lastSyncedValue = val;
    writeBackingSlot(backing, entry.backingSlot, val);
  }
  const entryGuestPc = states.get(spec.pcState);
  writeBackingSlot(backing, coreRt.pcBackingSlot, entryGuestPc);

  coreRt.session.setCoreState(spec.coreIndex, active.guestPc, BigInt(board.time));
  backing.view.setBigInt64(
    backing.coreContextOffset(spec.coreIndex) + CORE_EXECUTED_CYCLES_OFFSET,
    0n,
    true,
  );

  const budgetCycles = Math.min(
    0x3fff_ffff,
    Math.max(1, Math.floor((deadlinePs - board.time) / cyclePs)),
  );

  const res = coreRt.session.runCore(spec.coreIndex, {
    budgetCycles,
    deadlinePs: BigInt(deadlinePs),
    resolveBlock: (missPc) => {
      if (coreRt.declinedPcs.has(missPc)) return undefined;
      const input = provider.translateBlock({
        coreIndex: spec.coreIndex,
        guestPc: missPc,
        cyclePs,
        readMemory: coreRt.readMemory,
      });
      if (input === undefined) {
        coreRt.declinedPcs.add(missPc);
        return undefined;
      }
      const opt = optimizeWasmBasicBlock({
        ...input,
        statePrefix: coreRt.prefix,
        memoryPrefix: coreRt.prefix,
      });
      if (!opt.ok) {
        coreRt.declinedPcs.add(missPc);
        return undefined;
      }
      const compiled = compileWasmBasicBlock(opt.block, backing.layout, {
        selfLoop: board.wasmBlockSelfLoop,
      });
      if (!compiled.ok) {
        coreRt.declinedPcs.add(missPc);
        return undefined;
      }
      return compiled.block;
    },
  });

  if (res.executedCycles === 0n) {
    return res.exitReason === BB_EXIT_DEADLINE ? 'deadline-straddle' : 'fallback';
  }

  // Avoid tight-loop Wasm<->Direct ping-pong when a small loop hits an un-admitted instruction
  if (
    res.exitReason === BB_EXIT_MISS &&
    coreRt.declinedPcs.has(res.exitPc) &&
    res.executedCycles <= 8n
  ) {
    const count = (coreRt.bounceCounts.get(active.guestPc) ?? 0) + 1;
    if (count >= 8) {
      coreRt.declinedPcs.add(active.guestPc);
      coreRt.bounceCounts.delete(active.guestPc);
    } else {
      coreRt.bounceCounts.set(active.guestPc, count);
    }
  } else if (res.executedCycles > 8n) {
    coreRt.bounceCounts.delete(active.guestPc);
  }

  // Commit scalar state mutations back to Simulator host
  for (let i = 0; i < coreRt.syncEntries.length; i++) {
    const entry = coreRt.syncEntries[i]!;
    const nextVal = readBackingSlot(backing, entry.backingSlot);
    if (!Object.is(nextVal, entry.lastSyncedValue)) {
      states.set(entry.name, nextVal);
      board.invalidate(entry.slot);
    }
  }

  // Explicit exitPc writeback keeps PC coherent even after step-0 trap
  writeBackingSlot(backing, coreRt.pcBackingSlot, res.exitPc);
  states.set(spec.pcState, res.exitPc);
  board.invalidate(coreRt.pcSlot);

  const endTimePs = Number(res.timePs);
  const { taggedPc, jitPc } = provider.encodeActivePc(spec.coreIndex, res.exitPc);

  states.set(spec.taggedPcState, taggedPc);
  board.invalidate(coreRt.taggedPcSlot);

  states.set(spec.readyAtPsState, endTimePs);
  board.invalidate(coreRt.readyAtPsSlot);

  states.set(provider.lastCoreState, spec.coreIndex);
  board.invalidate(runtime.lastCoreSlot);

  states.set(jit.options.pc, jitPc);
  board.invalidate(runtime.jitPcSlot);

  for (let i = 0; i < coreRt.writableCodeMemories.length; i++) {
    const memName = coreRt.writableCodeMemories[i]!;
    if (instance.memories.has(memName)) {
      instance.memoryChanged(memName);
    }
  }

  board.time = endTimePs;
  board.queueJit(jit);
  return 'ran';
}
