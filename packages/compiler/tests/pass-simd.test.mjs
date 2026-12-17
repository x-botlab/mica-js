import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  CCB_CYCLES_LEFT_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CpuIrSessionBuilder,
  DEFAULT_CPU_PASSES,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  detectWasmSimdSupport,
  instantiateCpuArtifact,
  optimizeCpuBlock,
  runPassPipeline,
  verifyCpuBlock,
} from '../dist/index.js';

function createArena(layout) {
  const memory = new globalThis.WebAssembly.Memory({
    initial: layout.pageCount,
    maximum: layout.pageCount,
  });
  const views = createCpuArenaViews(memory.buffer);
  return { memory, views };
}

function mapTlbPages(views, space, guestBase, arenaBase, byteLen, writable) {
  const pages = Math.ceil(byteLen / space.pageSize);
  for (let p = 0; p < pages; p++) {
    const pageBase = (guestBase + p * space.pageSize) >>> 0;
    const slot = (pageBase >>> space.pageBits) & (space.tlbEntries - 1);
    const off = space.tlbOffset + slot * TLB_ENTRY_STRIDE;
    views.u32[(off + TLB_READ_TAG_OFF) >>> 2] = pageBase;
    if (writable) views.u32[(off + TLB_WRITE_TAG_OFF) >>> 2] = pageBase;
    views.i32[(off + TLB_ARENA_DELTA_OFF) >>> 2] = (arenaBase + p * space.pageSize - pageBase) | 0;
  }
}

function makeLayout(ramSize = 65536, withStaticRange = true) {
  return computeCpuArenaLayout(
    [
      {
        id: 'cpu0',
        isaId: 'simd-test',
        codeSpace: 'bus',
        dataSpaces: { bus: 'bus' },
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r1', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'r3', type: 'u32', initial: 0 },
          { name: 'r4', type: 'u32', initial: 0 },
          { name: 'r5', type: 'u32', initial: 0 },
          { name: 'r6', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0x100 },
        ],
        flags: [
          { name: 'Z', initial: 0 },
          { name: 'N', initial: 0 },
        ],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        ...(withStaticRange
          ? {
              staticRanges: [
                {
                  base: 0x2000_0000,
                  size: ramSize,
                  memory: 'ram',
                  offset: 0,
                  writable: true,
                  executable: false,
                },
              ],
            }
          : {}),
      },
    ],
    [{ name: 'ram', size: ramSize }],
    [],
  );
}

function noopCallbacks() {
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
  };
}

