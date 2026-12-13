import {
  BB_EXIT_DEADLINE,
  BB_EXIT_MISS,
  compileWasmBasicBlock,
  CORE_BUDGET_CYCLES_OFFSET,
  CORE_CYCLE_PS_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_PC_OFFSET,
  CORE_TIME_PS_OFFSET,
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
  readonly ctxOffset: number;
  readonly prefix: string;
  readonly pcSlot: ResourceSlot;
  readonly pcBackingSlot: WasmBlockStateSlot;
  readonly taggedPcSlot: ResourceSlot;
  readonly readyAtPsSlot: ResourceSlot;
  readonly syncEntries: readonly SyncedStateEntry[];
  readonly zeroStateNames: readonly string[];
  readonly writableCodeMemories: readonly string[];
  readonly declinedPcs: Set<number>;
  readonly bounceCounts: Map<number, number>;
  readonly singleStepCache: Map<number, ((coreCtxOffset: number) => number) | null>;
  readonly compiledCodeVersion: Map<string, number>;
  compiledCyclePs: number;
}

interface WasmBlockJitRuntime {
  readonly provider: JitWasmBlockProvider;
  readonly backing: WasmBlockMemoryBacking;
  readonly session: WasmBlockSession;
  readonly readMemory: (name: string) => Uint8Array | undefined;
  readonly cores: readonly CoreRuntime[];
  readonly coresByIndex: Map<number, CoreRuntime>;
  readonly lastCoreSlot: ResourceSlot;
  readonly activeCoreSlot: ResourceSlot | undefined;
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

  const session = createWasmBlockSession(backing, {
    selfLoop: board.wasmBlockSelfLoop,
  });
  const readMemory = (name: string) => instance.memories.get(name);
  const cores: CoreRuntime[] = [];
  const coresByIndex = new Map<number, CoreRuntime>();

  for (const spec of provider.cores) {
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
    const coreRt: CoreRuntime = {
      spec,
      ctxOffset: backing.coreContextOffset(spec.coreIndex),
      prefix,
      pcSlot: resolveStateSlot(instance, spec.pcState),
      pcBackingSlot: resolveBackingSlot(backing, `${prefix}${spec.pcState}`),
      taggedPcSlot: resolveStateSlot(instance, spec.taggedPcState),
      readyAtPsSlot: resolveStateSlot(instance, spec.readyAtPsState),
      syncEntries,
      zeroStateNames: spec.zeroStates ?? [],
      writableCodeMemories: spec.writableCodeMemories ?? [],
      declinedPcs: new Set(),
      bounceCounts: new Map(),
      singleStepCache: new Map(),
      compiledCodeVersion: new Map(),
      compiledCyclePs: Number.NaN,
    };
    cores.push(coreRt);
    coresByIndex.set(spec.coreIndex, coreRt);
  }

  const runtime: WasmBlockJitRuntime = {
    provider,
    backing,
    session,
    readMemory,
    cores,
    coresByIndex,
    lastCoreSlot: resolveStateSlot(instance, provider.lastCoreState),
    activeCoreSlot:
      provider.activeCoreState !== undefined
        ? resolveStateSlot(instance, provider.activeCoreState)
        : undefined,
    jitPcSlot: resolveStateSlot(instance, jit.options.pc),
  };
  wasmBlockRuntimes.set(jit, runtime);
  return runtime;
}

interface AdmittedCore {
  readonly coreRt: CoreRuntime;
  readonly guestPc: number;
  readonly codeMemory: string;
  readonly cyclePs: number;
  readonly startTimePs: number;
}

function readCoreTimePs(backing: WasmBlockMemoryBacking, coreRt: CoreRuntime): bigint {
  return backing.view.getBigInt64(coreRt.ctxOffset + CORE_TIME_PS_OFFSET, true);
}

