import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  CCB_ATTENTION_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CPU_DISPATCH_MASK,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_TRAP,
  CpuIrSessionBuilder,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  compileCpuClusterToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  createCpuTrampoline,
  detectWasmTailCallSupport,
  instantiateCpuArtifact,
  instantiateCpuClusterArtifact,
  optimizeCpuBlock,
  selectTailCallRegs,
} from '../dist/index.js';

function createArena(layout) {
  const memory = new globalThis.WebAssembly.Memory({
    initial: layout.pageCount,
    maximum: layout.pageCount,
  });
  return { memory, views: createCpuArenaViews(memory.buffer) };
}

function makeLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'tailcall32',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', role: 'gpr', initial: 0 },
          { name: 'r1', type: 'u32', role: 'gpr', initial: 0 },
          { name: 'r2', type: 'u32', role: 'gpr', initial: 0 },
          { name: 'r3', type: 'u32', role: 'gpr', initial: 0 },
          { name: 'r4', type: 'u32', role: 'gpr', initial: 0 },
        ],
        flags: [{ name: 'Z', initial: 0 }],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'rom', size: 256 }],
    [],
  );
}

function noopCallbacks(overrides = {}) {
  return {
    mmioRead32: () => 0,
    mmioRead64: () => 0n,
    mmioWrite32: () => {},
    mmioWrite64: () => {},
    writePinDrive: () => {},
    readPinLevel: () => -1,
    trap: () => 0,
    memFill: () => 0,
    memCopy: () => 0,
    ...overrides,
  };
}

function setDispatch(views, core, pc, slot) {
  const idx = (pc >>> 1) & CPU_DISPATCH_MASK;
  const off32 = (core.dispatchTableOffset + idx * 8) >>> 2;
  views.u32[off32] = pc >>> 0;
  views.i32[off32 + 1] = slot;
}

