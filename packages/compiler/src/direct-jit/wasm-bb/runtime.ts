import {
  BLOCK_VOID,
  ByteWriter,
  OP_BR_IF,
  OP_CALL,
  OP_ELSE,
  OP_END,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_EQ,
  OP_I32_GE_S,
  OP_I32_GT_S,
  OP_I32_GT_U,
  OP_I32_LE_S,
  OP_I32_LT_S,
  OP_I32_MUL,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_SHL,
  OP_I32_SHR_U,
  OP_I32_SUB,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_ADD,
  OP_I64_DIV_S,
  OP_I64_EQ,
  OP_I64_EXTEND_I32_U,
  OP_I64_GE_S,
  OP_I64_GT_S,
  OP_I64_LE_S,
  OP_I64_LT_S,
  OP_I64_MUL,
  OP_I64_REM_S,
  OP_I64_SUB,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_RETURN,
  OP_SELECT,
  VAL_I32,
  VAL_I64,
  type ValType,
  WasmModuleBuilder,
} from '../wasm/encode.js';
import {
  BB_EXIT_DEADLINE,
  BB_EXIT_MISS,
  BB_EXIT_OK,
  BB_EXIT_QUANTUM_DONE,
  BB_EXIT_SINGLE_STEP_MISS_DEADLINE,
  BB_EXIT_SINGLE_STEP_MISS_SYNC,
  BB_EXIT_TRAP_MMIO,
  BB_EXIT_TRAP_SYNC,
  CORE_BUDGET_CYCLES_OFFSET,
  CORE_CTX_STRIDE,
  CORE_CYCLE_PS_OFFSET,
  CORE_DISPATCH_CACHE_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_LAST_PAGE_TAG_OFFSET,
  CORE_PC_OFFSET,
  CORE_RECONCILE_ISSUE_PS_OFFSET,
  CORE_SINGLE_STEP_CACHE_OFFSET,
  CORE_START_TIME_PS_OFFSET,
  CORE_TIME_PS_OFFSET,
  CORE_TRAP_ADDR_OFFSET,
  CORE_TRAP_MEMORY_OFFSET,
  DISPATCH_CACHE_ENTRY_BYTES,
  DISPATCH_CACHE_MASK,
  HEADER_DEADLINE_PS_OFFSET,
  HEADER_EXIT_CORE_OFFSET,
  HEADER_EXIT_PC_OFFSET,
  HEADER_EXIT_REASON_OFFSET,
  HEADER_LAST_CORE_OFFSET,
  HEADER_QUANTUM_PS_OFFSET,
  PAGE_SHIFT,
  PAGE_TAG_RW_RAM,
  PAGE_TAG_SHARED_SYNC,
  SINGLE_STEP_CACHE_MASK,
  type WasmBlockMemoryLayout,
} from './abi.js';
import { getWasmHostApi, type WasmTableHandle } from '../wasm/layout.js';
import { type CompiledWasmBasicBlock, compileWasmBasicBlock } from './compiler.js';
import type { WasmBlockMemoryBacking } from './layout.js';
import { type WasmBasicBlockInput, optimizeWasmBasicBlock } from './optimize.js';

export interface WasmBlockSessionRunResult {
  readonly exitReason: number;
  readonly exitPc: number;
  readonly timePs: bigint;
  readonly executedCycles: bigint;
  readonly remainingBudgetCycles: number;
  readonly blocksCompiled: number;
  readonly dispatches: number;
  readonly trapAddr: number;
  readonly trapPageTag: number;
  readonly trapMemoryIndex: number;
}

export interface WasmBlockMultiCoreRunResult {
  readonly exitReason: number;
  readonly exitCore: number;
  readonly exitPc: number;
  readonly lastCore: number;
  readonly blocksCompiled: number;
  readonly dispatches: number;
  readonly trapAddr: number;
  readonly trapPageTag: number;
  readonly trapMemoryIndex: number;
}

export interface WasmBlockSessionOptions {
  readonly initialTableCapacity?: number;
  readonly selfLoop?: boolean;
  readonly coreIndex?: number;
}

export interface WasmBlockSession {
  readonly backing: WasmBlockMemoryBacking;
  readonly layout: WasmBlockMemoryLayout;
  readonly table: WasmTableHandle;
  registerBlock(compiled: CompiledWasmBasicBlock, coreIndex?: number): number;
  compileAndRegisterBlock(input: WasmBasicBlockInput, coreIndex?: number): CompiledWasmBasicBlock;
  compileStandaloneStep(compiled: CompiledWasmBasicBlock): (coreCtxOffset: number) => number;
  hasBlock(pc: number, coreIndex?: number): boolean;
  getTableIndex(pc: number, coreIndex?: number): number | undefined;
  invalidateBlock(pc: number, coreIndex?: number): boolean;
  invalidateCore(coreIndex: number): void;
  invalidateAll(): void;
  setCoreState(coreIndex: number, pc: number, timePs: bigint): void;
  runCore(
    coreIndex: number,
    options: {
      readonly budgetCycles: number;
      readonly deadlinePs: bigint;
      readonly resolveBlock?: (
        pc: number,
      ) => WasmBasicBlockInput | CompiledWasmBasicBlock | undefined;
    },
  ): WasmBlockSessionRunResult;
  runMultiCore(options: {
    readonly activeCoreMask: number;
    readonly lastCore: number;
    readonly deadlinePs: bigint;
    readonly quantumPs: bigint;
    readonly resolveBlock?: (
      coreIndex: number,
      pc: number,
    ) => WasmBasicBlockInput | CompiledWasmBasicBlock | undefined;
    readonly resolveSingleStep?: (
      coreIndex: number,
      pc: number,
    ) => WasmBasicBlockInput | CompiledWasmBasicBlock | undefined;
  }): WasmBlockMultiCoreRunResult;
}

