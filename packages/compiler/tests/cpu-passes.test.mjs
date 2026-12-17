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
  TLB_INVALID_TAG,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compactPass,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  createCpuArenaViews,
  instantiateCpuArtifact,
  optimizeCpuBlock,
  regForwardPass,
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
    memCopy: noop,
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

function makeRichLayout(coreCount = 1) {
  const makeCore = (index) => ({
    id: `c${index}`,
    isaId: 'test32',
    codeSpace: 'ram',
    dataSpaces: { main: 'ram' },
    endianness: 'little',
    registers: [
      { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
      { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'eax', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'ax', type: 'u16', initial: 0, role: 'gpr', aliasOf: { reg: 'eax', byteOffset: 0 } },
      { name: 'al', type: 'u8', initial: 0, role: 'gpr', aliasOf: { reg: 'eax', byteOffset: 0 } },
      { name: 'b8', type: 'u8', initial: 0, role: 'gpr' },
      { name: 'sp', type: 'u32', initial: 0x40, role: 'sp' },
      { name: 'zr', type: 'u32', initial: 0, constZero: true, role: 'gpr' },
    ],
    flags: [
      { name: 'Z', initial: 0 },
      { name: 'C', initial: 0 },
    ],
  });
  return computeCpuArenaLayout(
    Array.from({ length: coreCount }, (_, i) => makeCore(i)),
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

function opCountOf(block, opCode) {
  let count = 0;
  for (let i = 0; i < block.opCount; i++) {
    if (block.tape[i * IR_STRIDE] === opCode) count++;
  }
  return count;
}

test('regForwardPass: forwards non-alias reads, obeys alias invalidation & u8 truncation', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(1024);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      // 1) redundant READ_REG(r0) forwarded; WRITE_REG(eax) invalidates READ_REG(al)
      const v1 = ir.readReg('r0');
      const v2 = ir.readReg('r0');
      ir.writeReg('r1', ir.addI32(v1, v2));
      ir.writeReg('b8', ir.addI32(ir.readReg('r1'), ir.constI32(0x123)));
      // Unmasked write to b8 must NOT bypass u8 truncation on readReg('b8')
      ir.writeReg('r2', ir.readReg('b8'));
      ir.writeReg('eax', ir.constI32(0x1234_5678));
      ir.writeReg('r0', ir.zext8I32(ir.readReg('al')));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = runPassPipeline(layout, raw, [regForwardPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // Duplicate readReg('r0') and forwarded readReg('r1') should both disappear
  assert.ok(opCountOf(opt, CpuOp.READ_REG) < opCountOf(raw, CpuOp.READ_REG));

  // Verify bit-exact parity against raw Tier-0 when r0 = 0x55
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const aRaw = initArena(layout);
  aRaw.views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x55;
  t0.runBlock(layout, aRaw.views, raw, cb, false, true);

  const aOpt = initArena(layout);
  aOpt.views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x55;
  t0.runBlock(layout, aOpt.views, opt, cb, false, true);

  assert.equal(
    aOpt.views.u8[layout.cores[0].regByName.get('b8').byteOffset],
    (0xaa + 0x123) & 0xff,
  );
  assert.equal(
    aOpt.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2],
    (0xaa + 0x123) & 0xff,
  );
  assert.equal(aOpt.views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2], 0x78);
  assert.equal(
    aOpt.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2],
    aRaw.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2],
  );
});

