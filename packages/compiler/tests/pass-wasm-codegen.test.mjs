import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_TRAP,
  CPU_WASM_MODULE_BUDGET,
  CPU_WASM_TIER2_BUDGET_SYNC,
  CpuIrSessionBuilder,
  CpuOp,
  IR_STRIDE,
  PIN_CONNECTED_AND_LEVEL_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  instantiateCpuArtifact,
  optimizeCpuBlock,
  verifyCpuBlock,
} from '../dist/index.js';

function createArena(layout, cyclesLeft = 500, cyclePs = 1000) {
  const memory = new globalThis.WebAssembly.Memory({
    initial: layout.pageCount,
    maximum: layout.pageCount,
  });
  const views = createCpuArenaViews(memory.buffer);
  for (const core of layout.cores) {
    const ccb = core.ccbOffset;
    views.u32[(ccb + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs;
    views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft;
    views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3] = BigInt(cyclesLeft) * BigInt(cyclePs);
    views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
    for (const reg of core.registers) {
      if (reg.constZero || reg.aliasBaseIndex >= 0) continue;
      if (reg.type === 'u32') views.u32[reg.byteOffset >>> 2] = Number(reg.initial ?? 0) >>> 0;
      else if (reg.type === 'u64') views.i64[reg.byteOffset >>> 3] = BigInt(reg.initial ?? 0);
      else if (reg.type === 'f32') views.f32[reg.byteOffset >>> 2] = Number(reg.initial ?? 0);
      else if (reg.type === 'f64') views.f64[reg.byteOffset >>> 3] = Number(reg.initial ?? 0);
      else if (reg.type === 'u8') views.u8[reg.byteOffset] = Number(reg.initial ?? 0) & 0xff;
      else if (reg.type === 'u16')
        views.dv.setUint16(reg.byteOffset, Number(reg.initial ?? 0) & 0xffff, true);
    }
    for (const flag of core.flags) {
      views.u8[flag.byteOffset] = flag.initial ?? 0;
    }
  }
  return { memory, views };
}

function mapTlbPage(views, space, virtPageBase, memArenaOffset, writable = true) {
  const idx = (virtPageBase >>> space.pageBits) & (space.tlbEntries - 1);
  const entry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
  views.u32[(entry + TLB_READ_TAG_OFF) >>> 2] = virtPageBase >>> 0;
  views.u32[(entry + TLB_WRITE_TAG_OFF) >>> 2] = writable ? virtPageBase >>> 0 : 0xffff_ffff;
  views.i32[(entry + TLB_ARENA_DELTA_OFF) >>> 2] = (memArenaOffset - virtPageBase) | 0;
}

function makeCallbacks(overrides = {}) {
  const noop = () => 0;
  return {
    mmioRead32: noop,
    mmioRead64: () => 0n,
    mmioWrite32: () => {},
    mmioWrite64: () => {},
    writePinDrive: () => {},
    readPinLevel: () => -1,
    trap: noop,
    memFill: noop,
    memCopy: noop,
    ...overrides,
  };
}

function makeTestLayout({ direct = false } = {}) {
  const space = direct
    ? {
        name: 'bus',
        addressBits: 16,
        pageBits: 10,
        directSlice: { memory: 'ram', offset: 0, size: 0x1000, writable: true, executable: false },
        staticRanges: [
          { base: 0, size: 0x1000, memory: 'ram', offset: 0, writable: true, executable: false },
        ],
      }
    : {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        staticRanges: [
          {
            base: 0x2000_0000,
            size: 0x1000,
            memory: 'ram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      };
  return computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'wasm-codegen-test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'r3', type: 'u32', initial: 0 },
          { name: 'x0', type: 'u64', initial: 0n },
          { name: 'x1', type: 'u64', initial: 0n },
          { name: 's0', type: 'f32', initial: 0 },
          { name: 'd0', type: 'f64', initial: 0 },
          { name: 'b0', type: 'u8', initial: 0 },
          { name: 'w0', type: 'u16', initial: 0 },
          { name: 'zr', type: 'u32', constZero: true, initial: 0 },
        ],
        flags: [
          { name: 'Z', initial: 0 },
          { name: 'N', initial: 0 },
          { name: 'C', initial: 0 },
        ],
      },
    ],
    [space],
    [{ name: 'ram', size: 0x1000 }],
    ['PA0'],
  );
}