test('Wasm return_call_indirect tail-call chaining passes 4 GPRs + cycles + insns across modules with exact Tier-0 parity', () => {
  assert.equal(detectWasmTailCallSupport(), true);
  const layout = makeLayout();
  const core = layout.cores[0];
  const abiRegs = selectTailCallRegs(core);
  assert.equal(abiRegs.length, 4);
  assert.deepEqual(
    abiRegs.map((i) => core.registers[i].name),
    ['r0', 'r1', 'r2', 'r3'],
  );

  const session = new CpuIrSessionBuilder();
  const code = new Uint8Array(64);
  // Block A @ pc=0: r0 += r2; r1 ^= r0; branch 4 (2 cycles)
  const blockA = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        const next0 = ir.addI32(ir.readReg('r0'), ir.readReg('r2'));
        ir.writeReg('r0', next0);
        ir.writeReg('r1', ir.xorI32(ir.readReg('r1'), next0));
        ir.branch(4);
        return { size: 4, cycles: 2 };
      },
    }),
  );
  // Block B @ pc=4: r3 -= 1; r4 += 1 (non-ABI reg); if (r3 != 0) branch 0 else branch 8 (3 cycles)
  const blockB = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code,
      codeBase: 4,
      codeLimit: 8,
      decodeInstruction(_pc, _c, _b, ir) {
        const next3 = ir.subI32(ir.readReg('r3'), ir.constI32(1));
        ir.writeReg('r3', next3);
        ir.writeReg('r4', ir.addI32(ir.readReg('r4'), ir.constI32(1)));
        ir.condBranch(ir.neI32(next3, ir.constI32(0)), 0, 8);
        return { size: 4, cycles: 3 };
      },
    }),
  );

  // Reference Tier-0
  const aRef = createArena(layout);
  const setupArena = (arena, iters, budget) => {
    arena.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 7;
    arena.views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x55aa;
    arena.views.u32[core.regByName.get('r2').byteOffset >>> 2] = 13;
    arena.views.u32[core.regByName.get('r3').byteOffset >>> 2] = iters;
    arena.views.u32[core.regByName.get('r4').byteOffset >>> 2] = 100;
    arena.views.u32[core.regByName.get('pc').byteOffset >>> 2] = 0;
    arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] = 0;
    arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = budget;
    arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
    arena.views.u32[(core.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = 0;
  };
  setupArena(aRef, 500, 100_000);
  const t0 = new Tier0Interpreter();
  const blocksByPc = new Map([
    [0, blockA],
    [4, blockB],
  ]);
  while (true) {
    const pc = aRef.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2];
    const blk = blocksByPc.get(pc);
    if (!blk || aRef.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] < blk.totalCycles)
      break;
    t0.runBlock(layout, aRef.views, blk, noopCallbacks(), false, false);
  }

  // Tail-call chained separate modules
  const artA = compileCpuBlocksToWasm(
    layout,
    0,
    [blockA],
    1,
    undefined,
    undefined,
    undefined,
    true,
  );
  const artB = compileCpuBlocksToWasm(
    layout,
    0,
    [blockB],
    1,
    undefined,
    undefined,
    undefined,
    true,
  );
  assert.ok(artA?.usesTailCall && artB?.usesTailCall);

  const aTail = createArena(layout);
  const table = new globalThis.WebAssembly.Table({ initial: 16, element: 'anyfunc' });
  const instA = instantiateCpuArtifact(artA, aTail.memory, noopCallbacks(), table);
  const instB = instantiateCpuArtifact(artB, aTail.memory, noopCallbacks(), table);
  assert.ok(instA.rawRunTailFn && instB.rawRunTailFn);
  table.set(1, instA.rawRunTailFn);
  table.set(2, instB.rawRunTailFn);
  setDispatch(aTail.views, core, 0, 1);
  setDispatch(aTail.views, core, 4, 2);

  const tramp = createCpuTrampoline(aTail.memory, table, core);
  assert.equal(tramp?.usesTailCall, true);

  setupArena(aTail, 500, 100_000);
  const exit = tramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1);
  assert.equal(exit, CPU_EXIT_QUANTUM_END);

  for (const name of ['r0', 'r1', 'r2', 'r3', 'r4', 'pc']) {
    const off = core.regByName.get(name).byteOffset >>> 2;
    assert.equal(aTail.views.u32[off], aRef.views.u32[off], `reg ${name} mismatch`);
  }
  assert.equal(
    aTail.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
    aRef.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
  );
  assert.equal(
    aTail.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3],
    aRef.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3],
  );

  // Verify clean exit when 0 < cyclesLeft < blockB.totalCycles (no infinite loop)
  setupArena(aTail, 500, 4); // Block A consumes 2 -> leaves 2 < 3 for Block B
  const exitRem = tramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1);
  assert.equal(exitRem, CPU_EXIT_QUANTUM_END);
  assert.equal(aTail.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 2);
  assert.equal(aTail.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2], 4);
  assert.equal(aTail.views.u32[core.regByName.get('r0').byteOffset >>> 2], 20);
});

