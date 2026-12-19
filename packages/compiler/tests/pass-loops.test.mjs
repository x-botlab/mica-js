import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CpuIrSessionBuilder,
  CpuOp,
  CpuWasmArtifactCache,
  IR_STRIDE,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_META_OFF,
  TLB_META_RAM,
  TLB_META_WRITABLE,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  instantiateCpuArtifact,
  loopFoldPass,
  optimizeCpuBlock,
  runPassPipeline,
  verifyCpuBlock,
} from '../dist/index.js';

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

function makeLayout(coreCount = 1, { direct = false } = {}) {
  const cores = [];
  for (let i = 0; i < coreCount; i++) {
    cores.push({
      id: `cpu${i}`,
      isaId: 'loop-test',
      codeSpace: 'bus',
      endianness: 'little',
      registers: [
        { name: 'r0', type: 'u32', initial: 0 },
        { name: 'r1', type: 'u32', initial: 0 },
        { name: 'r2', type: 'u32', initial: 0 },
        { name: 'r3', type: 'u32', initial: 0 },
        { name: 'b0', type: 'u8', initial: 0 },
        { name: 'b1', type: 'u8', initial: 0 },
        { name: 'w0', type: 'u16', initial: 0 },
        { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
      ],
      flags: [
        { name: 'Z', initial: 0 },
        { name: 'C', initial: 0 },
      ],
    });
  }
  if (direct) {
    return computeCpuArenaLayout(
      cores,
      [
        {
          name: 'bus',
          addressBits: 16,
          pageBits: 8,
          directSlice: {
            memory: 'ram',
            offset: 0,
            size: 0x10000,
            writable: true,
            executable: false,
          },
          staticRanges: [
            {
              base: 0,
              size: 0x10000,
              memory: 'ram',
              offset: 0,
              writable: true,
              executable: false,
            },
          ],
        },
      ],
      [{ name: 'ram', size: 0x10000 }],
      [],
    );
  }
  return computeCpuArenaLayout(
    cores,
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        staticRanges: [
          {
            base: 0x2000_0000,
            size: 0x2000,
            memory: 'ram',
            offset: 0,
            writable: true,
            executable: false,
          },
          {
            base: 0x0802_0000,
            size: 0x1000,
            memory: 'rom',
            offset: 0,
            writable: false,
            executable: true,
          },
        ],
      },
      {
        name: 'aux',
        addressBits: 32,
        pageBits: 12,
        staticRanges: [
          {
            base: 0x3000_0000,
            size: 0x1000,
            memory: 'auxram',
            offset: 0,
            writable: true,
            executable: false,
          },
        ],
      },
    ],
    [
      { name: 'ram', size: 0x2000 },
      { name: 'rom', size: 0x1000 },
      { name: 'auxram', size: 0x1000 },
    ],
    [],
  );
}

function initArena(layout, cyclesLeft = 10000, cyclePs = 1000) {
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
      else if (reg.type === 'u8') views.u8[reg.byteOffset] = Number(reg.initial ?? 0) & 0xff;
      else if (reg.type === 'u16')
        views.dv.setUint16(reg.byteOffset, Number(reg.initial ?? 0) & 0xffff, true);
    }
    for (const flag of core.flags) {
      views.u8[flag.byteOffset] = flag.initial ?? 0;
    }
  }
  for (const space of layout.spaces) {
    if (space.directMode) continue;
    for (const r of space.staticRanges) {
      for (let off = 0; off < r.size; off += space.pageSize) {
        const vPage = (r.base + off) >>> 0;
        const idx = (vPage >>> space.pageBits) & (space.tlbEntries - 1);
        const tlbEntry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
        views.u32[(tlbEntry + TLB_READ_TAG_OFF) >>> 2] = vPage;
        views.u32[(tlbEntry + TLB_WRITE_TAG_OFF) >>> 2] =
          r.writable && !r.executable ? vPage : 0xffff_ffff;
        views.i32[(tlbEntry + TLB_ARENA_DELTA_OFF) >>> 2] = (r.arenaOffset + off - vPage) | 0;
        views.u32[(tlbEntry + TLB_META_OFF) >>> 2] =
          TLB_META_RAM | (r.writable ? TLB_META_WRITABLE : 0);
      }
    }
  }
  return { memory, views };
}

function readAllState(layout, views) {
  const core = layout.cores[0];
  const ccb = core.ccbOffset;
  const regs = {};
  for (const r of core.registers) {
    if (r.type === 'u8') regs[r.name] = views.u8[r.byteOffset];
    else if (r.type === 'u16') regs[r.name] = views.dv.getUint16(r.byteOffset, true);
    else regs[r.name] = views.u32[r.byteOffset >>> 2];
  }
  const flags = {};
  for (const f of core.flags) flags[f.name] = views.u8[f.byteOffset];
  const ram = layout.memories[0];
  const ramBytes = Array.from(views.u8.subarray(ram.arenaOffset, ram.arenaOffset + ram.size));
  return {
    pc: views.u32[(ccb + CCB_PC_OFF) >>> 2],
    cyclesLeft: views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
    insnCount: views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3],
    regs,
    flags,
    ramBytes,
  };
}

function setReg(layout, views, name, val) {
  const reg = layout.cores[0].regByName.get(name);
  if (reg.type === 'u8') views.u8[reg.byteOffset] = val & 0xff;
  else if (reg.type === 'u16') views.dv.setUint16(reg.byteOffset, val & 0xffff, true);
  else views.u32[reg.byteOffset >>> 2] = val >>> 0;
}

function buildSingleLoop(layout, decodeInstruction, entryPc = 0) {
  const session = new CpuIrSessionBuilder();
  const raw = buildCpuBlock(session, {
    layout,
    coreIndex: 0,
    entryPc,
    code: new Uint8Array(64),
    codeBase: entryPc,
    codeLimit: entryPc + 4,
    decodeInstruction,
  });
  const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
  return { raw, opt };
}

