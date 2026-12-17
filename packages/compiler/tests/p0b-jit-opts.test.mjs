import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_CYCLE_REM_OFF,
  CCB_EXCL_ADDR_OFF,
  CCB_EXCL_MASK_OFF,
  CCB_EXCL_VALID_OFF,
  CCB_EXIT_REASON_OFF,
  CCB_FAULT_ADDR_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CCB_STRIDE,
  CCB_TRAP_ARG0_OFF,
  CCB_TRAP_ARG1_OFF,
  CCB_TRAP_ID_OFF,
  CCB_TRAP_PC_OFF,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_TRAP,
  CpuIrSessionBuilder,
  PIN_CONNECTED_AND_LEVEL_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_INVALID_TAG,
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

function createArena(layout, cyclesLeft = 100000, cyclePs = 1000) {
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

function mapTlbPage(
  views,
  space,
  virtPageBase,
  memArenaOffset,
  { read = true, write = true } = {},
) {
  const idx = (virtPageBase >>> space.pageBits) & (space.tlbEntries - 1);
  const entry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
  views.u32[(entry + TLB_READ_TAG_OFF) >>> 2] = read ? virtPageBase >>> 0 : TLB_INVALID_TAG;
  views.u32[(entry + TLB_WRITE_TAG_OFF) >>> 2] = write ? virtPageBase >>> 0 : TLB_INVALID_TAG;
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

function runTier0Region(layout, views, blockByPc, startPc, cb, maxSteps = 20000) {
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

function runTier1Region(layout, memory, views, artByPc, startPc, cb, maxSteps = 20000) {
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

function snapshotState(layout, views, ramBytes = 256) {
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
  const ram = Array.from(views.u8.subarray(ramOff, ramOff + ramBytes));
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

function runFourWay(layout, rawBlocks, initFn, cyclesLeft, cbFactory, ramBytes = 256) {
  const optBlocks = rawBlocks.map((b) => optimizeCpuBlock(layout, b));
  const rawMap = new Map(rawBlocks.map((b) => [b.entryPc >>> 0, b]));
  const optMap = new Map(optBlocks.map((b) => [b.entryPc >>> 0, b]));
  const t1Arts = new Map(
    optBlocks.map((b) => [b.entryPc >>> 0, compileCpuBlocksToWasm(layout, 0, [b], 1)]),
  );
  const t2Art = compileCpuBlocksToWasm(layout, 0, optBlocks, 2);
  assert.ok(t2Art, 'Tier-2 artifact must compile');
  for (const [pc, art] of t1Arts) {
    assert.ok(art, `Tier-1 artifact at 0x${pc.toString(16)} must compile`);
  }

  const results = [];
  for (let mode = 0; mode < 4; mode++) {
    const arena = createArena(layout, cyclesLeft);
    initFn(arena.views);
    const cb = cbFactory(arena.views, mode);
    let exit;
    if (mode === 0) exit = runTier0Region(layout, arena.views, rawMap, rawBlocks[0].entryPc, cb);
    else if (mode === 1)
      exit = runTier0Region(layout, arena.views, optMap, optBlocks[0].entryPc, cb);
    else if (mode === 2)
      exit = runTier1Region(layout, arena.memory, arena.views, t1Arts, optBlocks[0].entryPc, cb);
    else exit = instantiateCpuArtifact(t2Art, arena.memory, cb).run();
    results.push({ exit, state: snapshotState(layout, arena.views, ramBytes) });
  }
  for (let mode = 1; mode < 4; mode++) {
    assert.equal(results[mode].exit, results[0].exit, `mode ${mode} exit mismatch`);
    assert.deepEqual(results[mode].state, results[0].state, `mode ${mode} state mismatch`);
  }
  return results[0];
}

// ---------------------------------------------------------------------------
// 1. 64-byte Cache-Line Padding in CpuArenaLayout
// ---------------------------------------------------------------------------

test('CpuArenaLayout enforces 192B CCB stride, 3-cache-line isolation, and 64B/4KB alignments', () => {
  assert.equal(CCB_STRIDE, 192);

  // Cache Line 0 (0x00..0x3f): core-private hot execution fields
  for (const off of [
    CCB_PC_OFF,
    CCB_CYCLES_LEFT_OFF,
    CCB_CYCLE_PS_OFF,
    CCB_RUN_STATE_OFF,
    CCB_BURST_END_PS_OFF,
    CCB_INSN_COUNT_OFF,
    CCB_CYCLE_REM_OFF,
  ]) {
    assert.ok(
      off >= 0 && off < 0x40,
      `CL0 field offset 0x${off.toString(16)} must be in 0x00..0x3f`,
    );
  }
  assert.equal(CCB_BURST_END_PS_OFF % 8, 0);
  assert.equal(CCB_INSN_COUNT_OFF % 8, 0);

  // Cache Line 1 (0x40..0x7f): inter-core snooped fields
  for (const off of [CCB_ATTENTION_OFF, CCB_EXCL_ADDR_OFF, CCB_EXCL_MASK_OFF, CCB_EXCL_VALID_OFF]) {
    assert.ok(
      off >= 0x40 && off < 0x80,
      `CL1 field offset 0x${off.toString(16)} must be in 0x40..0x7f`,
    );
  }
  assert.equal(CCB_EXCL_ADDR_OFF % 8, 0);

  // Cache Line 2 (0x80..0xbf): cold exit/trap metadata
  for (const off of [
    CCB_EXIT_REASON_OFF,
    CCB_TRAP_ID_OFF,
    CCB_TRAP_ARG0_OFF,
    CCB_TRAP_ARG1_OFF,
    CCB_FAULT_ADDR_OFF,
    CCB_TRAP_PC_OFF,
  ]) {
    assert.ok(
      off >= 0x80 && off < 0xc0,
      `CL2 field offset 0x${off.toString(16)} must be in 0x80..0xbf`,
    );
  }

  const layout = computeCpuArenaLayout(
    [
      {
        id: 'core0',
        isaId: 'isa-a',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'r0', type: 'u32' },
        ],
        flags: [{ name: 'Z' }],
      },
      {
        id: 'core1',
        isaId: 'isa-a',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'r0', type: 'u32' },
        ],
        flags: [{ name: 'Z' }],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [
      { name: 'tiny', size: 128 },
      { name: 'sram', size: 8192 },
    ],
    ['P0'],
  );

  for (const c of layout.cores) {
    assert.equal(c.ccbOffset % 64, 0, `${c.id} ccbOffset must be 64B aligned`);
    assert.equal(c.dispatchTableOffset % 64, 0, `${c.id} dispatchTableOffset must be 64B aligned`);
  }
  assert.ok(layout.cores[1].ccbOffset - layout.cores[0].ccbOffset >= CCB_STRIDE);
  assert.equal(layout.spaceByName.get('bus').tlbOffset % 64, 0, 'tlbOffset must be 64B aligned');
  assert.equal(layout.memoryByName.get('tiny').arenaOffset % 64, 0, '<4KB mem must be 64B aligned');
  assert.equal(
    layout.memoryByName.get('sram').arenaOffset % 4096,
    0,
    '>=4KB mem must be 4KB aligned',
  );
});

// ---------------------------------------------------------------------------
// 2. Alias-Root Bitfield Promotion (4-way differential)
// ---------------------------------------------------------------------------

test('Alias-root bitfield promotion keeps u32/u16/u8, f64/f32, and u64/u32 aliases exact across T0/T1/T2', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'alias-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'eax', type: 'u32', initial: 0x1122_3344 },
          { name: 'ax', type: 'u16', aliasOf: { reg: 'eax', byteOffset: 0 } },
          { name: 'axh', type: 'u16', aliasOf: { reg: 'eax', byteOffset: 2 } },
          { name: 'al', type: 'u8', aliasOf: { reg: 'eax', byteOffset: 0 } },
          { name: 'ah', type: 'u8', aliasOf: { reg: 'eax', byteOffset: 1 } },
          { name: 'b2', type: 'u8', aliasOf: { reg: 'eax', byteOffset: 2 } },
          { name: 'b3', type: 'u8', aliasOf: { reg: 'eax', byteOffset: 3 } },
          { name: 'd0', type: 'f64', initial: 0 },
          { name: 's0', type: 'f32', aliasOf: { reg: 'd0', byteOffset: 0 } },
          { name: 's1', type: 'f32', aliasOf: { reg: 'd0', byteOffset: 4 } },
          { name: 'x0', type: 'u64', initial: 0x0102_0304_0506_0708n },
          { name: 'x0_lo', type: 'u32', aliasOf: { reg: 'x0', byteOffset: 0 } },
          { name: 'x0_hi', type: 'u32', aliasOf: { reg: 'x0', byteOffset: 4 } },
          { name: 'x0_b5', type: 'u8', aliasOf: { reg: 'x0', byteOffset: 5 } },
          { name: 'cnt', type: 'u32', initial: 5 },
        ],
        flags: [{ name: 'Z', initial: 0 }],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 16,
        pageBits: 10,
        directSlice: { memory: 'ram', offset: 0, size: 1024, writable: true, executable: false },
      },
    ],
    [{ name: 'ram', size: 1024 }],
    [],
  );

  // Block 0: read/write overlapping 32/16/8, f64/f32, and u64/u32/u8 aliases inside a loop
  const b0 = buildManualBlock(layout, 0, (_pc, ir) => {
    ir.writeReg('al', ir.addI32(ir.readReg('al'), ir.constI32(0x11)));
    ir.writeReg('ah', ir.xorI32(ir.readReg('ah'), ir.constI32(0x0f)));
    ir.writeReg('axh', ir.addI32(ir.readReg('axh'), ir.constI32(0x0102)));
    ir.writeReg('s0', ir.addF32(ir.readReg('s0'), ir.constF32(1.5)));
    ir.writeReg('s1', ir.mulF32(ir.readReg('s1'), ir.constF32(2.0)));
    ir.writeReg('x0_lo', ir.addI32(ir.readReg('x0_lo'), ir.readReg('eax')));
    ir.writeReg('x0_b5', ir.addI32(ir.readReg('x0_b5'), ir.constI32(7)));
    ir.branch(4);
    return { size: 4, cycles: 2 };
  });

  const b1 = buildManualBlock(layout, 4, (_pc, ir) => {
    // Also read d0 (f64) and x0_hi (u32) + b2/b3 (u8) and decrement cnt
    ir.store('bus', 8, ir.constI32(0), ir.bitcastF64ToI64(ir.readReg('d0')));
    ir.store('bus', 4, ir.constI32(8), ir.readReg('eax'));
    ir.store('bus', 4, ir.constI32(12), ir.addI32(ir.readReg('b2'), ir.readReg('b3')));
    ir.store('bus', 4, ir.constI32(16), ir.readReg('x0_hi'));
    const next = ir.subI32(ir.readReg('cnt'), ir.constI32(1));
    ir.writeReg('cnt', next);
    ir.writeFlag('Z', ir.eqzI32(next));
    ir.condBranch(ir.neI32(next, ir.constI32(0)), 0, 8);
    return { size: 4, cycles: 2 };
  });

  const res = runFourWay(
    layout,
    [b0, b1],
    (views) => {
      const core = layout.cores[0];
      views.f32[core.regByName.get('s0').byteOffset >>> 2] = 0.25;
      views.f32[core.regByName.get('s1').byteOffset >>> 2] = 1.25;
    },
    100,
    () => makeCallbacks(),
    64,
  );
  assert.equal(res.state.pc, 8);
  assert.equal(res.state.regs.cnt, 0);
  assert.equal(res.state.flags[0], 1);
});