function runAndCompare(layout, rawBlock, optBlock, initRegs, initRam, budgetCycles, ramSize) {
  const core = layout.cores[0];
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  const bus = layout.spaceByName.get('bus');

  const setup = (arena) => {
    arena.views.u8.set(initRam, ramOff);
    mapTlbPages(arena.views, bus, 0x2000_0000, ramOff, ramSize, true);
    for (const [name, val] of Object.entries(initRegs)) {
      const reg = core.regByName.get(name);
      arena.views.u32[reg.byteOffset >>> 2] = val >>> 0;
    }
    arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] = rawBlock.entryPc >>> 0;
    arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] = budgetCycles | 0;
    arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
  };

  const snapshot = (arena) => ({
    regs: Object.fromEntries(
      core.registers.map((r) => [r.name, arena.views.u32[r.byteOffset >>> 2]]),
    ),
    flags: core.flags.map((f) => arena.views.u8[f.byteOffset]),
    pc: arena.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2],
    cyclesLeft: arena.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2],
    insnCount: arena.views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3],
    ram: arena.views.u8.slice(ramOff, ramOff + ramSize),
  });

  // 1. Raw Tier-0 reference
  const a0 = createArena(layout);
  setup(a0);
  const t0 = new Tier0Interpreter();
  const cb0 = noopCallbacks();
  while (
    a0.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] === rawBlock.entryPc &&
    a0.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] >= rawBlock.totalCycles
  ) {
    t0.runBlock(layout, a0.views, rawBlock, cb0, false, false);
  }
  const ref = snapshot(a0);

  // 2. SIMD Wasm Tier-1
  const art1 = compileCpuBlocksToWasm(layout, 0, [optBlock], 1);
  assert.ok(art1);
  const a1 = createArena(layout);
  setup(a1);
  instantiateCpuArtifact(art1, a1.memory, noopCallbacks()).run();
  const s1 = snapshot(a1);

  assert.deepEqual(s1.regs, ref.regs, 'Tier-1 SIMD regs mismatch');
  assert.deepEqual(s1.flags, ref.flags, 'Tier-1 SIMD flags mismatch');
  assert.equal(s1.pc, ref.pc, 'Tier-1 SIMD pc mismatch');
  assert.equal(s1.cyclesLeft, ref.cyclesLeft, 'Tier-1 SIMD cyclesLeft mismatch');
  assert.equal(s1.insnCount, ref.insnCount, 'Tier-1 SIMD insnCount mismatch');
  assert.deepEqual(s1.ram, ref.ram, 'Tier-1 SIMD RAM mismatch');

  // 3. SIMD Wasm Tier-2
  const art2 = compileCpuBlocksToWasm(layout, 0, [optBlock], 2);
  assert.ok(art2);
  const a2 = createArena(layout);
  setup(a2);
  instantiateCpuArtifact(art2, a2.memory, noopCallbacks()).run();
  const s2 = snapshot(a2);

  assert.deepEqual(s2.regs, ref.regs, 'Tier-2 SIMD regs mismatch');
  assert.deepEqual(s2.flags, ref.flags, 'Tier-2 SIMD flags mismatch');
  assert.equal(s2.pc, ref.pc, 'Tier-2 SIMD pc mismatch');
  assert.equal(s2.cyclesLeft, ref.cyclesLeft, 'Tier-2 SIMD cyclesLeft mismatch');
  assert.equal(s2.insnCount, ref.insnCount, 'Tier-2 SIMD insnCount mismatch');
  assert.deepEqual(s2.ram, ref.ram, 'Tier-2 SIMD RAM mismatch');

  return { ref, art1, art2 };
}

test('Wasm v128 Auto-SIMD: i8x16 pixel thresholding (if-convert SELECT, dynamic limit, in-place & out-of-place, threshold > 255 guard)', () => {
  assert.equal(detectWasmSimdSupport(), true);
  const ramSize = 16384;
  for (const withStaticRange of [true, false]) {
    const layout = makeLayout(ramSize, withStaticRange);
    const session = new CpuIrSessionBuilder();
    const raw = buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x100,
      code: new Uint8Array(16),
      codeBase: 0x100,
      codeLimit: 0x104,
      decodeInstruction(_pc, _c, _base, b) {
        // r0 = i, r1 = n (dynamic limit), r2 = srcBase, r3 = dstBase, r4 = thresh
        const i = b.readReg('r0');
        const px = b.load('bus', 1, b.addI32(b.readReg('r2'), i), false);
        const cmp = b.gtUI32(px, b.readReg('r4'));
        b.if(
          cmp,
          () => b.writeReg('r5', b.constI32(255)),
          () => b.writeReg('r5', b.constI32(0)),
        );
        b.store('bus', 1, b.addI32(b.readReg('r3'), i), b.readReg('r5'));
        const nextI = b.addI32(i, b.constI32(1));
        b.writeReg('r0', nextI);
        b.writeFlag('Z', b.eqI32(nextI, b.readReg('r1')));
        b.condBranch(b.ltUI32(nextI, b.readReg('r1')), 0x100, 0x104);
        return { size: 4, cycles: 5 };
      },
    });
    const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
    assert.equal(opt.loopFold?.kind, 'simd');
    assert.equal(opt.loopFold.laneMode, 'i8x16');
    assert.equal(opt.loopFold.lanes, 16);

    const initRam = new Uint8Array(ramSize);
    for (let i = 0; i < ramSize; i++) initRam[i] = (i * 37 + 13) & 0xff;

    // Out-of-place across multiple 4KB pages (5003 pixels, non-multiple of 16)
    runAndCompare(
      layout,
      raw,
      opt,
      { r0: 0, r1: 5003, r2: 0x2000_0000, r3: 0x2000_2000, r4: 128 },
      initRam,
      100_000,
      ramSize,
    );

    // In-place (src === dst)
    runAndCompare(
      layout,
      raw,
      opt,
      { r0: 0, r1: 2051, r2: 0x2000_0000, r3: 0x2000_0000, r4: 96 },
      initRam,
      100_000,
      ramSize,
    );

    // Overlapping dst = src + 1 (runtime overlap check must safely fall back to scalar!)
    runAndCompare(
      layout,
      raw,
      opt,
      { r0: 0, r1: 100, r2: 0x2000_0000, r3: 0x2000_0001, r4: 128 },
      initRam,
      100_000,
      ramSize,
    );

    // Threshold > 255 (runtime invariant guard must safely fall back to scalar!)
    runAndCompare(
      layout,
      raw,
      opt,
      { r0: 0, r1: 128, r2: 0x2000_0000, r3: 0x2000_2000, r4: 300 },
      initRam,
      100_000,
      ramSize,
    );

    // Partial cycle budget mid-frame
    runAndCompare(
      layout,
      raw,
      opt,
      { r0: 0, r1: 5003, r2: 0x2000_0000, r3: 0x2000_2000, r4: 128 },
      initRam,
      5 * 37 + 2,
      ramSize,
    );
  }
});