function runTier0Region(layout, views, blockByPc, startPc, cb, maxSteps = 500) {
  const interp = new Tier0Interpreter();
  const ccb = layout.cores[0].ccbOffset;
  let pc = startPc >>> 0;
  let exit = CPU_EXIT_QUANTUM_END;
  for (let step = 0; step < maxSteps; step++) {
    const blk = blockByPc.get(pc);
    if (!blk || views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] < blk.totalCycles) break;
    exit = interp.runBlock(layout, views, blk, cb, false, false);
    pc = views.u32[(ccb + CCB_PC_OFF) >>> 2] >>> 0;
    if (exit !== CPU_EXIT_QUANTUM_END) break;
  }
  return exit;
}

function runTier1Region(layout, memory, views, artByPc, startPc, cb, maxSteps = 500) {
  const ccb = layout.cores[0].ccbOffset;
  const instByPc = new Map();
  for (const [pc, art] of artByPc) {
    instByPc.set(pc, instantiateCpuArtifact(art, memory, cb));
  }
  let pc = startPc >>> 0;
  let exit = CPU_EXIT_QUANTUM_END;
  for (let step = 0; step < maxSteps; step++) {
    const inst = instByPc.get(pc);
    if (!inst) break;
    exit = inst.run();
    pc = views.u32[(ccb + CCB_PC_OFF) >>> 2] >>> 0;
    if (exit !== CPU_EXIT_QUANTUM_END) break;
  }
  return exit;
}

function snapshotState(layout, views) {
  const core = layout.cores[0];
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  const regs = {};
  for (const r of core.registers) {
    if (r.constZero || r.aliasBaseIndex >= 0) continue;
    if (r.type === 'u32') regs[r.name] = views.u32[r.byteOffset >>> 2];
    else if (r.type === 'u64') regs[r.name] = views.i64[r.byteOffset >>> 3];
    else if (r.type === 'f32') regs[r.name] = views.u32[r.byteOffset >>> 2];
    else if (r.type === 'f64') regs[r.name] = views.i64[r.byteOffset >>> 3];
    else if (r.type === 'u8') regs[r.name] = views.u8[r.byteOffset];
    else if (r.type === 'u16') regs[r.name] = views.dv.getUint16(r.byteOffset, true);
  }
  const flags = core.flags.map((f) => views.u8[f.byteOffset]);
  const ram = Array.from(views.u8.subarray(ramOff, ramOff + 128));
  const ccb = core.ccbOffset;
  return {
    regs,
    flags,
    ram,
    pc: views.u32[(ccb + CCB_PC_OFF) >>> 2],
    cyclesLeft: views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
    insnCount: views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3],
  };
}

function buildManualBlock(layout, entryPc, buildFn, { optimize = false } = {}) {
  const session = new CpuIrSessionBuilder();
  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc,
    code: new Uint8Array(64),
    codeBase: entryPc,
    codeLimit: entryPc + 4,
    maxInstructions: 1,
    decodeInstruction(pc, _c, _b, ir) {
      return buildFn(pc, ir);
    },
  });
  verifyCpuBlock(layout, raw);
  return optimize ? optimizeCpuBlock(layout, raw) : raw;
}

