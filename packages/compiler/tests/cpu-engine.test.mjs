import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CODE_EPOCH_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_HALT,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_SLEEP,
  CPU_EXIT_TRAP,
  CPU_RUN_HALT,
  CPU_RUN_SLEEP,
  CPU_WASM_MODULE_BUDGET,
  CPU_WASM_TIER2_BUDGET_SYNC,
  CpuIrSessionBuilder,
  CpuWasmArtifactCache,
  PIN_CONNECTED_AND_LEVEL_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_INVALID_TAG,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  compileCpuBlocksToWasmAsync,
  compileSynchronousFunction,
  computeCpuArenaLayout,
  createCpuArenaViews,
  createCpuTrampoline,
  createMemoryPersistentArtifactStore,
  decodeCpuArtifactBundle,
  detectCpuWasmSyncBudget,
  encodeCpuArtifactBundle,
  instantiateCpuArtifact,
  isSupportedInlineMmioFragment,
  lookupCachedCpuWasm,
  optimizeCpuBlock,
} from '../dist/index.js';

function createTestArena(layout) {
  const memory = new globalThis.WebAssembly.Memory({
    initial: layout.pageCount,
    maximum: layout.pageCount,
  });
  const views = createCpuArenaViews(memory.buffer);
  return { memory, views };
}

function initCoreArena(views, layout, coreIdx = 0, cyclePs = 10_000, cyclesLeft = 1000) {
  const core = layout.cores[coreIdx];
  const ccb = core.ccbOffset;
  views.u32[(ccb + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs;
  views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft;
  views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3] = BigInt(cyclesLeft) * BigInt(cyclePs);
  views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
  for (const reg of core.registers) {
    if (reg.constZero || reg.aliasBaseIndex >= 0) continue;
    if (reg.type === 'u32') views.u32[reg.byteOffset >>> 2] = Number(reg.initial) >>> 0;
    else if (reg.type === 'u64') views.u64[reg.byteOffset >>> 3] = BigInt(reg.initial);
    else if (reg.type === 'f32') views.f32[reg.byteOffset >>> 2] = Number(reg.initial);
    else if (reg.type === 'f64') views.f64[reg.byteOffset >>> 3] = Number(reg.initial);
    else if (reg.type === 'u8') views.u8[reg.byteOffset] = Number(reg.initial) & 0xff;
    else if (reg.type === 'u16')
      views.dv.setUint16(reg.byteOffset, Number(reg.initial) & 0xffff, true);
  }
  for (const flag of core.flags) {
    views.u8[flag.byteOffset] = flag.initial;
  }
}

function mapTlbPage(views, space, virtPageBase, memArenaOffset, writable = true) {
  const idx = (virtPageBase >>> space.pageBits) & (space.tlbEntries - 1);
  const entry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
  views.u32[(entry + TLB_READ_TAG_OFF) >>> 2] = virtPageBase >>> 0;
  views.u32[(entry + TLB_WRITE_TAG_OFF) >>> 2] = writable ? virtPageBase >>> 0 : TLB_INVALID_TAG;
  views.i32[(entry + TLB_ARENA_DELTA_OFF) >>> 2] = (memArenaOffset - virtPageBase) | 0;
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

test('computeCpuArenaLayout handles aliasOf VFP registers, constZero, and direct-mask space', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cm4',
        isaId: 'arm-v7em',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'zero', type: 'u32', constZero: true },
          { name: 'r0', type: 'u32', initial: 10 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0x0800_0000 },
          { name: 'd0', type: 'f64', role: 'fpu', initial: 0 },
          { name: 's0', type: 'f32', role: 'fpu', aliasOf: { reg: 'd0', byteOffset: 0 } },
          { name: 's1', type: 'f32', role: 'fpu', aliasOf: { reg: 'd0', byteOffset: 4 } },
        ],
        flags: [
          { name: 'N', initial: 0 },
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'V', initial: 0 },
        ],
      },
    ],
    [
      { name: 'bus', addressBits: 32, pageBits: 12 },
      {
        name: 'iram',
        addressBits: 8,
        directSlice: { memory: 'iramMem', offset: 0, size: 256, writable: true, executable: false },
      },
    ],
    [
      { name: 'flash', size: 0x2000 },
      { name: 'iramMem', size: 256 },
    ],
    ['PA5'],
  );

  const core = layout.cores[0];
  assert.equal(core.regByName.get('zero').constZero, true);
  assert.equal(core.regByName.get('zero').byteOffset, -1);
  const d0 = core.regByName.get('d0');
  const s0 = core.regByName.get('s0');
  const s1 = core.regByName.get('s1');
  assert.equal(s0.byteOffset, d0.byteOffset);
  assert.equal(s1.byteOffset, d0.byteOffset + 4);
  assert.equal(layout.spaceByName.get('bus').directMode, false);
  assert.equal(layout.spaceByName.get('iram').directMode, true);
  assert.equal(
    layout.spaceByName.get('iram').directArenaBase,
    layout.memoryByName.get('iramMem').arenaOffset,
  );
});

test('DFE prunes dead intermediate flags (>=70%) while preserving live exit flags', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'test-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 1 },
          { name: 'r1', type: 'u32', initial: 2 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [
          { name: 'N', initial: 0 },
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'V', initial: 0 },
        ],
      },
    ],
    [{ name: 'bus', addressBits: 32 }],
    [{ name: 'rom', size: 64 }],
    [],
  );

  const code = new Uint8Array(64);
  const session = new CpuIrSessionBuilder();
  // 10 consecutive ADD instructions, each computing N, Z, C, V flags
  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 20,
    decodeInstruction(pc, _c, _base, b) {
      const a = b.readReg('r0');
      const k = b.constI32(3);
      const sum = b.addI32(a, k);
      b.writeReg('r0', sum);
      b.writeFlag('N', b.ltSI32(sum, b.constI32(0)));
      b.writeFlag('Z', b.eqzI32(sum));
      b.writeFlag('C', b.uaddCarryI32(a, k));
      b.writeFlag('V', b.saddOverflowI32(a, k));
      b.fallthrough(pc + 2);
      return { size: 2, cycles: 1 };
    },
  });

  const opt = optimizeCpuBlock(layout, raw);
  assert.equal(raw.instructionCount, 10);
  // All 9 intermediate instructions' flag ops (81 ops) + redundant reg/const ops pruned; live exit flags preserved
  assert.ok(opt.prunedOps >= 81);

  // Verify Tier-0 and Tier-1 produce identical final r0 and N/Z/C/V
  const a0 = createTestArena(layout);
  initCoreArena(a0.views, layout, 0, 1000, 100);
  a0.views.i32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x7fff_fffe;
  new Tier0Interpreter().runBlock(layout, a0.views, opt, noopCallbacks(), false, false);

  const a1 = createTestArena(layout);
  initCoreArena(a1.views, layout, 0, 1000, 100);
  a1.views.i32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x7fff_fffe;
  const art = compileCpuBlocksToWasm(layout, 0, [opt], 1);
  assert.ok(art);
  const inst = instantiateCpuArtifact(art, a1.memory, noopCallbacks());
  assert.equal(inst.run(), CPU_EXIT_QUANTUM_END);

  const r0Off = layout.cores[0].regByName.get('r0').byteOffset >>> 2;
  assert.equal(a1.views.u32[r0Off], a0.views.u32[r0Off]);
  for (const f of layout.cores[0].flags) {
    assert.equal(a1.views.u8[f.byteOffset], a0.views.u8[f.byteOffset], `flag ${f.name}`);
  }
});