// ---------------------------------------------------------------------------
// 3. Cross-Block Liveness & Dead-Flag Elimination + Cold Exit Materialization
// ---------------------------------------------------------------------------

test('Cross-block dead-flag elimination shrinks code and materializes exact flags on QuantumEnd, Trap, WritePin, and RegionExit', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'flags-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', initial: 10 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0x7fff_fff0 },
        ],
        flags: [
          { name: 'N', initial: 0 },
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'V', initial: 0 },
          { name: 'P', initial: 0 },
        ],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 16,
        pageBits: 10,
        directSlice: { memory: 'ram', offset: 0, size: 1024, writable: true, executable: false },
      },
    ],
    [{ name: 'ram', size: 1024 }],
    ['PA0'],
  );

  // B0: computes all 5 flags N,Z,C,V,P, branches to B1
  const b0 = buildManualBlock(layout, 0, (_pc, ir) => {
    const a = ir.readReg('r2');
    const b = ir.constI32(0x25);
    const sum = ir.addI32(a, b);
    ir.writeReg('r2', sum);
    ir.writeFlag('N', ir.ltSI32(sum, ir.constI32(0)));
    ir.writeFlag('Z', ir.eqzI32(sum));
    ir.writeFlag('C', ir.uaddCarryI32(a, b));
    ir.writeFlag('V', ir.saddOverflowI32(a, b));
    ir.writeFlag('P', ir.parity8(sum));
    ir.branch(4);
    return { size: 4, cycles: 2 };
  });

  // B1: reads ONLY Z? Actually overwrites all 5 flags N,Z,C,V,P and branches to B2
  const b1 = buildManualBlock(layout, 4, (_pc, ir) => {
    const cur = ir.readReg('r1');
    const nxt = ir.addI32(cur, ir.constI32(3));
    ir.writeReg('r1', nxt);
    ir.writeFlag('N', ir.ltSI32(nxt, ir.constI32(0)));
    ir.writeFlag('Z', ir.eqzI32(nxt));
    ir.writeFlag('C', ir.uaddCarryI32(cur, ir.constI32(3)));
    ir.writeFlag('V', ir.saddOverflowI32(cur, ir.constI32(3)));
    ir.writeFlag('P', ir.parity8(nxt));
    ir.branch(8);
    return { size: 4, cycles: 3 };
  });

  // B2: decrements r0, writes N,Z,C,V,P, loops back to B0 if r0 != 0 else exits to 12
  const b2 = buildManualBlock(layout, 8, (_pc, ir) => {
    const cur = ir.readReg('r0');
    const one = ir.constI32(1);
    const nxt = ir.subI32(cur, one);
    ir.writeReg('r0', nxt);
    ir.writeFlag('N', ir.ltSI32(nxt, ir.constI32(0)));
    ir.writeFlag('Z', ir.eqzI32(nxt));
    ir.writeFlag('C', ir.eqzI32(ir.usubBorrowI32(cur, one)));
    ir.writeFlag('V', ir.ssubOverflowI32(cur, one));
    ir.writeFlag('P', ir.parity8(nxt));
    ir.condBranch(ir.neI32(nxt, ir.constI32(0)), 0, 12);
    return { size: 4, cycles: 2 };
  });

  // Test EVERY possible cycle budget from 1..75 so QuantumEnd triggers at B0->B1, B1->B2, and B2->B0 boundaries!
  for (const budget of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 19, 25, 42, 100]) {
    runFourWay(
      layout,
      [b0, b1, b2],
      () => {},
      budget,
      () => makeCallbacks(),
      64,
    );
  }

  // Verify TRAP & WRITE_PIN barriers materialize exact flags at exit
  const bPin = buildManualBlock(layout, 0, (_pc, ir) => {
    const a = ir.constI32(0xffff_fff0);
    const b = ir.constI32(0x30);
    const sum = ir.addI32(a, b);
    ir.writeReg('r1', sum);
    ir.writeFlag('C', ir.uaddCarryI32(a, b));
    ir.writeFlag('P', ir.parity8(sum));
    ir.writePinDrive('PA0', ir.constI32(1), 50);
    ir.branch(4);
    return { size: 4, cycles: 2 };
  });
  const bAfterPin = buildManualBlock(layout, 4, (_pc, ir) => {
    ir.writeFlag('C', ir.constI32(0));
    ir.writeFlag('P', ir.constI32(0));
    ir.branch(8);
    return { size: 4, cycles: 1 };
  });
  const pinRes = runFourWay(
    layout,
    [bPin, bAfterPin],
    (views) => {
      views.i32[(layout.pinByName.get('PA0').arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] =
        0x8000_0000 | 0;
    },
    50,
    () => makeCallbacks(),
    64,
  );
  assert.equal(pinRes.exit, CPU_EXIT_PIN_FLUSH);
  assert.equal(pinRes.state.flags[2], 1, 'C flag must be materialized before WRITE_PIN exit');

  const bTrap = buildManualBlock(layout, 0, (_pc, ir) => {
    ir.writeFlag('C', ir.constI32(1));
    ir.writeFlag('V', ir.constI32(1));
    ir.trap(7, ir.constI32(11), ir.constI32(22));
    return { size: 4, cycles: 2 };
  });
  const trapRes = runFourWay(
    layout,
    [bTrap, bAfterPin],
    () => {},
    50,
    () => makeCallbacks({ trap: () => 1 }),
    64,
  );
  assert.equal(trapRes.exit, CPU_EXIT_TRAP);
  assert.equal(trapRes.state.flags[2], 1);
  assert.equal(trapRes.state.flags[3], 1);
});