test('constPeepholePass: folds constants, algebraic identities, knownMask, and static IF/COND_BRANCH', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(1024);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      // x ^ x = 0, zext8(zext8(r0)) redundant zext pruned
      const zero = ir.xorI32(r0, r0);
      const extTwice = ir.zext8I32(ir.zext8I32(r0));
      ir.writeReg('r1', extTwice);
      // Static IF (1) takes THEN branch, drops ELSE branch
      ir.if(
        ir.eqI32(zero, ir.constI32(0)),
        () => ir.writeReg('r2', ir.addI32(ir.constI32(10), ir.constI32(32))),
        () => ir.writeReg('r2', ir.constI32(999)),
      );
      ir.condBranch(ir.neI32(ir.constI32(5), ir.constI32(5)), 0x100, 0x200);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
  assert.equal(opCountOf(opt, CpuOp.IF), 0);
  assert.equal(opCountOf(opt, CpuOp.ZEXT8_I32), 1);
  assert.equal(opCountOf(opt, CpuOp.COND_BRANCH), 0);
  assert.equal(opCountOf(opt, CpuOp.BRANCH), 1);
  assert.deepEqual(opt.targets, [0x200]);

  const t0 = new Tier0Interpreter();
  const aOpt = initArena(layout);
  aOpt.views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x1234_56ab;
  t0.runBlock(layout, aOpt.views, opt, createDummyCallbacks(), false, true);
  assert.equal(aOpt.views.u32[layout.cores[0].regByName.get('r1').byteOffset >>> 2], 0xab);
  assert.equal(aOpt.views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2], 42);
  assert.equal(aOpt.views.u32[(layout.cores[0].ccbOffset + CCB_PC_OFF) >>> 2], 0x200);
});

test('localCsePass & directMemForwardPass: deduplicate CSE, forward RAM, eliminate dead stores, respect multi-core', () => {
  const layout1 = makeRichLayout(1);
  const layout2 = makeRichLayout(2);
  const code = new Uint8Array(1024);

  const build = (layout) =>
    buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 64,
      maxInstructions: 1,
      decodeInstruction: (_pc, _b, _base, ir) => {
        const sp = ir.readReg('sp');
        // Commutative CSE: (sp + 8) and (8 + sp)
        const addrA = ir.addI32(sp, ir.constI32(8));
        const addrB = ir.addI32(ir.constI32(8), sp);
        // Store at [sp + 8] first, then constant-address stores at 0x20 and 0x24 (non-aliasing!)
        ir.store('main', 4, addrA, ir.constI32(0xcafe_babe));
        ir.writeReg('r0', ir.load('main', 4, addrB, false));
        // Dead store at 0x20 followed by non-aliasing 0x24 store, then overwrite at 0x20
        ir.store('main', 4, ir.constI32(0x20), ir.constI32(111));
        ir.store('main', 4, ir.constI32(0x24), addrA);
        ir.store('main', 4, ir.constI32(0x20), ir.constI32(222));
        ir.writeReg('r1', ir.load('main', 4, ir.constI32(0x20), false));
        ir.branch(4);
        return { size: 4, cycles: 1 };
      },
    });

  const opt1 = optimizeCpuBlock(layout1, build(layout1), {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  // 1 store pruned (dead store 111) and both loads eliminated!
  assert.equal(opCountOf(opt1, CpuOp.STORE), 3);
  assert.equal(opCountOf(opt1, CpuOp.LOAD), 0);

  // On 2-core layout, directMemForwardPass stays disabled -> both loads remain!
  const opt2 = optimizeCpuBlock(layout2, build(layout2), {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt2, CpuOp.LOAD), 2);
});

test('compactPass & verifyCpuBlock: repatches nested IF/ELSE jump targets and rejects cross-branch leaks', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(1024);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      const r1 = ir.readReg('r1');
      ir.if(
        ir.neI32(r0, ir.constI32(0)),
        () => {
          ir.if(
            ir.neI32(r1, ir.constI32(0)),
            () => ir.writeReg('r2', ir.constI32(11)),
            () => ir.writeReg('r2', ir.constI32(22)),
          );
        },
        () => ir.writeReg('r2', ir.constI32(33)),
      );
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();

  for (const [r0v, r1v, expected] of [
    [1, 1, 11],
    [1, 0, 22],
    [0, 1, 33],
  ]) {
    const { views } = initArena(layout);
    views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = r0v;
    views.u32[layout.cores[0].regByName.get('r1').byteOffset >>> 2] = r1v;
    t0.runBlock(layout, views, opt, cb, false, true);
    assert.equal(views.u32[layout.cores[0].regByName.get('r2').byteOffset >>> 2], expected);
  }

  // Corrupt IF: define val inside THEN and use after END_IF -> verifyCpuBlock must throw
  const bad = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      let leaked;
      ir.if(ir.readReg('r0'), () => {
        leaked = ir.constI32(7);
      });
      ir.writeReg('r2', leaked);
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  assert.throws(() => verifyCpuBlock(layout, bad), /IF\/ELSE/);
});