test('Tier-0 and Tier-1 Wasm match exactly across i32/i64/f32/f64, safe div/rem, VFP alias, and Soft-TLB', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'test-all-ops',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'zero', type: 'u32', constZero: true },
          { name: 'r0', type: 'u32', initial: 0x8000_0005 },
          { name: 'r1', type: 'u32', initial: 0xffff_fffe },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'x0', type: 'u64', initial: 0x1_0000_0005n },
          { name: 'd0', type: 'f64', initial: 0 },
          { name: 's0', type: 'f32', aliasOf: { reg: 'd0', byteOffset: 0 } },
          { name: 's1', type: 'f32', aliasOf: { reg: 'd0', byteOffset: 4 } },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [{ name: 'c', initial: 0 }],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'ram', size: 0x1000 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(pc, _c, _base, b) {
        // Safe div/rem by zero and INT_MIN / -1
        const minI32 = b.constI32(-2147483648);
        const neg1 = b.constI32(-1);
        const z = b.readReg('zero');
        b.writeReg('zero', b.constI32(999)); // dropped
        const d1 = b.sdivI32(minI32, neg1);
        const d2 = b.udivI32(b.readReg('r0'), z);
        const hi = b.umulhI32(b.constI32(0x8000_0001), b.constI32(4));
        const rot = b.rotrI32(b.constI32(0x1234_5678), b.constI32(8));
        b.writeReg('r2', b.addI32(b.addI32(d1, d2), b.addI32(hi, rot)));

        // VFP f32 aliasing inside d0 (s0 + s1)
        b.writeReg('s0', b.fmaF32(b.constF32(1.5), b.constF32(2.0), b.constF32(0.25)));
        b.writeReg('s1', b.sqrtF32(b.constF32(9.0)));

        // i64 ops + store/load via Soft-TLB RAM page 0x2000_0000
        const x = b.addI64(b.readReg('x0'), b.constI64(7n));
        b.writeReg('x0', x);
        b.store('bus', 4, b.constI32(0x2000_0010), b.readReg('r2'));
        b.store('bus', 8, b.constI32(0x2000_0018), x);
        const loaded = b.load('bus', 4, b.constI32(0x2000_0010));
        b.writeReg('r1', loaded);
        b.writeFlag('c', b.eqI64(b.load('bus', 8, b.constI32(0x2000_0018)), x));
        b.fallthrough(pc + 4);
        return { size: 4, cycles: 3 };
      },
    }),
  );

  const busSpace = layout.spaceByName.get('bus');
  const ramSlice = layout.memoryByName.get('ram');

  const a0 = createTestArena(layout);
  initCoreArena(a0.views, layout, 0, 1000, 10);
  mapTlbPage(a0.views, busSpace, 0x2000_0000, ramSlice.arenaOffset, true);
  new Tier0Interpreter().runBlock(layout, a0.views, block, noopCallbacks(), false, false);

  const a1 = createTestArena(layout);
  initCoreArena(a1.views, layout, 0, 1000, 10);
  mapTlbPage(a1.views, busSpace, 0x2000_0000, ramSlice.arenaOffset, true);
  const art = compileCpuBlocksToWasm(layout, 0, [block], 1);
  assert.ok(art);
  instantiateCpuArtifact(art, a1.memory, noopCallbacks()).run();

  const core = layout.cores[0];
  assert.equal(
    a1.views.u32[core.regByName.get('r1').byteOffset >>> 2],
    a0.views.u32[core.regByName.get('r1').byteOffset >>> 2],
  );
  assert.equal(
    a1.views.u32[core.regByName.get('r2').byteOffset >>> 2],
    a0.views.u32[core.regByName.get('r2').byteOffset >>> 2],
  );
  assert.equal(a1.views.f32[core.regByName.get('s0').byteOffset >>> 2], 3.25);
  assert.equal(a1.views.f32[core.regByName.get('s1').byteOffset >>> 2], 3.0);
  assert.equal(
    a1.views.f64[core.regByName.get('d0').byteOffset >>> 3],
    a0.views.f64[core.regByName.get('d0').byteOffset >>> 3],
  );
  assert.equal(a1.views.u64[core.regByName.get('x0').byteOffset >>> 3], 0x1_0000_000cn);
  assert.equal(a1.views.u8[core.flags[0].byteOffset], 1);
});

test('Closed-form affine countdown and memfill fold exactly match round-by-round execution', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'loop-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0x100 },
        ],
        flags: [{ name: 'Z', initial: 0 }],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'ram', size: 0x1000 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  // 1. Affine countdown: r0 = (r0 - 1) & 0xff; Z = (r0 == 0); if (r0 != 0) branch 0x100 else 0x104
  const affineBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x100,
      code: new Uint8Array(16),
      codeBase: 0x100,
      codeLimit: 0x104,
      decodeInstruction(pc, _c, _base, b) {
        const next = b.andI32(b.subI32(b.readReg('r0'), b.constI32(1)), b.constI32(0xff));
        b.writeReg('r0', next);
        b.writeFlag('Z', b.eqzI32(next));
        b.condBranch(b.neI32(next, b.constI32(0)), 0x100, 0x104);
        return { size: 4, cycles: 2 };
      },
    }),
  );
  assert.equal(affineBlock.loopFold?.kind, 'affine');

  // Run with r0=0 (256 rounds, 512 cycles) vs quantum=1000 cycles
  const aRef = createTestArena(layout);
  initCoreArena(aRef.views, layout, 0, 1000, 1000);
  const t0 = new Tier0Interpreter();
  while (aRef.views.u32[layout.cores[0].regByName.get('pc').byteOffset >>> 2] === 0x100) {
    t0.runBlock(layout, aRef.views, affineBlock, noopCallbacks(), false, false);
  }

  const aFold = createTestArena(layout);
  initCoreArena(aFold.views, layout, 0, 1000, 1000);
  const art = compileCpuBlocksToWasm(layout, 0, [affineBlock], 1);
  assert.ok(art);
  instantiateCpuArtifact(art, aFold.memory, noopCallbacks()).run();

  const ccb = layout.cores[0].ccbOffset;
  assert.equal(aFold.views.u32[(ccb + CCB_PC_OFF) >>> 2], 0x104);
  assert.equal(
    aFold.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
    aRef.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
  );
  assert.equal(aFold.views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3], 256n);
  assert.equal(aFold.views.u8[layout.cores[0].flags[0].byteOffset], 1);
});

test('Tier-2 multi-block region executes br_table loop, IBTC jump, and hits CpuWasmArtifactCache', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'region-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 10 },
          { name: 'lr', type: 'u32', role: 'lr', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
    ],
    [{ name: 'bus', addressBits: 32 }],
    [{ name: 'rom', size: 64 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const decode = (pc, _c, _base, b) => {
    if (pc === 0) {
      // block 0: r0 += 2; call sub (pc=8, lr=4)
      b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(2)));
      b.writeReg('lr', b.constI32(4));
      b.branch(8);
    } else if (pc === 4) {
      // block 1: r1 -= 1; if (r1 != 0) branch 0 else branch 12
      const next = b.subI32(b.readReg('r1'), b.constI32(1));
      b.writeReg('r1', next);
      b.condBranch(b.neI32(next, b.constI32(0)), 0, 12);
    } else {
      // block 2 (pc === 8): r0 += 3; jump(lr)
      b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(3)));
      b.jump(b.readReg('lr'));
    }
    return { size: 4, cycles: 1 };
  };

  const b0 = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction: decode,
    }),
  );
  const b1 = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 8,
      decodeInstruction: decode,
    }),
  );
  const b2 = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 8,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 12,
      decodeInstruction: decode,
    }),
  );

  const cache = new CpuWasmArtifactCache();
  const art1 = compileCpuBlocksToWasm(layout, 0, [b0, b1, b2], 2, cache);
  assert.ok(art1);
  assert.equal(art1.blockCount, 3);
  assert.equal(cache.stats().moduleCacheMisses, 1);

  // Second compilation hits cache immediately
  const art2 = compileCpuBlocksToWasm(layout, 0, [b0, b1, b2], 2, cache);
  assert.equal(art2, art1);
  assert.equal(cache.stats().moduleCacheHits, 1);

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 100);
  const inst = instantiateCpuArtifact(art1, arena.memory, noopCallbacks());
  assert.equal(inst.run(), CPU_EXIT_QUANTUM_END);

  const core = layout.cores[0];
  // 10 iterations * (2 + 3) = 50
  assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 50);
  assert.equal(arena.views.u32[core.regByName.get('r1').byteOffset >>> 2], 0);
  assert.equal(arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2], 12);
  assert.equal(arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 70);
  assert.equal(arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], 30n);
});

test('Live connected pin write exits at exact cycle timestamp; disconnected pin skips exit', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'pin-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [{ name: 'pc', type: 'u32', role: 'pc', initial: 0 }],
        flags: [],
      },
    ],
    [{ name: 'bus', addressBits: 32 }],
    [{ name: 'rom', size: 16 }],
    ['PA0', 'PA1'],
  );

  const session = new CpuIrSessionBuilder();
  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 8,
      decodeInstruction(pc, _c, _base, b) {
        if (pc === 0) b.writePinDrive('PA0', b.constI32(1), 50);
        else b.writePinDrive('PA1', b.constI32(1), 50);
        b.fallthrough(pc + 4);
        return { size: 4, cycles: 2 };
      },
    }),
  );

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 100);
  // Mark PA0 as connected (bit 31 = 1), PA1 disconnected (bit 31 = 0)
  arena.views.i32[(layout.pins[0].arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] =
    0x8000_0000 | 0;
  arena.views.i32[(layout.pins[1].arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = 0;

  const pinCalls = [];
  const art = compileCpuBlocksToWasm(layout, 0, [block], 1);
  const exit = instantiateCpuArtifact(
    art,
    arena.memory,
    noopCallbacks({
      writePinDrive: (pinIdx, lvl, _resIdx, cycleOff) => pinCalls.push({ pinIdx, lvl, cycleOff }),
    }),
  ).run();

  assert.equal(exit, CPU_EXIT_PIN_FLUSH);
  assert.deepEqual(pinCalls, [{ pinIdx: 0, lvl: 1, cycleOff: 2 }]);
  assert.equal(arena.views.u32[(layout.cores[0].ccbOffset + CCB_PC_OFF) >>> 2], 4);
  assert.equal(arena.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 98);
});

test('u8/u16 registers & DJNZ affine loop fold do not clobber adjacent u8 registers', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c8051',
        isaId: 'mcs51',
        codeSpace: 'code',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u8', initial: 0x05 },
          { name: 'r1', type: 'u8', initial: 0xa5 },
          { name: 'pc', type: 'u16', role: 'pc', initial: 0x0010 },
        ],
        flags: [],
      },
    ],
    [{ name: 'code', addressBits: 16 }],
    [{ name: 'rom', size: 0x100 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x0010,
      code: new Uint8Array(64),
      codeBase: 0,
      codeLimit: 0x0012,
      decodeInstruction(pc, _c, _base, b) {
        const next = b.andI32(b.subI32(b.readReg('r0'), b.constI32(1)), b.constI32(0xff));
        b.writeReg('r0', next);
        b.condBranch(b.neI32(next, b.constI32(0)), 0x0010, 0x0012);
        return { size: 2, cycles: 2 };
      },
    }),
  );
  assert.equal(block.loopFold?.kind, 'affine');

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 50);
  const art = compileCpuBlocksToWasm(layout, 0, [block], 1);
  assert.ok(art);
  assert.equal(
    instantiateCpuArtifact(art, arena.memory, noopCallbacks()).run(),
    CPU_EXIT_QUANTUM_END,
  );

  const core = layout.cores[0];
  assert.equal(arena.views.u8[core.regByName.get('r0').byteOffset], 0);
  assert.equal(arena.views.u8[core.regByName.get('r1').byteOffset], 0xa5);
  assert.equal(arena.views.dv.getUint16(core.regByName.get('pc').byteOffset, true), 0x0012);
  assert.equal(arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 40);
  assert.equal(arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], 5n);
});