test('cross-block SSA pooling & direct constant inlining shrink multi-block wasmBytes dramatically', () => {
  const layout = makeTestLayout({ direct: true });
  const makeChainBlocks = (count) => {
    const blocks = [];
    for (let i = 0; i < count; i++) {
      const pc = i * 4;
      const nextPc = i + 1 < count ? (i + 1) * 4 : 0x400;
      const blk = buildManualBlock(layout, pc, (_pc, ir) => {
        const a = ir.addI32(ir.readReg('r0'), ir.constI32((i + 1) * 3));
        const b = ir.xorI32(a, ir.constI32(0x100 + i));
        const f = ir.addF32(ir.readReg('s0'), ir.constF32(1.25 + i));
        const d = ir.addF64(ir.readReg('d0'), ir.constF64(0.5 + i));
        const q = ir.addI64(ir.readReg('x0'), ir.constI64(BigInt(i + 7)));
        ir.writeReg('r0', b);
        ir.writeReg('s0', f);
        ir.writeReg('d0', d);
        ir.writeReg('x0', q);
        ir.store('bus', 4, ir.constI32((i * 4) & 0x7f), b);
        ir.branch(nextPc);
        return { size: 4, cycles: 2 };
      });
      blocks.push(blk);
    }
    return blocks;
  };

  // N=24 chain must fit comfortably inside strict 3840B module budget via pooling & const inlining
  const blocks24 = makeChainBlocks(24);
  const art24 = compileCpuBlocksToWasm(
    layout,
    0,
    blocks24,
    2,
    undefined,
    undefined,
    CPU_WASM_MODULE_BUDGET,
  );
  assert.ok(
    art24,
    'N=24 chain must fit inside strict 3840B module budget via pooling & const inlining',
  );
  assert.ok(
    art24.wasmBytes < CPU_WASM_MODULE_BUDGET,
    `expected N=24 wasmBytes < ${CPU_WASM_MODULE_BUDGET}, got ${art24.wasmBytes}`,
  );

  // N=64 chain must stay far below 64 KB sync budget
  const blocks64 = makeChainBlocks(64);
  const art64 = compileCpuBlocksToWasm(
    layout,
    0,
    blocks64,
    2,
    undefined,
    undefined,
    CPU_WASM_TIER2_BUDGET_SYNC,
  );
  assert.ok(art64, 'N=64 chain must compile cleanly');
  assert.ok(
    art64.wasmBytes < 16384,
    `expected N=64 wasmBytes < 16384 (far below 64KB), got ${art64.wasmBytes}`,
  );

  // Intra-block long chain (80 sequential ops with constants) stays compact (< 1500B) via slot recycling
  const deepBlk = buildManualBlock(layout, 0, (_pc, ir) => {
    let v = ir.readReg('r0');
    for (let k = 0; k < 80; k++) {
      v = ir.addI32(v, ir.constI32(k + 1));
    }
    ir.writeReg('r0', v);
    ir.fallthrough(4);
    return { size: 4, cycles: 1 };
  });
  const deepArt = compileCpuBlocksToWasm(layout, 0, [deepBlk], 1);
  assert.ok(deepArt);
  assert.ok(
    deepArt.wasmBytes < 1500,
    `expected 80-op deep block < 1500B with local recycling & const inlining, got ${deepArt.wasmBytes}`,
  );

  // Verify N=24 Tier-2 execution matches Tier-0 exactly
  const a0 = createArena(layout, 200);
  const a2 = createArena(layout, 200);
  const map24 = new Map(blocks24.map((b) => [b.entryPc, b]));
  const exit0 = runTier0Region(layout, a0.views, map24, 0, makeCallbacks());
  const exit2 = instantiateCpuArtifact(art24, a2.memory, makeCallbacks()).run();
  assert.equal(exit2, exit0);
  assert.deepEqual(snapshotState(layout, a2.views), snapshotState(layout, a0.views));
});