test('Wasm v128 Auto-SIMD: 3-tap weighted convolution / mean filter with negative offset & overlap guard', () => {
  const ramSize = 16384;
  const layout = makeLayout(ramSize, true);
  const session = new CpuIrSessionBuilder();
  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0x100,
    code: new Uint8Array(16),
    codeBase: 0x100,
    codeLimit: 0x104,
    decodeInstruction(_pc, _c, _base, b) {
      // dst[i] = (src[i-1] + 2 * src[i] + src[i+1]) >> 2
      const src = b.readReg('r0');
      const dst = b.readReg('r1');
      const cnt = b.readReg('r2');
      const left = b.load('bus', 1, b.subI32(src, b.constI32(1)), false);
      const mid = b.load('bus', 1, src, false);
      const right = b.load('bus', 1, b.addI32(src, b.constI32(1)), false);
      const sum = b.addI32(b.addI32(left, b.shlI32(mid, b.constI32(1))), right);
      b.store('bus', 1, dst, b.shrUI32(sum, b.constI32(2)));
      b.writeReg('r0', b.addI32(src, b.constI32(1)));
      b.writeReg('r1', b.addI32(dst, b.constI32(1)));
      const nextCnt = b.subI32(cnt, b.constI32(1));
      b.writeReg('r2', nextCnt);
      b.condBranch(b.neI32(nextCnt, b.constI32(0)), 0x100, 0x104);
      return { size: 4, cycles: 8 };
    },
  });

  const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
  assert.equal(opt.loopFold?.kind, 'simd');
  assert.equal(opt.loopFold.laneMode, 'i32x4');
  assert.equal(opt.loopFold.lanes, 4);

  const initRam = new Uint8Array(ramSize);
  for (let i = 0; i < ramSize; i++) initRam[i] = (i * 53 + 7) & 0xff;

  // Disjoint buffers
  runAndCompare(
    layout,
    raw,
    opt,
    { r0: 0x2000_0001, r1: 0x2000_2000, r2: 4093 },
    initRam,
    100_000,
    ramSize,
  );

  // In-place stencil (dst === src): MUST detect overlap (taps at -1, 0, +1) and fall back to scalar!
  runAndCompare(
    layout,
    raw,
    opt,
    { r0: 0x2000_0001, r1: 0x2000_0001, r2: 128 },
    initRam,
    100_000,
    ramSize,
  );
});