function makeArenaMemCopy(
  layout,
  views,
  { watchRanges = [], mmioAddrRange = null, onCopyCall = null } = {},
) {
  return (srcSpaceIdx, srcAddr, dstSpaceIdx, dstAddr, width, count, step) => {
    if (count <= 0 || (width !== 1 && width !== 2 && width !== 4)) return 0;
    const absStep = Math.abs(step);
    if (absStep < width) return 0;
    const srcSpace = layout.spaces[srcSpaceIdx];
    const dstSpace = layout.spaces[dstSpaceIdx];
    if (!srcSpace || !dstSpace) return 0;

    const findRange = (space, addr) =>
      space.staticRanges.find((r) => addr >= r.base && addr + width <= r.base + r.size);
    const srcStart = (srcAddr & srcSpace.addressMask) >>> 0;
    const dstStart = (dstAddr & dstSpace.addressMask) >>> 0;
    const srcMem = findRange(srcSpace, srcStart);
    const dstMem = findRange(dstSpace, dstStart);
    if (!srcMem || !dstMem || !dstMem.writable || dstMem.executable) return 0;

    const availSrc =
      step > 0
        ? 1 + Math.floor((srcMem.base + srcMem.size - srcStart - width) / step)
        : 1 + Math.floor((srcStart - srcMem.base) / absStep);
    const availDst =
      step > 0
        ? 1 + Math.floor((dstMem.base + dstMem.size - dstStart - width) / step)
        : 1 + Math.floor((dstStart - dstMem.base) / absStep);
    const done = Math.min(count, availSrc, availDst);
    if (done <= 0) return 0;

    const span = (done - 1) * absStep;
    const srcMin = step > 0 ? srcStart : srcStart - span;
    const srcMax = (step > 0 ? srcStart + span : srcStart) + width;
    const dstMin = step > 0 ? dstStart : dstStart - span;
    const dstMax = (step > 0 ? dstStart + span : dstStart) + width;

    if (mmioAddrRange) {
      if (
        (srcSpaceIdx === mmioAddrRange.space &&
          mmioAddrRange.base < srcMax &&
          srcMin < mmioAddrRange.end) ||
        (dstSpaceIdx === mmioAddrRange.space &&
          mmioAddrRange.base < dstMax &&
          dstMin < mmioAddrRange.end)
      ) {
        return 0;
      }
    }
    for (const wp of watchRanges) {
      if (
        wp.space === srcSpaceIdx &&
        wp.access !== 'write' &&
        wp.base < srcMax &&
        srcMin < wp.base + wp.size
      ) {
        return 0;
      }
      if (
        wp.space === dstSpaceIdx &&
        wp.access !== 'read' &&
        wp.base < dstMax &&
        dstMin < wp.base + wp.size
      ) {
        return 0;
      }
    }

    const srcArenaStart = srcMem.arenaOffset + (srcStart - srcMem.base);
    const dstArenaStart = dstMem.arenaOffset + (dstStart - dstMem.base);
    const srcArenaMin = srcMem.arenaOffset + (srcMin - srcMem.base);
    const srcArenaMax = srcMem.arenaOffset + (srcMax - srcMem.base);
    const dstArenaMin = dstMem.arenaOffset + (dstMin - dstMem.base);
    const dstArenaMax = dstMem.arenaOffset + (dstMax - dstMem.base);

    const overlaps = srcArenaMin < dstArenaMax && dstArenaMin < srcArenaMax;
    if (overlaps) {
      if (srcArenaStart === dstArenaStart) {
        onCopyCall?.(done);
        return done;
      }
      if (step > 0 && dstArenaStart > srcArenaStart) return 0;
      if (step < 0 && dstArenaStart < srcArenaStart) return 0;
    }

    if (step === width) {
      views.u8.copyWithin(dstArenaStart, srcArenaStart, srcArenaStart + done * width);
    } else if (step === -width) {
      views.u8.copyWithin(dstArenaMin, srcArenaMin, srcArenaMax);
    } else {
      for (let i = 0; i < done; i++) {
        const s = srcArenaStart + i * step;
        const d = dstArenaStart + i * step;
        for (let b = 0; b < width; b++) views.u8[d + b] = views.u8[s + b];
      }
    }
    onCopyCall?.(done);
    return done;
  };
}

function runThreeWayParity(
  layout,
  raw,
  opt,
  setupFn,
  { cyclesLeft = 10000, cyclePs = 1000, cache } = {},
) {
  const t0 = new Tier0Interpreter();
  const entryPc = raw.entryPc;

  const runTier0 = (block, allowFold) => {
    const arena = initArena(layout, cyclesLeft, cyclePs);
    const cbExtras = setupFn(arena.views, arena.memory) ?? {};
    const cb = makeCallbacks(cbExtras);
    const ccb = layout.cores[0].ccbOffset;
    setReg(layout, arena.views, 'pc', entryPc);
    arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] = entryPc;
    while (
      arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] === entryPc &&
      arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] >= block.totalCycles
    ) {
      t0.runBlock(layout, arena.views, block, cb, allowFold, false);
    }
    return readAllState(layout, arena.views);
  };

  const runWasm = () => {
    const arena = initArena(layout, cyclesLeft, cyclePs);
    const cbExtras = setupFn(arena.views, arena.memory) ?? {};
    const cb = makeCallbacks(cbExtras);
    const ccb = layout.cores[0].ccbOffset;
    setReg(layout, arena.views, 'pc', entryPc);
    arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] = entryPc;
    const art = compileCpuBlocksToWasm(layout, 0, [opt], 1, cache);
    assert.ok(art, 'Wasm Tier-1 compilation should succeed');
    const inst = instantiateCpuArtifact(art, arena.memory, cb);
    while (
      arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] === entryPc &&
      arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] >= opt.totalCycles
    ) {
      inst.run();
    }
    return readAllState(layout, arena.views);
  };

  const sRaw = runTier0(raw, false);
  const sOpt = runTier0(opt, true);
  const sWasm = runWasm();
  assert.deepEqual(sOpt, sRaw, 'Optimized Tier-0 must match raw Tier-0');
  assert.deepEqual(sWasm, sRaw, 'Wasm Tier-1 must match raw Tier-0');
  return sRaw;
}

test('generalized affine: multi-step ±k with NE (power-of-2, non-power-of-2 mod-inverse, misaligned bailout)', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();

  // r0 += 4 while r0 != 40 (aligned hit -> 10 iters) & misaligned r0=1 (bails cleanly at runtime)
  const { raw: rAdd4, opt: oAdd4 } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(4));
    ir.writeReg('r0', n);
    ir.condBranch(ir.neI32(n, ir.constI32(40)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  assert.equal(oAdd4.loopFold?.kind, 'affine');
  assert.equal(oAdd4.loopFold.step, 4);
  assert.equal(oAdd4.loopFold.condOp, 'ne');

  const resAligned = runThreeWayParity(
    layout,
    rAdd4,
    oAdd4,
    (views) => {
      setReg(layout, views, 'r0', 0);
    },
    { cyclesLeft: 200, cache },
  );
  assert.equal(resAligned.regs.r0, 40);
  assert.equal(resAligned.insnCount, 10n);

  // Misaligned start r0 = 1, budget only 5 cycles -> stops at exact same state
  const resMisaligned = runThreeWayParity(
    layout,
    rAdd4,
    oAdd4,
    (views) => {
      setReg(layout, views, 'r0', 1);
    },
    { cyclesLeft: 10, cache },
  );
  assert.equal(resMisaligned.regs.r0, 21);

  // Non-power-of-2 step: r0 += 3 while r0 != 30
  const { raw: rAdd3, opt: oAdd3 } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(3));
    ir.writeReg('r0', n);
    ir.condBranch(ir.neI32(n, ir.constI32(30)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  assert.equal(oAdd3.loopFold?.kind, 'affine');
  assert.equal(oAdd3.loopFold.step, 3);
  const resAdd3 = runThreeWayParity(
    layout,
    rAdd3,
    oAdd3,
    (views) => {
      setReg(layout, views, 'r0', 0);
    },
    { cyclesLeft: 200, cache },
  );
  assert.equal(resAdd3.regs.r0, 30);
  assert.equal(resAdd3.insnCount, 10n);

  // Negative step with inverted branch: r0 -= 2; if (r0 == 0) exit else loop
  const { raw: rSub2, opt: oSub2 } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const n = ir.subI32(ir.readReg('r0'), ir.constI32(2));
    ir.writeReg('r0', n);
    ir.condBranch(ir.eqI32(n, ir.constI32(0)), pc + 4, pc);
    return { size: 4, cycles: 3 };
  });
  assert.equal(oSub2.loopFold?.kind, 'affine');
  assert.equal(oSub2.loopFold.step, -2);
  assert.equal(oSub2.loopFold.condOp, 'ne');
  const resSub2 = runThreeWayParity(
    layout,
    rSub2,
    oSub2,
    (views) => {
      setReg(layout, views, 'r0', 24);
    },
    { cyclesLeft: 200, cache },
  );
  assert.equal(resSub2.regs.r0, 0);
  assert.equal(resSub2.insnCount, 12n);
});