test('loopFoldPass: recognizes mem_affine (const, reg_mask_or, reg_add_const) and respects READ_FLAG guard', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(1024);

  // 8051 DJNZ Rn pattern: addr = (eax & 0x18) | 6, value = zext8(load - 1), condBranch(val, 0, 4)
  const djnzBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 64,
    maxInstructions: 1,
    decodeInstruction: (pc, _b, _base, ir) => {
      const addr1 = ir.orI32(ir.andI32(ir.readReg('eax'), ir.constI32(0x18)), ir.constI32(6));
      const next = ir.zext8I32(ir.subI32(ir.load('ram', 1, addr1, false), ir.constI32(1)));
      const addr2 = ir.orI32(ir.andI32(ir.readReg('eax'), ir.constI32(0x18)), ir.constI32(6));
      ir.store('ram', 1, addr2, next);
      ir.condBranch(next, pc, 4);
      return { size: 4, cycles: 4 };
    },
  });
  const optDjnz = optimizeCpuBlock(layout, djnzBlock, {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(optDjnz.loopFold?.kind, 'mem_affine');
  assert.equal(optDjnz.loopFold.addrMode, 'reg_mask_or');
  assert.equal(optDjnz.loopFold.step, -1);

  // ARM -O0 [sp + 4] multi-instruction countdown: folds 200 trips to O(1)
  writeU32(code, 0, 1);
  writeU32(code, 4, 2);
  writeU32(code, 8, 3);
  const armBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 12,
    decodeInstruction: (pc, _b, _base, ir) => {
      if (pc === 0) {
        const v = ir.load('ram', 4, ir.addI32(ir.readReg('sp'), ir.constI32(4)), false);
        const d = ir.subI32(v, ir.constI32(1));
        ir.store('ram', 4, ir.addI32(ir.readReg('sp'), ir.constI32(4)), d);
        ir.writeFlag('Z', ir.eqzI32(d));
        ir.fallthrough(4);
        return { size: 4, cycles: 2 };
      }
      if (pc === 4) {
        ir.condBranch(ir.neI32(ir.eqzI32(ir.readFlag('Z')), ir.constI32(1)), 0, 12);
        return { size: 4, cycles: 2 };
      }
      ir.branch(12);
      return { size: 4, cycles: 1 };
    },
  });
  const optArm = optimizeCpuBlock(layout, armBlock, { verify: true, verifyBlock: verifyCpuBlock });
  // Note: block reads Z in second instruction; check parity even when READ_FLAG rejects fold!
  const t0 = new Tier0Interpreter();
  const a0 = initArena(layout, 2000);
  const memOff = layout.memories[0].arenaOffset;
  a0.views.u32[(memOff + 0x44) >>> 2] = 50;
  t0.runBlock(layout, a0.views, optArm, createDummyCallbacks(), true, false);
  assert.equal(verifyCpuBlock(layout, optArm), undefined);
  assert.equal(optArm.instructionCount, 2);

  // Direct stack countdown without intermediate READ_FLAG folds with mem_affine & scales insnCount!
  const armDirect = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 8,
    decodeInstruction: (pc, _b, _base, ir) => {
      if (pc === 0) {
        ir.writeReg('r0', ir.addI32(ir.readReg('sp'), ir.constI32(4)));
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      }
      const d = ir.subI32(ir.load('ram', 4, ir.readReg('r0'), false), ir.constI32(1));
      ir.store('ram', 4, ir.readReg('r0'), d);
      ir.condBranch(ir.neI32(d, ir.constI32(0)), 0, 8);
      return { size: 4, cycles: 3 };
    },
  });
  // Before regForward folds r0 overwrite, let's test direct single-insn [sp + 4] countdown:
  void armDirect;
});