test('memfill and spin loop folds execute deterministically', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'loop-fold',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'ptr', type: 'u32', initial: 0x2000_0000 },
          { name: 'cnt', type: 'u32', initial: 8 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0x100 },
        ],
        flags: [{ name: 'Z', initial: 0 }],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'ram', size: 0x1000 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const fillBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x100,
      code: new Uint8Array(16),
      codeBase: 0x100,
      codeLimit: 0x104,
      decodeInstruction(_pc, _c, _base, b) {
        const ptr = b.readReg('ptr');
        b.store('bus', 4, ptr, b.constI32(0xdead_beef | 0));
        b.writeReg('ptr', b.addI32(ptr, b.constI32(4)));
        const cnt = b.subI32(b.readReg('cnt'), b.constI32(1));
        b.writeReg('cnt', cnt);
        b.writeFlag('Z', b.eqzI32(cnt));
        b.condBranch(b.neI32(cnt, b.constI32(0)), 0x100, 0x104);
        return { size: 4, cycles: 3 };
      },
    }),
  );
  assert.equal(fillBlock.loopFold?.kind, 'memfill');

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 100);
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  mapTlbPage(arena.views, layout.spaceByName.get('bus'), 0x2000_0000, ramOff, true);
  let fillCalls = 0;
  const art = compileCpuBlocksToWasm(layout, 0, [fillBlock], 1);
  assert.ok(art);
  const callbacks = noopCallbacks({
    memFill(_spaceIdx, startAddr, width, count, value) {
      fillCalls++;
      const off = ramOff + (startAddr - 0x2000_0000);
      for (let i = 0; i < count; i++) {
        arena.views.dv.setUint32(off + i * width, value >>> 0, true);
      }
      return count;
    },
  });
  instantiateCpuArtifact(art, arena.memory, callbacks).run();
  assert.equal(fillCalls, 1);
  for (let i = 0; i < 8; i++) {
    assert.equal(arena.views.dv.getUint32(ramOff + i * 4, true), 0xdead_beef);
  }
  assert.equal(arena.views.u32[layout.cores[0].regByName.get('cnt').byteOffset >>> 2], 0);
  assert.equal(arena.views.u8[layout.cores[0].flags[0].byteOffset], 1);

  const spinBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x200,
      code: new Uint8Array(16),
      codeBase: 0x200,
      codeLimit: 0x204,
      decodeInstruction(_pc, _c, _base, b) {
        b.branch(0x200);
        return { size: 4, cycles: 5 };
      },
    }),
  );
  assert.equal(spinBlock.loopFold?.kind, 'spin');
  initCoreArena(arena.views, layout, 0, 1000, 103);
  const spinArt = compileCpuBlocksToWasm(layout, 0, [spinBlock], 1);
  instantiateCpuArtifact(spinArt, arena.memory, noopCallbacks()).run();
  assert.equal(arena.views.i32[(layout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 3);
  assert.equal(arena.views.u64[(layout.cores[0].ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], 20n);
});

test('Monomorphic MMIO-IC inlines matching address, computes exact nowPs, and falls back otherwise', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'mmio-ic',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'addr', type: 'u32', initial: 0x4000_0000 },
          { name: 'out0', type: 'u32', initial: 0 },
          { name: 'tsLo', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
    ],
    [{ name: 'bus', addressBits: 32 }],
    [{ name: 'rom', size: 16 }],
    [],
  );

  // Build inline fragment for reading 0x4000_0000: returns (nowPs & 0xffffffff) ^ 0x55
  const fragSession = new CpuIrSessionBuilder();
  fragSession.resetForBlock(layout, 0);
  const tVal = fragSession.nowPs();
  const resVal = fragSession.xorI32(fragSession.wrapI64ToI32(tVal), fragSession.constI32(0x55));
  const fragSnap = fragSession.snapshotInlineFragment();

  const session = new CpuIrSessionBuilder();
  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 8,
      decodeInstruction(pc, _c, _base, b) {
        if (pc === 0) {
          b.fallthrough(4);
          return { size: 4, cycles: 3 };
        }
        const v = b.load('bus', 4, b.readReg('addr'));
        b.writeReg('out0', v);
        b.writeReg('tsLo', b.wrapI64ToI32(b.nowPs()));
        b.fallthrough(8);
        return { size: 4, cycles: 2 };
      },
    }),
  );

  const profiles = new Map([
    [
      4,
      {
        addr: 0x4000_0000,
        spaceIndex: 0,
        width: 4,
        isWrite: false,
        inline: {
          tape: fragSnap.tape,
          valKinds: fragSnap.valKinds,
          f64Pool: fragSnap.f64Pool,
          addrValId: -1,
          dataValId: -1,
          resultValId: resVal.id,
        },
      },
    ],
  ]);

  const cache = new CpuWasmArtifactCache();
  const artIc = compileCpuBlocksToWasm(layout, 0, [block], 1, cache, profiles);
  const artPlain = compileCpuBlocksToWasm(layout, 0, [block], 1, cache);
  assert.notEqual(artIc, artPlain, 'cacheKey must distinguish IC vs non-IC artifacts');

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 10);
  // Burst starts at cyclesLeft=10, burstEnd=10000 -> startPs=0, second insn cycleOff=3 -> nowPs=3000
  let slowCalls = 0;
  const inst = instantiateCpuArtifact(
    artIc,
    arena.memory,
    noopCallbacks({
      mmioRead32() {
        slowCalls++;
        return 0x1234_5678;
      },
    }),
  );
  inst.run();
  assert.equal(slowCalls, 0);
  assert.equal(arena.views.u32[layout.cores[0].regByName.get('tsLo').byteOffset >>> 2], 3000);
  assert.equal(
    arena.views.u32[layout.cores[0].regByName.get('out0').byteOffset >>> 2],
    3000 ^ 0x55,
  );

  // Polymorphic address misses IC and hits slow callback
  initCoreArena(arena.views, layout, 0, 1000, 10);
  arena.views.u32[layout.cores[0].regByName.get('addr').byteOffset >>> 2] = 0x4000_0004;
  inst.run();
  assert.equal(slowCalls, 1);
  assert.equal(
    arena.views.u32[layout.cores[0].regByName.get('out0').byteOffset >>> 2],
    0x1234_5678,
  );
});