test('generalized affine: all signed & unsigned inequality exit conditions (LTU/LEU/GTU/GEU/LTS/LES/GTS/GES) + flipped/inverted', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();

  const cases = [
    { name: 'ltu +4', op: 'ltUI32', step: 4, init: 0, limit: 35, expected: 36, trips: 9n },
    { name: 'leu +5', op: 'leUI32', step: 5, init: 0, limit: 35, expected: 40, trips: 8n },
    { name: 'gtu -3', op: 'gtUI32', step: -3, init: 30, limit: 4, expected: 3, trips: 9n },
    { name: 'geu -4', op: 'geUI32', step: -4, init: 32, limit: 8, expected: 4, trips: 7n },
    {
      name: 'lts +7 neg->pos',
      op: 'ltSI32',
      step: 7,
      init: -30,
      limit: 10,
      expected: 12,
      trips: 6n,
    },
    {
      name: 'les +6 neg->pos',
      op: 'leSI32',
      step: 6,
      init: -18,
      limit: 6,
      expected: 12,
      trips: 5n,
    },
    {
      name: 'gts -5 pos->neg',
      op: 'gtSI32',
      step: -5,
      init: 18,
      limit: -10,
      expected: -12 >>> 0,
      trips: 6n,
    },
    {
      name: 'ges -4 pos->neg',
      op: 'geSI32',
      step: -4,
      init: 12,
      limit: -8,
      expected: -12 >>> 0,
      trips: 6n,
    },
    {
      name: 'ltu high unsigned',
      op: 'ltUI32',
      step: 8,
      init: 0xffff_ff00,
      limit: 0xffff_ff80,
      expected: 0xffff_ff80,
      trips: 16n,
    },
    {
      name: 'ltu wrap on first step',
      op: 'ltUI32',
      step: 4,
      init: 0xffff_fffd,
      limit: 10,
      expected: 13,
      trips: 4n,
    },
    {
      name: 'single iter immediate exit',
      op: 'ltSI32',
      step: 3,
      init: 10,
      limit: 12,
      expected: 13,
      trips: 1n,
    },
  ];

  for (const c of cases) {
    const { raw, opt } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
      const next = ir.addI32(ir.readReg('r0'), ir.constI32(c.step));
      ir.writeReg('r0', next);
      ir.condBranch(ir[c.op](next, ir.constI32(c.limit)), pc, pc + 4);
      return { size: 4, cycles: 2 };
    });
    assert.equal(opt.loopFold?.kind, 'affine', `${c.name} should fold`);
    const res = runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        setReg(layout, views, 'r0', c.init);
      },
      { cyclesLeft: 2000, cache },
    );
    assert.equal(res.regs.r0, c.expected, `${c.name} r0`);
    assert.equal(res.insnCount, c.trips, `${c.name} insnCount`);
  }

  // Inverted branch + const on LHS: exit if (100 <=u next) else loop (i.e. next <u 100)
  const { raw: rInv, opt: oInv } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const next = ir.addI32(ir.readReg('r0'), ir.constI32(7));
    ir.writeReg('r0', next);
    ir.condBranch(ir.leUI32(ir.constI32(100), next), pc + 4, pc);
    return { size: 4, cycles: 2 };
  });
  assert.equal(oInv.loopFold?.kind, 'affine');
  assert.equal(oInv.loopFold.condOp, 'ltu');
  const resInv = runThreeWayParity(
    layout,
    rInv,
    oInv,
    (views) => {
      setReg(layout, views, 'r0', 3);
    },
    { cyclesLeft: 500, cache },
  );
  assert.equal(resInv.regs.r0, 101);
});

test('generalized affine: 2-register induction (cnt + auxRegIndex with auxDelta & auxMask)', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();

  // r0 = cnt (+3 until <u 90), r1 = ptr (+16), partial & full budgets
  const { raw, opt } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(16)));
    const cnt = ir.addI32(ir.readReg('r0'), ir.constI32(3));
    ir.writeReg('r0', cnt);
    ir.condBranch(ir.ltUI32(cnt, ir.constI32(90)), pc, pc + 4);
    return { size: 4, cycles: 3 };
  });
  assert.equal(opt.loopFold?.kind, 'affine');
  assert.equal(opt.loopFold.auxRegIndex, layout.cores[0].regByName.get('r1').index);
  assert.equal(opt.loopFold.auxDelta, 16);

  const resFull = runThreeWayParity(
    layout,
    raw,
    opt,
    (views) => {
      setReg(layout, views, 'r0', 0);
      setReg(layout, views, 'r1', 0x2000_0000);
    },
    { cyclesLeft: 1000, cache },
  );
  assert.equal(resFull.regs.r0, 90);
  assert.equal(resFull.regs.r1, 0x2000_0000 + 30 * 16);

  // Partial quantum mid-loop parity
  const resPartial = runThreeWayParity(
    layout,
    raw,
    opt,
    (views) => {
      setReg(layout, views, 'r0', 0);
      setReg(layout, views, 'r1', 0x2000_0000);
    },
    { cyclesLeft: 32, cache },
  );
  assert.equal(resPartial.regs.r0, 30);
  assert.equal(resPartial.regs.r1, 0x2000_0000 + 10 * 16);

  // u8 counter + masked aux accumulator: b0 = (b0 - 2) & 0xff, r1 = (r1 - 5) & 0xff while b0 >s 0
  const { raw: r8, opt: o8 } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const aux = ir.andI32(ir.subI32(ir.readReg('r1'), ir.constI32(5)), ir.constI32(0xff));
    ir.writeReg('r1', aux);
    const cnt = ir.zext8I32(ir.subI32(ir.readReg('b0'), ir.constI32(2)));
    ir.writeReg('b0', cnt);
    ir.condBranch(ir.gtSI32(cnt, ir.constI32(1)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  assert.equal(o8.loopFold?.kind, 'affine');
  assert.equal(o8.loopFold.auxMask, 0xff);
  const res8 = runThreeWayParity(
    layout,
    r8,
    o8,
    (views) => {
      setReg(layout, views, 'b0', 40);
      setReg(layout, views, 'r1', 10);
    },
    { cyclesLeft: 500, cache },
  );
  assert.equal(res8.regs.b0, 0);
  assert.equal(res8.regs.r1, (10 - 20 * 5) & 0xff);
});