function emitRunSingleCoreFunction(
  builder: WasmModuleBuilder,
  layout: WasmBlockMemoryLayout,
  stepTypeIndex: number,
): number {
  // params: 0 = coreCtxOffset: i32
  // locals: 1 = pc: i32, 2 = cachePtr: i32, 3 = slotPtr: i32, 4 = tableIdx: i32, 5 = status: i32
  const w = new ByteWriter(512);
  const coreCtx = 0;
  const pcLocal = 1;
  const cachePtrLocal = 2;
  const slotPtrLocal = 3;
  const tableIdxLocal = 4;
  const statusLocal = 5;

  // Check deadline before entering loop
  w.u8(OP_LOCAL_GET);
  w.u32(coreCtx);
  w.i64Load(CORE_TIME_PS_OFFSET);
  w.i32Const(layout.headerOffset);
  w.i64Load(HEADER_DEADLINE_PS_OFFSET);
  w.u8(OP_I64_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BB_EXIT_DEADLINE);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Check budget before entering loop
  w.u8(OP_LOCAL_GET);
  w.u32(coreCtx);
  w.i32Load(CORE_BUDGET_CYCLES_OFFSET);
  w.i32Const(0);
  w.u8(OP_I32_LE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BB_EXIT_QUANTUM_DONE);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Load cachePtr once
  w.u8(OP_LOCAL_GET);
  w.u32(coreCtx);
  w.i32Load(CORE_DISPATCH_CACHE_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(cachePtrLocal);

  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(coreCtx);
  w.i32Load(CORE_PC_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(pcLocal);

  // slotPtr = cachePtr + (((pc >>> 1) & DISPATCH_CACHE_MASK) << 3)
  w.i32Const(1);
  w.u8(OP_I32_SHR_U);
  w.i32Const(DISPATCH_CACHE_MASK);
  w.u8(OP_I32_AND);
  w.i32Const(3);
  w.u8(OP_I32_SHL);
  w.u8(OP_LOCAL_GET);
  w.u32(cachePtrLocal);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(slotPtrLocal);

  // Check expectedPc === pc
  w.i32Load(0);
  w.u8(OP_LOCAL_GET);
  w.u32(pcLocal);
  w.u8(OP_I32_NE);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(pcLocal);
  w.i32Store(HEADER_EXIT_PC_OFFSET);
  w.i32Const(layout.headerOffset);
  w.i32Const(BB_EXIT_MISS);
  w.i32Store(HEADER_EXIT_REASON_OFFSET);
  w.i32Const(BB_EXIT_MISS);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Load tableIndex and check >= 0
  w.u8(OP_LOCAL_GET);
  w.u32(slotPtrLocal);
  w.i32Load(4);
  w.u8(OP_LOCAL_TEE);
  w.u32(tableIdxLocal);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(pcLocal);
  w.i32Store(HEADER_EXIT_PC_OFFSET);
  w.i32Const(layout.headerOffset);
  w.i32Const(BB_EXIT_MISS);
  w.i32Store(HEADER_EXIT_REASON_OFFSET);
  w.i32Const(BB_EXIT_MISS);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Call block step(coreCtxOffset)
  w.u8(OP_LOCAL_GET);
  w.u32(coreCtx);
  w.u8(OP_LOCAL_GET);
  w.u32(tableIdxLocal);
  w.callIndirect(stepTypeIndex, 0);
  w.u8(OP_LOCAL_TEE);
  w.u32(statusLocal);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_I32_EQ);
  w.u8(OP_BR_IF);
  w.u32(0); // continue loop

  w.u8(OP_END); // end loop

  w.u8(OP_LOCAL_GET);
  w.u32(statusLocal);

  return builder.addFunction(
    [VAL_I32],
    [VAL_I32],
    [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
    w,
  );
}

function emitLoadCoreCtx(
  w: ByteWriter,
  layout: WasmBlockMemoryLayout,
  coreLocal: number,
  targetCtxLocal: number,
): void {
  w.i32Const(layout.coreContextsOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(coreLocal);
  w.i32Const(CORE_CTX_STRIDE);
  w.u8(OP_I32_MUL);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_SET);
  w.u32(targetCtxLocal);
}

function emitLoadClampedCyclePs(w: ByteWriter, ctxLocal: number, targetLocal: number): void {
  w.u8(OP_LOCAL_GET);
  w.u32(ctxLocal);
  w.i32Load(CORE_CYCLE_PS_OFFSET);
  w.u8(OP_I64_EXTEND_I32_U);
  w.u8(OP_LOCAL_TEE);
  w.u32(targetLocal);
  w.i64Const(1n);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i64Const(1n);
  w.u8(OP_LOCAL_SET);
  w.u32(targetLocal);
  w.u8(OP_END);
}

function emitStoreHeaderExit(
  w: ByteWriter,
  layout: WasmBlockMemoryLayout,
  deadlinePsLocal: number,
  lastCoreLocal: number,
  reason: number | { readonly local: number },
  exitCoreLocal: number,
  exitPc: { readonly value: number } | { readonly local: number },
): void {
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(deadlinePsLocal);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);

  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(lastCoreLocal);
  w.i32Store(HEADER_LAST_CORE_OFFSET);

  w.i32Const(layout.headerOffset);
  if (typeof reason === 'number') {
    w.i32Const(reason);
  } else {
    w.u8(OP_LOCAL_GET);
    w.u32(reason.local);
  }
  w.i32Store(HEADER_EXIT_REASON_OFFSET);

  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(exitCoreLocal);
  w.i32Store(HEADER_EXIT_CORE_OFFSET);

  w.i32Const(layout.headerOffset);
  if ('value' in exitPc) {
    w.i32Const(exitPc.value);
  } else {
    w.u8(OP_LOCAL_GET);
    w.u32(exitPc.local);
  }
  w.i32Store(HEADER_EXIT_PC_OFFSET);
}

/**
 * Computes exact chronological `lastCore` strictly before `barrierTimePs` using
 * each active core's window start time, current time, cycle period, and `entryLastCore`.
 */
function emitReconcileLastCoreFunction(
  builder: WasmModuleBuilder,
  layout: WasmBlockMemoryLayout,
): number {
  const selfIdx = builder.reserveFunctionIndex();
  const coreCount = layout.coreCount;
  const w = new ByteWriter(1024);

  // Params: 0 = barrierTimePs (i64), 1 = activeMask (i32), 2 = entryLastCore (i32), 3 = depth (i32)
  const barrierTimePs = 0;
  const activeMask = 1;
  const entryLastCore = 2;
  const depth = 3;

  // Locals
  const core = 4;
  const ctx = 5;
  const startPs = 6;
  const curPs = 7;
  const cyclePs = 8;
  const rem = 9;
  const issuePs = 10;
  const tMax = 11;
  const minStartPs = 12;
  const maxStartPs = 13;
  const tieCount = 14;
  const tieMask = 15;
  const uniqueCore = 16;
  const minTieCycle = 17;
  const maxTieCycle = 18;
  const maxTieStartPs = 19;
  const tOtherMax = 20;
  const limit = 21;
  const jumpBarrierPs = 22;
  const steps = 23;
  const anchor = 24;
  const offset = 25;
  const cand = 26;
  const result = 27;

  const localTypes: readonly ValType[] = [
    VAL_I32, // 4: core
    VAL_I32, // 5: ctx
    VAL_I64, // 6: startPs
    VAL_I64, // 7: curPs
    VAL_I64, // 8: cyclePs
    VAL_I64, // 9: rem
    VAL_I64, // 10: issuePs
    VAL_I64, // 11: tMax
    VAL_I64, // 12: minStartPs
    VAL_I64, // 13: maxStartPs
    VAL_I32, // 14: tieCount
    VAL_I32, // 15: tieMask
    VAL_I32, // 16: uniqueCore
    VAL_I64, // 17: minTieCycle
    VAL_I64, // 18: maxTieCycle
    VAL_I64, // 19: maxTieStartPs
    VAL_I64, // 20: tOtherMax
    VAL_I64, // 21: limit
    VAL_I64, // 22: jumpBarrierPs
    VAL_I64, // 23: steps
    VAL_I32, // 24: anchor
    VAL_I32, // 25: offset
    VAL_I32, // 26: cand
    VAL_I32, // 27: result
  ];

  // if (depth >= 16) return entryLastCore;
  w.u8(OP_LOCAL_GET);
  w.u32(depth);
  w.i32Const(16);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  w.i64Const(-1n);
  w.u8(OP_LOCAL_SET);
  w.u32(tMax);
  w.i64Const(0x7fffffffffffffffn);
  w.u8(OP_LOCAL_SET);
  w.u32(minStartPs);
  w.i64Const(-4611686018427387904n);
  w.u8(OP_LOCAL_SET);
  w.u32(maxStartPs);

  // Pass 1: compute last issue timestamp strictly < barrierTimePs for each active core
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(core);
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  emitLoadCoreCtx(w, layout, core, ctx);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Const(-1n);
  w.i64Store(CORE_RECONCILE_ISSUE_PS_OFFSET);

  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_START_TIME_PS_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(startPs);
  w.u8(OP_LOCAL_GET);
  w.u32(minStartPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_LOCAL_SET);
  w.u32(minStartPs);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_LOCAL_GET);
  w.u32(maxStartPs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_LOCAL_SET);
  w.u32(maxStartPs);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_TIME_PS_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(curPs);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_LOCAL_GET);
  w.u32(barrierTimePs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  emitLoadClampedCyclePs(w, ctx, cyclePs);

  // if (curPs <= barrierTimePs) issuePs = curPs - cyclePs
  w.u8(OP_LOCAL_GET);
  w.u32(curPs);
  w.u8(OP_LOCAL_GET);
  w.u32(barrierTimePs);
  w.u8(OP_I64_LE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(curPs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(issuePs);
  w.u8(OP_ELSE);
  // rem = (curPs - barrierTimePs) % cyclePs
  w.u8(OP_LOCAL_GET);
  w.u32(curPs);
  w.u8(OP_LOCAL_GET);
  w.u32(barrierTimePs);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_I64_REM_S);
  w.u8(OP_LOCAL_TEE);
  w.u32(rem);
  w.i64Const(0n);
  w.u8(OP_I64_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(barrierTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(issuePs);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(barrierTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(rem);
  w.u8(OP_I64_SUB);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(issuePs);
  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_I64_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.i64Store(CORE_RECONCILE_ISSUE_PS_OFFSET);
  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_SET);
  w.u32(tMax);
  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(core);
  w.i32Const(coreCount);
  w.u8(OP_I32_LT_S);
  w.u8(OP_BR_IF);
  w.u32(0);
  w.u8(OP_END); // end pass 1

  // If no active core had an issue strictly before barrierTimePs, preserve entryLastCore
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.i64Const(0n);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Pass 2: collect tied cores at tMax and maximum issuePs < tMax
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(tieCount);
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(tieMask);
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(uniqueCore);
  w.i64Const(0x7fffffffffffffffn);
  w.u8(OP_LOCAL_SET);
  w.u32(minTieCycle);
  w.i64Const(0n);
  w.u8(OP_LOCAL_SET);
  w.u32(maxTieCycle);
  w.i64Const(-4611686018427387904n);
  w.u8(OP_LOCAL_SET);
  w.u32(maxTieStartPs);
  w.i64Const(-1n);
  w.u8(OP_LOCAL_SET);
  w.u32(tOtherMax);

  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(core);
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  emitLoadCoreCtx(w, layout, core, ctx);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_RECONCILE_ISSUE_PS_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(issuePs);
  w.i64Const(0n);
  w.u8(OP_I64_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_I64_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(tieCount);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_SET);
  w.u32(tieCount);

  w.u8(OP_LOCAL_GET);
  w.u32(tieMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_OR);
  w.u8(OP_LOCAL_SET);
  w.u32(tieMask);

  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.u8(OP_LOCAL_SET);
  w.u32(uniqueCore);

  emitLoadClampedCyclePs(w, ctx, cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(minTieCycle);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_SET);
  w.u32(minTieCycle);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(maxTieCycle);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_SET);
  w.u32(maxTieCycle);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_START_TIME_PS_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(startPs);
  w.u8(OP_LOCAL_GET);
  w.u32(maxTieStartPs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(startPs);
  w.u8(OP_LOCAL_SET);
  w.u32(maxTieStartPs);
  w.u8(OP_END);

  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_GET);
  w.u32(tOtherMax);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(issuePs);
  w.u8(OP_LOCAL_SET);
  w.u32(tOtherMax);
  w.u8(OP_END);
  w.u8(OP_END); // end if issuePs == tMax

  w.u8(OP_END); // end if issuePs >= 0
  w.u8(OP_END); // end if core active

  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(core);
  w.i32Const(coreCount);
  w.u8(OP_I32_LT_S);
  w.u8(OP_BR_IF);
  w.u32(0);
  w.u8(OP_END); // end pass 2

  // Unique winner -> return directly
  w.u8(OP_LOCAL_GET);
  w.u32(tieCount);
  w.i32Const(1);
  w.u8(OP_I32_LE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(uniqueCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(uniqueCore);
  w.u8(OP_RETURN);
  w.u8(OP_END);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Tie across >= 2 cores: resolve anchor via recursive lookback with cycle jump
  w.u8(OP_LOCAL_GET);
  w.u32(minTieCycle);
  w.u8(OP_LOCAL_GET);
  w.u32(maxTieCycle);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_LOCAL_SET);
  w.u32(jumpBarrierPs);
  w.u8(OP_ELSE);
  // Uniform cycle period among tied cores: jump past repeated identical ties down toward max(tOtherMax, maxTieStartPs)
  w.u8(OP_LOCAL_GET);
  w.u32(tOtherMax);
  w.u8(OP_LOCAL_GET);
  w.u32(maxTieStartPs);
  w.u8(OP_LOCAL_GET);
  w.u32(tOtherMax);
  w.u8(OP_LOCAL_GET);
  w.u32(maxTieStartPs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_SET);
  w.u32(limit);

  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_LOCAL_GET);
  w.u32(limit);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_LOCAL_GET);
  w.u32(limit);
  w.u8(OP_I64_SUB);
  w.i64Const(1n);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_GET);
  w.u32(minTieCycle);
  w.u8(OP_I64_DIV_S);
  w.u8(OP_LOCAL_SET);
  w.u32(steps);

  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_LOCAL_GET);
  w.u32(steps);
  w.u8(OP_LOCAL_GET);
  w.u32(minTieCycle);
  w.u8(OP_I64_MUL);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(jumpBarrierPs);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(tMax);
  w.u8(OP_LOCAL_SET);
  w.u32(jumpBarrierPs);
  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(jumpBarrierPs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.u8(OP_LOCAL_GET);
  w.u32(depth);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_CALL);
  w.u32(selfIdx);
  w.u8(OP_LOCAL_TEE);
  w.u32(anchor);
  w.u8(OP_LOCAL_SET);
  w.u32(result);

  // Pick last core in tieMask following (anchor + 1 .. anchor + coreCount)
  w.i32Const(1);
  w.u8(OP_LOCAL_SET);
  w.u32(offset);
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(anchor);
  w.u8(OP_LOCAL_GET);
  w.u32(offset);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(cand);
  w.i32Const(coreCount);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(cand);
  w.i32Const(coreCount);
  w.u8(OP_I32_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(cand);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(tieMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(cand);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(cand);
  w.u8(OP_LOCAL_SET);
  w.u32(result);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(offset);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(offset);
  w.i32Const(coreCount);
  w.u8(OP_I32_LE_S);
  w.u8(OP_BR_IF);
  w.u32(0);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(result);

  return builder.addFunction([VAL_I64, VAL_I32, VAL_I32, VAL_I32], [VAL_I32], localTypes, w);
}

function emitRunMultiCoreQuantumFunction(
  builder: WasmModuleBuilder,
  layout: WasmBlockMemoryLayout,
  runSingleCoreFnIdx: number,
  reconcileLastCoreFnIdx: number,
  stepTypeIndex: number,
): number {
  const coreCount = layout.coreCount;
  const allCoresMask = coreCount >= 32 ? -1 : (1 << coreCount) - 1;
  const w = new ByteWriter(2048);

  // Params: 0 = activeMask, 1 = lastCore, 2 = entryLastCore, 3 = enableInWasmSingleStep
  const activeMask = 0;
  const lastCore = 1;
  const entryLastCore = 2;
  const enableInWasmSingleStep = 3;

  // Locals
  const syncWaitMask = 4;
  const bestCore = 5;
  const bestTimePs = 6;
  const bestCtx = 7;
  const i = 8;
  const core = 9;
  const ctx = 10;
  const coreTimePs = 11;
  const outerDeadlinePs = 12;
  const quantumPs = 13;
  const sliceCapPs = 14;
  const cyclePs = 15;
  const preCycles = 16;
  const postCycles = 17;
  const status = 18;
  const eligibleMask = 19;
  const waitMinCore = 20;
  const waitMinTimePs = 21;
  const waitMask = 22;
  const sliceTargetPs = 23;
  const budget64 = 24;
  const maxCyclePs = 25;
  const tailStartPs = 26;
  const effCapPs = 27;
  const minStepEndPs = 28;
  const tieAtMin = 29;
  const waitTieCount = 30;
  const lastReconciledTimePs = 31;
  const ssPc = 32;
  const ssSlotPtr = 33;
  const ssTableIdx = 34;
  const trapMemIdx = 35;
  const trapAddr = 36;
  const ptBase = 37;
  const pageCount = 38;
  const p0 = 39;
  const p1 = 40;
  const tag0 = 41;
  const tag1 = 42;
  const stepStatus = 43;
  const capAtOneCycle = 44;
  const bestDist = 45;
  const waitDist = 46;

  const localTypes: readonly ValType[] = [
    VAL_I32, // 4: syncWaitMask
    VAL_I32, // 5: bestCore
    VAL_I64, // 6: bestTimePs
    VAL_I32, // 7: bestCtx
    VAL_I32, // 8: i
    VAL_I32, // 9: core
    VAL_I32, // 10: ctx
    VAL_I64, // 11: coreTimePs
    VAL_I64, // 12: outerDeadlinePs
    VAL_I64, // 13: quantumPs
    VAL_I64, // 14: sliceCapPs
    VAL_I64, // 15: cyclePs
    VAL_I64, // 16: preCycles
    VAL_I64, // 17: postCycles
    VAL_I32, // 18: status
    VAL_I32, // 19: eligibleMask
    VAL_I32, // 20: waitMinCore
    VAL_I64, // 21: waitMinTimePs
    VAL_I32, // 22: waitMask
    VAL_I64, // 23: sliceTargetPs
    VAL_I64, // 24: budget64
    VAL_I64, // 25: maxCyclePs
    VAL_I64, // 26: tailStartPs
    VAL_I64, // 27: effCapPs
    VAL_I64, // 28: minStepEndPs
    VAL_I32, // 29: tieAtMin
    VAL_I32, // 30: waitTieCount
    VAL_I64, // 31: lastReconciledTimePs
    VAL_I32, // 32: ssPc
    VAL_I32, // 33: ssSlotPtr
    VAL_I32, // 34: ssTableIdx
    VAL_I32, // 35: trapMemIdx
    VAL_I32, // 36: trapAddr
    VAL_I32, // 37: ptBase
    VAL_I32, // 38: pageCount
    VAL_I32, // 39: p0
    VAL_I32, // 40: p1
    VAL_I32, // 41: tag0
    VAL_I32, // 42: tag1
    VAL_I32, // 43: stepStatus
    VAL_I32, // 44: capAtOneCycle
    VAL_I32, // 45: bestDist
    VAL_I32, // 46: waitDist
  ];

  const emitCoreNextInOrder = (): void => {
    // core = lastCore + i; if (core >= coreCount) core -= coreCount;
    w.u8(OP_LOCAL_GET);
    w.u32(lastCore);
    w.u8(OP_LOCAL_GET);
    w.u32(i);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_TEE);
    w.u32(core);
    w.i32Const(coreCount);
    w.u8(OP_I32_GE_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.u8(OP_LOCAL_GET);
    w.u32(core);
    w.i32Const(coreCount);
    w.u8(OP_I32_SUB);
    w.u8(OP_LOCAL_SET);
    w.u32(core);
    w.u8(OP_END);
  };

  const emitLookupSingleStepCache = (targetCtxLocal: number): void => {
    w.u8(OP_LOCAL_GET);
    w.u32(targetCtxLocal);
    w.i32Load(CORE_PC_OFFSET);
    w.u8(OP_LOCAL_TEE);
    w.u32(ssPc);
    w.i32Const(1);
    w.u8(OP_I32_SHR_U);
    w.i32Const(SINGLE_STEP_CACHE_MASK);
    w.u8(OP_I32_AND);
    w.i32Const(3);
    w.u8(OP_I32_SHL);
    w.u8(OP_LOCAL_GET);
    w.u32(targetCtxLocal);
    w.i32Load(CORE_SINGLE_STEP_CACHE_OFFSET);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_TEE);
    w.u32(ssSlotPtr);
    w.i32Load(0);
    w.u8(OP_LOCAL_GET);
    w.u32(ssPc);
    w.u8(OP_I32_EQ);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.u8(OP_LOCAL_GET);
    w.u32(ssSlotPtr);
    w.i32Load(4);
    w.u8(OP_LOCAL_SET);
    w.u32(ssTableIdx);
    w.u8(OP_ELSE);
    w.i32Const(-1);
    w.u8(OP_LOCAL_SET);
    w.u32(ssTableIdx);
    w.u8(OP_END);
  };

  const emitPickWaitMinCore = (countTies: boolean): void => {
    w.u8(OP_LOCAL_GET);
    w.u32(outerDeadlinePs);
    w.u8(OP_LOCAL_SET);
    w.u32(waitMinTimePs);
    w.i32Const(-1);
    w.u8(OP_LOCAL_SET);
    w.u32(waitMinCore);
    if (countTies) {
      w.i32Const(0);
      w.u8(OP_LOCAL_SET);
      w.u32(waitTieCount);
    }
    w.i32Const(1);
    w.u8(OP_LOCAL_SET);
    w.u32(i);

    w.u8(OP_LOOP);
    w.u8(BLOCK_VOID);
    emitCoreNextInOrder();
    w.u8(OP_LOCAL_GET);
    w.u32(waitMask);
    w.i32Const(1);
    w.u8(OP_LOCAL_GET);
    w.u32(core);
    w.u8(OP_I32_SHL);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitLoadCoreCtx(w, layout, core, ctx);
    w.u8(OP_LOCAL_GET);
    w.u32(ctx);
    w.i64Load(CORE_TIME_PS_OFFSET);
    w.u8(OP_LOCAL_TEE);
    w.u32(coreTimePs);
    w.u8(OP_LOCAL_GET);
    w.u32(waitMinTimePs);
    w.u8(OP_I64_LT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.u8(OP_LOCAL_GET);
    w.u32(coreTimePs);
    w.u8(OP_LOCAL_SET);
    w.u32(waitMinTimePs);
    w.u8(OP_LOCAL_GET);
    w.u32(core);
    w.u8(OP_LOCAL_SET);
    w.u32(waitMinCore);
    if (countTies) {
      w.i32Const(1);
      w.u8(OP_LOCAL_SET);
      w.u32(waitTieCount);
    }
    if (countTies) {
      w.u8(OP_ELSE);
      w.u8(OP_LOCAL_GET);
      w.u32(coreTimePs);
      w.u8(OP_LOCAL_GET);
      w.u32(waitMinTimePs);
      w.u8(OP_I64_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.u8(OP_LOCAL_GET);
      w.u32(waitTieCount);
      w.i32Const(1);
      w.u8(OP_I32_ADD);
      w.u8(OP_LOCAL_SET);
      w.u32(waitTieCount);
      w.u8(OP_END);
    }
    w.u8(OP_END);
    w.u8(OP_END);

    w.u8(OP_LOCAL_GET);
    w.u32(i);
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_TEE);
    w.u32(i);
    w.i32Const(coreCount);
    w.u8(OP_I32_LE_S);
    w.u8(OP_BR_IF);
    w.u32(0);
    w.u8(OP_END);
  };

  const emitPickBestEligibleCore = (countTies: boolean): void => {
    w.i32Const(-1);
    w.u8(OP_LOCAL_SET);
    w.u32(bestCore);
    w.u8(OP_LOCAL_GET);
    w.u32(sliceCapPs);
    w.u8(OP_LOCAL_SET);
    w.u32(bestTimePs);
    if (countTies) {
      w.i32Const(0);
      w.u8(OP_LOCAL_SET);
      w.u32(tieAtMin);
    }
    w.i32Const(1);
    w.u8(OP_LOCAL_SET);
    w.u32(i);

    w.u8(OP_LOOP);
    w.u8(BLOCK_VOID);
    emitCoreNextInOrder();
    w.u8(OP_LOCAL_GET);
    w.u32(eligibleMask);
    w.i32Const(1);
    w.u8(OP_LOCAL_GET);
    w.u32(core);
    w.u8(OP_I32_SHL);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitLoadCoreCtx(w, layout, core, ctx);
    w.u8(OP_LOCAL_GET);
    w.u32(ctx);
    w.i64Load(CORE_TIME_PS_OFFSET);
    w.u8(OP_LOCAL_TEE);
    w.u32(coreTimePs);
    w.u8(OP_LOCAL_GET);
    w.u32(bestTimePs);
    w.u8(OP_I64_LT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.u8(OP_LOCAL_GET);
    w.u32(coreTimePs);
    w.u8(OP_LOCAL_SET);
    w.u32(bestTimePs);
    w.u8(OP_LOCAL_GET);
    w.u32(core);
    w.u8(OP_LOCAL_SET);
    w.u32(bestCore);
    w.u8(OP_LOCAL_GET);
    w.u32(ctx);
    w.u8(OP_LOCAL_SET);
    w.u32(bestCtx);
    if (countTies) {
      w.i32Const(1);
      w.u8(OP_LOCAL_SET);
      w.u32(tieAtMin);
    }
    if (countTies) {
      w.u8(OP_ELSE);
      w.u8(OP_LOCAL_GET);
      w.u32(coreTimePs);
      w.u8(OP_LOCAL_GET);
      w.u32(bestTimePs);
      w.u8(OP_I64_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.u8(OP_LOCAL_GET);
      w.u32(tieAtMin);
      w.i32Const(1);
      w.u8(OP_I32_ADD);
      w.u8(OP_LOCAL_SET);
      w.u32(tieAtMin);
      w.u8(OP_END);
    }
    w.u8(OP_END);
    w.u8(OP_END);

    w.u8(OP_LOCAL_GET);
    w.u32(i);
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_TEE);
    w.u32(i);
    w.i32Const(coreCount);
    w.u8(OP_I32_LE_S);
    w.u8(OP_BR_IF);
    w.u32(0);
    w.u8(OP_END);
  };

  // Load outerDeadlinePs and clamp quantumPs >= 1
  w.i32Const(layout.headerOffset);
  w.i64Load(HEADER_DEADLINE_PS_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(outerDeadlinePs);

  w.i32Const(layout.headerOffset);
  w.i64Load(HEADER_QUANTUM_PS_OFFSET);
  w.u8(OP_LOCAL_TEE);
  w.u32(quantumPs);
  w.i64Const(1n);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i64Const(1n);
  w.u8(OP_LOCAL_SET);
  w.u32(quantumPs);
  w.u8(OP_END);

  // Mask activeMask and normalize lastCore / entryLastCore into [0, coreCount - 1]
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.i32Const(allCoresMask);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(activeMask);

  for (const lcLocal of [lastCore, entryLastCore]) {
    w.u8(OP_LOCAL_GET);
    w.u32(lcLocal);
    w.i32Const(0);
    w.u8(OP_I32_LT_S);
    w.u8(OP_LOCAL_GET);
    w.u32(lcLocal);
    w.i32Const(coreCount);
    w.u8(OP_I32_GE_S);
    w.u8(OP_I32_OR);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.i32Const(coreCount - 1);
    w.u8(OP_LOCAL_SET);
    w.u32(lcLocal);
    w.u8(OP_END);
  }

  // Compute maxCyclePs across activeMask -> tailStartPs = outerDeadlinePs - maxCyclePs
  w.i64Const(1n);
  w.u8(OP_LOCAL_SET);
  w.u32(maxCyclePs);
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(core);
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitLoadCoreCtx(w, layout, core, ctx);
  emitLoadClampedCyclePs(w, ctx, cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_GET);
  w.u32(maxCyclePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_LOCAL_SET);
  w.u32(maxCyclePs);
  w.u8(OP_END);
  w.u8(OP_END);
  w.u8(OP_LOCAL_GET);
  w.u32(core);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(core);
  w.i32Const(coreCount);
  w.u8(OP_I32_LT_S);
  w.u8(OP_BR_IF);
  w.u32(0);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_GET);
  w.u32(maxCyclePs);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(tailStartPs);

  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(syncWaitMask);
  w.i64Const(-1n);
  w.u8(OP_LOCAL_SET);
  w.u32(lastReconciledTimePs);

  // Outer round-robin earliest-time scheduler loop
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);

  // Default sliceCapPs = outerDeadlinePs; waitMinCore = -1; capAtOneCycle = 0;
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceCapPs);
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(waitMinCore);
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(capAtOneCycle);

  // If syncWaitMask !== 0, find earliest sync-waiting core (< outerDeadlinePs)
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_TEE);
  w.u32(waitMask);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitPickWaitMinCore(true);
  w.u8(OP_END);

  // eligibleMask = activeMask & ~syncWaitMask
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.i32Const(-1);
  w.u8(OP_I32_XOR);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(eligibleMask);

  // Pick earliest eligible core (< outerDeadlinePs)
  emitPickBestEligibleCore(true);

  // Arbitrate between bestCore (eligible) and waitMinCore (sync-waiting)
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // Eligible core is strictly earlier: cap its slice at waitMinTimePs
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceCapPs);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // Waiting core is strictly earlier
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(bestCore);
  w.u8(OP_ELSE);
  // Equal timestamp between eligible core(s) and sync-waiting core(s): reconcile and pick round-robin winner
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(lastReconciledTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.i32Const(0);
  w.u8(OP_CALL);
  w.u32(reconcileLastCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_SET);
  w.u32(lastReconciledTimePs);
  emitPickWaitMinCore(false);
  emitPickBestEligibleCore(false);
  w.u8(OP_END);

  const emitDistFromLastCore = (targetCoreLocal: number, outLocal: number): void => {
    w.u8(OP_LOCAL_GET);
    w.u32(targetCoreLocal);
    w.u8(OP_LOCAL_GET);
    w.u32(lastCore);
    w.u8(OP_I32_SUB);
    w.i32Const(1);
    w.u8(OP_I32_SUB);
    w.u8(OP_LOCAL_TEE);
    w.u32(outLocal);
    w.i32Const(0);
    w.u8(OP_I32_LT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.u8(OP_LOCAL_GET);
    w.u32(outLocal);
    w.i32Const(coreCount);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_SET);
    w.u32(outLocal);
    w.u8(OP_END);
  };
  emitDistFromLastCore(bestCore, bestDist);
  emitDistFromLastCore(waitMinCore, waitDist);

  w.u8(OP_LOCAL_GET);
  w.u32(bestDist);
  w.u8(OP_LOCAL_GET);
  w.u32(waitDist);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // Eligible core precedes waiting core at waitMinTimePs -> run at most 1 cycle of bestCore
  w.i32Const(1);
  w.u8(OP_LOCAL_SET);
  w.u32(capAtOneCycle);
  w.u8(OP_ELSE);
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(bestCore);
  w.u8(OP_END);
  w.u8(OP_END);
  w.u8(OP_END);
  w.u8(OP_END);

  // If >= 2 eligible cores tie at bestTimePs > lastReconciledTimePs, reconcile chronological lastCore first
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_LOCAL_GET);
  w.u32(tieAtMin);
  w.i32Const(1);
  w.u8(OP_I32_GT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(lastReconciledTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.i32Const(0);
  w.u8(OP_CALL);
  w.u32(reconcileLastCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_SET);
  w.u32(lastReconciledTimePs);
  emitPickBestEligibleCore(false);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  // If multiple waiting cores tied at waitMinTimePs > lastReconciledTimePs, reconcile order
  w.u8(OP_LOCAL_GET);
  w.u32(waitTieCount);
  w.i32Const(1);
  w.u8(OP_I32_GT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(lastReconciledTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.i32Const(0);
  w.u8(OP_CALL);
  w.u32(reconcileLastCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_SET);
  w.u32(lastReconciledTimePs);
  emitPickWaitMinCore(false);
  w.u8(OP_END);

  emitLoadCoreCtx(w, layout, waitMinCore, ctx);

  // If in-Wasm single-step is disabled, exit BB_EXIT_TRAP_SYNC to host as before
  w.u8(OP_LOCAL_GET);
  w.u32(enableInWasmSingleStep);
  w.i32Const(0);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Load(CORE_PC_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(ssPc);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, BB_EXIT_TRAP_SYNC, waitMinCore, {
    local: ssPc,
  });
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Look up waitMinCore's single-step entry
  emitLookupSingleStepCache(ctx);
  w.u8(OP_LOCAL_GET);
  w.u32(ssTableIdx);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitStoreHeaderExit(
    w,
    layout,
    outerDeadlinePs,
    lastCore,
    BB_EXIT_SINGLE_STEP_MISS_SYNC,
    waitMinCore,
    { local: ssPc },
  );
  w.i32Const(BB_EXIT_SINGLE_STEP_MISS_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Resolve pageTableOffset and pageCount for trapMemIdx
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Load(CORE_TRAP_MEMORY_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(trapMemIdx);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Load(CORE_TRAP_ADDR_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(trapAddr);

  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(ptBase);
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(pageCount);

  if (layout.memories.length > 0) {
    for (let m = 0; m < layout.memories.length; m++) {
      const mem = layout.memories[m]!;
      w.u8(OP_LOCAL_GET);
      w.u32(trapMemIdx);
      w.i32Const(mem.index);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(mem.pageTableOffset);
      w.u8(OP_LOCAL_SET);
      w.u32(ptBase);
      w.i32Const(mem.pageCount);
      w.u8(OP_LOCAL_SET);
      w.u32(pageCount);
      if (m + 1 < layout.memories.length) {
        w.u8(OP_ELSE);
      }
    }
    for (let m = 0; m < layout.memories.length; m++) {
      w.u8(OP_END);
    }
  }

  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(pageCount);
  w.i32Const(0);
  w.u8(OP_I32_LE_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, BB_EXIT_TRAP_SYNC, waitMinCore, {
    local: ssPc,
  });
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // p0 = trapAddr >>> PAGE_SHIFT; guard 0 <= p0 < pageCount
  w.u8(OP_LOCAL_GET);
  w.u32(trapAddr);
  w.i32Const(PAGE_SHIFT);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_LOCAL_TEE);
  w.u32(p0);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(p0);
  w.u8(OP_LOCAL_GET);
  w.u32(pageCount);
  w.u8(OP_I32_GE_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, BB_EXIT_TRAP_SYNC, waitMinCore, {
    local: ssPc,
  });
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // p1 = (trapAddr >>> 0) > 0xffffffc0 ? pageCount - 1 : min(pageCount - 1, (trapAddr + 63) >>> PAGE_SHIFT)
  w.u8(OP_LOCAL_GET);
  w.u32(trapAddr);
  w.i32Const(-64);
  w.u8(OP_I32_GT_U);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(pageCount);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(p1);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(trapAddr);
  w.i32Const(63);
  w.u8(OP_I32_ADD);
  w.i32Const(PAGE_SHIFT);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_LOCAL_TEE);
  w.u32(p1);
  w.u8(OP_LOCAL_GET);
  w.u32(pageCount);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(pageCount);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  w.u8(OP_LOCAL_SET);
  w.u32(p1);
  w.u8(OP_END);
  w.u8(OP_END);

  // tag0 = bytes[ptBase + p0], tag1 = bytes[ptBase + p1]
  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p0);
  w.u8(OP_I32_ADD);
  w.i32Load8U(0, 0);
  w.u8(OP_LOCAL_SET);
  w.u32(tag0);

  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p1);
  w.u8(OP_I32_ADD);
  w.i32Load8U(0, 0);
  w.u8(OP_LOCAL_SET);
  w.u32(tag1);

  w.u8(OP_LOCAL_GET);
  w.u32(tag0);
  w.i32Const(PAGE_TAG_SHARED_SYNC);
  w.u8(OP_I32_NE);
  w.u8(OP_LOCAL_GET);
  w.u32(tag1);
  w.i32Const(PAGE_TAG_SHARED_SYNC);
  w.u8(OP_I32_NE);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, BB_EXIT_TRAP_SYNC, waitMinCore, {
    local: ssPc,
  });
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Temporarily allow RW_RAM only for pages tagged PAGE_TAG_SHARED_SYNC
  w.u8(OP_LOCAL_GET);
  w.u32(tag0);
  w.i32Const(PAGE_TAG_SHARED_SYNC);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p0);
  w.u8(OP_I32_ADD);
  w.i32Const(PAGE_TAG_RW_RAM);
  w.i32Store8(0, 0);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(tag1);
  w.i32Const(PAGE_TAG_SHARED_SYNC);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p1);
  w.u8(OP_I32_ADD);
  w.i32Const(PAGE_TAG_RW_RAM);
  w.i32Store8(0, 0);
  w.u8(OP_END);

  // Execute 1-step instruction at ssTableIdx under outerDeadlinePs
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Const(0x3fff_ffff);
  w.i32Store(CORE_BUDGET_CYCLES_OFFSET);

  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(preCycles);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.u8(OP_LOCAL_GET);
  w.u32(ssTableIdx);
  w.callIndirect(stepTypeIndex, 0);
  w.u8(OP_LOCAL_SET);
  w.u32(stepStatus);

  // Always restore p1 first then p0 so p0 === p1 preserves tag0
  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p1);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_GET);
  w.u32(tag1);
  w.i32Store8(0, 0);

  w.u8(OP_LOCAL_GET);
  w.u32(ptBase);
  w.u8(OP_LOCAL_GET);
  w.u32(p0);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_GET);
  w.u32(tag0);
  w.i32Store8(0, 0);

  // Clear waitMinCore from syncWaitMask
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.u8(OP_I32_SHL);
  w.i32Const(-1);
  w.u8(OP_I32_XOR);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(syncWaitMask);

  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(postCycles);

  w.u8(OP_LOCAL_GET);
  w.u32(postCycles);
  w.u8(OP_LOCAL_GET);
  w.u32(preCycles);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Load(CORE_PC_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(ssPc);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, { local: stepStatus }, waitMinCore, {
    local: ssPc,
  });
  w.u8(OP_LOCAL_GET);
  w.u32(stepStatus);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  w.u8(OP_ELSE);
  // All active cores reached >= outerDeadlinePs
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_GET);
  w.u32(lastReconciledTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.i32Const(0);
  w.u8(OP_CALL);
  w.u32(reconcileLastCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_END);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, BB_EXIT_DEADLINE, lastCore, {
    value: 0,
  });
  w.i32Const(BB_EXIT_DEADLINE);
  w.u8(OP_RETURN);
  w.u8(OP_END); // end if waitMinCore >= 0

  w.u8(OP_ELSE);
  // bestCore >= 0: compute cyclePs, effCapPs, sliceTargetPs, budget64
  emitLoadClampedCyclePs(w, bestCtx, cyclePs);

  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_I64_ADD);
  w.u8(OP_LOCAL_SET);
  w.u32(minStepEndPs);

  // if (bestTimePs < tailStartPs && capAtOneCycle === 0) effCapPs = min(sliceCapPs, max(tailStartPs, minStepEndPs))
  // else effCapPs = min(sliceCapPs, minStepEndPs)
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(tailStartPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(capAtOneCycle);
  w.i32Const(0);
  w.u8(OP_I32_EQ);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  w.u8(OP_LOCAL_GET);
  w.u32(tailStartPs);
  w.u8(OP_LOCAL_GET);
  w.u32(minStepEndPs);
  w.u8(OP_LOCAL_GET);
  w.u32(tailStartPs);
  w.u8(OP_LOCAL_GET);
  w.u32(minStepEndPs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_TEE);
  w.u32(effCapPs);

  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(effCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_SET);
  w.u32(effCapPs);

  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(quantumPs);
  w.u8(OP_I64_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(sliceTargetPs);
  w.u8(OP_LOCAL_GET);
  w.u32(effCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceTargetPs);
  w.u8(OP_LOCAL_GET);
  w.u32(effCapPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceTargetPs);

  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(minStepEndPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(minStepEndPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_TEE);
  w.u32(effCapPs);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceTargetPs);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(sliceTargetPs);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_I64_SUB);
  w.u8(OP_LOCAL_GET);
  w.u32(cyclePs);
  w.u8(OP_I64_DIV_S);
  w.u8(OP_LOCAL_TEE);
  w.u32(budget64);
  w.i64Const(1n);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i64Const(1n);
  w.u8(OP_LOCAL_SET);
  w.u32(budget64);
  w.u8(OP_END);

  w.i64Const(0x3fffffffn);
  w.u8(OP_LOCAL_GET);
  w.u32(budget64);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i64Const(0x3fffffffn);
  w.u8(OP_LOCAL_SET);
  w.u32(budget64);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.u8(OP_LOCAL_GET);
  w.u32(budget64);
  w.u8(OP_I32_WRAP_I64);
  w.i32Store(CORE_BUDGET_CYCLES_OFFSET);

  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(effCapPs);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(preCycles);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.u8(OP_CALL);
  w.u32(runSingleCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(status);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(postCycles);

  w.u8(OP_LOCAL_GET);
  w.u32(preCycles);
  w.u8(OP_LOCAL_GET);
  w.u32(postCycles);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_END);

  // Normalize handled statuses -> BB_EXIT_OK to continue outer scheduler loop
  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_QUANTUM_DONE);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_DEADLINE);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(preCycles);
  w.u8(OP_LOCAL_GET);
  w.u32(postCycles);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_ELSE);
  // Zero-progress BB_EXIT_DEADLINE: if single-step enabled and core can issue >= 1 cycle <= outerDeadlinePs, run 1-step
  w.u8(OP_LOCAL_GET);
  w.u32(enableInWasmSingleStep);
  w.i32Const(0);
  w.u8(OP_I32_NE);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_GET);
  w.u32(minStepEndPs);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_I64_LE_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitLookupSingleStepCache(bestCtx);
  w.u8(OP_LOCAL_GET);
  w.u32(ssTableIdx);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitStoreHeaderExit(
    w,
    layout,
    outerDeadlinePs,
    lastCore,
    BB_EXIT_SINGLE_STEP_MISS_DEADLINE,
    bestCore,
    { local: ssPc },
  );
  w.i32Const(BB_EXIT_SINGLE_STEP_MISS_DEADLINE);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i32Const(0x3fff_ffff);
  w.i32Store(CORE_BUDGET_CYCLES_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.u8(OP_LOCAL_GET);
  w.u32(ssTableIdx);
  w.callIndirect(stepTypeIndex, 0);
  w.u8(OP_LOCAL_SET);
  w.u32(stepStatus);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(postCycles);

  w.u8(OP_LOCAL_GET);
  w.u32(stepStatus);
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_OR);
  w.u8(OP_LOCAL_SET);
  w.u32(syncWaitMask);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(preCycles);
  w.u8(OP_LOCAL_GET);
  w.u32(postCycles);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(stepStatus);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_END);
  w.u8(OP_END);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.i32Const(1);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_OR);
  w.u8(OP_LOCAL_SET);
  w.u32(syncWaitMask);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
  w.u8(OP_END);
  w.u8(OP_END);
  w.u8(OP_END);

  w.u8(OP_END); // end if bestCore < 0

  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_I32_EQ);
  w.u8(OP_BR_IF);
  w.u32(0); // continue outer scheduler loop
  w.u8(OP_END); // end outer scheduler loop

  // Unhandled exit: reconcile lastCore if stopped at deadline > lastReconciledTimePs
  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_DEADLINE);
  w.u8(OP_I32_EQ);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(lastReconciledTimePs);
  w.u8(OP_I64_GT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(entryLastCore);
  w.i32Const(0);
  w.u8(OP_CALL);
  w.u32(reconcileLastCoreFnIdx);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i32Load(CORE_PC_OFFSET);
  w.u8(OP_LOCAL_SET);
  w.u32(ssPc);
  emitStoreHeaderExit(w, layout, outerDeadlinePs, lastCore, { local: status }, bestCore, {
    local: ssPc,
  });
  w.u8(OP_LOCAL_GET);
  w.u32(status);

  return builder.addFunction([VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32], localTypes, w);
}