test('nested IF/ELSE liveness soundness preserves outer SSA values across arms & inner blocks', () => {
  const layout = makeTestLayout({ direct: true });
  const cases = [
    { r0: 1, r1: 1, r2: 1 },
    { r0: 1, r1: 0, r2: 1 },
    { r0: 0, r1: 1, r2: 0 },
    { r0: 0, r1: 0, r2: 0 },
  ];

  // Unoptimized block to ensure local recycling actively runs on IF/ELSE temporaries
  const blk = buildManualBlock(layout, 0, (_pc, ir) => {
    const outerA = ir.addI32(ir.readReg('r0'), ir.constI32(100));
    const outerB = ir.addI32(ir.readReg('r1'), ir.constI32(200));
    const outerC = ir.addI64(ir.readReg('x0'), ir.constI64(0x1_0000_0005n));
    const outerCond = ir.neI32(ir.readReg('r0'), ir.constI32(0));

    ir.if(
      outerCond,
      () => {
        // Burn many i32/i64 temps inside true arm before using outerB in ELSE!
        let t = ir.addI32(outerA, ir.constI32(1));
        for (let k = 0; k < 10; k++) {
          t = ir.xorI32(t, ir.constI32(k * 17 + 3));
        }
        const innerVal = ir.addI32(t, ir.constI32(7));
        const c1 = ir.neI32(ir.readReg('r1'), ir.constI32(0));
        ir.if(
          c1,
          () => {
            const c2 = ir.neI32(ir.readReg('r2'), ir.constI32(0));
            ir.if(
              c2,
              () => {
                // Depth 3 reads outerA & innerVal (defined at depth 0 and depth 1)
                ir.writeReg('r3', ir.addI32(outerA, innerVal));
              },
              () => {
                ir.writeReg('r3', ir.subI32(innerVal, outerA));
              },
            );
            // Burn more temps in depth 1 after depth 2 END_IF; innerVal must STILL be intact!
            let s = ir.constI32(9);
            for (let k = 0; k < 6; k++) s = ir.addI32(s, ir.constI32(k + 1));
            ir.writeReg('r2', ir.addI32(innerVal, s));
          },
          () => {
            ir.writeReg('x1', ir.addI64(outerC, ir.constI64(99n)));
            ir.writeReg('r3', ir.addI32(outerA, ir.constI32(55)));
          },
        );
        // Overwrite r0/r1 registers inside arm while outerB must still hold pre-IF value in ELSE!
        ir.writeReg('r0', ir.constI32(0xdead));
      },
      () => {
        // Burn temps first inside ELSE arm, then read outerB and outerC
        let scratch = ir.constI32(3);
        for (let k = 0; k < 12; k++) {
          scratch = ir.mulI32(scratch, ir.constI32(3));
        }
        ir.writeReg('r0', ir.constI32(0xbeef));
        ir.writeReg('r3', ir.addI32(outerB, scratch));
        ir.writeReg('x1', ir.subI64(outerC, ir.constI64(123n)));
      },
    );

    // After END_IF: outerA must STILL be valid!
    ir.writeReg('r1', ir.addI32(outerA, ir.constI32(42)));
    ir.fallthrough(4);
    return { size: 4, cycles: 3 };
  });

  const art1 = compileCpuBlocksToWasm(layout, 0, [blk], 1);
  assert.ok(art1);

  for (const tc of cases) {
    const a0 = createArena(layout, 50);
    const a1 = createArena(layout, 50);
    for (const views of [a0.views, a1.views]) {
      const core = layout.cores[0];
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = tc.r0;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = tc.r1;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = tc.r2;
      views.i64[core.regByName.get('x0').byteOffset >>> 3] = 0x5555n;
    }
    const exit0 = new Tier0Interpreter().runBlock(
      layout,
      a0.views,
      blk,
      makeCallbacks(),
      false,
      false,
    );
    const exit1 = instantiateCpuArtifact(art1, a1.memory, makeCallbacks()).run();
    assert.equal(exit1, exit0);
    assert.deepEqual(snapshotState(layout, a1.views), snapshotState(layout, a0.views));
  }
});