test('generalized affine & memcopy bailouts: wraparound, step=0, wrong direction, jump-over, READ_FLAG, multi-core', () => {
  const layout = makeLayout(1);
  const checkNoFold = (name, decode, customLayout = layout) => {
    const { opt } = buildSingleLoop(customLayout, decode);
    assert.equal(opt.loopFold, undefined, `${name} must bail cleanly without folding`);
  };

  // step === 0
  checkNoFold('step=0', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(0));
    ir.writeReg('r0', n);
    ir.condBranch(ir.neI32(n, ir.constI32(10)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // (step & mask) === 0
  checkNoFold('step&mask=0', (pc, _b, _base, ir) => {
    const n = ir.zext8I32(ir.addI32(ir.readReg('r0'), ir.constI32(256)));
    ir.writeReg('r0', n);
    ir.condBranch(ir.neI32(n, ir.constI32(10)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Wrong direction: step < 0 with LTU / LTS, step > 0 with GTU / GTS
  checkNoFold('step<0 ltu', (pc, _b, _base, ir) => {
    const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
    ir.writeReg('r0', n);
    ir.condBranch(ir.ltUI32(n, ir.constI32(10)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  checkNoFold('step>0 gts', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(1));
    ir.writeReg('r0', n);
    ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Signed overflow jump-over: step = 4, lts 0x7fff_fffe (exit width = 2 < 4)
  checkNoFold('signed overflow jump-over', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(4));
    ir.writeReg('r0', n);
    ir.condBranch(ir.ltSI32(n, ir.constI32(0x7fff_fffe)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Signed underflow jump-over: step = -4, gts -0x7fff_ffff (exit width = 2 < 4)
  checkNoFold('signed underflow jump-over', (pc, _b, _base, ir) => {
    const n = ir.subI32(ir.readReg('r0'), ir.constI32(4));
    ir.writeReg('r0', n);
    ir.condBranch(ir.gtSI32(n, ir.constI32(-0x7fff_ffff)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Unsigned overflow jump-over & 8-bit jump-over
  checkNoFold('unsigned overflow jump-over', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(4));
    ir.writeReg('r0', n);
    ir.condBranch(ir.ltUI32(n, ir.constI32(0xffff_fffe | 0)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  checkNoFold('8-bit jump-over', (pc, _b, _base, ir) => {
    const n = ir.zext8I32(ir.addI32(ir.readReg('r0'), ir.constI32(4)));
    ir.writeReg('r0', n);
    ir.condBranch(ir.ltUI32(n, ir.constI32(254)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Always-true bounds: <=u 0xffff_ffff, >=s -0x8000_0000
  checkNoFold('leu UMAX', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.constI32(1));
    ir.writeReg('r0', n);
    ir.condBranch(ir.leUI32(n, ir.constI32(0xffff_ffff | 0)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  checkNoFold('ges SMIN', (pc, _b, _base, ir) => {
    const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
    ir.writeReg('r0', n);
    ir.condBranch(ir.geSI32(n, ir.constI32(-2147483648)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Multi-core memcopy rejected
  const dualLayout = makeLayout(2);
  checkNoFold(
    'multi-core memcopy',
    (pc, _b, _base, ir) => {
      const v = ir.load('bus', 4, ir.readReg('r0'), false);
      ir.store('bus', 4, ir.readReg('r1'), v);
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(4)));
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(4)));
      const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
      ir.writeReg('r2', c);
      ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
      return { size: 4, cycles: 3 };
    },
    dualLayout,
  );

  // Self-overlapping stride |step| < width rejected
  checkNoFold('memcopy stride < width', (pc, _b, _base, ir) => {
    const v = ir.load('bus', 4, ir.readReg('r0'), false);
    ir.store('bus', 4, ir.readReg('r1'), v);
    ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(2)));
    ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(2)));
    const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
    ir.writeReg('r2', c);
    ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
    return { size: 4, cycles: 3 };
  });

  // READ_FLAG hazard rejected
  checkNoFold('READ_FLAG hazard', (pc, _b, _base, ir) => {
    const n = ir.addI32(ir.readReg('r0'), ir.addI32(ir.readFlag('C'), ir.constI32(1)));
    ir.writeReg('r0', n);
    ir.condBranch(ir.ltUI32(n, ir.constI32(20)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });

  // Pre-indexed pointer updates (r0 += 4; v = load [r0], or r1 += 4; store [r1], v) must NOT fold as post-indexed memcopy
  for (const [label, decodePreIndexed] of [
    [
      'pre-indexed src memcopy',
      (pc, _b, _base, ir) => {
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(4)));
        const v = ir.load('bus', 4, ir.readReg('r0'), false);
        ir.store('bus', 4, ir.readReg('r1'), v);
        ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(4)));
        const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
        ir.writeReg('r2', c);
        ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
        return { size: 4, cycles: 3 };
      },
    ],
    [
      'pre-indexed dst memcopy',
      (pc, _b, _base, ir) => {
        const v = ir.load('bus', 4, ir.readReg('r0'), false);
        ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(4)));
        ir.store('bus', 4, ir.readReg('r1'), v);
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(4)));
        const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
        ir.writeReg('r2', c);
        ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
        return { size: 4, cycles: 3 };
      },
    ],
  ]) {
    const rawPre = buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code: new Uint8Array(64),
      codeBase: 0,
      codeLimit: 4,
      decodeInstruction: decodePreIndexed,
    });
    const standaloneOpt = runPassPipeline(layout, rawPre, [loopFoldPass], {
      verify: true,
      verifyBlock: verifyCpuBlock,
    });
    assert.equal(standaloneOpt.loopFold, undefined, `${label} standalone loopFoldPass must bail`);
    const fullOpt = optimizeCpuBlock(layout, rawPre, { verify: true, verifyBlock: verifyCpuBlock });
    assert.equal(fullOpt.loopFold, undefined, `${label} optimizeCpuBlock must bail`);
  }
});

test('memcopy loop fold: width 1/2/4, forward/backward overlap, cross-space ROM->RAM, watchpoint/MMIO fallback', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();
  const ramOff = layout.memoryByName.get('ram').arenaOffset;
  const romOff = layout.memoryByName.get('rom').arenaOffset;

  const buildCopy = (width, step, srcSpace = 'bus', dstSpace = 'bus') =>
    buildSingleLoop(layout, (pc, _b, _base, ir) => {
      const v = ir.load(srcSpace, width, ir.readReg('r0'), false);
      ir.store(dstSpace, width, ir.readReg('r1'), v);
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(step)));
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(step)));
      const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
      ir.writeReg('r2', c);
      ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
      return { size: 4, cycles: 3 };
    });

  // 1. Non-overlapping copy width 1, 2, 4 + forward & backward
  for (const [width, step, srcOff, dstOff, count] of [
    [1, 1, 0x000, 0x200, 32],
    [2, 2, 0x000, 0x200, 24],
    [4, 4, 0x000, 0x200, 20],
    [4, -4, 0x0fc, 0x2fc, 20],
    [1, 4, 0x000, 0x300, 16], // strided copy
  ]) {
    const { raw, opt } = buildCopy(width, step);
    assert.equal(opt.loopFold?.kind, 'memcopy');
    let copyCalls = 0;
    const res = runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 0x400; i++)
          views.u8[ramOff + i] = (i * 37 + (i >>> 8) * 19 + 13) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0000 + srcOff);
        setReg(layout, views, 'r1', 0x2000_0000 + dstOff);
        setReg(layout, views, 'r2', count);
        return {
          memCopy: makeArenaMemCopy(layout, views, {
            onCopyCall: () => copyCalls++,
          }),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    assert.ok(copyCalls >= 2, `memCopy fast path should run for width=${width} step=${step}`);
    assert.equal(res.regs.r2, 0);
  }

  // 2. Overlapping forward SAFE (dst < src) vs UNSAFE clobbering (dst > src)
  {
    const { raw, opt } = buildCopy(1, 1);
    let safeCalls = 0;
    runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 64; i++) views.u8[ramOff + 0x100 + i] = (i + 1) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0108);
        setReg(layout, views, 'r1', 0x2000_0100);
        setReg(layout, views, 'r2', 32);
        return {
          memCopy: makeArenaMemCopy(layout, views, {
            onCopyCall: () => safeCalls++,
          }),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    assert.equal(safeCalls, 2); // Tier-0 opt + Wasm Tier-1

    let calls1 = 0;
    const clobber1 = runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 64; i++) views.u8[ramOff + 0x100 + i] = (i + 1) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0100);
        setReg(layout, views, 'r1', 0x2000_0101); // dst = src + 1: overlaps for all k >= 4
        setReg(layout, views, 'r2', 20);
        return {
          memCopy: makeArenaMemCopy(layout, views, {
            onCopyCall: () => calls1++,
          }),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    assert.equal(calls1, 0);
    assert.deepEqual(clobber1.ramBytes.slice(0x101, 0x109), [1, 1, 1, 1, 1, 1, 1, 1]);

    const clobbered = runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 64; i++) views.u8[ramOff + 0x100 + i] = (i + 1) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0100);
        setReg(layout, views, 'r1', 0x2000_0104); // dst > src: clobbering forward overlap!
        setReg(layout, views, 'r2', 20);
        return {
          memCopy: makeArenaMemCopy(layout, views),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    // Verify clobbering pattern propagated 4-byte period [1,2,3,4, 1,2,3,4, ...]
    assert.deepEqual(clobbered.ramBytes.slice(0x104, 0x110), [1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]);
  }

  // 3. Overlapping backward SAFE (dst > src with step = -4) vs UNSAFE clobbering (dst < src with step = -4)
  {
    const { raw, opt } = buildCopy(4, -4);
    let safeCalls = 0;
    runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 128; i++) views.u8[ramOff + 0x100 + i] = (i * 5 + 3) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0140);
        setReg(layout, views, 'r1', 0x2000_0148); // dst > src backward: safe!
        setReg(layout, views, 'r2', 16);
        return {
          memCopy: makeArenaMemCopy(layout, views, {
            onCopyCall: () => safeCalls++,
          }),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    assert.equal(safeCalls, 2);

    let unsafeCalls = 0;
    runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 128; i++) views.u8[ramOff + 0x100 + i] = (i * 5 + 3) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0148);
        setReg(layout, views, 'r1', 0x2000_0140); // dst < src backward: clobbering!
        setReg(layout, views, 'r2', 16);
        return {
          memCopy: makeArenaMemCopy(layout, views, {
            onCopyCall: () => unsafeCalls++,
          }),
        };
      },
      { cyclesLeft: 1000, cache },
    );
    assert.equal(unsafeCalls, 0);
  }

  // 4. Cross-space copy ROM -> RAM + Watchpoint fallback + MMIO fallback
  {
    const { raw, opt } = buildCopy(4, 4, 'bus', 'aux');
    assert.equal(opt.loopFold?.kind, 'memcopy');
    const t0 = new Tier0Interpreter();
    const runAux = (allowFold, watch) => {
      const arena = initArena(layout, 500);
      const auxOff = layout.memoryByName.get('auxram').arenaOffset;
      for (let i = 0; i < 64; i++) arena.views.u8[romOff + i] = (i + 0x40) & 0xff;
      setReg(layout, arena.views, 'r0', 0x0802_0000);
      setReg(layout, arena.views, 'r1', 0x3000_0000);
      setReg(layout, arena.views, 'r2', 12);
      let calls = 0;
      const cb = makeCallbacks({
        memCopy: makeArenaMemCopy(layout, arena.views, {
          watchRanges: watch ? [{ space: 1, base: 0x3000_0020, size: 16, access: 'write' }] : [],
          onCopyCall: () => calls++,
        }),
      });
      const ccb = layout.cores[0].ccbOffset;
      while (arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] === 0) {
        t0.runBlock(layout, arena.views, allowFold ? opt : raw, cb, allowFold, false);
      }
      return {
        calls,
        bytes: Array.from(arena.views.u8.subarray(auxOff, auxOff + 48)),
        cyclesLeft: arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
      };
    };

    const rNoWatchRaw = runAux(false, false);
    const rNoWatchOpt = runAux(true, false);
    assert.equal(rNoWatchOpt.calls, 1);
    assert.deepEqual(rNoWatchOpt.bytes, rNoWatchRaw.bytes);
    assert.equal(rNoWatchOpt.cyclesLeft, rNoWatchRaw.cyclesLeft);

    const rWatchOpt = runAux(true, true);
    assert.equal(rWatchOpt.calls, 0);
    assert.deepEqual(rWatchOpt.bytes, rNoWatchRaw.bytes);
    assert.equal(rWatchOpt.cyclesLeft, rNoWatchRaw.cyclesLeft);
  }

  // 5. MMIO fallback (unmapped/MMIO range returns done === 0 and runs mmioRead32/Write32 callbacks)
  {
    const { raw, opt } = buildCopy(4, 4);
    const mmioWrites = [];
    const runMmio = (block, allowFold) => {
      const arena = initArena(layout, 500);
      for (let i = 0; i < 32; i++) arena.views.u8[ramOff + i] = i + 1;
      setReg(layout, arena.views, 'r0', 0x2000_0000);
      setReg(layout, arena.views, 'r1', 0x4000_0000); // MMIO space
      setReg(layout, arena.views, 'r2', 8);
      const writes = [];
      let copyCalls = 0;
      const cb = makeCallbacks({
        mmioWrite32: (_s, addr, width, val) => writes.push({ addr, width, val }),
        memCopy: makeArenaMemCopy(layout, arena.views, {
          mmioAddrRange: { space: 0, base: 0x4000_0000, end: 0x4000_1000 },
          onCopyCall: () => copyCalls++,
        }),
      });
      const t0 = new Tier0Interpreter();
      const ccb = layout.cores[0].ccbOffset;
      while (arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] === 0) {
        t0.runBlock(layout, arena.views, block, cb, allowFold, false);
      }
      return { writes, copyCalls, cyclesLeft: arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] };
    };
    const mRaw = runMmio(raw, false);
    const mOpt = runMmio(opt, true);
    assert.equal(mOpt.copyCalls, 0);
    assert.deepEqual(mOpt.writes, mRaw.writes);
    assert.equal(mOpt.cyclesLeft, mRaw.cyclesLeft);
    void mmioWrites;
  }

  // 6. 2-register pointer-end memcopy (`while (src <u end) *dst++ = *src++`)
  {
    const { raw, opt } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
      const v = ir.load('bus', 4, ir.readReg('r0'), false);
      ir.store('bus', 4, ir.readReg('r1'), v);
      const nextSrc = ir.addI32(ir.readReg('r0'), ir.constI32(4));
      ir.writeReg('r0', nextSrc);
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(4)));
      ir.condBranch(ir.ltUI32(nextSrc, ir.constI32(0x2000_0040)), pc, pc + 4);
      return { size: 4, cycles: 3 };
    });
    assert.equal(opt.loopFold?.kind, 'memcopy');
    let calls = 0;
    const res = runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        for (let i = 0; i < 64; i++) views.u8[ramOff + i] = (0xa0 + i) & 0xff;
        setReg(layout, views, 'r0', 0x2000_0000);
        setReg(layout, views, 'r1', 0x2000_0400);
        return {
          memCopy: makeArenaMemCopy(layout, views, { onCopyCall: () => calls++ }),
        };
      },
      { cyclesLeft: 500, cache },
    );
    assert.equal(calls, 2);
    assert.equal(res.regs.r0, 0x2000_0040);
    assert.equal(res.regs.r1, 0x2000_0440);
    assert.deepEqual(res.ramBytes.slice(0x400, 0x440), res.ramBytes.slice(0, 0x40));
  }
});