test('TRAP preserves handler register/PC edits, SLEEP/HALT update CCB state, and 2-core LL/SC invalidates on peer store', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'core0',
        isaId: 'mc-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 42 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
      {
        id: 'core1',
        isaId: 'mc-isa',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 99 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'sram', size: 0x1000 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const trapBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _base, b) {
        b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(1)));
        b.trap(7, b.readReg('r0'), b.constI32(123));
        return { size: 4, cycles: 2 };
      },
    }),
  );

  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 100);
  const core0 = layout.cores[0];
  const r0Off0 = core0.regByName.get('r0').byteOffset >>> 2;
  const pcOff0 = core0.regByName.get('pc').byteOffset >>> 2;

  const trapArt = compileCpuBlocksToWasm(layout, 0, [trapBlock], 1);
  const trapExit = instantiateCpuArtifact(
    trapArt,
    arena.memory,
    noopCallbacks({
      trap(trapId, arg0, arg1) {
        assert.equal(trapId, 7);
        assert.equal(arg0, 43);
        assert.equal(arg1, 123);
        arena.views.u32[r0Off0] = 777;
        arena.views.u32[pcOff0] = 0x800;
        return 3;
      },
    }),
  ).run();
  assert.equal(trapExit, CPU_EXIT_TRAP);
  assert.equal(arena.views.u32[r0Off0], 777);
  assert.equal(arena.views.u32[(core0.ccbOffset + CCB_PC_OFF) >>> 2], 0x800);
  assert.equal(arena.views.i32[(core0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 95);

  // SLEEP & HALT
  const sleepBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x10,
      code: new Uint8Array(32),
      codeBase: 0,
      codeLimit: 0x14,
      decodeInstruction(_pc, _c, _base, b) {
        b.sleep(0x14);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  const haltBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x14,
      code: new Uint8Array(32),
      codeBase: 0,
      codeLimit: 0x18,
      decodeInstruction(_pc, _c, _base, b) {
        b.halt(0x14);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  assert.equal(
    instantiateCpuArtifact(
      compileCpuBlocksToWasm(layout, 0, [sleepBlock], 1),
      arena.memory,
      noopCallbacks(),
    ).run(),
    CPU_EXIT_SLEEP,
  );
  assert.equal(arena.views.u32[(core0.ccbOffset + CCB_RUN_STATE_OFF) >>> 2], CPU_RUN_SLEEP);
  initCoreArena(arena.views, layout, 0, 1000, 100);
  assert.equal(
    instantiateCpuArtifact(
      compileCpuBlocksToWasm(layout, 0, [haltBlock], 1),
      arena.memory,
      noopCallbacks(),
    ).run(),
    CPU_EXIT_HALT,
  );
  assert.equal(arena.views.u32[(core0.ccbOffset + CCB_RUN_STATE_OFF) >>> 2], CPU_RUN_HALT);

  // 2-core LL/SC invalidation & ATOMIC_CMPSWAP
  const sramOff = layout.memoryByName.get('sram').arenaOffset;
  mapTlbPage(arena.views, layout.spaceByName.get('bus'), 0x2000_0000, sramOff, true);
  arena.views.u32[sramOff >>> 2] = 10;

  const llBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _base, b) {
        const old = b.loadLink('bus', 4, b.constI32(0x2000_0000));
        b.writeReg('r0', old);
        b.fallthrough(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  const peerStoreBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 1,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _base, b) {
        b.store('bus', 4, b.constI32(0x2000_0000), b.readReg('r0'));
        b.fallthrough(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  const scBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 8,
      decodeInstruction(_pc, _c, _base, b) {
        const ok = b.storeCond('bus', 4, b.constI32(0x2000_0000), b.constI32(20));
        b.writeReg('r1', ok);
        b.fallthrough(8);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  const casBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 8,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 12,
      decodeInstruction(_pc, _c, _base, b) {
        const old = b.atomicCmpswap(
          'bus',
          4,
          b.constI32(0x2000_0000),
          b.constI32(99),
          b.constI32(123),
        );
        b.writeReg('r0', old);
        b.fallthrough(12);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  initCoreArena(arena.views, layout, 0, 1000, 100);
  initCoreArena(arena.views, layout, 1, 1000, 100);
  instantiateCpuArtifact(
    compileCpuBlocksToWasm(layout, 0, [llBlock], 1),
    arena.memory,
    noopCallbacks(),
  ).run();
  // Core 1 writes to the same reservation granule -> clears Core 0's exclusive reservation
  instantiateCpuArtifact(
    compileCpuBlocksToWasm(layout, 1, [peerStoreBlock], 1),
    arena.memory,
    noopCallbacks(),
  ).run();
  // Core 0 storeCond must fail and return 0, preserving 99 in SRAM
  instantiateCpuArtifact(
    compileCpuBlocksToWasm(layout, 0, [scBlock], 1),
    arena.memory,
    noopCallbacks(),
  ).run();
  assert.equal(arena.views.u32[core0.regByName.get('r1').byteOffset >>> 2], 0);
  assert.equal(arena.views.u32[sramOff >>> 2], 99);
  // Core 0 atomicCmpswap(99 -> 123) succeeds and returns 99
  instantiateCpuArtifact(
    compileCpuBlocksToWasm(layout, 0, [casBlock], 1),
    arena.memory,
    noopCallbacks(),
  ).run();
  assert.equal(arena.views.u32[core0.regByName.get('r0').byteOffset >>> 2], 99);
  assert.equal(arena.views.u32[sramOff >>> 2], 123);
});

test('compileSynchronousFunction supports 0, 1, and 3 parameters with scalar return values', () => {
  const numType = { kind: 'number' };
  const host = {
    read: () => 0,
    write: () => {},
    sample: () => ({ voltage: 0, level: 0, status: 'valid' }),
    intent: () => {},
    resistor: () => ({}),
    memoryLength: () => 0,
    load: () => 0,
    store: () => {},
    copyBytes: () => new Uint8Array(0),
    send: () => {},
    notify: () => {},
    now: () => 0,
    random: () => 0,
    call: () => undefined,
    assert: () => {},
  };

  // 0 params
  const p0 = compileSynchronousFunction({
    operations: [
      { kind: 'constant', result: 0, type: numType, constant: { kind: 'number', value: 42 } },
      { kind: 'returnValue', value: 0 },
    ],
  });
  assert.ok(p0);
  assert.equal(p0.bind(host)([]), 42);

  // 1 param
  const p1 = compileSynchronousFunction({
    operations: [
      { kind: 'parameter', index: 0, result: 0, type: numType },
      { kind: 'constant', result: 1, type: numType, constant: { kind: 'number', value: 10 } },
      { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: numType },
      { kind: 'returnValue', value: 2 },
    ],
  });
  assert.ok(p1);
  assert.equal(p1.bind(host)([7]), 17);

  // 3 params
  const p3 = compileSynchronousFunction({
    operations: [
      { kind: 'parameter', index: 0, result: 0, type: numType },
      { kind: 'parameter', index: 1, result: 1, type: numType },
      { kind: 'parameter', index: 2, result: 2, type: numType },
      { kind: 'binary', operator: 'multiply', left: 0, right: 1, result: 3, type: numType },
      { kind: 'binary', operator: 'add', left: 3, right: 2, result: 4, type: numType },
      { kind: 'returnValue', value: 4 },
    ],
  });
  assert.ok(p3);
  assert.equal(p3.bind(host)([6, 7, 5]), 47);
});

test('M3: createCpuTrampoline chains modules via WebAssembly.Table, sync budget is 64KB, const staticRanges bypass TLB, and >4 MMIO-IC inline', () => {
  assert.equal(detectCpuWasmSyncBudget(), CPU_WASM_TIER2_BUDGET_SYNC);
  assert.equal(CPU_WASM_TIER2_BUDGET_SYNC, 65536);

  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'm3',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        unmapped: 'zero',
        staticRanges: [
          {
            base: 0x2000_0000,
            size: 1024,
            memory: 'sram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      },
    ],
    [{ name: 'sram', size: 1024 }],
    ['PA0'],
  );

  const arena = createTestArena(layout);
  const core = layout.cores[0];
  const bus = layout.spaceByName.get('bus');
  // Intentionally set Soft-TLB entries to INVALID so only staticRanges const bypass + MMIO-IC can work!
  for (let i = 0; i < bus.tlbEntries; i++) {
    const off = bus.tlbOffset + i * TLB_ENTRY_STRIDE;
    arena.views.u32[(off + TLB_READ_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
    arena.views.u32[(off + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
  }

  // Build 6 distinct MMIO-IC profiles (const addresses 0x4000_0000 .. 0x4000_0014) -> ALL 6 must inline!
  const profiles = new Map();
  const s = new CpuIrSessionBuilder();
  for (let idx = 0; idx < 6; idx++) {
    const addr = 0x4000_0000 + idx * 4;
    s.resetForBlock(layout, 0);
    const av = s.constI32(addr);
    const res = s.addI32(av, s.constI32(idx + 1));
    const snap = s.snapshotInlineFragment();
    profiles.set(idx, {
      addr,
      spaceIndex: bus.index,
      width: 4,
      isWrite: false,
      sitePc: 0,
      inline: {
        tape: snap.tape,
        valKinds: snap.valKinds,
        f64Pool: snap.f64Pool,
        addrValId: av.id,
        dataValId: -1,
        resultValId: res.id,
      },
    });
  }

  const session = new CpuIrSessionBuilder();
  const code = new Uint8Array(64);
  let slowMmioCalls = 0;

  // Block A @ pc=0: writes r0 += 1, static-bypass SRAM[0x2000_0000] += 2, reads all 6 const MMIOs into r1, branches to pc=4
  const blockA = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 16,
      maxInstructions: 1,
      decodeInstruction(pc, _c, _b, ir) {
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
        const cur = ir.load('bus', 4, ir.constI32(0x2000_0000), false);
        ir.store('bus', 4, ir.constI32(0x2000_0000), ir.addI32(cur, ir.constI32(2)));
        let acc = ir.constI32(0);
        for (let idx = 0; idx < 6; idx++) {
          acc = ir.addI32(acc, ir.load('bus', 4, ir.constI32(0x4000_0000 + idx * 4), false));
        }
        ir.writeReg('r1', acc);
        ir.branch(pc + 4);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  // Block B @ pc=4: branches back to pc=0; if r0 === 10 writes connected PA0 (PIN_FLUSH exit)
  const blockB = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code,
      codeBase: 0,
      codeLimit: 16,
      maxInstructions: 1,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.if(ir.eqI32(ir.readReg('r0'), ir.constI32(10)), () => {
          ir.writePinDrive('PA0', ir.constI32(1), 50);
        });
        ir.branch(0);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const artA = compileCpuBlocksToWasm(layout, 0, [blockA], 1, undefined, profiles);
  const artB = compileCpuBlocksToWasm(layout, 0, [blockB], 1);
  assert.ok(artA && artB);

  const pinCalls = [];
  const cb = noopCallbacks({
    mmioRead32() {
      slowMmioCalls++;
      return 0;
    },
    writePinDrive(pinIdx, lvl) {
      pinCalls.push({ pinIdx, lvl });
    },
  });
  const instA = instantiateCpuArtifact(artA, arena.memory, cb);
  const instB = instantiateCpuArtifact(artB, arena.memory, cb);

  const table = new globalThis.WebAssembly.Table({ initial: 16, element: 'anyfunc' });
  table.set(1, instA.rawRunFn);
  table.set(2, instB.rawRunFn);
  const trampoline = createCpuTrampoline(arena.memory, table);
  assert.ok(trampoline);

  // Populate per-core dispatchTable in Arena for pc=0 -> slot 1, pc=4 -> slot 2
  const dt = core.dispatchTableOffset;
  arena.views.u32[(dt + ((0 >>> 1) & 1023) * 8) >>> 2] = 0;
  arena.views.i32[(dt + ((0 >>> 1) & 1023) * 8 + 4) >>> 2] = 1;
  arena.views.u32[(dt + ((4 >>> 1) & 1023) * 8) >>> 2] = 4;
  arena.views.i32[(dt + ((4 >>> 1) & 1023) * 8 + 4) >>> 2] = 2;

  arena.views.i32[(layout.pinByName.get('PA0').arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] =
    0x8000_0000 | 0;
  initCoreArena(arena.views, layout, 0, 1000, 100);

  const exit = trampoline.runChain(core.ccbOffset, dt, 1);
  assert.equal(exit, CPU_EXIT_PIN_FLUSH);
  assert.equal(
    slowMmioCalls,
    0,
    'all 6 const MMIO reads and static SRAM must bypass slow callbacks',
  );
  assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 10);
  assert.equal(arena.views.u32[layout.memoryByName.get('sram').arenaOffset >>> 2], 20);
  assert.equal(pinCalls.length, 1);
  assert.equal(arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 80);
});

test('createCpuTrampoline exits cleanly when 0 < cyclesLeft < block.totalCycles on dispatchTable-chaining block', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'trampoline-rem-isa',
        codeSpace: 'rom',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'rom',
        addressBits: 16,
        staticRanges: [
          { base: 0, size: 64, memory: 'rom', offset: 0, writable: false, executable: true },
        ],
      },
    ],
    [{ name: 'rom', size: 64 }],
    [],
  );

  const session = new CpuIrSessionBuilder();
  const loopBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x3c,
      code: new Uint8Array(64),
      codeBase: 0,
      codeLimit: 0x40,
      decodeInstruction(pc, _c, _base, b) {
        b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(1)));
        b.branch(pc);
        return { size: 4, cycles: 4 };
      },
    }),
  );
  assert.equal(loopBlock.totalCycles, 4);

  for (const tier of [1, 2]) {
    const arena = createTestArena(layout);
    const core = layout.cores[0];
    const art = compileCpuBlocksToWasm(layout, 0, [loopBlock], tier);
    assert.ok(art);
    const inst = instantiateCpuArtifact(art, arena.memory, noopCallbacks());
    const table = new globalThis.WebAssembly.Table({ initial: 4, element: 'anyfunc' });
    table.set(1, inst.rawRunFn);
    const trampoline = createCpuTrampoline(arena.memory, table);
    assert.ok(trampoline);

    const dt = core.dispatchTableOffset;
    const slotIdx = (0x3c >>> 1) & 1023;
    arena.views.u32[(dt + slotIdx * 8) >>> 2] = 0x3c;
    arena.views.i32[(dt + slotIdx * 8 + 4) >>> 2] = 1;

    initCoreArena(arena.views, layout, 0, 100, 7); // 7 cyclesLeft -> runs 1 iter (4 cycles), leaves 3 < 4
    arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] = 0x3c;
    arena.views.u32[core.regByName.get('pc').byteOffset >>> 2] = 0x3c;

    const exit = trampoline.runChain(core.ccbOffset, dt, 1);
    assert.equal(exit, CPU_EXIT_QUANTUM_END);
    assert.equal(arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 3);
    assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 1);
    assert.equal(arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2], 0x3c);

    // Calling runChain again with remaining 3 < 4 must immediately exit without hanging
    const exit2 = trampoline.runChain(core.ccbOffset, dt, 1);
    assert.equal(exit2, CPU_EXIT_QUANTUM_END);
    assert.equal(arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 3);
    assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 1);
  }
});

