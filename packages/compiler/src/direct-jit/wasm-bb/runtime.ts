import {
  BLOCK_VOID,
  ByteWriter,
  OP_BR_IF,
  OP_END,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_EQ,
  OP_I32_LE_S,
  OP_I32_LT_S,
  OP_I32_NE,
  OP_I32_SHL,
  OP_I32_SHR_U,
  OP_I64_GE_S,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_RETURN,
  VAL_I32,
  WasmModuleBuilder,
} from '../wasm/encode.js';
import {
  BB_EXIT_DEADLINE,
  BB_EXIT_MISS,
  BB_EXIT_OK,
  BB_EXIT_QUANTUM_DONE,
  CORE_BUDGET_CYCLES_OFFSET,
  CORE_DISPATCH_CACHE_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_LAST_PAGE_TAG_OFFSET,
  CORE_PC_OFFSET,
  CORE_TIME_PS_OFFSET,
  CORE_TRAP_ADDR_OFFSET,
  DISPATCH_CACHE_ENTRIES,
  DISPATCH_CACHE_ENTRY_BYTES,
  DISPATCH_CACHE_MASK,
  HEADER_DEADLINE_PS_OFFSET,
  HEADER_EXIT_PC_OFFSET,
  HEADER_EXIT_REASON_OFFSET,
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

export interface WasmBlockSessionOptions {
  readonly initialTableCapacity?: number;
  readonly selfLoop?: boolean;
  readonly coreIndex?: number;
}

export interface WasmBlockSession {
  readonly backing: WasmBlockMemoryBacking;
  readonly layout: WasmBlockMemoryLayout;
  readonly table: WasmTableHandle;
  registerBlock(compiled: CompiledWasmBasicBlock): number;
  compileAndRegisterBlock(input: WasmBasicBlockInput): CompiledWasmBasicBlock;
  hasBlock(pc: number): boolean;
  getTableIndex(pc: number): number | undefined;
  invalidateBlock(pc: number): boolean;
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
}

function buildDispatchLoopWasm(
  layout: WasmBlockMemoryLayout,
  tableMinElements: number,
): Uint8Array {
  const builder = new WasmModuleBuilder();
  builder.importMemory('env', 'mem', layout.wasmPages);
  builder.importTable('env', 'table', tableMinElements);
  const stepTypeIndex = builder.addType([VAL_I32], [VAL_I32]);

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

  const fnIdx = builder.addFunction(
    [VAL_I32],
    [VAL_I32],
    [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
    w,
  );
  builder.exportFunction('runSingleCore', fnIdx);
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

  interface RegisteredEntry {
    readonly compiled: CompiledWasmBasicBlock;
    readonly tableIndex: number;
  }

  const blocks = new Map<number, RegisteredEntry>();
  const freeSlots: number[] = [];
  let nextSlot = 0;

  const seedDispatchCache = (pc: number, tableIndex: number, coreIndex?: number): void => {
    const slotOffset = ((pc >>> 1) & DISPATCH_CACHE_MASK) * DISPATCH_CACHE_ENTRY_BYTES;
    const start = coreIndex === undefined ? 0 : coreIndex;
    const end = coreIndex === undefined ? layout.coreCount : coreIndex + 1;
    for (let core = start; core < end; core++) {
      const ctxOffset = backing.coreContextOffset(core);
      const cachePtr = backing.view.getInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, true);
      backing.view.setInt32(cachePtr + slotOffset, pc | 0, true);
      backing.view.setInt32(cachePtr + slotOffset + 4, tableIndex, true);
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

  const registerBlock = (compiled: CompiledWasmBasicBlock): number => {
    const pc = compiled.entryPc >>> 0;
    const existing = blocks.get(pc);
    const tableIndex = existing ? existing.tableIndex : allocateSlot();

    const mod = new wasmApi.Module(compiled.wasmBytes);
    const instance = new wasmApi.Instance(mod, {
      env: { mem: backing.memory },
    });
    const stepFn = instance.exports.step;
    if (typeof stepFn !== 'function') {
      throw new Error(`Compiled block at 0x${pc.toString(16)} missing 'step' export`);
    }

    table.set(tableIndex, stepFn);
    blocks.set(pc, { compiled, tableIndex });
    seedDispatchCache(pc, tableIndex, boundCore);
    return tableIndex;
  };

  const compileAndRegisterBlock = (input: WasmBasicBlockInput): CompiledWasmBasicBlock => {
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
    registerBlock(compiled.block);
    return compiled.block;
  };

  const invalidateBlock = (pc: number): boolean => {
    const key = pc >>> 0;
    const entry = blocks.get(key);
    if (!entry) return false;
    blocks.delete(key);
    table.set(entry.tableIndex, null);
    freeSlots.push(entry.tableIndex);
    const slotOffset = ((key >>> 1) & DISPATCH_CACHE_MASK) * DISPATCH_CACHE_ENTRY_BYTES;
    const start = boundCore ?? 0;
    const end = boundCore === undefined ? layout.coreCount : boundCore + 1;
    for (let core = start; core < end; core++) {
      const ctxOffset = backing.coreContextOffset(core);
      const cachePtr = backing.view.getInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, true);
      if (backing.view.getInt32(cachePtr + slotOffset, true) >>> 0 === key) {
        backing.view.setInt32(cachePtr + slotOffset, -1, true);
        backing.view.setInt32(cachePtr + slotOffset + 4, -1, true);
      }
    }
    return true;
  };

  const invalidateAll = (): void => {
    for (const entry of blocks.values()) {
      table.set(entry.tableIndex, null);
      freeSlots.push(entry.tableIndex);
    }
    blocks.clear();
    if (boundCore === undefined) {
      backing.resetDispatchCache();
    } else {
      const ctxOffset = backing.coreContextOffset(boundCore);
      const cachePtr = backing.view.getInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, true);
      for (let i = 0; i < DISPATCH_CACHE_ENTRIES; i++) {
        const off = cachePtr + i * DISPATCH_CACHE_ENTRY_BYTES;
        backing.view.setInt32(off, -1, true);
        backing.view.setInt32(off + 4, -1, true);
      }
    }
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
      const existing = blocks.get(missPc);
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
        registerBlock(resolved);
      } else {
        compileAndRegisterBlock(resolved);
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
    hasBlock: (pc) => blocks.has(pc >>> 0),
    getTableIndex: (pc) => blocks.get(pc >>> 0)?.tableIndex,
    invalidateBlock,
    invalidateAll,
    setCoreState,
    runCore,
  };
}

export { PAGE_SHIFT };