test('hashLoopFold differentiates generalized affine and memcopy plans in CpuWasmArtifactCache', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();

  const makeBlockWithFold = (condOp, step, auxDelta) => {
    const base = buildSingleLoop(layout, (pc, _b, _base, ir) => {
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(auxDelta)));
      const n = ir.addI32(ir.readReg('r0'), ir.constI32(step));
      ir.writeReg('r0', n);
      ir.condBranch(ir[condOp](n, ir.constI32(100)), pc, pc + 4);
      return { size: 4, cycles: 2 };
    }).opt;
    return base;
  };

  const b1 = makeBlockWithFold('ltUI32', 4, 8);
  const b2 = makeBlockWithFold('leUI32', 4, 8);
  const b3 = makeBlockWithFold('ltUI32', 4, 16);
  const b4 = makeBlockWithFold('ltSI32', 4, 8);

  // Also test clone with identical IR tape/opCount but different loopFold fields
  const b2Fake = { ...b1, loopFold: b2.loopFold };
  const b3Fake = { ...b1, loopFold: b3.loopFold };
  const b4Fake = { ...b1, loopFold: b4.loopFold };

  const a1 = compileCpuBlocksToWasm(layout, 0, [b1], 1, cache);
  const a2 = compileCpuBlocksToWasm(layout, 0, [b2Fake], 1, cache);
  const a3 = compileCpuBlocksToWasm(layout, 0, [b3Fake], 1, cache);
  const a4 = compileCpuBlocksToWasm(layout, 0, [b4Fake], 1, cache);
  assert.notEqual(a1, a2);
  assert.notEqual(a1, a3);
  assert.notEqual(a1, a4);
  assert.equal(cache.stats().moduleCacheMisses, 4);

  // Verify cache hit on identical plan
  const a1Hit = compileCpuBlocksToWasm(layout, 0, [b1], 1, cache);
  assert.equal(a1Hit, a1);
  assert.equal(cache.stats().moduleCacheHits, 1);
  assert.equal(b1.tape.length > 0 && IR_STRIDE > 0, true);
});