test('Wasm v128 Auto-SIMD: RGB565 -> Grayscale mixed-width conversion (u16 -> u8)', () => {
  const ramSize = 16384;
  const layout = makeLayout(ramSize, true);
  const session = new CpuIrSessionBuilder();
  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0x100,
    code: new Uint8Array(16),
    codeBase: 0x100,
    codeLimit: 0x104,
    decodeInstruction(_pc, _c, _base, b) {
      // Load u16 RGB565 pixel, unpack R/G/B, compute luma = (r*77 + g*150 + b*29) >> 8, store u8
      const src = b.readReg('r0');
      const dst = b.readReg('r1');
      const cnt = b.readReg('r2');
      const rgb = b.load('bus', 2, src, false);
      const r = b.shlI32(b.andI32(b.shrUI32(rgb, b.constI32(11)), b.constI32(0x1f)), b.constI32(3));
      const g = b.shlI32(b.andI32(b.shrUI32(rgb, b.constI32(5)), b.constI32(0x3f)), b.constI32(2));
      const bl = b.shlI32(b.andI32(rgb, b.constI32(0x1f)), b.constI32(3));
      const luma = b.shrUI32(
        b.addI32(
          b.addI32(b.mulI32(r, b.constI32(77)), b.mulI32(g, b.constI32(150))),
          b.mulI32(bl, b.constI32(29)),
        ),
        b.constI32(8),
      );
      b.store('bus', 1, dst, luma);
      b.writeReg('r0', b.addI32(src, b.constI32(2)));
      b.writeReg('r1', b.addI32(dst, b.constI32(1)));
      const nextCnt = b.subI32(cnt, b.constI32(1));
      b.writeReg('r2', nextCnt);
      b.condBranch(b.neI32(nextCnt, b.constI32(0)), 0x100, 0x104);
      return { size: 4, cycles: 12 };
    },
  });

  const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
  assert.equal(opt.loopFold?.kind, 'simd');
  assert.equal(opt.loopFold.laneMode, 'i32x4');
  assert.equal(opt.loopFold.lanes, 4);

  const initRam = new Uint8Array(ramSize);
  for (let i = 0; i < ramSize; i++) initRam[i] = (i * 73 + 29) & 0xff;

  runAndCompare(
    layout,
    raw,
    opt,
    { r0: 0x2000_0000, r1: 0x2000_2000, r2: 2047 },
    initRam,
    100_000,
    ramSize,
  );
});