function buildDispatchLoopWasm(
  layout: WasmBlockMemoryLayout,
  tableMinElements: number,
): Uint8Array {
  const builder = new WasmModuleBuilder();
  builder.importMemory('env', 'mem', layout.wasmPages);
  builder.importTable('env', 'table', tableMinElements);
  const stepTypeIndex = builder.addType([VAL_I32], [VAL_I32]);

  const runSingleCoreFnIdx = emitRunSingleCoreFunction(builder, layout, stepTypeIndex);
  builder.exportFunction('runSingleCore', runSingleCoreFnIdx);

  const reconcileLastCoreFnIdx = emitReconcileLastCoreFunction(builder, layout);

  const runMultiCoreFnIdx = emitRunMultiCoreQuantumFunction(
    builder,
    layout,
    runSingleCoreFnIdx,
    reconcileLastCoreFnIdx,
    stepTypeIndex,
  );
  builder.exportFunction('runMultiCoreQuantum', runMultiCoreFnIdx);

  return builder.finish();
}

function isCompiledWasmBasicBlock(
  val: WasmBasicBlockInput | CompiledWasmBasicBlock,
): val is CompiledWasmBasicBlock {
  return 'wasmBytes' in val;
}

/**
 * Creates an incremental single-core/multi-core Wasm Basic-Block execution session bound to `backing`.
 */