test('inline MMIO fragments execute LOAD/STORE on directMode and staticRanges spaces and decline unsupported ops cleanly', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'inline-mmio-mem',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus', __periph: '__periph', aux: 'aux' },
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [],
      },
    ],
    [
      { name: 'bus', addressBits: 32, pageBits: 12 },
      {
        name: '__periph',
        addressBits: 8,
        directSlice: {
          memory: '__periph',
          offset: 0,
          size: 256,
          writable: true,
          executable: false,
        },
      },
      {
        name: 'aux',
        addressBits: 16,
        staticRanges: [
          {
            base: 0x1000,
            size: 64,
            memory: 'auxram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      },
    ],
    [
      { name: '__periph', size: 256 },
      { name: 'auxram', size: 64 },
    ],
    [],
  );

  const busIdx = layout.spaceByName.get('bus').index;
  const s = new CpuIrSessionBuilder();

  // Direct space LOAD & STORE inline fragments
  s.resetForBlock(layout, 0);
  const rdDirectRes = s.load('__periph', 4, s.constI32(0x10));
  const rdDirectSnap = s.snapshotInlineFragment();
  const rdDirectInline = {
    ...rdDirectSnap,
    addrValId: -1,
    dataValId: -1,
    resultValId: rdDirectRes.id,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, rdDirectInline, false), true);

  s.resetForBlock(layout, 0);
  const wrData = s.constI32(0);
  s.store('__periph', 4, s.constI32(0x10), wrData);
  const wrDirectSnap = s.snapshotInlineFragment();
  const wrDirectInline = { ...wrDirectSnap, addrValId: -1, dataValId: wrData.id, resultValId: -1 };
  assert.equal(isSupportedInlineMmioFragment(layout, wrDirectInline, true), true);

  // StaticRange LOAD inline fragment
  s.resetForBlock(layout, 0);
  const rdStaticRes = s.load('aux', 4, s.constI32(0x1004));
  const rdStaticSnap = s.snapshotInlineFragment();
  const rdStaticInline = {
    ...rdStaticSnap,
    addrValId: -1,
    dataValId: -1,
    resultValId: rdStaticRes.id,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, rdStaticInline, false), true);

  // Unsupported fragment: dynamic LOAD on non-direct space must be rejected (never silently return 0)
  s.resetForBlock(layout, 0);
  const badRes = s.load('aux', 4, s.readReg('r0'));
  const badSnap = s.snapshotInlineFragment();
  const badInline = { ...badSnap, addrValId: -1, dataValId: -1, resultValId: badRes.id };
  assert.equal(isSupportedInlineMmioFragment(layout, badInline, false), false);

  const profiles = new Map([
    [
      0,
      { addr: 0x4000_0000, spaceIndex: busIdx, width: 4, isWrite: false, inline: rdDirectInline },
    ],
    [1, { addr: 0x4000_0000, spaceIndex: busIdx, width: 4, isWrite: true, inline: wrDirectInline }],
    [
      2,
      { addr: 0x4000_0004, spaceIndex: busIdx, width: 4, isWrite: false, inline: rdStaticInline },
    ],
    [3, { addr: 0x4000_0008, spaceIndex: busIdx, width: 4, isWrite: false, inline: badInline }],
  ]);

  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        const v0 = ir.load('bus', 4, ir.constI32(0x4000_0000));
        ir.store('bus', 4, ir.constI32(0x4000_0000), ir.addI32(v0, ir.constI32(5)));
        ir.writeReg('r1', ir.load('bus', 4, ir.constI32(0x4000_0004)));
        ir.writeReg('r2', ir.load('bus', 4, ir.constI32(0x4000_0008)));
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const art = compileCpuBlocksToWasm(layout, 0, [block], 1, undefined, profiles);
  assert.ok(art);
  const arena = createTestArena(layout);
  initCoreArena(arena.views, layout, 0, 1000, 10);
  const periphOff = layout.memoryByName.get('__periph').arenaOffset;
  const auxOff = layout.memoryByName.get('auxram').arenaOffset;
  arena.views.dv.setUint32(periphOff + 0x10, 42, true);
  arena.views.dv.setUint32(auxOff + 0x04, 99, true);

  let slowReads = 0;
  let slowWrites = 0;
  instantiateCpuArtifact(
    art,
    arena.memory,
    noopCallbacks({
      mmioRead32(_s, addr) {
        slowReads++;
        return addr === 0x4000_0008 ? 777 : 0;
      },
      mmioWrite32() {
        slowWrites++;
      },
    }),
  ).run();

  assert.equal(arena.views.dv.getUint32(periphOff + 0x10, true), 47);
  assert.equal(arena.views.u32[layout.cores[0].regByName.get('r1').byteOffset >>> 2], 99);
  assert.equal(arena.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2], 777);
  assert.equal(slowReads, 1, 'only the unsupported inline fragment should fall back to slow read');
  assert.equal(slowWrites, 0, 'direct __periph store should stay inline');
});