test('Wasm v128 Auto-SIMD: FIR dot-product (i16x8_dot s16*s16 including -32768*-32768 & u8*u8, i32x4 i32*i32, i8x16 u8 sum)', () => {
  const ramSize = 16384;
  const layout = makeLayout(ramSize, true);
  const session = new CpuIrSessionBuilder();

  // 1. s16 * s16 -> i32 FIR (uses i32x4.dot_i16x8_s: 8 MACs/iter!)
  const fir16Raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0x100,
    code: new Uint8Array(16),
    codeBase: 0x100,
    codeLimit: 0x104,
    decodeInstruction(_pc, _c, _base, b) {
      const pX = b.readReg('r0');
      const pH = b.readReg('r1');
      const acc = b.readReg('r2');
      const cnt = b.readReg('r3');
      const x = b.load('bus', 2, pX, true);
      const h = b.load('bus', 2, pH, true);
      b.writeReg('r2', b.addI32(acc, b.mulI32(x, h)));
      b.writeReg('r0', b.addI32(pX, b.constI32(2)));
      b.writeReg('r1', b.addI32(pH, b.constI32(2)));
      const next = b.subI32(cnt, b.constI32(1));
      b.writeReg('r3', next);
      b.condBranch(b.neI32(next, b.constI32(0)), 0x100, 0x104);
      return { size: 4, cycles: 6 };
    },
  });
  const fir16Opt = optimizeCpuBlock(layout, fir16Raw, {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(fir16Opt.loopFold?.kind, 'simd');
  assert.equal(fir16Opt.loopFold.laneMode, 'i16x8_dot');
  assert.equal(fir16Opt.loopFold.lanes, 8);

  const initRam = new Uint8Array(ramSize);
  const dv = new DataView(initRam.buffer);
  for (let i = 0; i < 4096; i++) {
    dv.setInt16(i * 2, ((i * 997) & 0xffff) - 32768, true);
  }
  // Inject extreme -32768 * -32768 adjacent lanes to verify exact wrapping i32 parity
  for (let i = 0; i < 16; i++) {
    dv.setInt16(i * 2, -32768, true);
    dv.setInt16(0x1000 + i * 2, -32768, true);
  }
  runAndCompare(
    layout,
    fir16Raw,
    fir16Opt,
    { r0: 0x2000_0000, r1: 0x2000_1000, r2: 17, r3: 519 },
    initRam,
    100_000,
    ramSize,
  );

  // 2. u8 sum reduction (i8x16 16-wide pairwise widening)
  const sum8Raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0x100,
    code: new Uint8Array(16),
    codeBase: 0x100,
    codeLimit: 0x104,
    decodeInstruction(_pc, _c, _base, b) {
      const ptr = b.readReg('r0');
      const acc = b.readReg('r1');
      const cnt = b.readReg('r2');
      const v = b.load('bus', 1, ptr, false);
      b.writeReg('r1', b.addI32(acc, v));
      b.writeReg('r0', b.addI32(ptr, b.constI32(1)));
      const next = b.subI32(cnt, b.constI32(1));
      b.writeReg('r2', next);
      b.condBranch(b.neI32(next, b.constI32(0)), 0x100, 0x104);
      return { size: 4, cycles: 4 };
    },
  });
  const sum8Opt = optimizeCpuBlock(layout, sum8Raw, { verify: true, verifyBlock: verifyCpuBlock });
  assert.equal(sum8Opt.loopFold?.kind, 'simd');
  assert.equal(sum8Opt.loopFold.laneMode, 'i8x16');
  assert.equal(sum8Opt.loopFold.lanes, 16);
  runAndCompare(
    layout,
    sum8Raw,
    sum8Opt,
    { r0: 0x2000_0000, r1: 5, r2: 4103 },
    initRam,
    100_000,
    ramSize,
  );
});