function readCoreExecutedCycles(backing: WasmBlockMemoryBacking, coreRt: CoreRuntime): bigint {
  return backing.view.getBigInt64(coreRt.ctxOffset + CORE_EXECUTED_CYCLES_OFFSET, true);
}

function readCorePc(backing: WasmBlockMemoryBacking, coreRt: CoreRuntime): number {
  return backing.view.getInt32(coreRt.ctxOffset + CORE_PC_OFFSET, true) >>> 0;
}

function resolveCompiledBlock(
  runtime: WasmBlockJitRuntime,
  board: JitRuntimeHost,
  coreIndex: number,
  missPc: number,
  maxSteps?: number,
) {
  const coreRt = runtime.coresByIndex.get(coreIndex);
  if (coreRt === undefined) return undefined;
  if (maxSteps === undefined && coreRt.declinedPcs.has(missPc)) return undefined;
  const input = runtime.provider.translateBlock({
    coreIndex,
    guestPc: missPc,
    cyclePs: coreRt.compiledCyclePs,
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    readMemory: runtime.readMemory,
  });
  if (input === undefined) {
    if (maxSteps === undefined) coreRt.declinedPcs.add(missPc);
    return undefined;
  }
  const opt = optimizeWasmBasicBlock({
    ...input,
    statePrefix: coreRt.prefix,
    memoryPrefix: coreRt.prefix,
  });
  if (!opt.ok) {
    if (maxSteps === undefined) coreRt.declinedPcs.add(missPc);
    return undefined;
  }
  const compiled = compileWasmBasicBlock(opt.block, runtime.backing.layout, {
    selfLoop: maxSteps === undefined ? board.wasmBlockSelfLoop : false,
  });
  if (!compiled.ok) {
    if (maxSteps === undefined) coreRt.declinedPcs.add(missPc);
    return undefined;
  }
  return compiled.block;
}

function tryFinishSingleStep(
  runtime: WasmBlockJitRuntime,
  board: JitRuntimeHost,
  coreRt: CoreRuntime,
  deadlinePs: bigint,
): boolean {
  const coreTimePs = readCoreTimePs(runtime.backing, coreRt);
  if (deadlinePs - coreTimePs < BigInt(coreRt.compiledCyclePs)) return false;

  const stepPc = readCorePc(runtime.backing, coreRt);
  let stepFn = coreRt.singleStepCache.get(stepPc);
  if (stepFn === undefined) {
    const compiled = resolveCompiledBlock(runtime, board, coreRt.spec.coreIndex, stepPc, 1);
    stepFn = compiled ? runtime.session.compileStandaloneStep(compiled) : null;
    coreRt.singleStepCache.set(stepPc, stepFn);
  }
  if (stepFn === null) return false;

  const preCycles = readCoreExecutedCycles(runtime.backing, coreRt);
  runtime.backing.setHeaderDeadlinePs(deadlinePs);
  runtime.backing.view.setInt32(coreRt.ctxOffset + CORE_BUDGET_CYCLES_OFFSET, 1, true);
  stepFn(coreRt.ctxOffset);
  return readCoreExecutedCycles(runtime.backing, coreRt) > preCycles;
}

function selectNextCoreInOrder(
  cores: readonly CoreRuntime[],
  admittedByIndex: ReadonlyMap<number, AdmittedCore>,
  endTimeByCore: ReadonlyMap<CoreRuntime, number>,
  minTimePs: number,
  lastCore: number,
): CoreRuntime {
  const n = cores.length;
  const startPos = cores.findIndex((c) => c.spec.coreIndex === lastCore);
  for (let offset = 1; offset <= n; offset++) {
    const candidate = cores[((startPos >= 0 ? startPos : n - 1) + offset) % n]!;
    if (!admittedByIndex.has(candidate.spec.coreIndex)) continue;
    if (endTimeByCore.get(candidate) === minTimePs) return candidate;
  }
  // Unreachable because at least one admitted core equals minTimePs
  return cores[0]!;
}