test('constant operands in SELECT, STORE (RAM/TLB/MMIO-IC), TRAP, WRITE_PIN, COPY, ATOMIC_CMPSWAP, and unused defs', () => {
  const layout = makeTestLayout({ direct: false });
  const bus = layout.spaceByName.get('bus');

  // Build an inline MMIO write fragment that captures written dataValId + 1 into r2
  const fragSession = new CpuIrSessionBuilder();
  fragSession.resetForBlock(layout, 0);
  const av = fragSession.constI32(0x4000_0010);
  const dv = fragSession.constI32(0);
  fragSession.writeReg('r2', fragSession.addI32(dv, fragSession.constI32(1)));
  const fragSnap = fragSession.snapshotInlineFragment();

  const mmioProfiles = new Map([
    [
      0,
      {
        addr: 0x4000_0010,
        spaceIndex: bus.index,
        width: 4,
        isWrite: true,
        sitePc: 0,
        inline: {
          tape: fragSnap.tape,
          valKinds: fragSnap.valKinds,
          f64Pool: fragSnap.f64Pool,
          addrValId: av.id,
          dataValId: dv.id,
          resultValId: -1,
        },
      },
    ],
  ]);

  // Block 0: constant operands in SELECT, COPY-of-CONST, STORE (staticRange, TLB, MMIO-IC, bigEndian), ATOMIC_CMPSWAP (used & unused result), unused LOAD
  const blk0 = buildManualBlock(layout, 0, (_pc, ir) => {
    const cI32 = ir.constI32(42);
    const cI64 = ir.constI64(0x1234_5678_9abc_def0n);
    const cF32 = ir.constF32(3.5);
    const cF64 = ir.constF64(-6.25);

    // Transitive COPY of constants (explicitly constructed via raw tape below or ir-builder)
    const selI32 = ir.select(ir.readReg('r0'), ir.constI32(111), ir.constI32(222));
    const selF64 = ir.select(ir.readReg('r0'), cF64, ir.constF64(9.5));
    const selI64 = ir.select(ir.readReg('r0'), cI64, ir.constI64(-5n));
    const selF32 = ir.select(ir.readReg('r0'), cF32, ir.constF32(-1.5));
    ir.writeReg('r1', selI32);
    ir.writeReg('d0', selF64);
    ir.writeReg('x0', selI64);
    ir.writeReg('s0', selF32);

    // StaticRange const-addr + const-val store, plus big-endian const-val store
    ir.store('bus', 4, ir.constI32(0x2000_0000), cI32);
    ir.store('bus', 2, ir.constI32(0x2000_0004), ir.constI32(0x1234), true);
    ir.store('bus', 8, ir.constI32(0x2000_0008), cI64);

    // Soft-TLB dynamic addr store with const val
    ir.store('bus', 4, ir.addI32(ir.constI32(0x2000_0010), ir.readReg('zr')), ir.constI32(0x55aa));

    // MMIO-IC write with const address & const value 42 (must hit inline MMIO fragment -> r2 = 43)
    ir.store('bus', 4, ir.constI32(0x4000_0010), cI32);

    // Unused LOAD & unused READ_REG (must emit OP_DROP cleanly without allocating a local)
    ir.load('bus', 4, ir.constI32(0x2000_0000), false);
    ir.readReg('r1');

    // ATOMIC_CMPSWAP with unused result AND constant addr/expected/replacement
    ir.atomicCmpswap('bus', 4, ir.constI32(0x2000_0000), ir.constI32(42), ir.constI32(77));
    // ATOMIC_CMPSWAP with used result
    const prev = ir.atomicCmpswap(
      'bus',
      4,
      ir.constI32(0x2000_0000),
      ir.constI32(77),
      ir.constI32(88),
    );
    ir.writeReg('r3', prev);

    ir.condBranch(ir.constI32(1), 4, 8);
    return { size: 4, cycles: 5 };
  });

  // Also test explicit COPY of constants (i32, i64, f32, f64) inside raw IR tape
  const copyBlk = buildManualBlock(layout, 4, (_pc, ir) => {
    const c1 = ir.constI32(10);
    const c2 = ir.constI64(20n);
    const c3 = ir.constF32(1.5);
    const c4 = ir.constF64(2.5);
    ir.writeReg('r0', ir.addI32(c1, ir.constI32(5)));
    ir.writeReg('x1', ir.addI64(c2, ir.constI64(3n)));
    ir.writeReg('s0', ir.addF32(c3, ir.constF32(0.5)));
    ir.writeReg('d0', ir.addF64(c4, ir.constF64(0.5)));
    ir.writePinDrive('PA0', ir.constI32(1), 50);
    ir.branch(8);
    return { size: 4, cycles: 2 };
  });
  // Inject a COPY of CONST_I32 in copyBlk tape to verify COPY-of-const elision directly
  const mutTape = copyBlk.tape.slice();
  const mutKinds = new Uint8Array(copyBlk.valKinds.length + 1);
  mutKinds.set(copyBlk.valKinds);
  const copyValId = copyBlk.valCount;
  // Find first ADD_I32 and rewrite its argA to a COPY of c1
  const extraOps = [];
  for (let i = 0; i < copyBlk.opCount; i++) {
    const b = i * IR_STRIDE;
    const op = mutTape[b];
    if (op === CpuOp.ADD_I32) {
      extraOps.push(CpuOp.COPY, copyValId, mutTape[b + 2], 0, 0);
      extraOps.push(op, mutTape[b + 1], copyValId, mutTape[b + 3], mutTape[b + 4]);
    } else {
      extraOps.push(op, mutTape[b + 1], mutTape[b + 2], mutTape[b + 3], mutTape[b + 4]);
    }
  }
  const patchedCopyBlk = {
    ...copyBlk,
    tape: new Int32Array(extraOps),
    opCount: extraOps.length / IR_STRIDE,
    valCount: copyBlk.valCount + 1,
    valKinds: mutKinds,
  };
  verifyCpuBlock(layout, patchedCopyBlk);

  // Block 8: TRAP with constant args
  const trapBlk = buildManualBlock(layout, 8, (_pc, ir) => {
    ir.trap(9, ir.constI32(314), ir.constI32(271));
    return { size: 4, cycles: 1 };
  });

  const artRegion = compileCpuBlocksToWasm(
    layout,
    0,
    [blk0, patchedCopyBlk],
    2,
    undefined,
    mmioProfiles,
  );
  const artTrap = compileCpuBlocksToWasm(layout, 0, [trapBlk], 1);
  assert.ok(artRegion && artTrap);

  const a0 = createArena(layout, 50);
  const a2 = createArena(layout, 50);
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  mapTlbPage(a0.views, bus, 0x2000_0000, ramOff, true);
  mapTlbPage(a2.views, bus, 0x2000_0000, ramOff, true);
  for (const views of [a0.views, a2.views]) {
    views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 1;
    views.i32[(layout.pinByName.get('PA0').arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] =
      0x8000_0000 | 0;
  }

  let slowMmioWrites0 = 0;
  let slowMmioWrites2 = 0;
  const pins0 = [];
  const pins2 = [];
  const exit0 = runTier0Region(
    layout,
    a0.views,
    new Map([
      [0, blk0],
      [4, patchedCopyBlk],
    ]),
    0,
    makeCallbacks({
      mmioWrite32: (_space, addr, _width, val) => {
        slowMmioWrites0++;
        if (addr === 0x4000_0010) {
          a0.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2] = (val + 1) >>> 0;
        }
      },
      writePinDrive: (idx, lvl) => pins0.push([idx, lvl]),
    }),
  );
  const exit2 = instantiateCpuArtifact(
    artRegion,
    a2.memory,
    makeCallbacks({
      mmioWrite32: () => slowMmioWrites2++,
      writePinDrive: (idx, lvl) => pins2.push([idx, lvl]),
    }),
  ).run();

  assert.equal(exit0, CPU_EXIT_PIN_FLUSH);
  assert.equal(exit2, CPU_EXIT_PIN_FLUSH);
  assert.equal(slowMmioWrites0, 1);
  assert.equal(slowMmioWrites2, 0, 'const MMIO-IC write must inline');
  assert.deepEqual(pins2, pins0);
  assert.deepEqual(snapshotState(layout, a2.views), snapshotState(layout, a0.views));
  assert.equal(a2.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2], 43);
  assert.equal(a2.views.u32[layout.cores[0].regByName.get('r3').byteOffset >>> 2], 77);
  assert.equal(a2.views.u32[ramOff >>> 2], 88);

  // Verify TRAP with constant arg0 & arg1
  const t0 = createArena(layout, 20);
  const t1 = createArena(layout, 20);
  const trapCalls0 = [];
  const trapCalls1 = [];
  assert.equal(
    new Tier0Interpreter().runBlock(
      layout,
      t0.views,
      trapBlk,
      makeCallbacks({ trap: (id, a0Arg, a1Arg) => (trapCalls0.push([id, a0Arg, a1Arg]), 2) }),
      false,
      false,
    ),
    CPU_EXIT_TRAP,
  );
  assert.equal(
    instantiateCpuArtifact(
      artTrap,
      t1.memory,
      makeCallbacks({ trap: (id, a0Arg, a1Arg) => (trapCalls1.push([id, a0Arg, a1Arg]), 2) }),
    ).run(),
    CPU_EXIT_TRAP,
  );
  assert.deepEqual(trapCalls1, [[9, 314, 271]]);
  assert.deepEqual(trapCalls1, trapCalls0);
  assert.deepEqual(snapshotState(layout, t1.views), snapshotState(layout, t0.views));
});

