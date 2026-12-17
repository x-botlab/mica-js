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
  DEFAULT_CPU_PASSES,
  IR_STRIDE,
  Tier0Interpreter,
  buildCpuBlock,
  compactPass,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  dcePass,
  instantiateCpuArtifact,
  knownBitsPass,
  runPassPipeline,
  verifyCpuBlock,
} from '../dist/index.js';

function createDummyCallbacks() {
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
  };
}

function initArena(layout, cyclesLeft = 1000, cyclePs = 1000) {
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
  return { memory, views };
}

function makeLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test32',
        codeSpace: 'ram',
        dataSpaces: { main: 'ram' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r3', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'w16', type: 'u16', initial: 0, role: 'gpr' },
          { name: 'b8', type: 'u8', initial: 0, role: 'gpr' },
          { name: 'zr', type: 'u32', initial: 0, constZero: true, role: 'gpr' },
        ],
        flags: [
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
        ],
      },
    ],
    [
      {
        name: 'ram',
        addressBits: 10,
        pageBits: 10,
        unmapped: 'zero',
        directSlice: { memory: 'sram', offset: 0, size: 1024, writable: true, executable: false },
      },
    ],
    [{ name: 'sram', size: 1024 }],
    [],
  );
}

function buildSingleInsn(layout, fn) {
  const code = new Uint8Array(1024);
  return buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      fn(ir);
      return { size: 4, cycles: 1 };
    },
  });
}

function opCountOf(block, opCode) {
  let count = 0;
  for (let i = 0; i < block.opCount; i++) {
    if (block.tape[i * IR_STRIDE] === opCode) count++;
  }
  return count;
}

function findConstValues(block) {
  const vals = [];
  for (let i = 0; i < block.opCount; i++) {
    if (block.tape[i * IR_STRIDE] === CpuOp.CONST_I32) {
      vals.push(block.tape[i * IR_STRIDE + 2]);
    }
  }
  return vals;
}

function snapshotArena(layout, views) {
  const core = layout.cores[0];
  const memLayout = layout.memories[0];
  const regs = {};
  for (const r of core.registers) {
    if (r.constZero || r.aliasBaseIndex >= 0) continue;
    if (r.type === 'u32') regs[r.name] = views.u32[r.byteOffset >>> 2];
    else if (r.type === 'u8') regs[r.name] = views.u8[r.byteOffset];
    else if (r.type === 'u16') regs[r.name] = views.dv.getUint16(r.byteOffset, true);
  }
  const flags = core.flags.map((f) => views.u8[f.byteOffset]);
  const ram = Array.from(views.u8.subarray(memLayout.arenaOffset, memLayout.arenaOffset + 64));
  const pc = views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2];
  const cyclesLeft = views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2];
  const insnCount = views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3];
  return { regs, flags, ram, pc, cyclesLeft, insnCount };
}

function verifyParity(layout, raw, opt, setupArena) {
  verifyCpuBlock(layout, raw);
  verifyCpuBlock(layout, opt);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const wasmCache = new CpuWasmArtifactCache();

  const aRaw = initArena(layout);
  if (setupArena) setupArena(aRaw.views);
  t0.runBlock(layout, aRaw.views, raw, cb, false, true);

  const aOpt = initArena(layout);
  if (setupArena) setupArena(aOpt.views);
  t0.runBlock(layout, aOpt.views, opt, cb, false, true);

  const aWasm = initArena(layout);
  if (setupArena) setupArena(aWasm.views);
  const art = compileCpuBlocksToWasm(layout, 0, [opt], 1, wasmCache);
  assert.ok(art !== undefined);
  instantiateCpuArtifact(art, aWasm.memory, cb).run();

  assert.deepEqual(snapshotArena(layout, aOpt.views), snapshotArena(layout, aRaw.views));
  assert.deepEqual(snapshotArena(layout, aWasm.views), snapshotArena(layout, aRaw.views));
}