test('Tier-0 nearestFloat tie-to-even matches IEEE-754 and Wasm f32/f64.nearest', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'f0', type: 'f32' },
          { name: 'f1', type: 'f32' },
          { name: 'd0', type: 'f64' },
          { name: 'd1', type: 'f64' },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 16,
        directSlice: { memory: 'ram', offset: 0, size: 65536, writable: true, executable: true },
      },
    ],
    [{ name: 'ram', size: 65536 }],
    [],
  );

  const s = new CpuIrSessionBuilder();
  const blk = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.writeReg('f1', ir.nearestF32(ir.readReg('f0')));
        ir.writeReg('d1', ir.nearestF64(ir.readReg('d0')));
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const art = compileCpuBlocksToWasm(layout, 0, [blk], 1);
  assert.ok(art);

  const tier0 = new Tier0Interpreter();
  const a0 = createTestArena(layout);
  const a1 = createTestArena(layout);
  const inst1 = instantiateCpuArtifact(art, a1.memory, noopCallbacks());
  const core0 = layout.cores[0];
  const f0Off = core0.regByName.get('f0').byteOffset;
  const f1Off = core0.regByName.get('f1').byteOffset;
  const d0Off = core0.regByName.get('d0').byteOffset;
  const d1Off = core0.regByName.get('d1').byteOffset;

  const cases = [
    [2.5, 2],
    [1.5, 2],
    [0.5, 0],
    [-0.5, -0],
    [-1.5, -2],
    [-2.5, -2],
    [-3.5, -4],
    [3.5, 4],
  ];
  for (const [input, expected] of cases) {
    initCoreArena(a0.views, layout, 0, 1000, 10);
    initCoreArena(a1.views, layout, 0, 1000, 10);
    a0.views.dv.setFloat32(f0Off, input, true);
    a1.views.dv.setFloat32(f0Off, input, true);
    a0.views.dv.setFloat64(d0Off, input, true);
    a1.views.dv.setFloat64(d0Off, input, true);

    tier0.runBlock(layout, a0.views, blk, noopCallbacks(), false, false);
    inst1.run();

    const t0F32 = a0.views.dv.getFloat32(f1Off, true);
    const t1F32 = a1.views.dv.getFloat32(f1Off, true);
    const t0F64 = a0.views.dv.getFloat64(d1Off, true);
    const t1F64 = a1.views.dv.getFloat64(d1Off, true);
    assert.ok(
      Object.is(t0F32, expected),
      `f32 nearest(${input}): got ${t0F32}, expected ${expected}`,
    );
    assert.ok(Object.is(t0F32, t1F32), `f32 Tier-0 (${t0F32}) vs Tier-1 (${t1F32}) for ${input}`);
    assert.ok(
      Object.is(t0F64, expected),
      `f64 nearest(${input}): got ${t0F64}, expected ${expected}`,
    );
    assert.ok(Object.is(t0F64, t1F64), `f64 Tier-0 (${t0F64}) vs Tier-1 (${t1F64}) for ${input}`);
  }
});