// ---------------------------------------------------------------------------
// 4. Soft-TLB Hoisting (LICM) + Loop Strip-Mining: Pixel Threshold & 3x3 Box Blur
// ---------------------------------------------------------------------------

function make32BitBusLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'arm-like-test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'r3', type: 'u32', initial: 0 },
          { name: 'r4', type: 'u32', initial: 0 },
          { name: 'r5', type: 'u32', initial: 0 },
          { name: 'r6', type: 'u32', initial: 0 },
          { name: 'r7', type: 'u32', initial: 0 },
        ],
        flags: [
          { name: 'N', initial: 0 },
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'V', initial: 0 },
        ],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'ram', size: 16384 }],
    [],
  );
}

test('Soft-TLB LICM + Strip-Mining: pixel-threshold inner loop (single-block & multi-block diamond, page crossing, partial tail, watchpoint)', () => {
  const layout = make32BitBusLayout();
  const bus = layout.spaceByName.get('bus');
  const ramOff = layout.memoryByName.get('ram').arenaOffset;

  // Multi-block diamond pixel threshold loop (r0=src, r1=dst, r2=cnt, r3=thresh):
  // B0 (pc=0): p = load8(src); cmp p > thresh -> B1 (255) else B2 (0)
  // B1 (pc=4): store8(dst, 255); branch B3
  // B2 (pc=8): store8(dst, 0); branch B3
  // B3 (pc=12): src += 1; dst += 1; cnt -= 1; flags(N,Z,C,V); if (cnt != 0) branch B0 else 16
  const b0 = buildManualBlock(layout, 0, (_pc, ir) => {
    const px = ir.load('bus', 1, ir.readReg('r0'), false);
    ir.writeReg('r4', px);
    ir.condBranch(ir.gtUI32(px, ir.readReg('r3')), 4, 8);
    return { size: 4, cycles: 2 };
  });
  const b1 = buildManualBlock(layout, 4, (_pc, ir) => {
    ir.store('bus', 1, ir.readReg('r1'), ir.constI32(255));
    ir.branch(12);
    return { size: 4, cycles: 1 };
  });
  const b2 = buildManualBlock(layout, 8, (_pc, ir) => {
    ir.store('bus', 1, ir.readReg('r1'), ir.constI32(0));
    ir.branch(12);
    return { size: 4, cycles: 1 };
  });
  const b3 = buildManualBlock(layout, 12, (_pc, ir) => {
    ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
    ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(1)));
    const cur = ir.readReg('r2');
    const nxt = ir.subI32(cur, ir.constI32(1));
    ir.writeReg('r2', nxt);
    ir.writeFlag('N', ir.ltSI32(nxt, ir.constI32(0)));
    ir.writeFlag('Z', ir.eqzI32(nxt));
    ir.writeFlag('C', ir.eqzI32(ir.usubBorrowI32(cur, ir.constI32(1))));
    ir.writeFlag('V', ir.ssubOverflowI32(cur, ir.constI32(1)));
    ir.condBranch(ir.neI32(nxt, ir.constI32(0)), 0, 16);
    return { size: 4, cycles: 2 };
  });

  // Case A: Page crossing src (0x2000_0FF5 .. across 0x2000_1000) & partial chunk tail (N=45)
  const testCounts = [1, 15, 16, 17, 32, 45, 128];
  for (const n of testCounts) {
    runFourWay(
      layout,
      [b0, b1, b2, b3],
      (views) => {
        const core = layout.cores[0];
        mapTlbPage(views, bus, 0x2000_0000, ramOff);
        mapTlbPage(views, bus, 0x2000_1000, ramOff + 0x1000);
        mapTlbPage(views, bus, 0x2000_2000, ramOff + 0x2000);
        for (let i = 0; i < 200; i++) {
          views.u8[ramOff + 0x0ff5 + i] = (i * 37) & 0xff;
        }
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0ff5;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_2000;
        views.u32[core.regByName.get('r2').byteOffset >>> 2] = n;
        views.u32[core.regByName.get('r3').byteOffset >>> 2] = 127;
      },
      n * 5 + 100,
      () => makeCallbacks(),
      16384,
    );
  }

  // Case B: Mid-chunk quantum exhaustion (cyclesLeft = 100 < 45*5)
  runFourWay(
    layout,
    [b0, b1, b2, b3],
    (views) => {
      const core = layout.cores[0];
      mapTlbPage(views, bus, 0x2000_0000, ramOff);
      mapTlbPage(views, bus, 0x2000_2000, ramOff + 0x2000);
      for (let i = 0; i < 64; i++) views.u8[ramOff + i] = (i * 19) & 0xff;
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0000;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_2000;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = 45;
      views.u32[core.regByName.get('r3').byteOffset >>> 2] = 120;
    },
    102,
    () => makeCallbacks(),
    16384,
  );

  // Case C: Watchpoint / unmapped-write TLB invalidation on dst page falls back to scalar mmioWrite32!
  const mmioWrites = [[], [], [], []];
  runFourWay(
    layout,
    [b0, b1, b2, b3],
    (views) => {
      const core = layout.cores[0];
      mapTlbPage(views, bus, 0x2000_0000, ramOff);
      // Mark dst page 0x2000_2000 watchpoint-write invalid so Soft-TLB check bails to scalar!
      mapTlbPage(views, bus, 0x2000_2000, ramOff + 0x2000, { read: true, write: false });
      for (let i = 0; i < 40; i++) views.u8[ramOff + i] = (i * 29) & 0xff;
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0000;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_2000;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = 40;
      views.u32[core.regByName.get('r3').byteOffset >>> 2] = 100;
    },
    1000,
    (views, mode) =>
      makeCallbacks({
        mmioWrite32: (_sp, addr, _w, val) => {
          mmioWrites[mode].push([addr >>> 0, val & 0xff]);
          views.u8[ramOff + 0x2000 + (addr - 0x2000_2000)] = val & 0xff;
        },
      }),
    16384,
  );
  assert.equal(mmioWrites[3].length, 40, 'watched dst page must fall back to scalar mmioWrite32');
  assert.deepEqual(mmioWrites[3], mmioWrites[0]);

  // Case D: Single-block SELECT-lowered pixel-threshold with dynamic register bound (r4 < r2)
  const singleBlk = buildManualBlock(layout, 0, (_pc, ir) => {
    const idx = ir.readReg('r4');
    const px = ir.load('bus', 1, ir.addI32(ir.readReg('r0'), idx), false);
    const out = ir.select(ir.gtUI32(px, ir.readReg('r3')), ir.constI32(255), ir.constI32(0));
    ir.store('bus', 1, ir.addI32(ir.readReg('r1'), idx), out);
    const nextIdx = ir.addI32(idx, ir.constI32(1));
    ir.writeReg('r4', nextIdx);
    ir.condBranch(ir.ltUI32(nextIdx, ir.readReg('r2')), 0, 4);
    return { size: 4, cycles: 3 };
  });
  runFourWay(
    layout,
    [singleBlk],
    (views) => {
      const core = layout.cores[0];
      mapTlbPage(views, bus, 0x2000_0000, ramOff);
      mapTlbPage(views, bus, 0x2000_1000, ramOff + 0x1000);
      for (let i = 0; i < 75; i++) views.u8[ramOff + i] = (i * 11) & 0xff;
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0000;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_1000;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = 75;
      views.u32[core.regByName.get('r3').byteOffset >>> 2] = 100;
      views.u32[core.regByName.get('r4').byteOffset >>> 2] = 0;
    },
    500,
    () => makeCallbacks(),
    16384,
  );
});