test('Wasm tail-call chaining preserves slow MMIO & TRAP register coherence on ABI params r0..r3', () => {
  const layout = makeLayout();
  const core = layout.cores[0];
  const session = new CpuIrSessionBuilder();
  const code = new Uint8Array(64);

  // Block A @ pc=0: r0 = 42; branch 4
  const blockA = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.writeReg('r0', ir.constI32(42));
        ir.branch(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  // Block B @ pc=4: does slow MMIO read (callback reads & mutates r0 in Arena!), then TRAPs
  const blockB = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code,
      codeBase: 4,
      codeLimit: 8,
      decodeInstruction(_pc, _c, _b, ir) {
        const v = ir.load('bus', 4, ir.constI32(0x4000_0000));
        ir.writeReg('r1', ir.addI32(ir.readReg('r0'), v));
        ir.trap(9, ir.readReg('r1'), ir.constI32(0));
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const artA = compileCpuBlocksToWasm(
    layout,
    0,
    [blockA],
    1,
    undefined,
    undefined,
    undefined,
    true,
  );
  const artB = compileCpuBlocksToWasm(
    layout,
    0,
    [blockB],
    1,
    undefined,
    undefined,
    undefined,
    true,
  );
  const arena = createArena(layout);
  const table = new globalThis.WebAssembly.Table({ initial: 8, element: 'anyfunc' });
  let seenR0InMmio = -1;
  let seenTrapArg0 = -1;
  const cb = noopCallbacks({
    mmioRead32() {
      const r0Off = core.regByName.get('r0').byteOffset >>> 2;
      seenR0InMmio = arena.views.u32[r0Off];
      arena.views.u32[r0Off] = 100; // mutate r0 from JS MMIO callback!
      return 5;
    },
    trap(_id, arg0) {
      seenTrapArg0 = arg0;
      arena.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 999;
      arena.views.u32[core.regByName.get('pc').byteOffset >>> 2] = 0x20;
      return 0;
    },
  });
  const instA = instantiateCpuArtifact(artA, arena.memory, cb, table);
  const instB = instantiateCpuArtifact(artB, arena.memory, cb, table);
  table.set(1, instA.rawRunTailFn);
  table.set(2, instB.rawRunTailFn);
  setDispatch(arena.views, core, 0, 1);
  setDispatch(arena.views, core, 4, 2);

  arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 100;
  const tramp = createCpuTrampoline(arena.memory, table, core);
  const exit = tramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1);

  assert.equal(exit, CPU_EXIT_TRAP);
  assert.equal(seenR0InMmio, 42, 'JS MMIO callback must observe tail-passed r0 from Block A');
  assert.equal(seenTrapArg0, 105, 'Block B must reload r0=100 mutated by JS MMIO callback');
  assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 999);
  assert.equal(arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2], 0x20);
  void CPU_EXIT_ATTENTION;
});

