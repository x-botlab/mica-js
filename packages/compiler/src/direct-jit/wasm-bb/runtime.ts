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
  OP_I64_EXTEND_I32_U,
  OP_I64_GE_S,
  OP_I64_LT_S,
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
  BB_EXIT_TRAP_SYNC,
  CORE_BUDGET_CYCLES_OFFSET,
  CORE_CTX_STRIDE,
  CORE_CYCLE_PS_OFFSET,
  CORE_DISPATCH_CACHE_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_LAST_PAGE_TAG_OFFSET,
  CORE_PC_OFFSET,
  CORE_TIME_PS_OFFSET,
  CORE_TRAP_ADDR_OFFSET,
  DISPATCH_CACHE_ENTRY_BYTES,
  DISPATCH_CACHE_MASK,
  HEADER_DEADLINE_PS_OFFSET,
  HEADER_EXIT_CORE_OFFSET,
  HEADER_EXIT_PC_OFFSET,
  HEADER_EXIT_REASON_OFFSET,
  HEADER_LAST_CORE_OFFSET,
  HEADER_QUANTUM_PS_OFFSET,
  PAGE_SHIFT,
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

function emitRunMultiCoreQuantumFunction(
  builder: WasmModuleBuilder,
  layout: WasmBlockMemoryLayout,
  runSingleCoreFnIdx: number,
): number {
  const coreCount = layout.coreCount;
  const allCoresMask = coreCount >= 32 ? -1 : (1 << coreCount) - 1;
  const w = new ByteWriter(1024);

  // Params
  const activeMask = 0;
  const lastCore = 1;
  // Locals
  const syncWaitMask = 2;
  const bestCore = 3;
  const bestTimePs = 4;
  const bestCtx = 5;
  const i = 6;
  const core = 7;
  const ctx = 8;
  const coreTimePs = 9;
  const outerDeadlinePs = 10;
  const quantumPs = 11;
  const sliceCapPs = 12;
  const cyclePs = 13;
  const preCycles = 14;
  const postCycles = 15;
  const status = 16;
  const eligibleMask = 17;
  const waitMinCore = 18;
  const waitMinTimePs = 19;
  const waitMask = 20;
  const sliceTargetPs = 21;
  const budget64 = 22;

  const localTypes: readonly ValType[] = [
    VAL_I32, // 2: syncWaitMask
    VAL_I32, // 3: bestCore
    VAL_I64, // 4: bestTimePs
    VAL_I32, // 5: bestCtx
    VAL_I32, // 6: i
    VAL_I32, // 7: core
    VAL_I32, // 8: ctx
    VAL_I64, // 9: coreTimePs
    VAL_I64, // 10: outerDeadlinePs
    VAL_I64, // 11: quantumPs
    VAL_I64, // 12: sliceCapPs
    VAL_I64, // 13: cyclePs
    VAL_I64, // 14: preCycles
    VAL_I64, // 15: postCycles
    VAL_I32, // 16: status
    VAL_I32, // 17: eligibleMask
    VAL_I32, // 18: waitMinCore
    VAL_I64, // 19: waitMinTimePs
    VAL_I32, // 20: waitMask
    VAL_I64, // 21: sliceTargetPs
    VAL_I64, // 22: budget64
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

  const emitLoadCoreCtx = (coreLocal: number, targetCtxLocal: number): void => {
    w.i32Const(layout.coreContextsOffset);
    w.u8(OP_LOCAL_GET);
    w.u32(coreLocal);
    w.i32Const(CORE_CTX_STRIDE);
    w.u8(OP_I32_MUL);
    w.u8(OP_I32_ADD);
    w.u8(OP_LOCAL_SET);
    w.u32(targetCtxLocal);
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

  // Mask activeMask and normalize lastCore into [0, coreCount - 1]
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.i32Const(allCoresMask);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(activeMask);

  w.u8(OP_LOCAL_GET);
  w.u32(lastCore);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_LOCAL_GET);
  w.u32(lastCore);
  w.i32Const(coreCount);
  w.u8(OP_I32_GE_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(coreCount - 1);
  w.u8(OP_LOCAL_SET);
  w.u32(lastCore);
  w.u8(OP_END);

  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(syncWaitMask);

  // Outer round-robin earliest-time scheduler loop
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  // Default sliceCapPs = outerDeadlinePs; waitMinCore = -1;
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceCapPs);
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(waitMinCore);

  // If syncWaitMask !== 0, find earliest sync-waiting core
  w.u8(OP_LOCAL_GET);
  w.u32(activeMask);
  w.u8(OP_LOCAL_GET);
  w.u32(syncWaitMask);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_TEE);
  w.u32(waitMask);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.u8(OP_LOCAL_SET);
  w.u32(waitMinTimePs);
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
  emitLoadCoreCtx(core, ctx);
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
  w.u8(OP_END); // end wait loop

  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinTimePs);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceCapPs);
  w.u8(OP_END);
  w.u8(OP_END); // end if waitMask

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

  // Pick earliest eligible core with coreTimePs < sliceCapPs in (lastCore + 1..coreCount) order
  w.i32Const(-1);
  w.u8(OP_LOCAL_SET);
  w.u32(bestCore);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_LOCAL_SET);
  w.u32(bestTimePs);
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
  emitLoadCoreCtx(core, ctx);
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
  w.u8(OP_END); // end pick loop

  // If no eligible core has coreTimePs < sliceCapPs:
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(lastCore);
  w.i32Store(HEADER_LAST_CORE_OFFSET);

  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // All remaining cores caught up to waitMinTimePs -> service waitMinCore's sync trap
  emitLoadCoreCtx(waitMinCore, ctx);
  w.i32Const(layout.headerOffset);
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.i32Store(HEADER_EXIT_REASON_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(waitMinCore);
  w.i32Store(HEADER_EXIT_CORE_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(ctx);
  w.i32Load(CORE_PC_OFFSET);
  w.i32Store(HEADER_EXIT_PC_OFFSET);
  w.i32Const(BB_EXIT_TRAP_SYNC);
  w.u8(OP_RETURN);
  w.u8(OP_ELSE);
  // All active cores reached >= outerDeadlinePs
  w.i32Const(layout.headerOffset);
  w.i32Const(BB_EXIT_DEADLINE);
  w.i32Store(HEADER_EXIT_REASON_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(lastCore);
  w.i32Store(HEADER_EXIT_CORE_OFFSET);
  w.i32Const(layout.headerOffset);
  w.i32Const(0);
  w.i32Store(HEADER_EXIT_PC_OFFSET);
  w.i32Const(BB_EXIT_DEADLINE);
  w.u8(OP_RETURN);
  w.u8(OP_END);
  w.u8(OP_END); // end if bestCore < 0

  // Compute budgetCycles = clamp(1, 0x3fffffff, (min(sliceCapPs, bestTimePs + quantumPs) - bestTimePs) / cyclePs)
  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i32Load(CORE_CYCLE_PS_OFFSET);
  w.u8(OP_I64_EXTEND_I32_U);
  w.u8(OP_LOCAL_TEE);
  w.u32(cyclePs);
  w.i64Const(1n);
  w.u8(OP_I64_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i64Const(1n);
  w.u8(OP_LOCAL_SET);
  w.u32(cyclePs);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(bestTimePs);
  w.u8(OP_LOCAL_GET);
  w.u32(quantumPs);
  w.u8(OP_I64_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(sliceTargetPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceTargetPs);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
  w.u8(OP_I64_LT_S);
  w.u8(OP_SELECT);
  w.u8(OP_LOCAL_SET);
  w.u32(sliceTargetPs);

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

  // Set bestCtx.budgetCycles, hard deadlinePs = sliceCapPs, record preCycles, and runSingleCore(bestCtx)
  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.u8(OP_LOCAL_GET);
  w.u32(budget64);
  w.u8(OP_I32_WRAP_I64);
  w.i32Store(CORE_BUDGET_CYCLES_OFFSET);

  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(sliceCapPs);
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

  // Update lastCore iff bestCore actually retired cycles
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

  // Normalize handled statuses -> BB_EXIT_OK to continue loop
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
  w.u8(OP_LOCAL_GET);
  w.u32(preCycles);
  w.u8(OP_LOCAL_GET);
  w.u32(postCycles);
  w.u8(OP_I64_LT_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_LOCAL_SET);
  w.u32(status);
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

  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Const(BB_EXIT_OK);
  w.u8(OP_I32_EQ);
  w.u8(OP_BR_IF);
  w.u32(0); // continue outer scheduler loop
  w.u8(OP_END); // end outer scheduler loop

  // Unhandled exit (BB_EXIT_MISS, zero-progress BB_EXIT_DEADLINE, MMIO/SMC/WFI/FAULT trap)
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(outerDeadlinePs);
  w.i64Store(HEADER_DEADLINE_PS_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(lastCore);
  w.i32Store(HEADER_LAST_CORE_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(status);
  w.i32Store(HEADER_EXIT_REASON_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCore);
  w.i32Store(HEADER_EXIT_CORE_OFFSET);
  w.i32Const(layout.headerOffset);
  w.u8(OP_LOCAL_GET);
  w.u32(bestCtx);
  w.i32Load(CORE_PC_OFFSET);
  w.i32Store(HEADER_EXIT_PC_OFFSET);
  w.u8(OP_LOCAL_GET);
  w.u32(status);

  return builder.addFunction([VAL_I32, VAL_I32], [VAL_I32], localTypes, w);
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

  const runMultiCoreFnIdx = emitRunMultiCoreQuantumFunction(builder, layout, runSingleCoreFnIdx);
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
  ) => number;

  interface RegisteredEntry {
    readonly compiled: CompiledWasmBasicBlock;
    readonly tableIndex: number;
  }

  const blocksByCore = Array.from(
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

  const seedDispatchCache = (pc: number, tableIndex: number, coreIndex: number): void => {
    const slotOffset = ((pc >>> 1) & DISPATCH_CACHE_MASK) * DISPATCH_CACHE_ENTRY_BYTES;
    const ctxOffset = backing.coreContextOffset(coreIndex);
    const cachePtr = backing.view.getInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, true);
    backing.view.setInt32(cachePtr + slotOffset, pc | 0, true);
    backing.view.setInt32(cachePtr + slotOffset + 4, tableIndex, true);
  };

  const clearDispatchCacheSlot = (pc: number, coreIndex: number): void => {
    const key = pc >>> 0;
    const slotOffset = ((key >>> 1) & DISPATCH_CACHE_MASK) * DISPATCH_CACHE_ENTRY_BYTES;
    const ctxOffset = backing.coreContextOffset(coreIndex);
    const cachePtr = backing.view.getInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, true);
    if (backing.view.getInt32(cachePtr + slotOffset, true) >>> 0 === key) {
      backing.view.setInt32(cachePtr + slotOffset, -1, true);
      backing.view.setInt32(cachePtr + slotOffset + 4, -1, true);
    }
  };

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

  const compileAndRegisterBlock = (
    input: WasmBasicBlockInput,
    coreIndex?: number,
  ): CompiledWasmBasicBlock => {
    const opt = optimizeWasmBasicBlock(input);
    if (!opt.ok) {
      throw new Error(
        `Failed to optimize wasm-bb block at 0x${(input.entryPc >>> 0).toString(16)}: ${opt.reason}`,
      );
    }
    const compiled = compileWasmBasicBlock(opt.block, layout, {
      selfLoop: options.selfLoop === true,
    });
    if (!compiled.ok) {
      throw new Error(
        `Failed to compile wasm-bb block at 0x${(input.entryPc >>> 0).toString(16)}: ${compiled.reason}`,
      );
    }
    registerBlock(compiled.block, coreIndex);
    return compiled.block;
  };

  const compileStandaloneStep = (
    compiled: CompiledWasmBasicBlock,
  ): ((coreCtxOffset: number) => number) => instantiateStep(compiled);

  const invalidateBlockForCore = (key: number, targetCore: number): boolean => {
    const coreBlocks = blocksByCore[targetCore]!;
    const entry = coreBlocks.get(key);
    if (!entry) return false;
    coreBlocks.delete(key);
    table.set(entry.tableIndex, null);
    freeSlots.push(entry.tableIndex);
    clearDispatchCacheSlot(key, targetCore);
    return true;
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
    const coreBlocks = blocksByCore[targetCore]!;
    for (const entry of coreBlocks.values()) {
      table.set(entry.tableIndex, null);
      freeSlots.push(entry.tableIndex);
    }
    coreBlocks.clear();
    backing.resetDispatchCache(targetCore);
  };

  const invalidateAll = (): void => {
    for (let core = 0; core < layout.coreCount; core++) {
      const coreBlocks = blocksByCore[core]!;
      for (const entry of coreBlocks.values()) {
        table.set(entry.tableIndex, null);
        freeSlots.push(entry.tableIndex);
      }
      coreBlocks.clear();
    }
    backing.resetDispatchCache();
  };

  const setCoreState = (coreIndex: number, pc: number, timePs: bigint): void => {
    const ctxOffset = backing.coreContextOffset(coreIndex);
    backing.view.setInt32(ctxOffset + CORE_PC_OFFSET, pc | 0, true);
    backing.view.setBigInt64(ctxOffset + CORE_TIME_PS_OFFSET, timePs, true);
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
        const trapAddr = backing.view.getInt32(ctxOffset + CORE_TRAP_ADDR_OFFSET, true) >>> 0;
        const trapPageTag = backing.view.getInt32(ctxOffset + CORE_LAST_PAGE_TAG_OFFSET, true);
        return {
          exitReason: status,
          exitPc,
          timePs,
          executedCycles,
          remainingBudgetCycles,
          blocksCompiled,
          dispatches,
          trapAddr,
          trapPageTag,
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

    let lastCore = runOpts.lastCore;
    let blocksCompiled = 0;
    let dispatches = 0;

    while (true) {
      dispatches++;
      const status = runMultiCoreQuantumWasm(runOpts.activeCoreMask, lastCore);
      lastCore = backing.getHeaderLastCore();

      if (status !== BB_EXIT_MISS) {
        const exitCore = backing.getHeaderExitCore();
        const exitPc = backing.getHeaderExitPc() >>> 0;
        let trapAddr = 0;
        let trapPageTag = 0;
        if (exitCore >= 0 && exitCore < layout.coreCount) {
          const ctxOffset = backing.coreContextOffset(exitCore);
          trapAddr = backing.view.getInt32(ctxOffset + CORE_TRAP_ADDR_OFFSET, true) >>> 0;
          trapPageTag = backing.view.getInt32(ctxOffset + CORE_LAST_PAGE_TAG_OFFSET, true);
        }
        return {
          exitReason: status,
          exitCore,
          exitPc,
          lastCore,
          blocksCompiled,
          dispatches,
          trapAddr,
          trapPageTag,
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