export function createWasmBlockSession(
  backing: WasmBlockMemoryBacking,
  options: WasmBlockSessionOptions = {},
): WasmBlockSession {
  const wasmApi = getWasmHostApi();
  if (!wasmApi) {
    throw new Error('WebAssembly runtime is unavailable in this environment');
  }
  const layout = backing.layout;
  const boundCore = options.coreIndex;
  if (
    boundCore !== undefined &&
    (!Number.isInteger(boundCore) || boundCore < 0 || boundCore >= layout.coreCount)
  ) {
    throw new RangeError(`Invalid bound coreIndex ${boundCore} for coreCount=${layout.coreCount}`);
  }
  const initialTableCapacity = Math.max(256, options.initialTableCapacity ?? 2048);
  const table = new wasmApi.Table({
    element: 'anyfunc',
    initial: initialTableCapacity,
  });

  const dispatchModule = new wasmApi.Module(buildDispatchLoopWasm(layout, initialTableCapacity));
  const dispatchInstance = new wasmApi.Instance(dispatchModule, {
    env: {
      mem: backing.memory,
      table,
    },
  });
  const runSingleCoreWasm = dispatchInstance.exports.runSingleCore as (
    coreCtxOffset: number,
  ) => number;
  const runMultiCoreQuantumWasm = dispatchInstance.exports.runMultiCoreQuantum as (
    activeMask: number,
    lastCore: number,
    entryLastCore: number,
    enableInWasmSingleStep: number,
  ) => number;

  interface RegisteredEntry {
    readonly compiled: CompiledWasmBasicBlock;
    readonly tableIndex: number;
  }

  const blocksByCore = Array.from(
    { length: layout.coreCount },
    () => new Map<number, RegisteredEntry>(),
  );
  const singleStepBlocksByCore = Array.from(
    { length: layout.coreCount },
    () => new Map<number, RegisteredEntry>(),
  );
  const freeSlots: number[] = [];
  let nextSlot = 0;

  const resolveCoreIndex = (coreIndex?: number): number => {
    const idx = coreIndex ?? boundCore ?? 0;
    if (!Number.isInteger(idx) || idx < 0 || idx >= layout.coreCount) {
      throw new RangeError(`Invalid coreIndex ${idx} for coreCount=${layout.coreCount}`);
    }
    return idx;
  };

  const seedCache = (
    pc: number,
    tableIndex: number,
    coreIndex: number,
    cacheOffsetField: number,
    mask: number,
  ): void => {
    const slotOffset = ((pc >>> 1) & mask) * DISPATCH_CACHE_ENTRY_BYTES;
    const ctxOffset = backing.coreContextOffset(coreIndex);
    const cachePtr = backing.view.getInt32(ctxOffset + cacheOffsetField, true);
    backing.view.setInt32(cachePtr + slotOffset, pc | 0, true);
    backing.view.setInt32(cachePtr + slotOffset + 4, tableIndex, true);
  };

  const clearCacheSlot = (
    pc: number,
    coreIndex: number,
    cacheOffsetField: number,
    mask: number,
  ): void => {
    const key = pc >>> 0;
    const slotOffset = ((key >>> 1) & mask) * DISPATCH_CACHE_ENTRY_BYTES;
    const ctxOffset = backing.coreContextOffset(coreIndex);
    const cachePtr = backing.view.getInt32(ctxOffset + cacheOffsetField, true);
    if (backing.view.getInt32(cachePtr + slotOffset, true) >>> 0 === key) {
      backing.view.setInt32(cachePtr + slotOffset, -1, true);
      backing.view.setInt32(cachePtr + slotOffset + 4, -1, true);
    }
  };

  const seedDispatchCache = (pc: number, tableIndex: number, coreIndex: number): void =>
    seedCache(pc, tableIndex, coreIndex, CORE_DISPATCH_CACHE_OFFSET, DISPATCH_CACHE_MASK);

  const seedSingleStepCache = (pc: number, tableIndex: number, coreIndex: number): void =>
    seedCache(pc, tableIndex, coreIndex, CORE_SINGLE_STEP_CACHE_OFFSET, SINGLE_STEP_CACHE_MASK);

  const clearDispatchCacheSlot = (pc: number, coreIndex: number): void =>
    clearCacheSlot(pc, coreIndex, CORE_DISPATCH_CACHE_OFFSET, DISPATCH_CACHE_MASK);

  const clearSingleStepCacheSlot = (pc: number, coreIndex: number): void =>
    clearCacheSlot(pc, coreIndex, CORE_SINGLE_STEP_CACHE_OFFSET, SINGLE_STEP_CACHE_MASK);

  const allocateSlot = (): number => {
    const reused = freeSlots.pop();
    if (reused !== undefined) return reused;
    if (nextSlot >= table.length) {
      table.grow(Math.max(256, table.length));
    }
    return nextSlot++;
  };

  const instantiateStep = (
    compiled: CompiledWasmBasicBlock,
  ): ((coreCtxOffset: number) => number) => {
    const mod = new wasmApi.Module(compiled.wasmBytes);
    const instance = new wasmApi.Instance(mod, {
      env: { mem: backing.memory },
    });
    const stepFn = instance.exports.step;
    if (typeof stepFn !== 'function') {
      throw new Error(
        `Compiled block at 0x${(compiled.entryPc >>> 0).toString(16)} missing 'step' export`,
      );
    }
    return stepFn as (coreCtxOffset: number) => number;
  };

  const compileFromInput = (
    input: WasmBasicBlockInput,
    selfLoop: boolean,
  ): CompiledWasmBasicBlock => {
    const opt = optimizeWasmBasicBlock(input);
    if (!opt.ok) {
      throw new Error(
        `Failed to optimize wasm-bb block at 0x${(input.entryPc >>> 0).toString(16)}: ${opt.reason}`,
      );
    }
    const compiled = compileWasmBasicBlock(opt.block, layout, { selfLoop });
    if (!compiled.ok) {
      throw new Error(
        `Failed to compile wasm-bb block at 0x${(input.entryPc >>> 0).toString(16)}: ${compiled.reason}`,
      );
    }
    return compiled.block;
  };

  const registerBlock = (compiled: CompiledWasmBasicBlock, coreIndex?: number): number => {
    const targetCore = resolveCoreIndex(coreIndex);
    const pc = compiled.entryPc >>> 0;
    const coreBlocks = blocksByCore[targetCore]!;
    const existing = coreBlocks.get(pc);
    const tableIndex = existing ? existing.tableIndex : allocateSlot();

    table.set(tableIndex, instantiateStep(compiled));
    coreBlocks.set(pc, { compiled, tableIndex });
    seedDispatchCache(pc, tableIndex, targetCore);
    return tableIndex;
  };

  const registerSingleStep = (
    coreIndex: number,
    resolved: WasmBasicBlockInput | CompiledWasmBasicBlock,
  ): number => {
    const targetCore = resolveCoreIndex(coreIndex);
    const compiled = isCompiledWasmBasicBlock(resolved)
      ? resolved
      : compileFromInput(resolved, false);
    const pc = compiled.entryPc >>> 0;
    const stepMap = singleStepBlocksByCore[targetCore]!;
    const existing = stepMap.get(pc);
    const tableIndex = existing ? existing.tableIndex : allocateSlot();

    table.set(tableIndex, instantiateStep(compiled));
    stepMap.set(pc, { compiled, tableIndex });
    seedSingleStepCache(pc, tableIndex, targetCore);
    return tableIndex;
  };

  const compileAndRegisterBlock = (
    input: WasmBasicBlockInput,
    coreIndex?: number,
  ): CompiledWasmBasicBlock => {
    const compiled = compileFromInput(input, options.selfLoop === true);
    registerBlock(compiled, coreIndex);
    return compiled;
  };

  const compileStandaloneStep = (
    compiled: CompiledWasmBasicBlock,
  ): ((coreCtxOffset: number) => number) => instantiateStep(compiled);

  const releaseEntryMap = (map: Map<number, RegisteredEntry>): void => {
    for (const entry of map.values()) {
      table.set(entry.tableIndex, null);
      freeSlots.push(entry.tableIndex);
    }
    map.clear();
  };

  const invalidateBlockForCore = (key: number, targetCore: number): boolean => {
    let removed = false;
    const coreBlocks = blocksByCore[targetCore]!;
    const entry = coreBlocks.get(key);
    if (entry) {
      coreBlocks.delete(key);
      table.set(entry.tableIndex, null);
      freeSlots.push(entry.tableIndex);
      clearDispatchCacheSlot(key, targetCore);
      removed = true;
    }
    const stepMap = singleStepBlocksByCore[targetCore]!;
    const stepEntry = stepMap.get(key);
    if (stepEntry) {
      stepMap.delete(key);
      table.set(stepEntry.tableIndex, null);
      freeSlots.push(stepEntry.tableIndex);
      clearSingleStepCacheSlot(key, targetCore);
      removed = true;
    }
    return removed;
  };

  const invalidateBlock = (pc: number, coreIndex?: number): boolean => {
    const key = pc >>> 0;
    if (coreIndex !== undefined || boundCore !== undefined) {
      return invalidateBlockForCore(key, resolveCoreIndex(coreIndex));
    }
    let removed = false;
    for (let core = 0; core < layout.coreCount; core++) {
      if (invalidateBlockForCore(key, core)) removed = true;
    }
    return removed;
  };

  const invalidateCore = (coreIndex: number): void => {
    const targetCore = resolveCoreIndex(coreIndex);
    releaseEntryMap(blocksByCore[targetCore]!);
    releaseEntryMap(singleStepBlocksByCore[targetCore]!);
    backing.resetDispatchCache(targetCore);
  };

  const invalidateAll = (): void => {
    for (let core = 0; core < layout.coreCount; core++) {
      releaseEntryMap(blocksByCore[core]!);
      releaseEntryMap(singleStepBlocksByCore[core]!);
    }
    backing.resetDispatchCache();
  };

  const setCoreState = (coreIndex: number, pc: number, timePs: bigint): void => {
    const ctxOffset = backing.coreContextOffset(coreIndex);
    backing.view.setInt32(ctxOffset + CORE_PC_OFFSET, pc | 0, true);
    backing.view.setBigInt64(ctxOffset + CORE_TIME_PS_OFFSET, timePs, true);
  };

  const readTrapDiagnostics = (
    exitCore: number,
    exitReason: number,
  ): {
    readonly trapAddr: number;
    readonly trapPageTag: number;
    readonly trapMemoryIndex: number;
  } => {
    if (exitCore >= 0 && exitCore < layout.coreCount) {
      const ctxOffset = backing.coreContextOffset(exitCore);
      return {
        trapAddr: backing.view.getInt32(ctxOffset + CORE_TRAP_ADDR_OFFSET, true) >>> 0,
        trapPageTag: backing.view.getInt32(ctxOffset + CORE_LAST_PAGE_TAG_OFFSET, true),
        trapMemoryIndex:
          exitReason >= BB_EXIT_TRAP_MMIO
            ? backing.view.getInt32(ctxOffset + CORE_TRAP_MEMORY_OFFSET, true)
            : -1,
      };
    }
    return { trapAddr: 0, trapPageTag: 0, trapMemoryIndex: -1 };
  };

  const runCore: WasmBlockSession['runCore'] = (coreIndex, runOpts) => {
    const ctxOffset = backing.coreContextOffset(coreIndex);
    backing.setHeaderDeadlinePs(runOpts.deadlinePs);
    backing.view.setInt32(ctxOffset + CORE_BUDGET_CYCLES_OFFSET, runOpts.budgetCycles | 0, true);

    let blocksCompiled = 0;
    let dispatches = 0;

    while (true) {
      dispatches++;
      const status = runSingleCoreWasm(ctxOffset);
      if (status !== BB_EXIT_MISS) {
        backing.view.setInt32(layout.headerOffset + HEADER_EXIT_REASON_OFFSET, status, true);
        const exitPc = backing.view.getInt32(ctxOffset + CORE_PC_OFFSET, true) >>> 0;
        const timePs = backing.view.getBigInt64(ctxOffset + CORE_TIME_PS_OFFSET, true);
        const executedCycles = backing.view.getBigInt64(
          ctxOffset + CORE_EXECUTED_CYCLES_OFFSET,
          true,
        );
        const remainingBudgetCycles = backing.view.getInt32(
          ctxOffset + CORE_BUDGET_CYCLES_OFFSET,
          true,
        );
        return {
          exitReason: status,
          exitPc,
          timePs,
          executedCycles,
          remainingBudgetCycles,
          blocksCompiled,
          dispatches,
          ...readTrapDiagnostics(coreIndex, status),
        };
      }

      const missPc = backing.getHeaderExitPc() >>> 0;
      const existing = blocksByCore[coreIndex]!.get(missPc);
      if (existing !== undefined) {
        seedDispatchCache(missPc, existing.tableIndex, coreIndex);
        continue;
      }

      const resolved = runOpts.resolveBlock?.(missPc);
      if (resolved === undefined) {
        const timePs = backing.view.getBigInt64(ctxOffset + CORE_TIME_PS_OFFSET, true);
        const executedCycles = backing.view.getBigInt64(
          ctxOffset + CORE_EXECUTED_CYCLES_OFFSET,
          true,
        );
        const remainingBudgetCycles = backing.view.getInt32(
          ctxOffset + CORE_BUDGET_CYCLES_OFFSET,
          true,
        );
        return {
          exitReason: BB_EXIT_MISS,
          exitPc: missPc,
          timePs,
          executedCycles,
          remainingBudgetCycles,
          blocksCompiled,
          dispatches,
          trapAddr: 0,
          trapPageTag: 0,
          trapMemoryIndex: -1,
        };
      }

      if (isCompiledWasmBasicBlock(resolved)) {
        registerBlock(resolved, coreIndex);
      } else {
        compileAndRegisterBlock(resolved, coreIndex);
      }
      blocksCompiled++;
    }
  };

  const runMultiCore: WasmBlockSession['runMultiCore'] = (runOpts) => {
    backing.setHeaderDeadlinePs(runOpts.deadlinePs);
    backing.setHeaderQuantumPs(runOpts.quantumPs);

    for (let core = 0; core < layout.coreCount; core++) {
      const ctxOffset = backing.coreContextOffset(core);
      backing.view.setBigInt64(
        ctxOffset + CORE_START_TIME_PS_OFFSET,
        backing.view.getBigInt64(ctxOffset + CORE_TIME_PS_OFFSET, true),
        true,
      );
    }

    const entryLastCore =
      runOpts.lastCore < 0 || runOpts.lastCore >= layout.coreCount
        ? layout.coreCount - 1
        : runOpts.lastCore;
    const enableInWasmSingleStep = runOpts.resolveSingleStep !== undefined ? 1 : 0;

    let lastCore = runOpts.lastCore;
    let blocksCompiled = 0;
    let dispatches = 0;

    while (true) {
      dispatches++;
      const status = runMultiCoreQuantumWasm(
        runOpts.activeCoreMask,
        lastCore,
        entryLastCore,
        enableInWasmSingleStep,
      );
      lastCore = backing.getHeaderLastCore();

      if (
        status === BB_EXIT_SINGLE_STEP_MISS_DEADLINE ||
        status === BB_EXIT_SINGLE_STEP_MISS_SYNC
      ) {
        const missCore = backing.getHeaderExitCore();
        const missPc = backing.getHeaderExitPc() >>> 0;
        if (runOpts.resolveSingleStep !== undefined) {
          const existingStep = singleStepBlocksByCore[missCore]?.get(missPc);
          if (existingStep !== undefined) {
            seedSingleStepCache(missPc, existingStep.tableIndex, missCore);
            continue;
          }
          const resolvedStep = runOpts.resolveSingleStep(missCore, missPc);
          if (resolvedStep !== undefined) {
            registerSingleStep(missCore, resolvedStep);
            blocksCompiled++;
            continue;
          }
        }
        const mappedStatus =
          status === BB_EXIT_SINGLE_STEP_MISS_DEADLINE ? BB_EXIT_DEADLINE : BB_EXIT_TRAP_SYNC;
        return {
          exitReason: mappedStatus,
          exitCore: missCore,
          exitPc: missPc,
          lastCore,
          blocksCompiled,
          dispatches,
          ...readTrapDiagnostics(missCore, mappedStatus),
        };
      }

      if (status !== BB_EXIT_MISS) {
        const exitCore = backing.getHeaderExitCore();
        const exitPc = backing.getHeaderExitPc() >>> 0;
        return {
          exitReason: status,
          exitCore,
          exitPc,
          lastCore,
          blocksCompiled,
          dispatches,
          ...readTrapDiagnostics(exitCore, status),
        };
      }

      const missCore = backing.getHeaderExitCore();
      const missPc = backing.getHeaderExitPc() >>> 0;
      const existing = blocksByCore[missCore]!.get(missPc);
      if (existing !== undefined) {
        seedDispatchCache(missPc, existing.tableIndex, missCore);
        continue;
      }

      const resolved = runOpts.resolveBlock?.(missCore, missPc);
      if (resolved === undefined) {
        return {
          exitReason: BB_EXIT_MISS,
          exitCore: missCore,
          exitPc: missPc,
          lastCore,
          blocksCompiled,
          dispatches,
          trapAddr: 0,
          trapPageTag: 0,
          trapMemoryIndex: -1,
        };
      }

      if (isCompiledWasmBasicBlock(resolved)) {
        registerBlock(resolved, missCore);
      } else {
        compileAndRegisterBlock(resolved, missCore);
      }
      blocksCompiled++;
    }
  };

  return {
    backing,
    layout,
    table,
    registerBlock,
    compileAndRegisterBlock,
    compileStandaloneStep,
    hasBlock: (pc, coreIndex) => blocksByCore[resolveCoreIndex(coreIndex)]!.has(pc >>> 0),
    getTableIndex: (pc, coreIndex) =>
      blocksByCore[resolveCoreIndex(coreIndex)]!.get(pc >>> 0)?.tableIndex,
    invalidateBlock,
    invalidateCore,
    invalidateAll,
    setCoreState,
    runCore,
    runMultiCore,
  };
}

export { PAGE_SHIFT };