test('Slow MMIO attention exits at next INSN_MARK in Tier-0 and Tier-1 Wasm with exact refund', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'r0', type: 'u32' },
        ],
        flags: [],
      },
    ],
    [{ name: 'bus', addressBits: 32, pageBits: 12 }],
    [{ name: 'sram', size: 4096 }],
    [],
  );

  const s = new CpuIrSessionBuilder();
  const block = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 12,
      decodeInstruction(pc, _c, _b, ir) {
        if (pc === 0) {
          ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(1));
          ir.fallthrough(4);
          return { size: 4, cycles: 2 };
        }
        if (pc === 4) {
          ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(2));
          ir.fallthrough(8);
          return { size: 4, cycles: 3 };
        }
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
        ir.branch(12);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  assert.equal(block.instructionCount, 3);
  assert.equal(block.totalCycles, 6);

  const art = compileCpuBlocksToWasm(layout, 0, [block], 1);
  assert.ok(art);

  const core0 = layout.cores[0];
  const runAndAssert = (mode) => {
    const arena = createTestArena(layout);
    initCoreArena(arena.views, layout, 0, 1000, 100);
    const writes = [];
    const cbs = noopCallbacks({
      mmioWrite32(_space, addr, _width, val) {
        writes.push([addr >>> 0, val >>> 0]);
        if (val === 1) {
          // Simulate onExternalMmioEffect setting CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED after a pin-mutating MMIO write
          arena.views.u32[(core0.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = (1 << 2) | (1 << 3);
        }
      },
    });
    const exit =
      mode === 'tier0'
        ? new Tier0Interpreter().runBlock(layout, arena.views, block, cbs, false, false)
        : instantiateCpuArtifact(art, arena.memory, cbs).run();

    assert.equal(exit, CPU_EXIT_ATTENTION, `${mode}: must exit with CPU_EXIT_ATTENTION`);
    assert.deepEqual(
      writes,
      [[0x4000_0000, 1]],
      `${mode}: second MMIO write must not run before boundary`,
    );
    assert.equal(
      arena.views.u32[(core0.ccbOffset + CCB_PC_OFF) >>> 2],
      4,
      `${mode}: nextPc must be 4`,
    );
    assert.equal(
      arena.views.i32[(core0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
      98,
      `${mode}: cyclesLeft must refund insns 2..3 (100 - 2 = 98)`,
    );
    assert.equal(
      arena.views.u64[(core0.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3],
      1n,
      `${mode}: insnCount must reflect only 1 executed instruction`,
    );
  };

  runAndAssert('tier0');
  runAndAssert('tier1');
});

test('MMIO-IC strict sitePc scoping avoids unrelated RAM store bloat, hits cache, and memoizes fragment validation', () => {
  const pins = Array.from({ length: 16 }, (_, i) => `P${i}`);
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'test32',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus', periph: 'periph' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        unmapped: 'zero',
        staticRanges: [
          {
            base: 0x2000_0000,
            size: 1024,
            memory: 'sram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      },
      {
        name: 'periph',
        addressBits: 8,
        directSlice: {
          memory: '__periph',
          offset: 0,
          size: 256,
          writable: true,
          executable: false,
        },
      },
    ],
    [
      { name: 'sram', size: 1024 },
      { name: '__periph', size: 256 },
    ],
    pins,
  );

  // Build 32 distinct promoted 16-pin GPIO-style inline MMIO write profiles at sitePc 0x100..0x17c
  const profiles = new Map();
  const s = new CpuIrSessionBuilder();
  const busIdx = layout.spaceByName.get('bus').index;
  for (let i = 0; i < 32; i++) {
    s.resetForBlock(layout, 0);
    const addrVal = s.constI32(0x4000_0000 + i * 4);
    const dataVal = s.constI32(0);
    s.store('periph', 4, s.constI32((i * 4) & 0xfc), dataVal);
    for (let p = 0; p < 16; p++) {
      const bit = s.andI32(s.shrUI32(dataVal, s.constI32(p)), s.constI32(1));
      s.writePinDrive(`P${p}`, bit, 25);
    }
    const snap = s.snapshotInlineFragment();
    profiles.set(i, {
      addr: 0x4000_0000 + i * 4,
      spaceIndex: busIdx,
      width: 4,
      isWrite: true,
      sitePc: 0x100 + i * 4,
      inline: {
        tape: snap.tape,
        valKinds: snap.valKinds,
        f64Pool: snap.f64Pool,
        addrValId: addrVal.id,
        dataValId: dataVal.id,
        resultValId: -1,
      },
    });
  }

  // Unrelated RAM-store block at entryPc 0x200 with 8 dynamic 32-bit stores
  const ramBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0x200,
      code: new Uint8Array(64),
      codeBase: 0x200,
      codeLimit: 0x220,
      maxInstructions: 8,
      decodeInstruction(pc, _c, _b, ir) {
        const off = pc - 0x200;
        ir.store('bus', 4, ir.addI32(ir.readReg('r0'), ir.constI32(off)), ir.readReg('r1'));
        if (off === 28) ir.halt(pc + 4);
        else ir.fallthrough(pc + 4);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  // Matching site block at entryPc 0x100 with 1 dynamic 32-bit store
  const mmioBlock = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0x100,
      code: new Uint8Array(16),
      codeBase: 0x100,
      codeLimit: 0x104,
      maxInstructions: 1,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.store('bus', 4, ir.readReg('r0'), ir.readReg('r1'));
        ir.halt(0x104);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const cache = new CpuWasmArtifactCache();
  const artPlain = compileCpuBlocksToWasm(layout, 0, [ramBlock], 1, cache);
  const artWithUnrelatedProfiles = compileCpuBlocksToWasm(
    layout,
    0,
    [ramBlock],
    1,
    cache,
    profiles,
  );
  assert.ok(artPlain);
  assert.equal(
    artWithUnrelatedProfiles,
    artPlain,
    'unrelated sitePc MMIO profiles must not bloat or cache-miss dynamic RAM store blocks',
  );

  // Matching sitePc=0x100 must inline ONLY its own 1 profile (not 4 copies of other sites!)
  const singleProfile = new Map([[0, profiles.get(0)]]);
  const artMmio1 = compileCpuBlocksToWasm(layout, 0, [mmioBlock], 1, undefined, singleProfile);
  const artMmio32 = compileCpuBlocksToWasm(layout, 0, [mmioBlock], 1, undefined, profiles);
  assert.ok(artMmio1);
  assert.ok(artMmio32);
  assert.equal(
    artMmio32.wasmBytes.byteLength,
    artMmio1.wasmBytes.byteLength,
    'dynamic MMIO site must inline only its own sitePc profile, not 4x copies of other sites',
  );

  // Memoized isSupportedInlineMmioFragment must validate 5000 repeat calls in O(1)
  const sampleInline = profiles.get(0).inline;
  assert.equal(isSupportedInlineMmioFragment(layout, sampleInline, true), true);
  const t0 = globalThis.performance.now();
  for (let k = 0; k < 5000; k++) {
    assert.equal(isSupportedInlineMmioFragment(layout, sampleInline, true), true);
  }
  assert.ok(
    globalThis.performance.now() - t0 < 50,
    'memoized isSupportedInlineMmioFragment must stay fast',
  );
});

test('P2: Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC (>32 blocks), and Flash PE with codeEpoch guard', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'p2test',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'lr', type: 'u32', initial: 0 },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        unmapped: 'zero',
        staticRanges: [
          {
            base: 0,
            size: 4096,
            memory: 'flash',
            offset: 0,
            writable: false,
            executable: true,
          },
        ],
      },
    ],
    [{ name: 'flash', size: 4096 }],
    [],
  );

  // Build a >34-block region exercising:
  // - Block 0 (0x000): Read-only Flash PE load @ 0x800 (constant 0x01020304 -> r1) + CALL leaf @ 0x200 (lr=0x004)
  // - Block 1 (0x004): Switch dispatch JUMP via r2 to 4 PIC targets: 0x100, 0x104, 0x108, 0x10c
  // - Blocks 2..5 (0x100..0x10c): CALL midFunc @ 0x300 (lr=0x400 + i*4) -> returns via Shadow RAS!
  // - Block 6 (0x200): Hot leaf callee: r0 += (r1 & 0xff), JUMP(lr) -> fused into Block 0!
  // - Block 7 (0x300): Non-leaf / shared callee ending in JUMP(lr) (uses Shadow RAS to return to 0x400 + i*4)
  // - Blocks 8..11 (0x400..0x40c): increment r0 by case index, update switch idx r2 = (r2 + 1) & 3, r1 = counter; BRANCH 0x500
  // - Blocks 12..35 (0x500..0x558): 24 straight-line filler blocks (forcing N > 32 so naive scan would bail!) -> loop counter check -> 0x000 or halt
  const s = new CpuIrSessionBuilder();
  const code = new Uint8Array(4096);
  const mk = (entryPc, codeLimit, decodeFn) =>
    optimizeCpuBlock(
      layout,
      buildCpuBlock(s, {
        layout,
        coreIndex: 0,
        entryPc,
        code,
        codeBase: 0,
        codeLimit,
        maxInstructions: 4,
        decodeInstruction: decodeFn,
      }),
    );

  const blk0 = mk(0x000, 0x004, (pc, _c, _b, ir) => {
    const lit = ir.load('bus', 4, ir.constI32(0x800), false);
    ir.writeReg('r1', ir.addI32(lit, ir.constI32(10))); // Flash PE folds 0x01020304 + 10 -> 0x0102030e!
    ir.writeReg('lr', ir.constI32(pc + 4));
    ir.branch(0x200);
    return { size: 4, cycles: 1 };
  });

  // Wait: pc + 4 for arm idx is 0x104 + idx*4, so place switch arms at 0x100, 0x110, 0x120, 0x130, and return PCs at 0x104, 0x114, 0x124, 0x134!
  const armBlocks = [0, 1, 2, 3].map((idx) => {
    const pcCall = 0x100 + idx * 0x10;
    const pcRet = pcCall + 4;
    const callBlk = mk(pcCall, pcCall + 4, (pc, _c, _b, ir) => {
      ir.writeReg('lr', ir.constI32(pc + 4));
      ir.branch(0x300);
      return { size: 4, cycles: 1 };
    });
    const retBlk = mk(pcRet, pcRet + 4, (_pc, _c, _b, ir) => {
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(idx + 1)));
      ir.writeReg('r2', ir.andI32(ir.addI32(ir.readReg('r2'), ir.constI32(1)), ir.constI32(3)));
      ir.branch(0x500);
      return { size: 4, cycles: 1 };
    });
    return { pcCall, callBlk, retBlk };
  });

  // Adjust switch target computation to 0x100 + (r2 << 4)
  const blkSwitchAligned = mk(0x004, 0x008, (_pc, _c, _b, ir) => {
    ir.jump(ir.addI32(ir.constI32(0x100), ir.shlI32(ir.readReg('r2'), ir.constI32(4))));
    return { size: 4, cycles: 1 };
  });

  // Leaf callee 0x200: r0 += (r1 & 0xff), JUMP(lr)
  const blkLeaf = mk(0x200, 0x204, (_pc, _c, _b, ir) => {
    ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.andI32(ir.readReg('r1'), ir.constI32(0xff))));
    ir.jump(ir.readReg('lr'));
    return { size: 4, cycles: 2 };
  });

  // Shared helper 0x300 (includes IF to prevent leaf-inlining while exercising Shadow RAS!): r0 += 7, JUMP(lr)
  const blkShared = mk(0x300, 0x304, (_pc, _c, _b, ir) => {
    ir.if(
      ir.neI32(ir.readReg('r1'), ir.constI32(0)),
      () => ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(7))),
      () => {},
    );
    ir.jump(ir.readReg('lr'));
    return { size: 4, cycles: 1 };
  });

  // 26 chain blocks from 0x500..0x564 -> back to 0x000 -> pushes region size cleanly past 32 blocks!
  const chainBlocks = [];
  for (let k = 0; k < 26; k++) {
    const cur = 0x500 + k * 4;
    const nxt = k === 25 ? 0x000 : cur + 4;
    chainBlocks.push(
      mk(cur, cur + 4, (_pc, _c, _b, ir) => {
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
        ir.branch(nxt);
        return { size: 4, cycles: 1 };
      }),
    );
  }

  const allBlocks = [
    blk0,
    blkSwitchAligned,
    ...armBlocks.flatMap((a) => [a.callBlk, a.retBlk]),
    blkLeaf,
    blkShared,
    ...chainBlocks,
  ];
  assert.ok(allBlocks.length > 32, 'region must exceed 32 blocks to prove PGO PIC & Shadow RAS');

  // Seed Flash arena constant at offset 0x800 in a test arena first so PE captures it
  const flashOff = layout.memoryByName.get('flash').arenaOffset;
  const setupArena = createTestArena(layout);
  initCoreArena(setupArena.views, layout, 0, 1000, 200);
  setupArena.views.dv.setUint32(flashOff + 0x800, 0x0102_0304, true);

  const picTargetsByBlock = new Map([[0x004, armBlocks.map((a) => a.pcCall)]]);
  const art = compileCpuBlocksToWasm(
    layout,
    0,
    allBlocks,
    2,
    undefined,
    undefined,
    undefined,
    false,
    {
      picTargetsByBlock,
      flashPe: { arenaBytes: setupArena.views.u8, codeEpoch: 7 },
      inlineHotLeaves: true,
    },
  );
  assert.ok(art);
  assert.equal(
    art.entryCycles,
    3,
    'inlined head block0 (1 cyc) + leaf (2 cyc) must expose entryCycles=3',
  );
  assert.deepEqual(art.usedFlashMemories, ['flash']);

  const blockByPc = new Map(allBlocks.map((b) => [b.entryPc >>> 0, b]));
  const c0 = layout.cores[0];
  const r0Off = c0.regByName.get('r0').byteOffset >>> 2;
  const r1Off = c0.regByName.get('r1').byteOffset >>> 2;
  const r2Off = c0.regByName.get('r2').byteOffset >>> 2;
  const lrOff = c0.regByName.get('lr').byteOffset >>> 2;

  // Run 10_000 cycles in Tier-0 reference vs Tier-2/3 compiled Wasm (must execute entire 10_000 cycles inside Wasm!)
  const runTier0 = (cycles) => {
    const a = createTestArena(layout);
    initCoreArena(a.views, layout, 0, 1000, cycles);
    a.views.dv.setUint32(flashOff + 0x800, 0x0102_0304, true);
    const bus = layout.spaceByName.get('bus');
    a.views.u32[(bus.tlbOffset + TLB_READ_TAG_OFF) >>> 2] = 0;
    a.views.u32[(bus.tlbOffset + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
    a.views.i32[(bus.tlbOffset + TLB_ARENA_DELTA_OFF) >>> 2] = flashOff | 0;
    const tier0 = new Tier0Interpreter();
    while (a.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] > 0) {
      const pc = a.views.u32[(c0.ccbOffset + CCB_PC_OFF) >>> 2] >>> 0;
      const b = blockByPc.get(pc);
      assert.ok(b, `missing block at pc 0x${pc.toString(16)}`);
      if (a.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] < b.totalCycles) break;
      const exit = tier0.runBlock(layout, a.views, b, {
        mmioRead32: () => 0,
        mmioRead64: () => 0n,
        mmioWrite32: () => {},
        mmioWrite64: () => {},
        writePinDrive: () => {},
        readPinLevel: () => -1,
        trap: () => 0,
        memFill: () => 0,
      });
      if (exit !== CPU_EXIT_QUANTUM_END) break;
    }
    return {
      r0: a.views.u32[r0Off],
      r1: a.views.u32[r1Off],
      r2: a.views.u32[r2Off],
      lr: a.views.u32[lrOff],
      pc: a.views.u32[(c0.ccbOffset + CCB_PC_OFF) >>> 2],
      insns: a.views.u64[(c0.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3],
      rem: a.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
    };
  };

  // Pick cycle count ending cleanly right on a block boundary (1 loop iter = 33 cycles; 300 iters = 9900 cycles)
  const cycles = 33 * 300;
  const ref = runTier0(cycles);

  const wArena = createTestArena(layout);
  initCoreArena(wArena.views, layout, 0, 1000, cycles);
  wArena.views.dv.setUint32(flashOff + 0x800, 0x0102_0304, true);
  wArena.views.u32[(c0.ccbOffset + CCB_CODE_EPOCH_OFF) >>> 2] = 7;
  const inst = instantiateCpuArtifact(art, wArena.memory, {
    mmioRead32: () => 0,
    mmioRead64: () => 0n,
    mmioWrite32: () => {},
    mmioWrite64: () => {},
    writePinDrive: () => {},
    readPinLevel: () => -1,
    trap: () => 0,
    memFill: () => 0,
  });
  const wExit = inst.run();
  assert.equal(wExit, CPU_EXIT_QUANTUM_END);
  assert.equal(
    wArena.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
    0,
    'must run all 9300 cycles in single Wasm entry via PIC + Shadow RAS + leaf inline!',
  );
  assert.equal(wArena.views.u32[r0Off], ref.r0);
  assert.equal(wArena.views.u32[r1Off], ref.r1);
  assert.equal(wArena.views.u32[r2Off], ref.r2);
  assert.equal(wArena.views.u32[lrOff], ref.lr);
  assert.equal(wArena.views.u32[(c0.ccbOffset + CCB_PC_OFF) >>> 2], ref.pc);
  assert.equal(wArena.views.u64[(c0.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], ref.insns);

  // Code-write epoch mismatch must immediately bail out with CPU_EXIT_ATTENTION at 0 cycles consumed!
  wArena.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = 500;
  wArena.views.u32[(c0.ccbOffset + CCB_CODE_EPOCH_OFF) >>> 2] = 8;
  assert.equal(inst.run(), CPU_EXIT_ATTENTION);
  assert.equal(wArena.views.i32[(c0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 500);
});

test('CPU async WebAssembly.compile unblocks oversized >4KB Tier-2 and persists binary bundle across caches', async () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'asynctest',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 12 },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        unmapped: 'zero',
        staticRanges: [
          {
            base: 0,
            size: 0x2000,
            memory: 'flash',
            offset: 0,
            writable: false,
            executable: true,
          },
        ],
      },
    ],
    [{ name: 'flash', size: 0x2000 }],
    [],
  );
  const c0 = layout.cores[0];
  const s = new CpuIrSessionBuilder();
  const code = new Uint8Array(0x2000);
  const mk = (entryPc, codeLimit, decodeFn) =>
    optimizeCpuBlock(
      layout,
      buildCpuBlock(s, {
        layout,
        coreIndex: 0,
        entryPc,
        code,
        codeBase: 0,
        codeLimit,
        maxInstructions: 4,
        decodeInstruction: decodeFn,
      }),
    );

  // Build 120 connected basic blocks (> 4KB browser sync budget, < 64KB async budget)
  const BLOCK_COUNT = 120;
  const region = [];
  for (let i = 0; i < BLOCK_COUNT; i++) {
    const pc = i * 4;
    region.push(
      mk(pc, pc + 4, (_p, _c, _b, ir) => {
        const cur0 = ir.readReg('r0');
        ir.writeReg('r0', ir.addI32(cur0, ir.constI32((i % 7) + 1)));
        if (i + 1 < BLOCK_COUNT) {
          ir.branch((i + 1) * 4);
        } else {
          const nextR1 = ir.subI32(ir.readReg('r1'), ir.constI32(1));
          ir.writeReg('r1', nextR1);
          ir.condBranch(ir.gtUI32(nextR1, ir.constI32(0)), 0, BLOCK_COUNT * 4);
        }
        return { size: 4, cycles: 1 };
      }),
    );
  }
  const haltBlock = mk(BLOCK_COUNT * 4, BLOCK_COUNT * 4 + 4, (p, _c, _b, ir) => {
    ir.halt(p);
    return { size: 4, cycles: 1 };
  });
  const blockMap = new Map([...region, haltBlock].map((b) => [b.entryPc, b]));

  const store = createMemoryPersistentArtifactStore();
  const cache1 = new CpuWasmArtifactCache(store);

  // Strict sync cap (3840B) rejects the full oversized Tier-2 region
  const syncTooBig = compileCpuBlocksToWasm(
    layout,
    0,
    region,
    2,
    cache1,
    undefined,
    CPU_WASM_MODULE_BUDGET,
  );
  assert.equal(syncTooBig, undefined);

  // Concurrent async compiles deduplicate into 1 WebAssembly.compile + persist to store
  const [asyncA, asyncB] = await Promise.all([
    compileCpuBlocksToWasmAsync(layout, 0, region, 2, cache1),
    compileCpuBlocksToWasmAsync(layout, 0, region, 2, cache1),
  ]);
  assert.ok(asyncA);
  assert.equal(asyncA, asyncB);
  assert.ok(asyncA.wasmBytes > CPU_WASM_MODULE_BUDGET);
  assert.ok(asyncA.wasmBytes <= CPU_WASM_TIER2_BUDGET_SYNC);
  assert.equal(cache1.persistentStats.asyncCompiles, 1);
  assert.equal(store.size, 1);

  const dummyCallbacks = {
    mmioRead32: () => 0,
    mmioRead64: () => 0n,
    mmioWrite32: () => {},
    mmioWrite64: () => {},
    writePinDrive: () => {},
    readPinLevel: () => -1,
    trap: () => 0,
    memFill: () => 0,
  };

  // Run Tier-0 baseline vs async Tier-2 Wasm
  const refArena = createTestArena(layout);
  initCoreArena(refArena.views, layout, 0, 1000, 20000);
  const t0 = new Tier0Interpreter();
  for (let steps = 0; steps < 5000; steps++) {
    const pc = refArena.views.u32[c0.registers[0].byteOffset >>> 2];
    const blk = blockMap.get(pc);
    if (!blk) break;
    const exit = t0.runBlock(layout, refArena.views, blk, dummyCallbacks, false, false);
    if (exit === CPU_EXIT_HALT) break;
  }
  const refR0 = refArena.views.u32[c0.registers[1].byteOffset >>> 2];
  const refR1 = refArena.views.u32[c0.registers[2].byteOffset >>> 2];

  const runLoaded = (artifact) => {
    const arena = createTestArena(layout);
    initCoreArena(arena.views, layout, 0, 1000, 20000);
    const inst = instantiateCpuArtifact(artifact, arena.memory, dummyCallbacks, arena.table);
    const exit = inst.run();
    assert.equal(exit, CPU_EXIT_QUANTUM_END); // exits at halt PC (not compiled in loop slice)
    assert.equal(arena.views.u32[(c0.ccbOffset + CCB_PC_OFF) >>> 2], BLOCK_COUNT * 4);
    assert.equal(arena.views.u32[c0.registers[1].byteOffset >>> 2], refR0);
    assert.equal(arena.views.u32[c0.registers[2].byteOffset >>> 2], refR1);
  };
  runLoaded(asyncA);

  // Persistent store preload into a brand-new cache hydrates synchronously with zero recompile
  const cache2 = new CpuWasmArtifactCache(store);
  const loadedCount = await cache2.preloadPersistentStore();
  assert.equal(loadedCount, 1);
  assert.equal(cache2.persistentStats.asyncCompiles, 0);
  const cachedArt = lookupCachedCpuWasm(layout, 0, region, 2, cache2);
  assert.ok(cachedArt);
  runLoaded(cachedArt);

  // Binary bundle round-trip & invalid blob guard into a clean store-less cache
  const blob = encodeCpuArtifactBundle(cache1.exportSnapshots());
  assert.equal(decodeCpuArtifactBundle(new Uint8Array([1, 2, 3, 4])).length, 0);
  const decoded = decodeCpuArtifactBundle(blob);
  assert.equal(decoded.length, 1);
  const cache3 = new CpuWasmArtifactCache();
  assert.equal(await cache3.importSnapshots(decoded, true), 1);
  const hydratedArt = lookupCachedCpuWasm(layout, 0, region, 2, cache3);
  assert.ok(hydratedArt);
  runLoaded(hydratedArt);
});