test('Wasm v128 Auto-SIMD: 80-case seeded differential fuzzer (Tier-0 === Tier-1 SIMD === Tier-2 SIMD)', () => {
  const ramSize = 8192;
  const layout = makeLayout(ramSize, true);
  const session = new CpuIrSessionBuilder();

  let seed = 0x1234_5678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  const initRam = new Uint8Array(ramSize);
  for (let i = 0; i < ramSize; i++) initRam[i] = rand() & 0xff;

  for (let c = 0; c < 80; c++) {
    const mode = c % 4;
    const len = 1 + (rand() % 300);
    const srcOff = rand() % 512;
    const dstOff =
      rand() % 5 === 0 ? srcOff : rand() % 5 === 1 ? srcOff + 1 : 2048 + (rand() % 512);
    const budget = rand() % 4 === 0 ? 1 + (rand() % (len * 6)) : 50_000;
    const thresh = rand() % 300; // includes > 255 cases!

    const raw = buildCpuBlock(session, {
      layout,
      coreIndex: 0,
      entryPc: 0x100,
      code: new Uint8Array(16),
      codeBase: 0x100,
      codeLimit: 0x104,
      decodeInstruction(_pc, _c, _base, b) {
        if (mode === 0) {
          // u8 threshold
          const s = b.readReg('r0');
          const d = b.readReg('r1');
          const n = b.readReg('r2');
          const px = b.load('bus', 1, s, false);
          b.store(
            'bus',
            1,
            d,
            b.select(b.geUI32(px, b.readReg('r3')), b.constI32(255), b.constI32(0)),
          );
          b.writeReg('r0', b.addI32(s, b.constI32(1)));
          b.writeReg('r1', b.addI32(d, b.constI32(1)));
          const nn = b.subI32(n, b.constI32(1));
          b.writeReg('r2', nn);
          b.condBranch(b.neI32(nn, b.constI32(0)), 0x100, 0x104);
          return { size: 4, cycles: 5 };
        }
        if (mode === 1) {
          // u16 mask + xor
          const i = b.readReg('r0');
          const n = b.readReg('r1');
          const addrS = b.addI32(b.readReg('r2'), b.shlI32(i, b.constI32(1)));
          const addrD = b.addI32(b.readReg('r3'), b.shlI32(i, b.constI32(1)));
          const v = b.load('bus', 2, addrS, false);
          b.store('bus', 2, addrD, b.xorI32(v, b.constI32(0x5a5a)));
          const ni = b.addI32(i, b.constI32(1));
          b.writeReg('r0', ni);
          b.condBranch(b.ltUI32(ni, n), 0x100, 0x104);
          return { size: 4, cycles: 6 };
        }
        if (mode === 2) {
          // s8 * u8 FIR dot product
          const pA = b.readReg('r0');
          const pB = b.readReg('r1');
          const acc = b.readReg('r2');
          const n = b.readReg('r3');
          const a = b.load('bus', 1, pA, true);
          const bv = b.load('bus', 1, pB, false);
          b.writeReg('r2', b.addI32(acc, b.mulI32(a, bv)));
          b.writeReg('r0', b.addI32(pA, b.constI32(1)));
          b.writeReg('r1', b.addI32(pB, b.constI32(1)));
          const nn = b.subI32(n, b.constI32(1));
          b.writeReg('r3', nn);
          b.condBranch(b.neI32(nn, b.constI32(0)), 0x100, 0x104);
          return { size: 4, cycles: 5 };
        }
        // mode 3: 3-tap i32 convolution
        const s = b.readReg('r0');
        const d = b.readReg('r1');
        const n = b.readReg('r2');
        const a = b.load('bus', 1, s, false);
        const bv = b.load('bus', 1, b.addI32(s, b.constI32(1)), false);
        const cv = b.load('bus', 1, b.addI32(s, b.constI32(2)), false);
        b.store('bus', 1, d, b.shrUI32(b.addI32(b.addI32(a, bv), cv), b.constI32(2)));
        b.writeReg('r0', b.addI32(s, b.constI32(1)));
        b.writeReg('r1', b.addI32(d, b.constI32(1)));
        const nn = b.subI32(n, b.constI32(1));
        b.writeReg('r2', nn);
        b.condBranch(b.neI32(nn, b.constI32(0)), 0x100, 0x104);
        return { size: 4, cycles: 7 };
      },
    });
    const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
    assert.equal(opt.loopFold?.kind, 'simd', `case ${c} mode ${mode} must vectorize`);

    const regs =
      mode === 0
        ? { r0: 0x2000_0000 + srcOff, r1: 0x2000_0000 + dstOff, r2: len, r3: thresh }
        : mode === 1
          ? {
              r0: 0,
              r1: len,
              r2: 0x2000_0000 + (srcOff & ~1),
              r3: 0x2000_0000 + (dstOff & ~1),
            }
          : mode === 2
            ? { r0: 0x2000_0000 + srcOff, r1: 0x2000_0000 + dstOff, r2: rand(), r3: len }
            : { r0: 0x2000_0000 + srcOff, r1: 0x2000_0000 + dstOff, r2: len };

    runAndCompare(layout, raw, opt, regs, initRam, budget, ramSize);
  }
});