test('100-case randomized multi-block & IF/ELSE differential fuzzer (Tier-0 === Tier-1 === Tier-2 Wasm)', () => {
  const layout = makeTestLayout({ direct: true });
  let seed = 0x2026_1218;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randInt = (n) => Math.floor(rng() * n);
  const gprs = ['r0', 'r1', 'r2', 'r3'];

  for (let tc = 0; tc < 100; tc++) {
    const numBlocks = 3 + randInt(5); // 3..7 blocks
    const optimize = tc % 2 === 1;
    const blocks = [];

    for (let bIdx = 0; bIdx < numBlocks; bIdx++) {
      const entryPc = bIdx * 4;
      const blk = buildManualBlock(
        layout,
        entryPc,
        (_pc, ir) => {
          const emitRandBody = (depth, outerVals) => {
            const steps = 2 + randInt(4);
            const locals = [...outerVals];
            for (let s = 0; s < steps; s++) {
              const kindRoll = randInt(10);
              if (kindRoll < 4) {
                const a =
                  locals.length > 0 && randInt(2) === 0
                    ? locals[randInt(locals.length)]
                    : ir.readReg(gprs[randInt(4)]);
                const b =
                  randInt(2) === 0
                    ? ir.constI32((randInt(256) - 128) | 0)
                    : ir.readReg(gprs[randInt(4)]);
                const opChoice = randInt(5);
                const v =
                  opChoice === 0
                    ? ir.addI32(a, b)
                    : opChoice === 1
                      ? ir.subI32(a, b)
                      : opChoice === 2
                        ? ir.xorI32(a, b)
                        : opChoice === 3
                          ? ir.mulI32(a, b)
                          : ir.select(ir.neI32(a, ir.constI32(0)), a, b);
                locals.push(v);
                ir.writeReg(gprs[randInt(4)], v);
              } else if (kindRoll < 6) {
                const x = ir.addI64(ir.readReg('x0'), ir.constI64(BigInt(randInt(100) + 1)));
                const y = ir.xorI64(x, ir.readReg('x1'));
                ir.writeReg('x0', x);
                ir.writeReg('x1', y);
                locals.push(ir.wrapI64ToI32(y));
              } else if (kindRoll < 8) {
                const f = ir.addF32(ir.readReg('s0'), ir.constF32(0.5 + randInt(4)));
                const d = ir.subF64(ir.readReg('d0'), ir.constF64(0.25 + randInt(3)));
                ir.writeReg('s0', f);
                ir.writeReg('d0', d);
              } else if (kindRoll === 8) {
                const addr = ir.constI32((randInt(16) * 4) & 0x3f);
                const cur = ir.load('bus', 4, addr, false);
                const next = ir.addI32(cur, ir.constI32(1 + randInt(7)));
                ir.store('bus', 4, addr, next);
                locals.push(next);
              } else if (depth < 2) {
                const preVal = ir.addI32(
                  ir.readReg(gprs[randInt(4)]),
                  ir.constI32(13 + randInt(19)),
                );
                const cond = ir.ltUI32(
                  ir.andI32(ir.readReg(gprs[randInt(4)]), ir.constI32(3)),
                  ir.constI32(2),
                );
                ir.if(
                  cond,
                  () => {
                    emitRandBody(depth + 1, [...locals, preVal]);
                    ir.writeReg(gprs[randInt(4)], preVal);
                  },
                  () => {
                    emitRandBody(depth + 1, [...locals, preVal]);
                    ir.writeReg(gprs[randInt(4)], ir.xorI32(preVal, ir.constI32(0x5a)));
                  },
                );
                locals.push(preVal);
              }
            }
          };

          emitRandBody(0, []);

          // Terminator: mix of forward branches, conditional branches, bounded backedges, and region exit
          if (bIdx === numBlocks - 1) {
            const backTarget = randInt(numBlocks) * 4;
            ir.condBranch(ir.ltUI32(ir.readReg('r0'), ir.constI32(10)), backTarget, numBlocks * 4);
          } else {
            const t1 = (bIdx + 1) * 4;
            const t2 = (randInt(numBlocks - bIdx) + bIdx) * 4;
            if (randInt(2) === 0) {
              ir.branch(t1);
            } else {
              ir.condBranch(ir.andI32(ir.readReg('r1'), ir.constI32(1)), t1, t2);
            }
          }
          return { size: 4, cycles: 1 + randInt(3) };
        },
        { optimize },
      );
      blocks.push(blk);
    }

    const blockByPc = new Map(blocks.map((b) => [b.entryPc, b]));
    const artByPc = new Map();
    for (const blk of blocks) {
      const a1 = compileCpuBlocksToWasm(layout, 0, [blk], 1);
      assert.ok(a1, `case ${tc} Tier-1 block ${blk.entryPc} must compile`);
      artByPc.set(blk.entryPc, a1);
    }
    const art2 = compileCpuBlocksToWasm(layout, 0, blocks, 2);
    assert.ok(art2, `case ${tc} Tier-2 region must compile`);

    const initRegs = [randInt(20), randInt(20), randInt(20), randInt(20)];
    const cycles = 20 + randInt(40);

    const a0 = createArena(layout, cycles);
    const a1 = createArena(layout, cycles);
    const a2 = createArena(layout, cycles);
    const core = layout.cores[0];
    for (const { views } of [a0, a1, a2]) {
      for (let i = 0; i < 4; i++) {
        views.u32[core.regByName.get(gprs[i]).byteOffset >>> 2] = initRegs[i];
      }
    }

    const cb = makeCallbacks();
    const exit0 = runTier0Region(layout, a0.views, blockByPc, 0, cb);
    const exit1 = runTier1Region(layout, a1.memory, a1.views, artByPc, 0, cb);
    const exit2 = instantiateCpuArtifact(art2, a2.memory, cb).run();

    assert.equal(exit1, exit0, `case ${tc}: Tier-1 exit mismatch`);
    assert.equal(exit2, exit0, `case ${tc}: Tier-2 exit mismatch`);

    const s0 = snapshotState(layout, a0.views);
    const s1 = snapshotState(layout, a1.views);
    const s2 = snapshotState(layout, a2.views);
    assert.deepEqual(s1, s0, `case ${tc}: Tier-1 state mismatch`);
    assert.deepEqual(s2, s0, `case ${tc}: Tier-2 state mismatch`);
  }
});