test('Multi-function Wasm cluster batching (direct return_call) & superblock linearization benchmark vs legacy trampoline', () => {
  const layout = makeLayout();
  const core = layout.cores[0];
  const session = new CpuIrSessionBuilder();
  const code = new Uint8Array(64);

  // 4-block ping-pong loop: 0 -> 4 -> 8 -> 12 -> 0
  const blocks = [0, 4, 8, 12].map((pc, idx) =>
    optimizeCpuBlock(
      layout,
      buildCpuBlock(session, {
        layout,
        coreIndex: 0,
        entryPc: pc,
        code,
        codeBase: pc,
        codeLimit: pc + 4,
        decodeInstruction(_p, _c, _b, ir) {
          ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(idx + 1)));
          ir.writeReg('r1', ir.xorI32(ir.readReg('r1'), ir.readReg('r0')));
          ir.writeReg('r2', ir.addI32(ir.readReg('r2'), ir.constI32(3)));
          if (idx < 3) {
            ir.branch(pc + 4);
          } else {
            const n = ir.subI32(ir.readReg('r3'), ir.constI32(1));
            ir.writeReg('r3', n);
            ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, 16);
          }
          return { size: 4, cycles: 1 };
        },
      }),
    ),
  );

  // 1. Legacy call_indirect trampoline (separate modules)
  const legArena = createArena(layout);
  const legTable = new globalThis.WebAssembly.Table({ initial: 16, element: 'anyfunc' });
  blocks.forEach((b, idx) => {
    const art = compileCpuBlocksToWasm(layout, 0, [b], 1, undefined, undefined, undefined, false);
    const inst = instantiateCpuArtifact(art, legArena.memory, noopCallbacks());
    legTable.set(idx + 1, inst.rawRunFn);
    setDispatch(legArena.views, core, b.entryPc, idx + 1);
  });
  const legTramp = createCpuTrampoline(legArena.memory, legTable);

  // 2. Tail-call return_call_indirect trampoline (separate modules)
  const tcArena = createArena(layout);
  const tcTable = new globalThis.WebAssembly.Table({ initial: 16, element: 'anyfunc' });
  blocks.forEach((b, idx) => {
    const art = compileCpuBlocksToWasm(layout, 0, [b], 1, undefined, undefined, undefined, true);
    const inst = instantiateCpuArtifact(art, tcArena.memory, noopCallbacks(), tcTable);
    tcTable.set(idx + 1, inst.rawRunTailFn);
    setDispatch(tcArena.views, core, b.entryPc, idx + 1);
  });
  const tcTramp = createCpuTrampoline(tcArena.memory, tcTable, core);

  // 3. Multi-function Wasm cluster batching (direct intra-module return_call!)
  const clArena = createArena(layout);
  const clArt = compileCpuClusterToWasm(
    layout,
    0,
    blocks.map((b) => [b]),
  );
  assert.ok(clArt);
  const clInst = instantiateCpuClusterArtifact(clArt, clArena.memory, noopCallbacks());
  const clEntry0 = clInst.entries.get(0);
  assert.ok(clEntry0);

  // 4. Superblock-linearized single Tier-2 region (out-of-order input [0, 8, 12, 4])
  const linArena = createArena(layout);
  const linArt = compileCpuBlocksToWasm(layout, 0, [blocks[0], blocks[2], blocks[3], blocks[1]], 2);
  assert.ok(linArt);
  const linInst = instantiateCpuArtifact(linArt, linArena.memory, noopCallbacks());

  const runMode = (arena, fn, iters) => {
    arena.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0;
    arena.views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0;
    arena.views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0;
    arena.views.u32[core.regByName.get('r3').byteOffset >>> 2] = iters;
    arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] = 0;
    arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = iters * 4 + 100;
    arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  // Warmup
  runMode(legArena, () => legTramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1), 5000);
  runMode(tcArena, () => tcTramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1), 5000);
  runMode(clArena, () => clEntry0.run(), 5000);
  runMode(linArena, () => linInst.run(), 5000);

  const ITERS = 250_000;
  let legMs = Infinity;
  let tcMs = Infinity;
  let clMs = Infinity;
  let linMs = Infinity;
  for (let round = 0; round < 3; round++) {
    legMs = Math.min(
      legMs,
      runMode(
        legArena,
        () => legTramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1),
        ITERS,
      ),
    );
    tcMs = Math.min(
      tcMs,
      runMode(tcArena, () => tcTramp.runChain(core.ccbOffset, core.dispatchTableOffset, 1), ITERS),
    );
    clMs = Math.min(
      clMs,
      runMode(clArena, () => clEntry0.run(), ITERS),
    );
    linMs = Math.min(
      linMs,
      runMode(linArena, () => linInst.run(), ITERS),
    );
  }

  // Verify 100% bit-exact parity across all 4 execution modes
  for (const name of ['r0', 'r1', 'r2', 'r3', 'pc']) {
    const off = core.regByName.get(name).byteOffset >>> 2;
    const expected = legArena.views.u32[off];
    assert.equal(tcArena.views.u32[off], expected, `tailCall ${name} mismatch`);
    assert.equal(clArena.views.u32[off], expected, `cluster ${name} mismatch`);
    assert.equal(linArena.views.u32[off], expected, `linearized ${name} mismatch`);
  }
  const expInsns = legArena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3];
  assert.equal(tcArena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], expInsns);
  assert.equal(clArena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], expInsns);
  assert.equal(linArena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], expInsns);

  console.log(
    `[TailCall/Cluster/Superblock bench] 4-block x${ITERS} (1M transitions): legacyTramp=${legMs.toFixed(2)}ms tailCallIndirect=${tcMs.toFixed(2)}ms (${(legMs / Math.max(0.001, tcMs)).toFixed(2)}x) clusterDirectTail=${clMs.toFixed(2)}ms (${(legMs / Math.max(0.001, clMs)).toFixed(2)}x) linearizedT2=${linMs.toFixed(2)}ms (${(legMs / Math.max(0.001, linMs)).toFixed(2)}x)`,
  );
  assert.ok(
    tcMs < legMs,
    `expected tailCall (${tcMs.toFixed(2)}ms) < legacy (${legMs.toFixed(2)}ms)`,
  );
  assert.ok(
    clMs < legMs,
    `expected cluster (${clMs.toFixed(2)}ms) < legacy (${legMs.toFixed(2)}ms)`,
  );
});