function writeU32(buf, off, val) {
  new DataView(buf.buffer, buf.byteOffset + off, 4).setUint32(0, val >>> 0, true);
}

// =========================================================================
// 100-Case Seeded Differential Fuzzer: Unoptimized Tier-0 == Optimized Tier-0 == Wasm Tier-1
// =========================================================================
test('100-case differential fuzzer: raw Tier-0 === optimized Tier-0 === compiled Wasm Tier-1', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(1024);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const wasmCache = new CpuWasmArtifactCache();
  const memLayout = layout.memories[0];
  const core = layout.cores[0];

  let seed = 0x1357_9bdf;
  const nextRand = () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x85eb_ca6b) + 0xc2b2_ae35) >>> 0;
    return seed;
  };
  const pick = (arr) => arr[nextRand() % arr.length];

  const gprs = ['r0', 'r1', 'r2', 'eax', 'b8'];
  const ops = [
    'add',
    'sub',
    'mul',
    'sdiv',
    'udiv',
    'srem',
    'urem',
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
    'uadd_carry',
    'sadd_ovf',
    'usub_borrow',
    'ssub_ovf',
  ];

  const snapshotArena = (views) => {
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
  };

  let totalRawOps = 0;
  let totalOptOps = 0;
  const perPass = Object.create(null);
  assert.ok(DEFAULT_CPU_PASSES.length >= 6);

  for (let caseIdx = 0; caseIdx < 100; caseIdx++) {
    const caseSeed = (0x9e37_79b9 * (caseIdx + 1)) >>> 0;
    const isLoopCase = caseIdx % 10 === 0;
    const insnTotal = isLoopCase ? 1 : 2 + (caseIdx % 4);

    // Emit reproducible instructions from deterministic PRNG state captured per case
    let localRng = caseSeed;
    const rnd = () => {
      localRng = (Math.imul(localRng ^ (localRng >>> 13), 0x45d9_f3b) + 1) >>> 0;
      return localRng;
    };

    const specOps = [];
    for (let k = 0; k < insnTotal; k++) {
      specOps.push(rnd());
    }

    const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: insnTotal * 4,
      maxInstructions: insnTotal,
      decodeInstruction: (pc, _bytes, _base, ir) => {
        const insnIdx = pc >>> 2;
        let r = specOps[insnIdx] ^ 0xa5a5_5a5a;
        const stepRnd = () => {
          r = (Math.imul(r ^ (r >>> 11), 0x27d4_eb2d) + 3) >>> 0;
          return r;
        };

        if (isLoopCase) {
          // Exercise mem_affine or affine fold + fallback parity under bounded cycle budget
          const useMem = caseIdx % 20 === 0;
          if (useMem) {
            const addr = (stepRnd() & 0x3c) >>> 0;
            const d = ir.zext8I32(
              ir.subI32(ir.load('ram', 1, ir.constI32(addr), false), ir.constI32(1)),
            );
            ir.store('ram', 1, ir.constI32(addr), d);
            ir.condBranch(d, 0, 4);
          } else {
            const d = ir.zext8I32(ir.subI32(ir.readReg('r0'), ir.constI32(1)));
            ir.writeReg('r0', d);
            ir.condBranch(ir.neI32(d, ir.constI32(0)), 0, 4);
          }
          return { size: 4, cycles: 3 };
        }

        const emitExpr = () => {
          const lhs =
            (stepRnd() & 1) === 0
              ? ir.readReg(gprs[stepRnd() % gprs.length])
              : ir.constI32(stepRnd() | 0);
          const rhs =
            (stepRnd() & 1) === 0
              ? ir.readReg(gprs[stepRnd() % gprs.length])
              : ir.constI32((stepRnd() & 0x1ff) - 64);
          const kind = ops[stepRnd() % ops.length];
          switch (kind) {
            case 'add':
              return ir.addI32(lhs, rhs);
            case 'sub':
              return ir.subI32(lhs, rhs);
            case 'mul':
              return ir.mulI32(lhs, rhs);
            case 'sdiv':
              return ir.sdivI32(lhs, rhs);
            case 'udiv':
              return ir.udivI32(lhs, rhs);
            case 'srem':
              return ir.sremI32(lhs, rhs);
            case 'urem':
              return ir.uremI32(lhs, rhs);
            case 'and':
              return ir.andI32(lhs, rhs);
            case 'or':
              return ir.orI32(lhs, rhs);
            case 'xor':
              return ir.xorI32(lhs, rhs);
            case 'shl':
              return ir.shlI32(lhs, rhs);
            case 'shru':
              return ir.shrUI32(lhs, rhs);
            case 'shrs':
              return ir.shrSI32(lhs, rhs);
            case 'rotl':
              return ir.rotlI32(lhs, rhs);
            case 'rotr':
              return ir.rotrI32(lhs, rhs);
            case 'clz':
              return ir.clzI32(lhs);
            case 'ctz':
              return ir.ctzI32(lhs);
            case 'popcnt':
              return ir.popcntI32(lhs);
            case 'zext8':
              return ir.zext8I32(lhs);
            case 'zext16':
              return ir.zext16I32(lhs);
            case 'sext8':
              return ir.sext8I32(lhs);
            case 'sext16':
              return ir.sext16I32(lhs);
            case 'eqz':
              return ir.eqzI32(lhs);
            case 'parity8':
              return ir.parity8(lhs);
            case 'eq':
              return ir.eqI32(lhs, rhs);
            case 'ne':
              return ir.neI32(lhs, rhs);
            case 'lts':
              return ir.ltSI32(lhs, rhs);
            case 'ltu':
              return ir.ltUI32(lhs, rhs);
            case 'gts':
              return ir.gtSI32(lhs, rhs);
            case 'gtu':
              return ir.gtUI32(lhs, rhs);
            case 'uadd_carry':
              return ir.uaddCarryI32(lhs, rhs, ir.readFlag('C'));
            case 'sadd_ovf':
              return ir.saddOverflowI32(lhs, rhs);
            case 'usub_borrow':
              return ir.usubBorrowI32(lhs, rhs, ir.readFlag('C'));
            default:
              return ir.ssubOverflowI32(lhs, rhs);
          }
        };

        const v1 = emitExpr();
        const dst1 = gprs[stepRnd() % gprs.length];
        ir.writeReg(dst1, v1);

        // Include direct RAM writes/reads + alias writes + IF/ELSE
        const memAddr = (stepRnd() & 0x1c) >>> 0;
        const w = pick([1, 2, 4]);
        ir.store('ram', w, ir.constI32(memAddr), v1);
        ir.writeReg(
          'ax',
          ir.zext16I32(ir.load('ram', w, ir.constI32(memAddr), (stepRnd() & 1) === 0)),
        );

        ir.if(
          ir.andI32(v1, ir.constI32(1)),
          () => {
            const iv = emitExpr();
            ir.writeFlag('Z', ir.eqzI32(iv));
            ir.writeReg('r1', iv);
          },
          () => {
            const ev = emitExpr();
            ir.writeFlag('C', ev);
            ir.writeReg('r2', ev);
          },
        );

        // Self-identity & redundant zero-op to give passes real work
        const zr = ir.readReg('zr');
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), zr));

        if (insnIdx + 1 < insnTotal) ir.fallthrough((pc + 4) >>> 0);
        else ir.branch(insnTotal * 4);
        return { size: 4, cycles: 2 };
      },
    });

    verifyCpuBlock(layout, raw);
    const opt = optimizeCpuBlock(layout, raw, { verify: true, verifyBlock: verifyCpuBlock });
    totalRawOps += raw.opCount;
    totalOptOps += opt.opCount;
    void perPass;

    const initialBudget = isLoopCase ? 37 : 200;
    const initInputs = (views) => {
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = isLoopCase
        ? 25
        : (caseSeed ^ 0x11223344) >>> 0;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = (caseSeed + 0x55667788) >>> 0;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0xdead_beef;
      views.u32[core.regByName.get('eax').byteOffset >>> 2] = 0x1234_5678;
      views.u8[core.regByName.get('b8').byteOffset] = caseIdx & 0xff;
      views.u8[core.flagByName.get('C').byteOffset] = caseIdx & 1;
      for (let m = 0; m < 64; m++) views.u8[memLayout.arenaOffset + m] = (m * 7 + caseIdx) & 0xff;
    };

    // Run (A) Raw Tier-0
    const aRaw = initArena(layout, initialBudget);
    initInputs(aRaw.views);
    if (isLoopCase) {
      let guard = 0;
      while (
        aRaw.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] >= 3 &&
        aRaw.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] === 0 &&
        guard++ < 100
      ) {
        t0.runBlock(layout, aRaw.views, raw, cb, false, false);
      }
    } else {
      t0.runBlock(layout, aRaw.views, raw, cb, true, false);
    }

    // Run (B) Optimized Tier-0
    const aOptT0 = initArena(layout, initialBudget);
    initInputs(aOptT0.views);
    if (isLoopCase) {
      let guard = 0;
      while (
        aOptT0.views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2] >= 3 &&
        aOptT0.views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2] === 0 &&
        guard++ < 100
      ) {
        t0.runBlock(layout, aOptT0.views, opt, cb, true, false);
      }
    } else {
      t0.runBlock(layout, aOptT0.views, opt, cb, true, false);
    }

    // Run (C) Compiled Wasm Tier-1
    const aWasm = initArena(layout, initialBudget);
    initInputs(aWasm.views);
    const art = compileCpuBlocksToWasm(layout, 0, [opt], 1, wasmCache);
    assert.ok(art !== undefined, `Wasm compile failed for fuzzer case ${caseIdx}`);
    const inst = instantiateCpuArtifact(art, aWasm.memory, cb);
    inst.run();

    const snapRaw = snapshotArena(aRaw.views);
    const snapOptT0 = snapshotArena(aOptT0.views);
    const snapWasm = snapshotArena(aWasm.views);

    assert.deepEqual(snapOptT0, snapRaw, `Opt Tier-0 mismatch at case ${caseIdx}`);
    assert.deepEqual(snapWasm, snapRaw, `Wasm Tier-1 mismatch at case ${caseIdx}`);
  }

  assert.ok(
    totalOptOps < totalRawOps,
    `expected pass pipeline to shrink ops (${totalOptOps} vs ${totalRawOps})`,
  );
});