/**
 * Attempts to execute all currently runnable CPU cores directly in `wasm-bb` up to the
 * earliest scheduler event deadline or trap boundary.
 * Returns `'fallback'` untouched when any admission guard fails or nothing ran,
 * `'deadline-straddle'` when the next Wasm block cannot fit before deadlinePs,
 * or `'ran'` after advancing state and time.
 */
export function runWasmBlock(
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
  const activeCoreRt = runtime.coresByIndex.get(active.coreIndex);
  if (activeCoreRt === undefined) return 'fallback';
  if (activeCoreRt.declinedPcs.has(active.guestPc)) return 'fallback';

  const instance = jit.instance;
  const states = instance.states;

  // Fail-closed board scheduler guards
  if (states.get(provider.wakeMaskState) !== 0) return 'fallback';
  if (states.get(provider.rescheduleState) !== false) return 'fallback';
  if (states.get(provider.resetRequestState) !== 0) return 'fallback';
  if (states.get(provider.resetHeldState) !== false) return 'fallback';
  if (states.get(provider.padsChangedState) !== false) return 'fallback';

  const eventAtPs = states.get(provider.eventAtPsState);
  if (typeof eventAtPs !== 'number' || eventAtPs <= board.time) return 'fallback';

  const deadlinePs = Math.min(board.executionEnd, board.events.time, eventAtPs);
  if (!Number.isSafeInteger(deadlinePs)) return 'fallback';

  const runnableMaskVal = states.get(provider.runnableMaskState);
  if (
    typeof runnableMaskVal !== 'number' ||
    !Number.isSafeInteger(runnableMaskVal) ||
    runnableMaskVal <= 0
  ) {
    return 'fallback';
  }

  // Admit all runnable cores in runnableMask and verify no unknown bits exist
  const admitted: AdmittedCore[] = [];
  const admittedByIndex = new Map<number, AdmittedCore>();
  let accountedMask = 0;

  for (let i = 0; i < runtime.cores.length; i++) {
    const coreRt = runtime.cores[i]!;
    const spec = coreRt.spec;
    const bit = 1 << spec.runnableBit;
    if ((runnableMaskVal & bit) === 0) continue;
    accountedMask |= bit;

    if (states.get(spec.irqDirtyState) !== false) return 'fallback';
    if (states.get(spec.readyRemainderState) !== 0) return 'fallback';
    for (let z = 0; z < coreRt.zeroStateNames.length; z++) {
      if (states.get(coreRt.zeroStateNames[z]!) !== 0) return 'fallback';
    }

    const cyclePs = states.get(spec.cyclePsState);
    if (typeof cyclePs !== 'number' || !Number.isSafeInteger(cyclePs) || cyclePs <= 0) {
      return 'fallback';
    }

    const readyAtPs = states.get(spec.readyAtPsState);
    if (typeof readyAtPs !== 'number' || !Number.isSafeInteger(readyAtPs)) return 'fallback';
    if (coreRt === activeCoreRt && readyAtPs > board.time) return 'fallback';
    const startTimePs = Math.max(board.time, readyAtPs);

    let guestPc: number;
    let codeMemory: string;
    if (coreRt === activeCoreRt) {
      guestPc = active.guestPc;
      codeMemory = active.codeMemory;
    } else {
      const taggedPc = states.get(spec.taggedPcState);
      if (typeof taggedPc !== 'number') return 'fallback';
      const decoded = provider.decodeActivePc(taggedPc);
      if (
        decoded === undefined ||
        decoded.coreIndex !== spec.coreIndex ||
        decoded.guestPc !== states.get(spec.pcState)
      ) {
        return 'fallback';
      }
      guestPc = decoded.guestPc;
      codeMemory = decoded.codeMemory;
    }

    if (coreRt.declinedPcs.has(guestPc) && startTimePs <= board.time) return 'fallback';

    const entry: AdmittedCore = { coreRt, guestPc, codeMemory, cyclePs, startTimePs };
    admitted.push(entry);
    admittedByIndex.set(spec.coreIndex, entry);
  }

  if (accountedMask !== runnableMaskVal) return 'fallback';
  const activeEntry = admittedByIndex.get(active.coreIndex);
  if (activeEntry === undefined || deadlinePs < board.time + activeEntry.cyclePs) {
    return 'fallback';
  }

  // Per-core cache invalidation on clock or code memory change
  for (let i = 0; i < admitted.length; i++) {
    const { coreRt, codeMemory, cyclePs } = admitted[i]!;
    const codeVersion = instance.codeVersion(codeMemory);
    if (
      coreRt.compiledCyclePs !== cyclePs ||
      coreRt.compiledCodeVersion.get(codeMemory) !== codeVersion
    ) {
      runtime.session.invalidateCore(coreRt.spec.coreIndex);
      coreRt.declinedPcs.clear();
      coreRt.bounceCounts.clear();
      coreRt.singleStepCache.clear();
      coreRt.compiledCyclePs = cyclePs;
      coreRt.compiledCodeVersion.set(codeMemory, codeVersion);
    }
  }

  // Sync every admitted core's scalar architectural states and initialize CoreContext
  for (let i = 0; i < admitted.length; i++) {
    const { coreRt, guestPc, cyclePs, startTimePs } = admitted[i]!;
    for (let s = 0; s < coreRt.syncEntries.length; s++) {
      const sync = coreRt.syncEntries[s]!;
      const val = states.get(sync.name);
      sync.lastSyncedValue = val;
      writeBackingSlot(backing, sync.backingSlot, val);
    }
    const entryGuestPc = states.get(coreRt.spec.pcState);
    writeBackingSlot(backing, coreRt.pcBackingSlot, entryGuestPc);

    runtime.session.setCoreState(coreRt.spec.coreIndex, guestPc, BigInt(startTimePs));
    backing.view.setInt32(coreRt.ctxOffset + CORE_CYCLE_PS_OFFSET, cyclePs, true);
    backing.view.setBigInt64(coreRt.ctxOffset + CORE_EXECUTED_CYCLES_OFFSET, 0n, true);
  }

  const deadlineBigInt = BigInt(deadlinePs);
  const rawLastCore = states.get(provider.lastCoreState);
  let lastCore =
    typeof rawLastCore === 'number' && Number.isInteger(rawLastCore) ? rawLastCore : -1;
  let exitReason = BB_EXIT_DEADLINE;
  let exitCore = activeCoreRt.spec.coreIndex;
  let exitPc = active.guestPc;

  const resolveForMultiCore = (coreIndex: number, missPc: number) =>
    resolveCompiledBlock(runtime, board, coreIndex, missPc);

  if (admitted.length === 1) {
    const solo = admitted[0]!.coreRt;
    const soloResolve = (missPc: number) =>
      resolveCompiledBlock(runtime, board, solo.spec.coreIndex, missPc);
    while (true) {
      const curTimePs = readCoreTimePs(backing, solo);
      if (curTimePs >= deadlineBigInt) {
        exitReason = BB_EXIT_DEADLINE;
        break;
      }
      const budgetCycles = Math.min(
        0x3fff_ffff,
        Math.max(1, Math.floor(Number(deadlineBigInt - curTimePs) / solo.compiledCyclePs)),
      );
      const res = runtime.session.runCore(solo.spec.coreIndex, {
        budgetCycles,
        deadlinePs: deadlineBigInt,
        resolveBlock: soloResolve,
      });
      exitReason = res.exitReason;
      exitCore = solo.spec.coreIndex;
      exitPc = res.exitPc;
      if (res.executedCycles > 0n) {
        lastCore = solo.spec.coreIndex;
      }
      if (res.exitReason === BB_EXIT_DEADLINE) {
        if (tryFinishSingleStep(runtime, board, solo, deadlineBigInt)) {
          lastCore = solo.spec.coreIndex;
          continue;
        }
        break;
      }
      break;
    }
  } else {
    let activeCoreMask = 0;
    for (let i = 0; i < admitted.length; i++) {
      activeCoreMask |= 1 << admitted[i]!.coreRt.spec.coreIndex;
    }
    const quantumBigInt = BigInt(Math.max(1, board.cpuQuantum));
    const currentMask = activeCoreMask;

    while (currentMask !== 0) {
      const res = runtime.session.runMultiCore({
        activeCoreMask: currentMask,
        lastCore,
        deadlinePs: deadlineBigInt,
        quantumPs: quantumBigInt,
        resolveBlock: resolveForMultiCore,
      });
      lastCore = res.lastCore;
      exitReason = res.exitReason;
      exitCore = res.exitCore;
      exitPc = res.exitPc;

      if (res.exitReason === BB_EXIT_DEADLINE) {
        const stalled = runtime.coresByIndex.get(res.exitCore);
        if (stalled !== undefined && tryFinishSingleStep(runtime, board, stalled, deadlineBigInt)) {
          lastCore = stalled.spec.coreIndex;
          continue;
        }
        break;
      }

      // Trap or unresolved miss: ensure all peer cores catch up to trapTimePs without overshooting
      let earliestCore = res.exitCore;
      let earliestReason = res.exitReason;
      let earliestPc = res.exitPc;
      const earliestCoreRt = runtime.coresByIndex.get(earliestCore);
      if (earliestCoreRt !== undefined) {
        let earliestTimePs = readCoreTimePs(backing, earliestCoreRt);
        let catchupMask = activeCoreMask & ~(1 << earliestCore);
        while (catchupMask !== 0) {
          let needsCatchup = false;
          for (let i = 0; i < admitted.length; i++) {
            const c = admitted[i]!.coreRt;
            if ((catchupMask & (1 << c.spec.coreIndex)) !== 0) {
              if (readCoreTimePs(backing, c) < earliestTimePs) {
                needsCatchup = true;
                break;
              }
              catchupMask &= ~(1 << c.spec.coreIndex);
            }
          }
          if (!needsCatchup || catchupMask === 0) break;

          const catchRes = runtime.session.runMultiCore({
            activeCoreMask: catchupMask,
            lastCore,
            deadlinePs: earliestTimePs,
            quantumPs: quantumBigInt,
            resolveBlock: resolveForMultiCore,
          });
          lastCore = catchRes.lastCore;

          if (catchRes.exitReason === BB_EXIT_DEADLINE) {
            const stalled = runtime.coresByIndex.get(catchRes.exitCore);
            if (
              stalled !== undefined &&
              tryFinishSingleStep(runtime, board, stalled, earliestTimePs)
            ) {
              lastCore = stalled.spec.coreIndex;
              continue;
            }
            catchupMask &= ~(1 << catchRes.exitCore);
            continue;
          }

          // Peer trapped or missed at/before earliestTimePs: narrow boundary
          const peerRt = runtime.coresByIndex.get(catchRes.exitCore);
          earliestCore = catchRes.exitCore;
          earliestReason = catchRes.exitReason;
          earliestPc = catchRes.exitPc;
          if (peerRt !== undefined) {
            earliestTimePs = readCoreTimePs(backing, peerRt);
            catchupMask = activeCoreMask & ~(1 << earliestCore);
          } else {
            break;
          }
        }
        exitCore = earliestCore;
        exitReason = earliestReason;
        exitPc = earliestPc;
      }
      break;
    }
  }

  let totalExecutedCycles = 0n;
  for (let i = 0; i < admitted.length; i++) {
    totalExecutedCycles += readCoreExecutedCycles(backing, admitted[i]!.coreRt);
  }

  if (totalExecutedCycles === 0n) {
    return exitReason === BB_EXIT_DEADLINE ? 'deadline-straddle' : 'fallback';
  }

  // Avoid tight-loop Wasm<->Direct ping-pong when a small loop hits an un-admitted instruction
  const exitEntry = admittedByIndex.get(exitCore);
  if (
    exitEntry !== undefined &&
    exitReason === BB_EXIT_MISS &&
    exitEntry.coreRt.declinedPcs.has(exitPc) &&
    totalExecutedCycles <= 8n
  ) {
    const coreRt = exitEntry.coreRt;
    const count = (coreRt.bounceCounts.get(exitEntry.guestPc) ?? 0) + 1;
    if (count >= 8) {
      coreRt.declinedPcs.add(exitEntry.guestPc);
      coreRt.bounceCounts.delete(exitEntry.guestPc);
    } else {
      coreRt.bounceCounts.set(exitEntry.guestPc, count);
    }
  } else if (totalExecutedCycles > 8n) {
    for (let i = 0; i < admitted.length; i++) {
      admitted[i]!.coreRt.bounceCounts.delete(admitted[i]!.guestPc);
    }
  }

  // Commit scalar state mutations and core timings back to Simulator host
  let minTimePs = Number.POSITIVE_INFINITY;
  const endTimeByCore = new Map<CoreRuntime, number>();
  const finalPcByCore = new Map<CoreRuntime, number>();

  for (let i = 0; i < admitted.length; i++) {
    const { coreRt } = admitted[i]!;
    const spec = coreRt.spec;

    for (let s = 0; s < coreRt.syncEntries.length; s++) {
      const sync = coreRt.syncEntries[s]!;
      const nextVal = readBackingSlot(backing, sync.backingSlot);
      if (!Object.is(nextVal, sync.lastSyncedValue)) {
        states.set(sync.name, nextVal);
        board.invalidate(sync.slot);
      }
    }

    const corePc = readCorePc(backing, coreRt);
    writeBackingSlot(backing, coreRt.pcBackingSlot, corePc);
    states.set(spec.pcState, corePc);
    board.invalidate(coreRt.pcSlot);
    finalPcByCore.set(coreRt, corePc);

    const coreEndTimePs = Number(readCoreTimePs(backing, coreRt));
    endTimeByCore.set(coreRt, coreEndTimePs);
    if (coreEndTimePs < minTimePs) minTimePs = coreEndTimePs;

    const { taggedPc } = provider.encodeActivePc(spec.coreIndex, corePc);
    states.set(spec.taggedPcState, taggedPc);
    board.invalidate(coreRt.taggedPcSlot);

    states.set(spec.readyAtPsState, coreEndTimePs);
    board.invalidate(coreRt.readyAtPsSlot);

    for (let m = 0; m < coreRt.writableCodeMemories.length; m++) {
      const memName = coreRt.writableCodeMemories[m]!;
      if (instance.memories.has(memName)) {
        instance.memoryChanged(memName);
      }
    }
  }

  const nextCore = selectNextCoreInOrder(
    runtime.cores,
    admittedByIndex,
    endTimeByCore,
    minTimePs,
    lastCore,
  );
  const nextPc = finalPcByCore.get(nextCore)!;
  const { jitPc } = provider.encodeActivePc(nextCore.spec.coreIndex, nextPc);

  states.set(provider.lastCoreState, lastCore);
  board.invalidate(runtime.lastCoreSlot);

  if (runtime.activeCoreSlot !== undefined) {
    states.set(provider.activeCoreState!, nextCore.spec.coreIndex);
    board.invalidate(runtime.activeCoreSlot);
  }

  states.set(jit.options.pc, minTimePs >= eventAtPs ? provider.faultRedirectPc : jitPc);
  board.invalidate(runtime.jitPcSlot);

  board.time = minTimePs;
  board.queueJit(jit);
  return 'ran';
}
