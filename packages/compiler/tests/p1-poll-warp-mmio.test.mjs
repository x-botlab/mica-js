import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_IRQ_ENABLED_OFF,
  CCB_IRQ_PENDING_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_QUANTUM_END,
  CpuIrSessionBuilder,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  emitMmioBulkDmaCopy,
  emitMmioLinearCounter,
  emitMmioSetClear,
  emitMmioW1C,
  instantiateCpuArtifact,
  isSupportedInlineMmioFragment,
  optimizeCpuBlock,
} from '../dist/index.js';

function createArena(layout) {
  const memory = new globalThis.WebAssembly.Memory({
    initial: layout.pageCount,
    maximum: layout.pageCount,
  });
  const views = createCpuArenaViews(memory.buffer);
  return { memory, views };
}

function initCore(views, layout, coreIdx, cyclePs, cyclesLeft, pc = 0) {
  const core = layout.cores[coreIdx];
  const ccb = core.ccbOffset;
  views.u32[(ccb + CCB_PC_OFF) >>> 2] = pc >>> 0;
  views.u32[(ccb + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs >>> 0;
  views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft | 0;
  views.u32[(ccb + CCB_RUN_STATE_OFF) >>> 2] = 0;
  views.u32[(ccb + CCB_ATTENTION_OFF) >>> 2] = 0;
  views.u32[(ccb + CCB_IRQ_PENDING_OFF) >>> 2] = 0;
  views.u32[(ccb + CCB_IRQ_ENABLED_OFF) >>> 2] = 0;
  views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
  views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3] = BigInt(cyclesLeft) * BigInt(cyclePs);
}

function noopCallbacks(overrides = {}) {
  return {
    mmioRead32: () => 0,
    mmioRead64: () => 0n,
    mmioWrite32: () => {},
    mmioWrite64: () => {},
    writePinDrive: () => {},
    readPinLevel: () => 0,
    trap: () => 0,
    memFill: () => 0,
    memCopy: () => 0,
    ...overrides,
  };
}

test('Generic Poll-Loop Horizon Warp warps single- and multi-block SCC polling loops in O(1) with exact remainder', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'poll-test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'r0', type: 'u32' },
          { name: 'r1', type: 'u32' },
          { name: 'r2', type: 'u32' },
        ],
        flags: [{ name: 'Z' }],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 16,
        directSlice: {
          memory: 'sram',
          offset: 0,
          size: 4096,
          writable: true,
          executable: true,
        },
      },
    ],
    [{ name: 'sram', size: 4096 }],
    [],
  );

  const s = new CpuIrSessionBuilder();
  const dummyCode = new Uint8Array(32);

  // 2-block SCC polling loop:
  //   B0 (pc=0, 2 cycles, 1 insn): r0 = load(0x100); r1 = r0 & 1; Z = (r1 == 0); fallthrough 4
  //   B1 (pc=4, 3 cycles, 1 insn): if (Z) branch 0 else branch 8
  const b0 = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: dummyCode,
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        const v = ir.load('bus', 4, ir.constI32(0x100));
        ir.writeReg('r0', v);
        const bit = ir.andI32(v, ir.constI32(1));
        ir.writeReg('r1', bit);
        ir.writeFlag('Z', ir.eqzI32(bit));
        ir.fallthrough(4);
        return { size: 4, cycles: 2 };
      },
    }),
  );
  const b1 = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 4,
      code: dummyCode,
      codeBase: 0,
      codeLimit: 8,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.condBranch(ir.readFlag('Z'), 0, 8);
        return { size: 4, cycles: 3 };
      },
    }),
  );

  const art = compileCpuBlocksToWasm(layout, 0, [b0, b1], 2);
  assert.ok(art);

  const arena = createArena(layout);
  const sramOff = layout.memoryByName.get('sram').arenaOffset;
  arena.views.dv.setUint32(sramOff + 0x100, 0, true); // bit 0 == 0 -> keep polling

  const core0 = layout.cores[0];
  const budget = 10_000_003; // 2,000,000 full 5-cycle iters + 3 cycles left -> runs B0 (2 cyc) -> exits at B1 (pc=4) with 1 cycle left!
  initCore(arena.views, layout, 0, 10, budget, 0);

  const inst = instantiateCpuArtifact(art, arena.memory, noopCallbacks());
  const t0 = performance.now();
  const exit = inst.run();
  const elapsedMs = performance.now() - t0;

  assert.equal(exit, CPU_EXIT_QUANTUM_END);
  assert.equal(arena.views.u32[(core0.ccbOffset + CCB_PC_OFF) >>> 2], 4);
  assert.equal(arena.views.i32[(core0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 1);
  assert.equal(arena.views.u64[(core0.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], 4_000_001n);
  assert.equal(arena.views.u8[core0.flagByName.get('Z').byteOffset], 1);
  assert.ok(
    elapsedMs < 50,
    `Expected O(1) poll warp (<50ms for 10M cycles), took ${elapsedMs.toFixed(2)}ms`,
  );

  // When bit 0 flips to 1, loop exits immediately on iteration 1 at pc=8
  arena.views.dv.setUint32(sramOff + 0x100, 1, true);
  initCore(arena.views, layout, 0, 10, 1000, 0);
  const exit2 = inst.run();
  assert.equal(exit2, CPU_EXIT_QUANTUM_END);
  assert.equal(arena.views.u32[(core0.ccbOffset + CCB_PC_OFF) >>> 2], 8);
  assert.equal(arena.views.i32[(core0.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2], 995);
  assert.equal(arena.views.u64[(core0.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3], 2n);
  assert.equal(arena.views.u8[core0.flagByName.get('Z').byteOffset], 0);

  // Verify slow MMIO polling does NOT warp (lPollDirty == 1) and invokes callback every iteration
  const mmioLayout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'poll-mmio',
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
  const slowPollBlk = optimizeCpuBlock(
    mmioLayout,
    buildCpuBlock(s, {
      layout: mmioLayout,
      coreIndex: 0,
      entryPc: 0,
      code: dummyCode,
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        const v = ir.load('bus', 4, ir.constI32(0x4000_0000));
        ir.writeReg('r0', v);
        ir.condBranch(ir.eqzI32(v), 0, 4);
        return { size: 4, cycles: 2 };
      },
    }),
  );
  const slowArt = compileCpuBlocksToWasm(mmioLayout, 0, [slowPollBlk], 1);
  assert.ok(slowArt);
  const mmioArena = createArena(mmioLayout);
  initCore(mmioArena.views, mmioLayout, 0, 10, 200, 0);
  let reads = 0;
  instantiateCpuArtifact(
    slowArt,
    mmioArena.memory,
    noopCallbacks({
      mmioRead32() {
        reads++;
        return reads === 7 ? 1 : 0;
      },
    }),
  ).run();
  assert.equal(
    reads,
    7,
    'slow MMIO read must set lPollDirty and never warp past side-effecting reads',
  );
  assert.equal(mmioArena.views.u32[(mmioLayout.cores[0].ccbOffset + CCB_PC_OFF) >>> 2], 4);
  assert.equal(
    mmioArena.views.i32[(mmioLayout.cores[0].ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
    200 - 14,
  );
});

test('CCB IRQ bitmap exits Wasm immediately only when (pending & enabled) !== 0', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'irq-test',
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
        const v = ir.load('bus', 4, ir.constI32(0x4000_0000));
        const next = ir.addI32(ir.readReg('r0'), v);
        ir.writeReg('r0', next);
        ir.condBranch(ir.ltUI32(next, ir.constI32(10)), 0, 4);
        return { size: 4, cycles: 1 };
      },
    }),
  );

  const art = compileCpuBlocksToWasm(layout, 0, [blk], 1);
  assert.ok(art);

  const core0 = layout.cores[0];
  const arena = createArena(layout);
  initCore(arena.views, layout, 0, 10, 100, 0);
  // Pending IRQ bit 2, but enabled mask is 0 -> zero exit!
  arena.views.u32[(core0.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = 1 << 2;
  arena.views.u32[(core0.ccbOffset + CCB_IRQ_ENABLED_OFF) >>> 2] = 0;

  const inst = instantiateCpuArtifact(art, arena.memory, noopCallbacks({ mmioRead32: () => 1 }));
  const exitDisabled = inst.run();
  assert.equal(exitDisabled, CPU_EXIT_QUANTUM_END);
  assert.equal(arena.views.u32[core0.regByName.get('r0').byteOffset >>> 2], 10);

  // Now enable bit 2 -> exits immediately with CPU_EXIT_ATTENTION after iteration 1!
  initCore(arena.views, layout, 0, 10, 100, 0);
  arena.views.u32[core0.regByName.get('r0').byteOffset >>> 2] = 0;
  arena.views.u32[(core0.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = 1 << 2;
  arena.views.u32[(core0.ccbOffset + CCB_IRQ_ENABLED_OFF) >>> 2] = 1 << 2;
  const exitEnabled = inst.run();
  assert.equal(exitEnabled, CPU_EXIT_ATTENTION);
  assert.equal(arena.views.u32[core0.regByName.get('r0').byteOffset >>> 2], 1);
});

test('MMIO primitives (W1C, SetClear, LinearCounter, BulkDmaCopy) run inline in Wasm and match Tier-0', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'mmio-prim',
        codeSpace: 'bus',
        dataSpaces: { periph: 'periph' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', role: 'pc' },
          { name: 'r0', type: 'u32' },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        staticRanges: [
          {
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      },
      {
        name: 'periph',
        addressBits: 12,
        directSlice: {
          memory: 'periph_mem',
          offset: 0,
          size: 4096,
          writable: true,
          executable: false,
        },
      },
    ],
    [
      { name: 'sram', size: 4096 },
      { name: 'periph_mem', size: 4096 },
    ],
    [],
  );

  const busIdx = layout.spaceByName.get('bus').index;
  const s = new CpuIrSessionBuilder();

  // 1. W1C inline write at 0x4000_0000 -> clears bits in periph[0x00]
  s.resetForBlock(layout, 0);
  const w1cAddr = s.constI32(0);
  const w1cData = s.constI32(0);
  emitMmioW1C(s, 'periph', 0x00, 4, w1cData);
  const w1cInline = {
    ...s.snapshotInlineFragment(),
    addrValId: w1cAddr.id,
    dataValId: w1cData.id,
    resultValId: -1,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, w1cInline, true), true);

  // 2. SetClear inline write at 0x4000_0004 -> updates periph[0x04] (lo16 set, hi16 clear)
  s.resetForBlock(layout, 0);
  const scAddr = s.constI32(0);
  const scData = s.constI32(0);
  emitMmioSetClear(s, 'periph', 0x04, 4, scData);
  const scInline = {
    ...s.snapshotInlineFragment(),
    addrValId: scAddr.id,
    dataValId: scData.id,
    resultValId: -1,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, scInline, true), true);

  // 3. LinearCounter inline read at 0x4000_0008 -> computes from periph[0x10..0x17] (baseTime) & periph[0x18] (baseCount)
  s.resetForBlock(layout, 0);
  const cntAddr = s.constI32(0);
  const cntVal = emitMmioLinearCounter(s, {
    space: 'periph',
    baseTimeAddr: 0x10,
    baseCountAddr: 0x18,
    cyclePs: 100,
    prescaler: 2,
    period: 1000,
  });
  const cntInline = {
    ...s.snapshotInlineFragment(),
    addrValId: cntAddr.id,
    dataValId: -1,
    resultValId: cntVal.id,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, cntInline, false), true);

  // 4. BulkDmaCopy inline write at 0x4000_000c -> reads src/dst/len from periph[0x20/0x24/0x28] and copies in bus SRAM
  s.resetForBlock(layout, 0);
  const dmaAddr = s.constI32(0);
  const dmaData = s.constI32(0);
  emitMmioBulkDmaCopy(s, {
    dstSpace: 'bus',
    dstAddr: s.load('periph', 4, s.constI32(0x24)),
    srcSpace: 'bus',
    srcAddr: s.load('periph', 4, s.constI32(0x20)),
    lengthBytes: s.load('periph', 4, s.constI32(0x28)),
    triggerMask: 1,
    writtenVal: dmaData,
  });
  const dmaInline = {
    ...s.snapshotInlineFragment(),
    addrValId: dmaAddr.id,
    dataValId: dmaData.id,
    resultValId: -1,
  };
  assert.equal(isSupportedInlineMmioFragment(layout, dmaInline, true), true);

  const profiles = new Map([
    [0, { addr: 0x4000_0000, spaceIndex: busIdx, width: 4, isWrite: true, inline: w1cInline }],
    [1, { addr: 0x4000_0004, spaceIndex: busIdx, width: 4, isWrite: true, inline: scInline }],
    [2, { addr: 0x4000_0008, spaceIndex: busIdx, width: 4, isWrite: false, inline: cntInline }],
    [3, { addr: 0x4000_000c, spaceIndex: busIdx, width: 4, isWrite: true, inline: dmaInline }],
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
        ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(0b0101)); // W1C
        ir.store('bus', 4, ir.constI32(0x4000_0004), ir.constI32((0b0010 << 16) | 0b1001)); // clear bit1, set bits 0,3
        ir.writeReg('r0', ir.load('bus', 4, ir.constI32(0x4000_0008))); // LinearCounter
        ir.store('bus', 4, ir.constI32(0x4000_000c), ir.constI32(1)); // DMA trigger (memCopy)
        ir.fallthrough(4);
        return { size: 4, cycles: 10 };
      },
    }),
  );

  const art = compileCpuBlocksToWasm(layout, 0, [block], 1, undefined, profiles);
  assert.ok(art);

  const arena = createArena(layout);
  initCore(arena.views, layout, 0, 100, 100, 0);
  // Set burstEndPs = 50_000 + 100*100 = 60_000 so nowPs at cycleOff=0 is 50_000
  arena.views.i64[(layout.cores[0].ccbOffset + CCB_BURST_END_PS_OFF) >>> 3] = 60_000n;

  const periphOff = layout.memoryByName.get('periph_mem').arenaOffset;
  const sramOff = layout.memoryByName.get('sram').arenaOffset;
  arena.views.dv.setUint32(periphOff + 0x00, 0b1111, true); // W1C reg
  arena.views.dv.setUint32(periphOff + 0x04, 0b0110, true); // SetClear reg
  arena.views.dv.setBigInt64(periphOff + 0x10, 10_000n, true); // baseTime = 10_000ps -> elapsed = 40_000ps / 200ps = 200 ticks
  arena.views.dv.setUint32(periphOff + 0x18, 950, true); // (950 + 200) % 1000 = 150
  arena.views.dv.setUint32(periphOff + 0x20, 0x2000_0100, true); // DMA src
  arena.views.dv.setUint32(periphOff + 0x24, 0x2000_0110, true); // DMA dst (overlapping +16!)
  arena.views.dv.setUint32(periphOff + 0x28, 64, true); // DMA len = 64B
  for (let i = 0; i < 64; i++) arena.views.u8[sramOff + 0x100 + i] = (i * 7 + 3) & 0xff;

  let slowCalls = 0;
  instantiateCpuArtifact(
    art,
    arena.memory,
    noopCallbacks({
      mmioRead32: () => {
        slowCalls++;
        return 0;
      },
      mmioWrite32: () => {
        slowCalls++;
      },
      memCopy: () => {
        slowCalls++;
        return 0;
      },
    }),
  ).run();

  assert.equal(
    slowCalls,
    0,
    'All 4 MMIO primitives must run 100% inline in Wasm with 0 slow calls',
  );
  assert.equal(arena.views.dv.getUint32(periphOff + 0x00, true), 0b1010);
  assert.equal(arena.views.dv.getUint32(periphOff + 0x04, true), 0b1101);
  assert.equal(arena.views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2], 150);
  for (let i = 0; i < 64; i++) {
    assert.equal(
      arena.views.u8[sramOff + 0x110 + i],
      (i * 7 + 3) & 0xff,
      `DMA overlapping copy byte ${i}`,
    );
  }

  // Also verify direct CpuOp.MEM_COPY block parity between Tier-0 and Tier-1 Wasm
  const copyBlk = optimizeCpuBlock(
    layout,
    buildCpuBlock(s, {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(16),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction(_pc, _c, _b, ir) {
        ir.memCopy(
          'bus',
          ir.constI32(0x2000_0208),
          'bus',
          ir.constI32(0x2000_0200),
          ir.constI32(32),
        );
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      },
    }),
  );
  const copyArt = compileCpuBlocksToWasm(layout, 0, [copyBlk], 1);
  assert.ok(copyArt);

  const a0 = createArena(layout);
  const a1 = createArena(layout);
  initCore(a0.views, layout, 0, 10, 10, 0);
  initCore(a1.views, layout, 0, 10, 10, 0);
  for (let i = 0; i < 32; i++) {
    a0.views.u8[sramOff + 0x200 + i] = (i ^ 0x5a) & 0xff;
    a1.views.u8[sramOff + 0x200 + i] = (i ^ 0x5a) & 0xff;
  }
  new Tier0Interpreter().runBlock(layout, a0.views, copyBlk, noopCallbacks(), false, false);
  instantiateCpuArtifact(copyArt, a1.memory, noopCallbacks()).run();
  for (let i = 0; i < 40; i++) {
    assert.equal(a1.views.u8[sramOff + 0x200 + i], a0.views.u8[sramOff + 0x200 + i]);
  }
});