test('120-case seeded differential fuzzer: generalized affine & memcopy raw Tier-0 === opt Tier-0 === Wasm Tier-1', () => {
  const layout = makeLayout(1);
  const cache = new CpuWasmArtifactCache();
  const ramOff = layout.memoryByName.get('ram').arenaOffset;

  let seed = 0x9e37_79b9;
  const nextRand = () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x85eb_ca6b) + 0xc2b2_ae35) >>> 0;
    return seed;
  };
  const randRange = (lo, hi) => lo + (nextRand() % (hi - lo + 1));

  // 80 generalized affine cases (various condOps, steps, masks, 2-reg aux, budgets)
  const condSpecs = [
    { op: 'neI32', dir: 1 },
    { op: 'neI32', dir: -1 },
    { op: 'ltUI32', dir: 1 },
    { op: 'leUI32', dir: 1 },
    { op: 'gtUI32', dir: -1 },
    { op: 'geUI32', dir: -1 },
    { op: 'ltSI32', dir: 1 },
    { op: 'leSI32', dir: 1 },
    { op: 'gtSI32', dir: -1 },
    { op: 'geSI32', dir: -1 },
  ];

  for (let i = 0; i < 80; i++) {
    const spec = condSpecs[i % condSpecs.length];
    const stepMag = randRange(1, 7);
    const step = spec.dir * stepMag;
    const useMask = i % 3 === 0;
    const mask = useMask ? 0xff : 0xffff_ffff;
    const twoReg = i % 2 === 0;
    const auxDelta = ((nextRand() % 33) - 16) | 0;
    const auxMask = i % 4 === 0 ? 0xff : 0xffff_ffff;

    let init;
    let limit;
    if (useMask) {
      if (spec.op === 'neI32') {
        const trips = randRange(1, 30);
        init = randRange(0, 200);
        limit = (init + trips * step) & 0xff;
      } else if (spec.dir > 0) {
        init = randRange(0, 40);
        limit = randRange(50, 230);
      } else {
        init = randRange(120, 240);
        limit = randRange(10, 80);
      }
    } else if (spec.op === 'neI32') {
      const trips = randRange(1, 45);
      init = ((nextRand() & 0xffff) - 0x8000) | 0;
      limit = (init + trips * step) | 0;
    } else if (spec.op === 'ltSI32' || spec.op === 'leSI32') {
      init = randRange(-200, 50);
      limit = randRange(init - 10, init + 200);
    } else if (spec.op === 'gtSI32' || spec.op === 'geSI32') {
      init = randRange(-50, 200);
      limit = randRange(init - 200, init + 10);
    } else if (spec.dir > 0) {
      init = randRange(0, 500);
      limit = randRange(init, init + 300);
    } else {
      init = randRange(200, 800);
      limit = randRange(10, init + 20);
    }

    const cycleCost = randRange(1, 4);
    const budget = randRange(1, 180);

    const { raw, opt } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
      if (twoReg) {
        let auxNext = ir.addI32(ir.readReg('r1'), ir.constI32(auxDelta));
        if (auxMask !== 0xffff_ffff) auxNext = ir.andI32(auxNext, ir.constI32(auxMask));
        ir.writeReg('r1', auxNext);
      }
      let next = ir.addI32(ir.readReg('r0'), ir.constI32(step));
      if (mask !== 0xffff_ffff) next = ir.andI32(next, ir.constI32(mask));
      ir.writeReg('r0', next);
      ir.condBranch(ir[spec.op](next, ir.constI32(limit)), pc, pc + 4);
      return { size: 4, cycles: cycleCost };
    });

    const r1Init = nextRand();
    runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        setReg(layout, views, 'r0', init);
        setReg(layout, views, 'r1', r1Init);
      },
      { cyclesLeft: budget, cache },
    );
  }

  // 40 randomized memcopy cases (widths 1/2/4, forward/backward, overlapping & disjoint, partial budget)
  const widths = [1, 2, 4];
  for (let i = 0; i < 40; i++) {
    const width = widths[i % widths.length];
    const dir = i % 2 === 0 ? 1 : -1;
    const strideMult = i % 5 === 0 ? 2 : 1;
    const step = dir * width * strideMult;
    const count = randRange(1, 48);
    const srcOff = dir > 0 ? randRange(0x000, 0x400) : randRange(0x600, 0xc00);
    const dstOff = dir > 0 ? randRange(0x000, 0x400) : randRange(0x600, 0xc00);
    const budget = randRange(3, 250);

    const { raw, opt } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
      const v = ir.load('bus', width, ir.readReg('r0'), false);
      ir.store('bus', width, ir.readReg('r1'), v);
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(step)));
      ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(step)));
      const c = ir.subI32(ir.readReg('r2'), ir.constI32(1));
      ir.writeReg('r2', c);
      ir.condBranch(ir.neI32(c, ir.constI32(0)), pc, pc + 4);
      return { size: 4, cycles: 3 };
    });
    assert.equal(opt.loopFold?.kind, 'memcopy');

    const initRam = new Uint8Array(0x1000);
    for (let b = 0; b < 0x1000; b++) initRam[b] = nextRand() & 0xff;
    const slowRamCallbacks = (views) => ({
      mmioRead32: (spaceIdx, addr, w, signed) => {
        const sp = layout.spaces[spaceIdx];
        const r = sp?.staticRanges.find((sr) => addr >= sr.base && addr + w <= sr.base + sr.size);
        if (!r) return 0;
        const off = r.arenaOffset + (addr - r.base);
        if (w === 1) return signed ? views.i8[off] : views.u8[off];
        if (w === 2) return signed ? views.dv.getInt16(off, true) : views.dv.getUint16(off, true);
        return views.dv.getInt32(off, true);
      },
      mmioWrite32: (spaceIdx, addr, w, val) => {
        const sp = layout.spaces[spaceIdx];
        const r = sp?.staticRanges.find(
          (sr) => sr.writable && !sr.executable && addr >= sr.base && addr + w <= sr.base + sr.size,
        );
        if (!r) return;
        const off = r.arenaOffset + (addr - r.base);
        if (w === 1) views.u8[off] = val & 0xff;
        else if (w === 2) views.dv.setUint16(off, val & 0xffff, true);
        else views.dv.setInt32(off, val | 0, true);
      },
      memCopy: makeArenaMemCopy(layout, views, {
        watchRanges:
          i % 7 === 0 ? [{ space: 0, base: 0x2000_0200, size: 16, access: 'write' }] : [],
      }),
    });
    runThreeWayParity(
      layout,
      raw,
      opt,
      (views) => {
        views.u8.set(initRam, ramOff);
        setReg(layout, views, 'r0', 0x2000_0000 + srcOff);
        setReg(layout, views, 'r1', 0x2000_0000 + dstOff);
        setReg(layout, views, 'r2', count);
        return slowRamCallbacks(views);
      },
      { cyclesLeft: budget, cache },
    );
  }
});

function makeArmFlagsLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'cm',
        isaId: 'arm-loop-test',
        codeSpace: 'bus',
        endianness: 'little',
        registers: [
          { name: 'r0', type: 'u32', initial: 0 },
          { name: 'r2', type: 'u32', initial: 0 },
          { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
        ],
        flags: [
          { name: 'n', initial: 0 },
          { name: 'z', initial: 0 },
          { name: 'c', initial: 0 },
          { name: 'v', initial: 0 },
        ],
      },
    ],
    [
      {
        name: 'bus',
        addressBits: 32,
        pageBits: 12,
        staticRanges: [
          {
            base: 0,
            size: 0x1000,
            memory: 'flash',
            offset: 0,
            writable: false,
            executable: true,
          },
        ],
      },
    ],
    [{ name: 'flash', size: 0x1000 }],
    [],
  );
}

test('ARM flag-updating countdown loops (SUBS/ADDS + BNE) fold with exact NZCV parity', () => {
  const layout = makeArmFlagsLayout();
  const cache = new CpuWasmArtifactCache();

  // Exact ARM Thumb SUBS r2, #imm; BNE loop sequence (no constI32(0) in scope!)
  const buildSubsBne = (imm) =>
    buildSingleLoop(layout, (pc, _b, _base, ir) => {
      const left = ir.readReg('r2');
      const right = ir.constI32(imm);
      const diff = ir.subI32(left, right);
      const borrow = ir.usubBorrowI32(left, right);
      const carry = ir.eqzI32(borrow);
      const ovf = ir.ssubOverflowI32(left, right);
      ir.writeFlag('n', ir.shrUI32(diff, ir.constI32(31)));
      ir.writeFlag('z', ir.eqzI32(diff));
      ir.writeFlag('c', carry);
      ir.writeFlag('v', ovf);
      ir.writeReg('r2', diff);
      ir.condBranch(ir.eqzI32(ir.readFlag('z')), pc, pc + 4);
      return { size: 4, cycles: 2 };
    });

  const { raw: rSub1, opt: oSub1 } = buildSubsBne(1);
  assert.equal(oSub1.loopFold?.kind, 'affine');
  assert.equal(oSub1.loopFold.step, -1);
  assert.equal(oSub1.loopFold.limit, 0);
  assert.equal(oSub1.loopFold.condOp, 'ne');
  assert.equal(oSub1.loopFold.flagOp, 'sub');
  assert.equal(oSub1.loopFold.flagImm, 1);
  assert.equal(oSub1.loopFold.flagWrites?.length, 4);

  // Full exit, mid-loop budget exit, wrapping past 0 (C=0, N=1), and signed underflow (V=1)
  for (const { initR2, cyclesLeft } of [
    { initR2: 256, cyclesLeft: 2000 },
    { initR2: 256, cyclesLeft: 22 },
    { initR2: 256, cyclesLeft: 511 },
    { initR2: 1, cyclesLeft: 10 },
    { initR2: 2, cyclesLeft: 10 },
    { initR2: 0, cyclesLeft: 10 },
    { initR2: 0x8000_0002, cyclesLeft: 6 },
    { initR2: 0x8000_0001, cyclesLeft: 4 },
  ]) {
    runThreeWayParity(
      layout,
      rSub1,
      oSub1,
      (views) => {
        setReg(layout, views, 'r2', initR2);
      },
      { cyclesLeft, cache },
    );
  }

  // Multi-step SUBS r2, #3 (tests borrow boundary when prev < 3)
  const { raw: rSub3, opt: oSub3 } = buildSubsBne(3);
  assert.equal(oSub3.loopFold?.kind, 'affine');
  assert.equal(oSub3.loopFold.flagImm, 3);
  for (const { initR2, cyclesLeft } of [
    { initR2: 30, cyclesLeft: 100 },
    { initR2: 2, cyclesLeft: 8 },
    { initR2: 0x8000_0002, cyclesLeft: 6 },
  ]) {
    runThreeWayParity(
      layout,
      rSub3,
      oSub3,
      (views) => {
        setReg(layout, views, 'r2', initR2);
      },
      { cyclesLeft, cache },
    );
  }

  // ADDS r2, #1; BNE (counts up wrapping through 0x7FFF_FFFF -> 0x8000_0000 and 0xFFFF_FFFF -> 0)
  const { raw: rAdd1, opt: oAdd1 } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const left = ir.readReg('r2');
    const right = ir.constI32(1);
    const sum = ir.addI32(left, right);
    const carry = ir.uaddCarryI32(left, right);
    const ovf = ir.saddOverflowI32(left, right);
    ir.writeFlag('n', ir.shrUI32(sum, ir.constI32(31)));
    ir.writeFlag('z', ir.eqzI32(sum));
    ir.writeFlag('c', carry);
    ir.writeFlag('v', ovf);
    ir.writeReg('r2', sum);
    ir.condBranch(ir.eqzI32(ir.readFlag('z')), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  assert.equal(oAdd1.loopFold?.kind, 'affine');
  assert.equal(oAdd1.loopFold.flagOp, 'add');
  for (const { initR2, cyclesLeft } of [
    { initR2: 0xffff_fff8, cyclesLeft: 100 },
    { initR2: 0x7fff_fffd, cyclesLeft: 10 },
    { initR2: 0xffff_fffe, cyclesLeft: 4 },
  ]) {
    runThreeWayParity(
      layout,
      rAdd1,
      oAdd1,
      (views) => {
        setReg(layout, views, 'r2', initR2);
      },
      { cyclesLeft, cache },
    );
  }

  // Bailout: unrecognized WRITE_FLAG must reject loop fold
  const { opt: oBadFlag } = buildSingleLoop(layout, (pc, _b, _base, ir) => {
    const left = ir.readReg('r2');
    const diff = ir.subI32(left, ir.constI32(1));
    ir.writeFlag('c', ir.eqzI32(ir.readReg('r0')));
    ir.writeReg('r2', diff);
    ir.condBranch(ir.neI32(diff, ir.constI32(0)), pc, pc + 4);
    return { size: 4, cycles: 2 };
  });
  assert.equal(oBadFlag.loopFold, undefined);
});

test('constPeepholePass normalizes EqzI32(EqzI32(x)) for bool and arbitrary i32 with const 0', () => {
  const layout = makeArmFlagsLayout();
  const builder = new CpuIrSessionBuilder();

  // Case 1: EqzI32(EqzI32(readFlag('z'))) -> alias to readFlag('z')
  const rawBool = buildCpuBlock(builder, {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code: new Uint8Array(64),
    codeBase: 0,
    codeLimit: 4,
    decodeInstruction: (pc, _b, _base, ir) => {
      const z = ir.readFlag('z');
      ir.writeReg('r0', ir.eqzI32(ir.eqzI32(z)));
      ir.fallthrough(pc + 4);
      return { size: 4, cycles: 1 };
    },
  });
  const optBool = optimizeCpuBlock(layout, rawBool, { verify: true, verifyBlock: verifyCpuBlock });
  let eqzCount = 0;
  for (let i = 0; i < optBool.opCount; i++) {
    if (optBool.tape[i * IR_STRIDE] === CpuOp.EQZ_I32) eqzCount++;
  }
  assert.equal(eqzCount, 0);

  // Case 2: EqzI32(EqzI32(r2)) with const 0 in scope -> NE_I32(r2, 0)
  const rawI32 = buildCpuBlock(builder, {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code: new Uint8Array(64),
    codeBase: 0,
    codeLimit: 4,
    decodeInstruction: (pc, _b, _base, ir) => {
      const zero = ir.constI32(0);
      const r2 = ir.readReg('r2');
      const nz = ir.eqzI32(ir.eqzI32(r2));
      ir.writeReg('r0', ir.addI32(nz, zero));
      ir.fallthrough(pc + 4);
      return { size: 4, cycles: 1 };
    },
  });
  const optI32 = optimizeCpuBlock(layout, rawI32, { verify: true, verifyBlock: verifyCpuBlock });
  let foundNe = false;
  for (let i = 0; i < optI32.opCount; i++) {
    if (optI32.tape[i * IR_STRIDE] === CpuOp.EQZ_I32) {
      assert.fail('Expected double EQZ_I32 to be rewritten to NE_I32');
    }
    if (optI32.tape[i * IR_STRIDE] === CpuOp.NE_I32) foundNe = true;
  }
  assert.equal(foundNe, true);
});