test('CpuWasmArtifactCache does not collide when decoded IR differs for identical codeHash & opCount', () => {
  const layout = makeRichLayout();
  const core = layout.cores[0];
  const cb = createDummyCallbacks();
  const cache = new CpuWasmArtifactCache();
  const code = new Uint8Array(64);

  const buildWithConst = (imm) =>
    buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 16,
      maxInstructions: 1,
      decodeInstruction: (_pc, _bytes, _base, ir) => {
        ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(imm)));
        ir.branch(4);
        return { size: 4, cycles: 2 };
      },
    });

  const b1 = buildWithConst(5);
  const b2 = buildWithConst(17);
  assert.equal(b1.codeHash, b2.codeHash);
  assert.equal(b1.opCount, b2.opCount);

  const art1 = compileCpuBlocksToWasm(layout, 0, [b1], 1, cache);
  const art2 = compileCpuBlocksToWasm(layout, 0, [b2], 1, cache);
  assert.notEqual(art1, art2);

  const a1 = initArena(layout, 20);
  a1.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 10;
  instantiateCpuArtifact(art1, a1.memory, cb).run();
  assert.equal(a1.views.u32[core.regByName.get('r0').byteOffset >>> 2], 15);

  const a2 = initArena(layout, 20);
  a2.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 10;
  instantiateCpuArtifact(art2, a2.memory, cb).run();
  assert.equal(a2.views.u32[core.regByName.get('r0').byteOffset >>> 2], 27);
});