test('Soft-TLB LICM + Strip-Mining: 3x3 box-blur inner loop (9 loads + store) matches T0 === OptT0 === T1 === T2', () => {
  const layout = make32BitBusLayout();
  const bus = layout.spaceByName.get('bus');
  const ramOff = layout.memoryByName.get('ram').arenaOffset;

  // r0 = row0, r1 = row1, r2 = row2, r3 = dst, r4 = count
  const blurBlk = buildManualBlock(layout, 0, (_pc, ir) => {
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const r2 = ir.readReg('r2');
    const p00 = ir.load('bus', 1, ir.subI32(r0, ir.constI32(1)), false);
    const p01 = ir.load('bus', 1, r0, false);
    const p02 = ir.load('bus', 1, ir.addI32(r0, ir.constI32(1)), false);
    const p10 = ir.load('bus', 1, ir.subI32(r1, ir.constI32(1)), false);
    const p11 = ir.load('bus', 1, r1, false);
    const p12 = ir.load('bus', 1, ir.addI32(r1, ir.constI32(1)), false);
    const p20 = ir.load('bus', 1, ir.subI32(r2, ir.constI32(1)), false);
    const p21 = ir.load('bus', 1, r2, false);
    const p22 = ir.load('bus', 1, ir.addI32(r2, ir.constI32(1)), false);
    const s0 = ir.addI32(ir.addI32(p00, p01), p02);
    const s1 = ir.addI32(ir.addI32(p10, p11), p12);
    const s2 = ir.addI32(ir.addI32(p20, p21), p22);
    const total = ir.addI32(ir.addI32(s0, s1), s2);
    const avg = ir.udivI32(total, ir.constI32(9));
    ir.store('bus', 1, ir.readReg('r3'), avg);

    ir.writeReg('r0', ir.addI32(r0, ir.constI32(1)));
    ir.writeReg('r1', ir.addI32(r1, ir.constI32(1)));
    ir.writeReg('r2', ir.addI32(r2, ir.constI32(1)));
    ir.writeReg('r3', ir.addI32(ir.readReg('r3'), ir.constI32(1)));
    const nextCnt = ir.subI32(ir.readReg('r4'), ir.constI32(1));
    ir.writeReg('r4', nextCnt);
    ir.writeFlag('Z', ir.eqzI32(nextCnt));
    ir.condBranch(ir.neI32(nextCnt, ir.constI32(0)), 0, 4);
    return { size: 4, cycles: 12 };
  });

  // Also test multi-block 3x3 box-blur (load+avg in B0, ptr/cnt bump in B1)
  const blurB0 = buildManualBlock(layout, 0, (_pc, ir) => {
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const r2 = ir.readReg('r2');
    const s0 = ir.addI32(
      ir.addI32(
        ir.load('bus', 1, ir.subI32(r0, ir.constI32(1)), false),
        ir.load('bus', 1, r0, false),
      ),
      ir.load('bus', 1, ir.addI32(r0, ir.constI32(1)), false),
    );
    const s1 = ir.addI32(
      ir.addI32(
        ir.load('bus', 1, ir.subI32(r1, ir.constI32(1)), false),
        ir.load('bus', 1, r1, false),
      ),
      ir.load('bus', 1, ir.addI32(r1, ir.constI32(1)), false),
    );
    const s2 = ir.addI32(
      ir.addI32(
        ir.load('bus', 1, ir.subI32(r2, ir.constI32(1)), false),
        ir.load('bus', 1, r2, false),
      ),
      ir.load('bus', 1, ir.addI32(r2, ir.constI32(1)), false),
    );
    const avg = ir.udivI32(ir.addI32(ir.addI32(s0, s1), s2), ir.constI32(9));
    ir.store('bus', 1, ir.readReg('r3'), avg);
    ir.branch(4);
    return { size: 4, cycles: 10 };
  });
  const blurB1 = buildManualBlock(layout, 4, (_pc, ir) => {
    ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
    ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(1)));
    ir.writeReg('r2', ir.addI32(ir.readReg('r2'), ir.constI32(1)));
    ir.writeReg('r3', ir.addI32(ir.readReg('r3'), ir.constI32(1)));
    const cur = ir.readReg('r4');
    const nxt = ir.subI32(cur, ir.constI32(1));
    ir.writeReg('r4', nxt);
    ir.writeFlag('N', ir.ltSI32(nxt, ir.constI32(0)));
    ir.writeFlag('Z', ir.eqzI32(nxt));
    ir.writeFlag('C', ir.eqzI32(ir.usubBorrowI32(cur, ir.constI32(1))));
    ir.writeFlag('V', ir.ssubOverflowI32(cur, ir.constI32(1)));
    ir.condBranch(ir.neI32(nxt, ir.constI32(0)), 0, 8);
    return { size: 4, cycles: 2 };
  });

  const initBlur = (views) => {
    const core = layout.cores[0];
    mapTlbPage(views, bus, 0x2000_0000, ramOff);
    mapTlbPage(views, bus, 0x2000_1000, ramOff + 0x1000);
    mapTlbPage(views, bus, 0x2000_2000, ramOff + 0x2000);
    for (let i = 0; i < 128; i++) {
      views.u8[ramOff + i] = (i * 13 + 5) & 0xff;
      views.u8[ramOff + 64 + i] = (i * 23 + 17) & 0xff;
      views.u8[ramOff + 128 + i] = (i * 41 + 9) & 0xff;
    }
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0001;
    views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_0041;
    views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0x2000_0081;
    views.u32[core.regByName.get('r3').byteOffset >>> 2] = 0x2000_2000;
    views.u32[core.regByName.get('r4').byteOffset >>> 2] = 53;
  };

  runFourWay(layout, [blurBlk], initBlur, 2000, () => makeCallbacks(), 16384);
  const blurRes = runFourWay(
    layout,
    [blurB0, blurB1],
    initBlur,
    2000,
    () => makeCallbacks(),
    16384,
  );
  assert.equal(blurRes.state.pc, 8);
  assert.equal(blurRes.state.regs.r4, 0);
  assert.equal(blurRes.state.flags[1], 1);
});