test('knownBitsPass: seeds from reg types, flags, loads, select, and folds completely known / redundant masks & exts', () => {
  const layout = makeLayout();
  const raw = buildSingleInsn(layout, (ir) => {
    const b8 = ir.readReg('b8');
    const w16 = ir.readReg('w16');
    const fl = ir.readFlag('C');
    const zr = ir.readReg('zr');
    const l8 = ir.load('main', 1, ir.constI32(0x10), false);
    const l16 = ir.load('main', 2, ir.constI32(0x14), false);

    // Redundant zext8(b8), zext16(w16), zext8(l8), zext16(l16), zext8(fl)
    ir.writeReg('r0', ir.zext8I32(b8));
    ir.writeReg('r1', ir.zext16I32(w16));
    // Redundant AND / OR with known bits
    ir.writeReg('r2', ir.andI32(ir.zext8I32(l8), ir.constI32(0xff)));
    // Completely known via bitmask cancellation: ((r3 & 0x0f) | 0xf0) & 0x50 -> 0x50
    const r3 = ir.readReg('r3');
    const masked = ir.orI32(ir.andI32(r3, ir.constI32(0x0f)), ir.constI32(0xf0));
    ir.writeReg('r3', ir.andI32(masked, ir.constI32(0x50)));
    // SEXT8 on u8 with sign bit 0 (masked 0x7f) is a no-op -> alias
    ir.writeReg('w16', ir.sext8I32(ir.andI32(l16, ir.constI32(0x7f))));
    // SEXT16 on non-negative u16 with bit 15 unknown becomes ZEXT16? Wait: w16 has bit 15 unknown -> stays SEXT16;
    // (b8) has bit 15 known 0 -> SEXT16(b8) is a no-op!
    ir.writeReg('b8', ir.sext16I32(b8));
    // SELECT(fl, 1, 0) -> fl, SELECT(r0|1, x, y) -> x
    const sel1 = ir.select(fl, ir.constI32(1), ir.constI32(0));
    const sel2 = ir.select(ir.orI32(b8, ir.constI32(1)), sel1, zr);
    ir.writeFlag('Z', sel2);
    ir.branch(4);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.ZEXT8_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.ZEXT16_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SEXT8_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SEXT16_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SELECT), 0);
  assert.ok(findConstValues(opt).includes(0x50));

  for (const [b8v, w16v, r3v, cv] of [
    [0xab, 0x9234, 0x1234_5678, 0],
    [0x7f, 0x0080, 0xffff_ffff, 1],
  ]) {
    verifyParity(layout, raw, opt, (views) => {
      const c = layout.cores[0];
      views.u8[c.regByName.get('b8').byteOffset] = b8v;
      views.dv.setUint16(c.regByName.get('w16').byteOffset, w16v, true);
      views.u32[c.regByName.get('r3').byteOffset >>> 2] = r3v;
      views.u8[c.flagByName.get('C').byteOffset] = cv;
      views.u8[layout.memories[0].arenaOffset + 0x10] = 0xde;
      views.dv.setUint16(layout.memories[0].arenaOffset + 0x14, 0x80fe, true);
    });
  }
});