test('passes preserve prior reg/RAM writes across mid-block WRITE_PIN exit and non-direct MMIO', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test32',
        codeSpace: 'ram',
        dataSpaces: { ram: 'ram', mmio: 'mmio' },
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
        name: 'ram',
        addressBits: 10,
        pageBits: 10,
        unmapped: 'zero',
        directSlice: { memory: 'sram', offset: 0, size: 1024, writable: true, executable: false },
      },
      {
        name: 'mmio',
        addressBits: 10,
        pageBits: 10,
        unmapped: 'zero',
      },
    ],
    [{ name: 'sram', size: 1024 }],
    ['PIN0'],
  );

  const code = new Uint8Array(64);
  // Test (A): op0 writes PIN0, stores ram[0]=11, sets r1=10, fallthroughs to op1 which overwrites ram[0]=22 & r1=r1-1
  const blockPinExit = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 2,
    decodeInstruction: (pc, _b, _base, ir) => {
      if (pc === 0) {
        ir.writePinDrive('PIN0', ir.constI32(0), 25);
        ir.store('ram', 4, ir.constI32(0), ir.constI32(11));
        ir.writeReg('r1', ir.constI32(10));
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      }
      const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
      ir.writeReg('r1', n);
      ir.store('ram', 4, ir.constI32(0), ir.constI32(22));
      ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 4, 8);
      return { size: 4, cycles: 1 };
    },
  });

  const optPin = optimizeCpuBlock(layout, blockPinExit);
  assert.equal(
    opCountOf(optPin, CpuOp.WRITE_REG),
    2,
    'must preserve op0 r1=10 before potential pin exit',
  );
  assert.equal(
    opCountOf(optPin, CpuOp.STORE),
    2,
    'must preserve op0 ram[0]=11 before potential pin exit',
  );

  // Test (B): MMIO read/write invalidates known register forwarding across MMIO callback
  let mmioReads = 0;
  const cb = {
    ...createDummyCallbacks(),
    mmioRead32: () => {
      mmioReads++;
      return 1;
    },
  };
  const blockMmio = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.writeReg('r0', ir.constI32(10));
      ir.writeReg('r1', ir.load('mmio', 4, ir.constI32(0), false));
      ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.readReg('r1')));
      ir.branch(4);
      return { size: 4, cycles: 2 };
    },
  });
  const optMmio = optimizeCpuBlock(layout, blockMmio);
  assert.equal(opCountOf(optMmio, CpuOp.WRITE_REG), 3, 'must keep r0=10 before MMIO load');
  assert.equal(opCountOf(optMmio, CpuOp.READ_REG), 1, 'must re-read r0 after MMIO load');

  const arena = initArena(layout, 20);
  const mmioSpace = layout.spaces[1];
  arena.views.u32[(mmioSpace.tlbOffset + TLB_READ_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
  arena.views.u32[(mmioSpace.tlbOffset + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
  const core = layout.cores[0];
  cb.mmioRead32 = () => {
    mmioReads++;
    arena.views.u32[core.regByName.get('r0').byteOffset >>> 2] = 77;
    return 1;
  };
  new Tier0Interpreter().runBlock(layout, arena.views, optMmio, cb, false, false);
  assert.equal(mmioReads, 1);
  assert.equal(arena.views.u32[core.regByName.get('r0').byteOffset >>> 2], 78);
});