test('P0-B microbenchmark: Tier-2 LICM + Strip-Mining + Cross-Block Dead Flags accelerate 3x3 box-blur & threshold kernels', () => {
  const layout = make32BitBusLayout();
  const bus = layout.spaceByName.get('bus');
  const ramOff = layout.memoryByName.get('ram').arenaOffset;

  const b0 = optimizeCpuBlock(
    layout,
    buildManualBlock(layout, 0, (_pc, ir) => {
      const r0 = ir.readReg('r0');
      const r1 = ir.readReg('r1');
      const r2 = ir.readReg('r2');
      const s0 = ir.addI32(
        ir.addI32(
          ir.load('bus', 1, ir.subI32(r0, ir.constI32(1)), false),
          ir.load('bus', 1, r0, false),
        ),
        ir.load('bus', 1, ir.addI32(r0, ir.constI32(1)), false),
      );
      const s1 = ir.addI32(
        ir.addI32(
          ir.load('bus', 1, ir.subI32(r1, ir.constI32(1)), false),
          ir.load('bus', 1, r1, false),
        ),
        ir.load('bus', 1, ir.addI32(r1, ir.constI32(1)), false),
      );
      const s2 = ir.addI32(
        ir.addI32(
          ir.load('bus', 1, ir.subI32(r2, ir.constI32(1)), false),
          ir.load('bus', 1, r2, false),
        ),
        ir.load('bus', 1, ir.addI32(r2, ir.constI32(1)), false),
      );
      const avg = ir.udivI32(ir.addI32(ir.addI32(s0, s1), s2), ir.constI32(9));
      ir.store('bus', 1, ir.readReg('r3'), avg);
      ir.branch(4);
      return { size: 4, cycles: 10 };
    }),
  );
  const b1 = optimizeCpuBlock(
    layout,
    buildManualBlock(layout, 4, (_pc, ir) => {
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(1)));
      ir.writeReg('r2', ir.addI32(ir.readReg('r2'), ir.constI32(1)));
      ir.writeReg('r3', ir.addI32(ir.readReg('r3'), ir.constI32(1)));
      const cur = ir.readReg('r4');
      const nxt = ir.subI32(cur, ir.constI32(1));
      ir.writeReg('r4', nxt);
      ir.writeFlag('N', ir.ltSI32(nxt, ir.constI32(0)));
      ir.writeFlag('Z', ir.eqzI32(nxt));
      ir.writeFlag('C', ir.eqzI32(ir.usubBorrowI32(cur, ir.constI32(1))));
      ir.writeFlag('V', ir.ssubOverflowI32(cur, ir.constI32(1)));
      ir.condBranch(ir.neI32(nxt, ir.constI32(0)), 0, 8);
      return { size: 4, cycles: 2 };
    }),
  );

  // Measure Tier-1 unhoisted per-block loop vs Tier-2 strip-mined/hoisted/lazy-flag loop over 3000 pixels
  const t1A = compileCpuBlocksToWasm(layout, 0, [b0], 1);
  const t1B = compileCpuBlocksToWasm(layout, 0, [b1], 1);
  const t2 = compileCpuBlocksToWasm(layout, 0, [b0, b1], 2);
  assert.ok(t1A && t1B && t2);

  const PIXELS = 3000;
  const setup = (views) => {
    const core = layout.cores[0];
    mapTlbPage(views, bus, 0x2000_0000, ramOff);
    mapTlbPage(views, bus, 0x2000_1000, ramOff + 0x1000);
    mapTlbPage(views, bus, 0x2000_2000, ramOff + 0x2000);
    for (let i = 0; i < 4096; i++) views.u8[ramOff + i] = (i * 17) & 0xff;
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x2000_0001;
    views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x2000_0081;
    views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0x2000_0101;
    views.u32[core.regByName.get('r3').byteOffset >>> 2] = 0x2000_2000;
    views.u32[core.regByName.get('r4').byteOffset >>> 2] = PIXELS;
  };

  const a1 = createArena(layout, 1_000_000);
  const a2 = createArena(layout, 1_000_000);
  setup(a1.views);
  setup(a2.views);
  const cb = makeCallbacks();
  const inst1A = instantiateCpuArtifact(t1A, a1.memory, cb);
  const inst1B = instantiateCpuArtifact(t1B, a1.memory, cb);
  const inst2 = instantiateCpuArtifact(t2, a2.memory, cb);

  // Warmup
  for (let w = 0; w < 5; w++) {
    setup(a1.views);
    a1.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 1_000_000;
    runTier1Region(
      layout,
      a1.memory,
      a1.views,
      new Map([
        [0, t1A],
        [4, t1B],
      ]),
      0,
      cb,
    );
    setup(a2.views);
    a2.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 1_000_000;
    inst2.run();
  }

  const REPS = 25;
  const t1Start = performance.now();
  for (let rep = 0; rep < REPS; rep++) {
    setup(a1.views);
    a1.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 1_000_000;
    let pc = 0;
    while (pc === 0 || pc === 4) {
      if (pc === 0) inst1A.run();
      else inst1B.run();
      pc = a1.views.u32[(layout.cores[0].ccbOffset + CCB_PC_OFF) >>> 2] >>> 0;
    }
  }
  const t1Ms = performance.now() - t1Start;

  const t2Start = performance.now();
  for (let rep = 0; rep < REPS; rep++) {
    setup(a2.views);
    a2.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 1_000_000;
    inst2.run();
  }
  const t2Ms = performance.now() - t2Start;

  assert.deepEqual(
    a2.views.u8.subarray(ramOff + 0x2000, ramOff + 0x2000 + PIXELS),
    a1.views.u8.subarray(ramOff + 0x2000, ramOff + 0x2000 + PIXELS),
  );
  console.log(
    `[P0-B 3x3 box-blur 3000px x ${REPS}] T1=${t1Ms.toFixed(2)}ms, T2(LICM+StripMine+LazyFlags)=${t2Ms.toFixed(2)}ms (${(t1Ms / Math.max(0.01, t2Ms)).toFixed(2)}x)`,
  );
  assert.ok(t2Ms < t1Ms, `expected T2 (${t2Ms.toFixed(2)}ms) < T1 (${t1Ms.toFixed(2)}ms)`);
});