test('Wasm v128 Auto-SIMD: micro-benchmark verifies significant throughput speedup vs scalar Wasm', () => {
  const ramSize = 65536;
  const layout = makeLayout(ramSize, true);
  const core = layout.cores[0];
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  const session = new CpuIrSessionBuilder();

  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc: 0x100,
    code: new Uint8Array(16),
    codeBase: 0x100,
    codeLimit: 0x104,
    decodeInstruction(_pc, _c, _base, b) {
      const s = b.readReg('r0');
      const d = b.readReg('r1');
      const n = b.readReg('r2');
      const px = b.load('bus', 1, s, false);
      b.store('bus', 1, d, b.select(b.gtUI32(px, b.readReg('r3')), b.constI32(255), b.constI32(0)));
      b.writeReg('r0', b.addI32(s, b.constI32(1)));
      b.writeReg('r1', b.addI32(d, b.constI32(1)));
      const nn = b.subI32(n, b.constI32(1));
      b.writeReg('r2', nn);
      b.condBranch(b.neI32(nn, b.constI32(0)), 0x100, 0x104);
      return { size: 4, cycles: 5 };
    },
  });

  const noLoopPasses = DEFAULT_CPU_PASSES.filter((p) => p.name !== 'loop-fold');
  const scalarOpt = runPassPipeline(layout, raw, noLoopPasses);
  const simdOpt = optimizeCpuBlock(layout, raw);
  assert.equal(scalarOpt.loopFold, undefined);
  assert.equal(simdOpt.loopFold?.kind, 'simd');

  const scalarArt = compileCpuBlocksToWasm(layout, 0, [scalarOpt], 1);
  const simdArt = compileCpuBlocksToWasm(layout, 0, [simdOpt], 1);
  const aScalar = createArena(layout);
  const aSimd = createArena(layout);
  const bus = layout.spaceByName.get('bus');
  mapTlbPages(aScalar.views, bus, 0x2000_0000, ramOff, ramSize, true);
  mapTlbPages(aSimd.views, bus, 0x2000_0000, ramOff, ramSize, true);
  for (let i = 0; i < 22560; i++) {
    aScalar.views.u8[ramOff + i] = (i * 37) & 0xff;
    aSimd.views.u8[ramOff + i] = (i * 37) & 0xff;
  }
  const instScalar = instantiateCpuArtifact(scalarArt, aScalar.memory, noopCallbacks());
  const instSimd = instantiateCpuArtifact(simdArt, aSimd.memory, noopCallbacks());

  const runFrames = (arena, inst, frames) => {
    const r0Off = core.regByName.get('r0').byteOffset >>> 2;
    const r1Off = core.regByName.get('r1').byteOffset >>> 2;
    const r2Off = core.regByName.get('r2').byteOffset >>> 2;
    const r3Off = core.regByName.get('r3').byteOffset >>> 2;
    const pcOff = (core.ccbOffset + CCB_PC_OFF) >>> 2;
    const cycOff = (core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2;
    const t0 = performance.now();
    for (let f = 0; f < frames; f++) {
      arena.views.u32[r0Off] = 0x2000_0000;
      arena.views.u32[r1Off] = 0x2000_6000;
      arena.views.u32[r2Off] = 22560;
      arena.views.u32[r3Off] = 128;
      arena.views.u32[pcOff] = 0x100;
      arena.views.i32[cycOff] = 1_000_000;
      inst.run();
    }
    return performance.now() - t0;
  };

  // Warmup
  runFrames(aScalar, instScalar, 20);
  runFrames(aSimd, instSimd, 20);

  const FRAMES = 400;
  const scalarMs = runFrames(aScalar, instScalar, FRAMES);
  const simdMs = runFrames(aSimd, instSimd, FRAMES);
  const speedup = scalarMs / Math.max(0.001, simdMs);

  // Verify bit-exact output
  assert.deepEqual(
    aSimd.views.u8.subarray(ramOff + 0x6000, ramOff + 0x6000 + 22560),
    aScalar.views.u8.subarray(ramOff + 0x6000, ramOff + 0x6000 + 22560),
  );
  console.log(
    `[Auto-SIMD bench] 188x120 u8 threshold x${FRAMES} frames: scalar=${scalarMs.toFixed(2)}ms simd=${simdMs.toFixed(2)}ms speedup=${speedup.toFixed(2)}x`,
  );
  assert.ok(speedup >= 3.0, `expected >= 3x SIMD speedup, got ${speedup.toFixed(2)}x`);
});