test('knownBitsPass: folds disjoint-bit EQ/NE/EQZ and unsigned/signed interval comparisons', () => {
  const layout = makeLayout();
  const raw = buildSingleInsn(layout, (ir) => {
    const b8 = ir.readReg('b8');
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const fl = ir.readFlag('C');

    // Disjoint bits: (r0 | 1) == 0 -> 0, (r0 | 1) != 0 -> 1, eqz(r0 | 4) -> 0
    const nz = ir.orI32(r0, ir.constI32(4));
    const c1 = ir.eqI32(ir.andI32(r0, ir.constI32(0xf0)), ir.constI32(0x0f)); // 0
    const c2 = ir.neI32(ir.andI32(r0, ir.constI32(0xf0)), ir.constI32(0x0f)); // 1
    const c3 = ir.eqzI32(nz); // 0

    // Unsigned intervals: b8 <u 256 -> 1, b8 >=u 256 -> 0, (b8 + 1) <=u 256 -> 1, (b8 + 1) >u 256 -> 0
    const c4 = ir.ltUI32(b8, ir.constI32(256)); // 1
    const c5 = ir.geUI32(b8, ir.constI32(256)); // 0
    const b8p1 = ir.addI32(b8, ir.constI32(1));
    const c6 = ir.leUI32(b8p1, ir.constI32(256)); // 1
    const c7 = ir.gtUI32(b8p1, ir.constI32(256)); // 0

    // Signed intervals: (r1 | 0x80000000) <s 0 -> 1, (b8) >=s 0 -> 1, (r1 | 0x80000000) >=s (b8) -> 0
    const neg = ir.orI32(r1, ir.constI32(0x8000_0000 | 0));
    const c8 = ir.ltSI32(neg, ir.constI32(0)); // 1
    const c9 = ir.geSI32(b8, ir.constI32(0)); // 1
    const c10 = ir.gtSI32(neg, b8); // 0
    const c11 = ir.leSI32(neg, b8); // 1
    const c12 = ir.ltUI32(fl, ir.constI32(2)); // 1

    const sum = [c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12].reduce((acc, v, idx) =>
      ir.addI32(acc, ir.shlI32(v, ir.constI32(idx))),
    );
    ir.writeReg('r0', sum);
    ir.branch(4);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // All 12 comparisons + sum fold down to a single constant!
  assert.equal(opCountOf(opt, CpuOp.EQ_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.NE_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.EQZ_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.LTU_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.GEU_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.LEU_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.GTU_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.LTS_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.GES_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.GTS_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.LES_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.READ_REG), 0);
  assert.equal(opCountOf(opt, CpuOp.READ_FLAG), 0);

  verifyParity(layout, raw, opt, (views) => {
    const c = layout.cores[0];
    views.u8[c.regByName.get('b8').byteOffset] = 0xff;
    views.u32[c.regByName.get('r0').byteOffset >>> 2] = 0x1234_5678;
    views.u32[c.regByName.get('r1').byteOffset >>> 2] = 0x0000_0001;
    views.u8[c.flagByName.get('C').byteOffset] = 1;
  });
});

test('knownBitsPass: folds proven no-carry/carry and no-borrow/borrow + ADD/SUB trailing zeros & upper bound', () => {
  const layout = makeLayout();
  const raw = buildSingleInsn(layout, (ir) => {
    const b8 = ir.readReg('b8');
    const w16 = ir.readReg('w16');
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const fl = ir.readFlag('C');

    // Proven no-carry: b8 + w16 + fl <= 255 + 65535 + 1 < 2^32 -> 0
    const nc = ir.uaddCarryI32(b8, w16, fl);
    // Proven always-carry: (r0 | 0x80000000) + (r1 | 0x80000000) >= 2^32 -> 1
    const ac = ir.uaddCarryI32(
      ir.orI32(r0, ir.constI32(0x8000_0000 | 0)),
      ir.orI32(r1, ir.constI32(0x8000_0000 | 0)),
    );
    // Proven no-borrow: (r0 | 0x100) - b8 >= 256 - 255 > 0 -> 0
    const nb = ir.usubBorrowI32(ir.orI32(r0, ir.constI32(0x100)), b8);
    // Proven always-borrow: b8 - (r1 | 0x100) < 0 -> 1
    const ab = ir.usubBorrowI32(b8, ir.orI32(r1, ir.constI32(0x100)));

    // ADD trailing zeros: ((r0 << 3) + 8) & 7 -> 0
    const tz = ir.andI32(ir.addI32(ir.shlI32(r0, ir.constI32(3)), ir.constI32(8)), ir.constI32(7));
    // ADD upper carry bound: (b8 + 1) >>> 9 -> 0
    const uaddBound = ir.shrUI32(ir.addI32(b8, ir.constI32(1)), ir.constI32(9));
    // SUB upper carry bound: ((b8 | 0x100) - w16_low8) >>> 9 -> 0
    const subBound = ir.shrUI32(
      ir.subI32(ir.orI32(b8, ir.constI32(0x100)), ir.andI32(w16, ir.constI32(0xff))),
      ir.constI32(9),
    );

    ir.writeReg('r0', ir.orI32(ir.shlI32(nc, ir.constI32(0)), ir.shlI32(ac, ir.constI32(1))));
    ir.writeReg('r1', ir.orI32(ir.shlI32(nb, ir.constI32(0)), ir.shlI32(ab, ir.constI32(1))));
    ir.writeReg('r2', ir.orI32(tz, ir.orI32(uaddBound, subBound)));
    ir.branch(4);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.UADD_CARRY_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.USUB_BORROW_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.ADD_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SUB_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.READ_REG), 0);

  verifyParity(layout, raw, opt, (views) => {
    const c = layout.cores[0];
    views.u8[c.regByName.get('b8').byteOffset] = 0xfe;
    views.dv.setUint16(c.regByName.get('w16').byteOffset, 0xffff, true);
    views.u32[c.regByName.get('r0').byteOffset >>> 2] = 0x7fff_ffff;
    views.u32[c.regByName.get('r1').byteOffset >>> 2] = 0x0000_0001;
    views.u8[c.flagByName.get('C').byteOffset] = 1;
  });
});

test('knownBitsPass: combines shift, rotate, bitwise, and RMW bitfield chains', () => {
  const layout = makeLayout();
  const raw = buildSingleInsn(layout, (ir) => {
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const r2 = ir.readReg('r2');

    // (x >>> 4) >>> 4 -> x >>> 8
    const shruChain = ir.shrUI32(ir.shrUI32(r0, ir.constI32(4)), ir.constI32(4));
    // (x << 5) << 6 -> x << 11
    const shlChain = ir.shlI32(ir.shlI32(r0, ir.constI32(5)), ir.constI32(6));
    // (x << 24) >>> 24 -> zext8(x), (x << 16) >> 16 -> sext16(x), (x << 7) >>> 7 -> x & 0x01ff_ffff
    const shlShru24 = ir.shrUI32(ir.shlI32(r1, ir.constI32(24)), ir.constI32(24));
    const shlShrs16 = ir.shrSI32(ir.shlI32(r1, ir.constI32(16)), ir.constI32(16));
    const shlShru7 = ir.shrUI32(ir.shlI32(r1, ir.constI32(7)), ir.constI32(7));
    // (x & 0xff) & 0x3c -> x & 0x3c
    const andChain = ir.andI32(ir.andI32(r0, ir.constI32(0xff)), ir.constI32(0x3c));
    // (x | 0x0f) | 0x30 -> x | 0x3f
    const orChain = ir.orI32(ir.orI32(r1, ir.constI32(0x0f)), ir.constI32(0x30));
    // (x ^ 0x55) ^ 0xff -> x ^ 0xaa; (x ^ 0x55) ^ 0x55 -> x
    const xorChain = ir.xorI32(ir.xorI32(r0, ir.constI32(0x55)), ir.constI32(0xff));
    const xorCancel = ir.xorI32(ir.xorI32(r2, ir.constI32(0x55)), ir.constI32(0x55));

    // RMW bitfield: ((x & ~m) | (y & m)) & m -> y & m
    const m = 0x0000_0ff0;
    const rmw = ir.orI32(ir.andI32(r0, ir.constI32(~m)), ir.andI32(r1, ir.constI32(m)));
    const extracted = ir.andI32(rmw, ir.constI32(m));

    ir.writeReg('r0', ir.addI32(shruChain, shlChain));
    ir.writeReg('r1', ir.addI32(shlShru24, ir.addI32(shlShrs16, shlShru7)));
    ir.writeReg('r2', ir.xorI32(andChain, ir.xorI32(orChain, ir.xorI32(xorChain, xorCancel))));
    ir.writeReg('r3', extracted);
    ir.branch(4);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.SHRU_I32), 1); // only x >>> 8 remains
  assert.equal(opCountOf(opt, CpuOp.SHL_I32), 1); // only x << 11 remains
  assert.equal(opCountOf(opt, CpuOp.SHRS_I32), 0); // (x << 16) >> 16 became SEXT16_I32
  assert.equal(opCountOf(opt, CpuOp.ZEXT8_I32), 1);
  assert.equal(opCountOf(opt, CpuOp.SEXT16_I32), 1);
  assert.equal(opCountOf(opt, CpuOp.OR_I32), 1); // RMW OR eliminated by DCE, only orChain remains!
  assert.ok(findConstValues(opt).includes(8));
  assert.ok(findConstValues(opt).includes(11));
  assert.ok(findConstValues(opt).includes(0x3c));
  assert.ok(findConstValues(opt).includes(0x3f));
  assert.ok(findConstValues(opt).includes(0xaa));

  for (const [v0, v1, v2] of [
    [0x1234_5678, 0x80ab_cdef, 0xdead_beef],
    [0xffff_ffff, 0x0000_8000, 0x0000_0000],
  ]) {
    verifyParity(layout, raw, opt, (views) => {
      const c = layout.cores[0];
      views.u32[c.regByName.get('r0').byteOffset >>> 2] = v0;
      views.u32[c.regByName.get('r1').byteOffset >>> 2] = v1;
      views.u32[c.regByName.get('r2').byteOffset >>> 2] = v2;
    });
  }
});

test('knownBitsPass: CLZ/CTZ/POPCNT/PARITY8/MUL/UDIV/UREM and IF/ELSE dominance barriers', () => {
  const layout = makeLayout();
  const raw = buildSingleInsn(layout, (ir) => {
    const b8 = ir.readReg('b8');
    const r0 = ir.readReg('r0');

    // clz(b8) in [24..32], clz(r0 | 0x100) in [0..23] -> clz(b8) >u clz(r0 | 0x100) -> 1!
    const clzCmp = ir.gtUI32(ir.clzI32(b8), ir.clzI32(ir.orI32(r0, ir.constI32(0x100))));
    // ctz(r0 << 4) >=u 4 -> 1!
    const ctzCmp = ir.geUI32(ir.ctzI32(ir.shlI32(r0, ir.constI32(4))), ir.constI32(4));
    // popcnt(b8) <=u 8 -> 1!
    const popCmp = ir.leUI32(ir.popcntI32(b8), ir.constI32(8));
    // parity8((r0 & 0) | 0x07) -> 1
    const par = ir.parity8(ir.orI32(ir.andI32(r0, ir.constI32(0)), ir.constI32(0x07)));
    // urem(b8, 16) <u 16 -> 1; udiv(b8, 16) <u 16 -> 1
    const remCmp = ir.ltUI32(ir.uremI32(b8, ir.constI32(16)), ir.constI32(16));
    const divCmp = ir.ltUI32(ir.udivI32(b8, ir.constI32(16)), ir.constI32(16));

    // Dominating outer value (x & 0xff) used inside dynamic IF/ELSE without leaking branch-local ops
    const domMasked = ir.andI32(r0, ir.constI32(0xff));
    ir.if(
      ir.andI32(r0, ir.constI32(1)),
      () => {
        // Inside THEN: domMasked is still known u8, so & 0x0f combines cleanly inside THEN,
        // and zext8(domMasked) is eliminated!
        const inner = ir.andI32(ir.zext8I32(domMasked), ir.constI32(0x0f));
        ir.writeReg('r1', inner);
      },
      () => {
        // Static nested IF inside dynamic ELSE: (r0 | 2) != 0 -> always taken!
        ir.if(
          ir.orI32(r0, ir.constI32(2)),
          () => ir.writeReg('r1', ir.constI32(77)),
          () => ir.writeReg('r1', ir.constI32(88)),
        );
      },
    );

    // Static IF folded away completely: (b8 >u 255) is always 0
    ir.if(
      ir.gtUI32(b8, ir.constI32(255)),
      () => ir.writeReg('r2', ir.constI32(999)),
      () =>
        ir.writeReg(
          'r2',
          ir.addI32(
            clzCmp,
            ir.addI32(ctzCmp, ir.addI32(popCmp, ir.addI32(par, ir.addI32(remCmp, divCmp)))),
          ),
        ),
    );
    ir.branch(4);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // Only 1 dynamic IF remains (the outer one); both static IFs are folded away!
  assert.equal(opCountOf(opt, CpuOp.IF), 1);
  assert.equal(opCountOf(opt, CpuOp.ZEXT8_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.CLZ_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.CTZ_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.POPCNT_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.PARITY8), 0);
  assert.equal(opCountOf(opt, CpuOp.UREM_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.UDIV_I32), 0);
  assert.ok(findConstValues(opt).includes(6));

  for (const [b8v, r0v] of [
    [0, 0x1234_5679],
    [0xff, 0x1234_5678],
    [0x80, 0],
  ]) {
    verifyParity(layout, raw, opt, (views) => {
      const c = layout.cores[0];
      views.u8[c.regByName.get('b8').byteOffset] = b8v;
      views.u32[c.regByName.get('r0').byteOffset >>> 2] = r0v;
    });
  }
});

test('knownBitsPass: COND_BRANCH folding, SHRS/ROTL/ROTR chains, variable shifts, SEXT chains & SADD/SSUB overflow', () => {
  const layout = makeLayout();

  // Test 1: COND_BRANCH always false via interval (b8 >u 255)
  const brFalse = buildSingleInsn(layout, (ir) => {
    const b8 = ir.readReg('b8');
    ir.condBranch(ir.gtUI32(b8, ir.constI32(255)), 0x100, 0x200);
  });
  const optFalse = runPassPipeline(layout, brFalse, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(optFalse, CpuOp.COND_BRANCH), 0);
  assert.equal(opCountOf(optFalse, CpuOp.BRANCH), 1);
  assert.deepEqual(optFalse.targets, [0x200]);
  verifyParity(layout, brFalse, optFalse, (views) => {
    views.u8[layout.cores[0].regByName.get('b8').byteOffset] = 0x77;
  });

  // Test 2: COND_BRANCH always true via knownOne (r0 | 4), plus SHRS/ROTL/SEXT/var-shift/OVF
  const raw = buildSingleInsn(layout, (ir) => {
    const r0 = ir.readReg('r0');
    const r1 = ir.readReg('r1');
    const b8 = ir.readReg('b8');
    const w16 = ir.readReg('w16');

    // (x >> 4) >> 4 -> x >> 8; (x >> 20) >> 20 -> x >> 31; (x >> 31) >> 5 -> x >> 31
    const s1 = ir.shrSI32(ir.shrSI32(r0, ir.constI32(4)), ir.constI32(4));
    const s2 = ir.shrSI32(ir.shrSI32(r0, ir.constI32(20)), ir.constI32(20));
    const s3 = ir.shrSI32(ir.shrSI32(r0, ir.constI32(31)), ir.constI32(5));
    // (x >>> 8) << 8 -> x & 0xffffff00; (x >> 8) << 8 -> x & 0xffffff00
    const ls1 = ir.shlI32(ir.shrUI32(r1, ir.constI32(8)), ir.constI32(8));
    const ls2 = ir.shlI32(ir.shrSI32(r1, ir.constI32(8)), ir.constI32(8));
    // (x rotl 5) rotl 7 -> x rotl 12; (x rotl 5) rotr 5 -> x
    const rot1 = ir.rotlI32(ir.rotlI32(r0, ir.constI32(5)), ir.constI32(7));
    const rot2 = ir.rotrI32(ir.rotlI32(r1, ir.constI32(5)), ir.constI32(5));
    // SEXT8(x | 0xffffff80) -> x | 0xffffff80; SEXT16(SEXT8(x)) -> SEXT8(x)
    const sx1 = ir.sext8I32(ir.orI32(r0, ir.constI32(0xffff_ff80 | 0)));
    const sx2 = ir.sext16I32(ir.sext8I32(r1));
    // Variable shift with odd shift count: shl(r0, (r1 & 6) | 1) & 1 -> 0
    const varSh = ir.andI32(
      ir.shlI32(r0, ir.orI32(ir.andI32(r1, ir.constI32(6)), ir.constI32(1))),
      ir.constI32(1),
    );
    // Non-negative SHRS -> SHRU
    const shNonNeg = ir.shrSI32(b8, ir.andI32(r1, ir.constI32(3)));
    // Signed overflow proven 0 and proven 1
    const ovf0 = ir.saddOverflowI32(b8, w16);
    const sovf0 = ir.ssubOverflowI32(b8, w16);
    const ovf1 = ir.saddOverflowI32(
      ir.orI32(b8, ir.constI32(0x7000_0000)),
      ir.orI32(w16, ir.constI32(0x7000_0000)),
    );

    ir.writeReg('r0', ir.addI32(s1, ir.addI32(s2, ir.addI32(s3, varSh))));
    ir.writeReg('r1', ir.xorI32(ls1, ir.xorI32(ls2, ir.xorI32(rot1, rot2))));
    ir.writeReg('r2', ir.addI32(sx1, ir.addI32(sx2, shNonNeg)));
    ir.writeReg('r3', ir.addI32(ovf0, ir.addI32(sovf0, ovf1)));
    ir.condBranch(ir.orI32(r0, ir.constI32(4)), 0x100, 0x200);
  });

  const opt = runPassPipeline(layout, raw, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.COND_BRANCH), 0);
  assert.equal(opCountOf(opt, CpuOp.BRANCH), 1);
  assert.deepEqual(opt.targets, [0x100]);
  assert.equal(opCountOf(opt, CpuOp.SADD_OVF_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SSUB_OVF_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.SEXT16_I32), 0);
  assert.equal(opCountOf(opt, CpuOp.ROTR_I32), 0);
  assert.ok(opCountOf(opt, CpuOp.SHRU_I32) >= 1); // shNonNeg became SHRU_I32

  for (const [r0v, r1v, b8v, w16v] of [
    [0x8000_1234, 0x1234_5678, 0xa5, 0x1234],
    [0x7fff_ffff, 0xffff_ffff, 0x00, 0xffff],
  ]) {
    verifyParity(layout, raw, opt, (views) => {
      const c = layout.cores[0];
      views.u32[c.regByName.get('r0').byteOffset >>> 2] = r0v;
      views.u32[c.regByName.get('r1').byteOffset >>> 2] = r1v;
      views.u8[c.regByName.get('b8').byteOffset] = b8v;
      views.dv.setUint16(c.regByName.get('w16').byteOffset, w16v, true);
    });
  }
});

test('knownBitsPass: rebuilds ctx.targets accurately for COND_BRANCH inside IF and static IF dead-arm branches', () => {
  const layout = makeLayout();

  // Case 1: COND_BRANCH inside kept IF preserves sibling/post-IF branch targets in ctx.targets
  const nestedBr = buildSingleInsn(layout, (ir) => {
    const r0 = ir.readReg('r0');
    const b8 = ir.readReg('b8');
    ir.if(ir.andI32(r0, ir.constI32(1)), () =>
      ir.condBranch(ir.gtUI32(b8, ir.constI32(255)), 0x100, 0x200),
    );
    ir.branch(0x300);
  });
  const optNested = runPassPipeline(layout, nestedBr, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(optNested, CpuOp.COND_BRANCH), 0);
  assert.deepEqual(optNested.targets, [0x200, 0x300]);
  for (const r0v of [0, 1]) {
    verifyParity(layout, nestedBr, optNested, (views) => {
      views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = r0v;
      views.u8[layout.cores[0].regByName.get('b8').byteOffset] = 0x55;
    });
  }

  // Case 2: Static IF drops dead-arm branch target from ctx.targets
  const staticIfBr = buildSingleInsn(layout, (ir) => {
    const r0 = ir.readReg('r0');
    ir.if(
      ir.orI32(r0, ir.constI32(1)),
      () => ir.writeReg('r1', ir.constI32(7)),
      () => ir.branch(0x990),
    );
    ir.branch(0x220);
  });
  const optStatic = runPassPipeline(layout, staticIfBr, [knownBitsPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(optStatic, CpuOp.IF), 0);
  assert.deepEqual(optStatic.targets, [0x220]);
  verifyParity(layout, staticIfBr, optStatic, (views) => {
    views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x42;
  });
});

test('knownBitsPass: 200-case randomized differential fuzzer (standalone & composed with DEFAULT_CPU_PASSES)', () => {
  const layout = makeLayout();
  const code = new Uint8Array(1024);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const wasmCache = new CpuWasmArtifactCache();
  const core = layout.cores[0];
  const memLayout = layout.memories[0];

  const composedPasses = DEFAULT_CPU_PASSES;

  const gprs = ['r0', 'r1', 'r2', 'r3', 'w16', 'b8'];
  const ops = [
    'add',
    'sub',
    'mul',
    'udiv',
    'sdiv',
    'urem',
    'srem',
    'and',
    'or',
    'xor',
    'shl',
    'shru',
    'shrs',
    'rotl',
    'rotr',
    'clz',
    'ctz',
    'popcnt',
    'zext8',
    'zext16',
    'sext8',
    'sext16',
    'eqz',
    'parity8',
    'eq',
    'ne',
    'lts',
    'ltu',
    'gts',
    'gtu',
    'les',
    'leu',
    'ges',
    'geu',
    'uadd_carry',
    'sadd_ovf',
    'usub_borrow',
    'ssub_ovf',
  ];

  for (let caseIdx = 0; caseIdx < 200; caseIdx++) {
    let rng = (0x9e37_79b9 * (caseIdx + 1) + 0x517c_c1b7) >>> 0;
    const rnd = () => {
      rng = (Math.imul(rng ^ (rng >>> 13), 0x45d9_f3b) + 1) >>> 0;
      return rng;
    };

    const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 16,
      maxInstructions: 2,
      decodeInstruction: (pc, _b, _base, ir) => {
        const emitVal = (depth) => {
          if (depth >= 2 || (rnd() & 3) === 0) {
            const pick = rnd() % 10;
            if (pick === 0) return ir.readReg('zr');
            if (pick === 1) return ir.readFlag(rnd() & 1 ? 'C' : 'Z');
            if (pick === 2) return ir.constI32(rnd() | 0);
            if (pick === 3) return ir.constI32(rnd() & 0x1f);
            if (pick === 4)
              return ir.load('main', rnd() & 1 ? 1 : 2, ir.constI32(rnd() & 0x1c), false);
            return ir.readReg(gprs[rnd() % gprs.length]);
          }
          const a = emitVal(depth + 1);
          const b =
            (rnd() & 1) === 0
              ? emitVal(depth + 1)
              : ir.constI32((rnd() & 1) === 0 ? rnd() & 31 : (rnd() & 0xffff) - 0x4000);
          const kind = ops[rnd() % ops.length];
          switch (kind) {
            case 'add':
              return ir.addI32(a, b);
            case 'sub':
              return ir.subI32(a, b);
            case 'mul':
              return ir.mulI32(a, b);
            case 'udiv':
              return ir.udivI32(a, b);
            case 'sdiv':
              return ir.sdivI32(a, b);
            case 'urem':
              return ir.uremI32(a, b);
            case 'srem':
              return ir.sremI32(a, b);
            case 'and':
              return ir.andI32(a, b);
            case 'or':
              return ir.orI32(a, b);
            case 'xor':
              return ir.xorI32(a, b);
            case 'shl':
              return ir.shlI32(a, b);
            case 'shru':
              return ir.shrUI32(a, b);
            case 'shrs':
              return ir.shrSI32(a, b);
            case 'rotl':
              return ir.rotlI32(a, b);
            case 'rotr':
              return ir.rotrI32(a, b);
            case 'clz':
              return ir.clzI32(a);
            case 'ctz':
              return ir.ctzI32(a);
            case 'popcnt':
              return ir.popcntI32(a);
            case 'zext8':
              return ir.zext8I32(a);
            case 'zext16':
              return ir.zext16I32(a);
            case 'sext8':
              return ir.sext8I32(a);
            case 'sext16':
              return ir.sext16I32(a);
            case 'eqz':
              return ir.eqzI32(a);
            case 'parity8':
              return ir.parity8(a);
            case 'eq':
              return ir.eqI32(a, b);
            case 'ne':
              return ir.neI32(a, b);
            case 'lts':
              return ir.ltSI32(a, b);
            case 'ltu':
              return ir.ltUI32(a, b);
            case 'gts':
              return ir.gtSI32(a, b);
            case 'gtu':
              return ir.gtUI32(a, b);
            case 'les':
              return ir.leSI32(a, b);
            case 'leu':
              return ir.leUI32(a, b);
            case 'ges':
              return ir.geSI32(a, b);
            case 'geu':
              return ir.geUI32(a, b);
            case 'uadd_carry':
              return ir.uaddCarryI32(a, b, rnd() & 1 ? ir.readFlag('C') : undefined);
            case 'sadd_ovf':
              return ir.saddOverflowI32(a, b, rnd() & 1 ? ir.readFlag('C') : undefined);
            case 'usub_borrow':
              return ir.usubBorrowI32(a, b, rnd() & 1 ? ir.readFlag('C') : undefined);
            default:
              return ir.ssubOverflowI32(a, b, rnd() & 1 ? ir.readFlag('C') : undefined);
          }
        };

        const v1 = emitVal(0);
        const v2 = emitVal(0);
        // Also exercise explicit RMW / shift-chain patterns randomly
        const sh1 = (rnd() & 15) + 1;
        const sh2 = (rnd() & 15) + 1;
        const chained = ir.shrUI32(ir.shrUI32(v1, ir.constI32(sh1)), ir.constI32(sh2));
        const rmwMask = (rnd() & 0xffff) | 1;
        const rmw = ir.andI32(
          ir.orI32(ir.andI32(v1, ir.constI32(~rmwMask)), ir.andI32(v2, ir.constI32(rmwMask))),
          ir.constI32(rmwMask),
        );

        ir.writeReg(gprs[rnd() % gprs.length], chained);
        ir.writeReg(gprs[rnd() % gprs.length], rmw);
        ir.if(
          ir.andI32(v1, ir.constI32(3)),
          () => ir.writeReg('r0', ir.select(v2, chained, rmw)),
          () => ir.writeFlag('Z', v2),
        );

        if (pc === 0) ir.fallthrough(4);
        else ir.condBranch(ir.andI32(v1, ir.constI32(1)), 0x100, 0x200);
        return { size: 4, cycles: 2 };
      },
    });

    verifyCpuBlock(layout, raw);
    const optStandalone = runPassPipeline(layout, raw, [knownBitsPass], {
      verify: true,
      verifyBlock: verifyCpuBlock,
    });
    const optComposed = runPassPipeline(layout, raw, composedPasses, {
      verify: true,
      verifyBlock: verifyCpuBlock,
    });

    const setup = (views) => {
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = (caseIdx * 0x1122_3344) >>> 0;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = (caseIdx ^ 0x8000_0001) >>> 0;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0xdead_beef;
      views.u32[core.regByName.get('r3').byteOffset >>> 2] = 0x00ff_00aa;
      views.dv.setUint16(core.regByName.get('w16').byteOffset, (caseIdx * 317) & 0xffff, true);
      views.u8[core.regByName.get('b8').byteOffset] = (caseIdx * 37) & 0xff;
      views.u8[core.flagByName.get('C').byteOffset] = caseIdx & 1;
      views.u8[core.flagByName.get('Z').byteOffset] = (caseIdx >> 1) & 1;
      for (let m = 0; m < 64; m++) views.u8[memLayout.arenaOffset + m] = (m * 13 + caseIdx) & 0xff;
    };

    const aRaw = initArena(layout, 200);
    setup(aRaw.views);
    t0.runBlock(layout, aRaw.views, raw, cb, false, false);

    const aStandalone = initArena(layout, 200);
    setup(aStandalone.views);
    t0.runBlock(layout, aStandalone.views, optStandalone, cb, false, false);

    const aComposed = initArena(layout, 200);
    setup(aComposed.views);
    t0.runBlock(layout, aComposed.views, optComposed, cb, true, false);

    const aWasm = initArena(layout, 200);
    setup(aWasm.views);
    const art = compileCpuBlocksToWasm(layout, 0, [optComposed], 1, wasmCache);
    assert.ok(art !== undefined, `Wasm compile failed at case ${caseIdx}`);
    instantiateCpuArtifact(art, aWasm.memory, cb).run();

    const snapRaw = snapshotArena(layout, aRaw.views);
    assert.deepEqual(
      snapshotArena(layout, aStandalone.views),
      snapRaw,
      `Standalone knownBits mismatch at case ${caseIdx}`,
    );
    assert.deepEqual(
      snapshotArena(layout, aComposed.views),
      snapRaw,
      `Composed knownBits mismatch at case ${caseIdx}`,
    );
    assert.deepEqual(
      snapshotArena(layout, aWasm.views),
      snapRaw,
      `Wasm Tier-1 mismatch at case ${caseIdx}`,
    );
  }
});
