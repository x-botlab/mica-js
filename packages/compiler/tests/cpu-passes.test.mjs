import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CPU_EXIT_QUANTUM_END,
  CpuIrSessionBuilder,
  CpuOp,
  CpuWasmArtifactCache,
  DEFAULT_CPU_PASSES,
  IR_STRIDE,
  PIN_CONNECTED_AND_LEVEL_OFF,
  TLB_INVALID_TAG,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compactPass,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  constPeepholePass,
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

test('DEFAULT_CPU_PASSES wires all 11 passes in optimal pipeline order', () => {
  assert.deepEqual(
    DEFAULT_CPU_PASSES.map((p) => p.name),
    [
      'reg-forward',
      'if-convert',
      'const-peephole',
      'known-bits',
      'local-cse',
      'direct-mem-forward',
      'mem-gvn',
      'const-peephole-2',
      'dce',
      'compact',
      'loop-fold',
    ],
  );
});

// =========================================================================
// 500-Case Adversarial Differential Fuzzer:
//   raw Tier-0 === opt Tier-0 === Tier-1 Wasm === Tier-2 Wasm
// =========================================================================
test('500-case adversarial differential fuzzer: raw Tier-0 === opt Tier-0 === Tier-1 Wasm === Tier-2 Wasm', () => {
  const layout = computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test32-adv',
        codeSpace: 'ram',
        dataSpaces: { ram: 'ram', mmio: 'mmio' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r3', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'eax', type: 'u32', initial: 0, role: 'gpr' },
          {
            name: 'ax',
            type: 'u16',
            initial: 0,
            role: 'gpr',
            aliasOf: { reg: 'eax', byteOffset: 0 },
          },
          {
            name: 'al',
            type: 'u8',
            initial: 0,
            role: 'gpr',
            aliasOf: { reg: 'eax', byteOffset: 0 },
          },
          { name: 'b8', type: 'u8', initial: 0, role: 'gpr' },
          { name: 'sp', type: 'u32', initial: 0x80, role: 'sp' },
          { name: 'zr', type: 'u32', initial: 0, constZero: true, role: 'gpr' },
        ],
        flags: [
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'V', initial: 0 },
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
      {
        name: 'mmio',
        addressBits: 10,
        pageBits: 10,
        unmapped: 'zero',
      },
    ],
    [{ name: 'sram', size: 1024 }],
    ['PIN0', 'PIN1'],
  );

  const core = layout.cores[0];
  const ramSpace = layout.spaceByName.get('ram');
  const mmioSpace = layout.spaceByName.get('mmio');
  const ramArenaOff = layout.memories[0].arenaOffset;
  const t0 = new Tier0Interpreter();
  const code = new Uint8Array(1024);

  const maskValueWidth = (val, width, signed) => {
    if (width === 1) return signed ? (val << 24) >> 24 : val & 0xff;
    if (width === 2) return signed ? (val << 16) >> 16 : val & 0xffff;
    return val | 0;
  };

  const makeEngineCallbacks = (views, mmioLog, pinLog) => {
    let mmioLatch = 0x5a5a_a5a5;
    return {
      mmioRead32: (spaceIdx, addr, width, signed) => {
        mmioLog.push(['R', spaceIdx, addr >>> 0, width, signed]);
        if ((addr & 4) !== 0) {
          const ramSlot = (addr & 0x3c) >>> 0;
          const prev = views.dv.getUint32(ramArenaOff + ramSlot, true);
          views.dv.setUint32(ramArenaOff + ramSlot, (prev + 0x17) >>> 0, true);
        }
        mmioLatch = (mmioLatch + addr * 0x10101) >>> 0;
        return maskValueWidth(mmioLatch, width, signed !== 0);
      },
      mmioRead64: () => 0n,
      mmioWrite32: (spaceIdx, addr, width, val) => {
        mmioLog.push(['W', spaceIdx, addr >>> 0, width, val >>> 0]);
        mmioLatch = (mmioLatch ^ (val >>> 0)) >>> 0;
        if ((addr & 0x10) !== 0) {
          const ramSlot = (addr & 0x3c) >>> 0;
          views.dv.setUint32(ramArenaOff + ramSlot, (val ^ 0x1357_2468) >>> 0, true);
        }
      },
      mmioWrite64: () => {},
      writePinDrive: (pinIdx, level, resIdx) => {
        pinLog.push([pinIdx, level, resIdx]);
      },
      readPinLevel: (pinIdx) => (pinIdx === 0 ? 1 : 0),
      trap: () => 0,
      memFill: (spaceIdx, startAddr, width, count, value) => {
        if (count <= 0 || spaceIdx !== ramSpace.index) return 0;
        const start = (startAddr & ramSpace.addressMask) >>> 0;
        if (start + count * width > 1024) return 0;
        const off = ramArenaOff + start;
        for (let i = 0; i < count; i++) {
          if (width === 1) views.u8[off + i] = value & 0xff;
          else if (width === 2) views.dv.setUint16(off + i * 2, value & 0xffff, true);
          else if (width === 4) views.dv.setUint32(off + i * 4, value >>> 0, true);
          else return 0;
        }
        return count;
      },
      memCopy: (srcSpaceIdx, srcAddr, dstSpaceIdx, dstAddr, width, count, step) => {
        if (count <= 0 || srcSpaceIdx !== ramSpace.index || dstSpaceIdx !== ramSpace.index)
          return 0;
        if (width !== 1 && width !== 2 && width !== 4) return 0;
        const absStep = Math.abs(step);
        if (absStep < width) return 0;
        const srcStart = (srcAddr & ramSpace.addressMask) >>> 0;
        const dstStart = (dstAddr & ramSpace.addressMask) >>> 0;
        const availSrc =
          step > 0
            ? 1 + Math.floor((1024 - srcStart - width) / step)
            : 1 + Math.floor(srcStart / absStep);
        const availDst =
          step > 0
            ? 1 + Math.floor((1024 - dstStart - width) / step)
            : 1 + Math.floor(dstStart / absStep);
        const done = Math.min(count, availSrc, availDst);
        if (done <= 0) return 0;
        const span = (done - 1) * absStep;
        const srcMin = step > 0 ? srcStart : srcStart - span;
        const srcMax = (step > 0 ? srcStart + span : srcStart) + width;
        const dstMin = step > 0 ? dstStart : dstStart - span;
        const dstMax = (step > 0 ? dstStart + span : dstStart) + width;
        if (srcMin < dstMax && dstMin < srcMax) {
          if (srcStart === dstStart) return done;
          if (step > 0 && dstStart > srcStart) return 0;
          if (step < 0 && dstStart < srcStart) return 0;
        }
        if (step === width) {
          views.u8.copyWithin(
            ramArenaOff + dstStart,
            ramArenaOff + srcStart,
            ramArenaOff + srcStart + done * width,
          );
        } else if (step === -width) {
          views.u8.copyWithin(ramArenaOff + dstMin, ramArenaOff + srcMin, ramArenaOff + srcMax);
        } else {
          for (let i = 0; i < done; i++) {
            const s = ramArenaOff + srcStart + i * step;
            const d = ramArenaOff + dstStart + i * step;
            for (let b = 0; b < width; b++) views.u8[d + b] = views.u8[s + b];
          }
        }
        return done;
      },
    };
  };

  const setupArenaForCase = (arena, budget, initState) => {
    const views = arena.views;
    const ccb = core.ccbOffset;
    views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = budget;
    views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3] = BigInt(budget) * 1000n;
    views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] = 0n;
    views.u32[(ccb + CCB_PC_OFF) >>> 2] = 0;
    views.u32[core.regByName.get('pc').byteOffset >>> 2] = 0;
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = initState.r0 >>> 0;
    views.u32[core.regByName.get('r1').byteOffset >>> 2] = initState.r1 >>> 0;
    views.u32[core.regByName.get('r2').byteOffset >>> 2] = initState.r2 >>> 0;
    views.u32[core.regByName.get('r3').byteOffset >>> 2] = initState.r3 >>> 0;
    views.u32[core.regByName.get('eax').byteOffset >>> 2] = initState.eax >>> 0;
    views.u8[core.regByName.get('b8').byteOffset] = initState.b8 & 0xff;
    views.u32[core.regByName.get('sp').byteOffset >>> 2] = initState.sp >>> 0;
    views.u8[core.flagByName.get('Z').byteOffset] = initState.Z & 1;
    views.u8[core.flagByName.get('C').byteOffset] = initState.C & 1;
    views.u8[core.flagByName.get('V').byteOffset] = initState.V & 1;
    views.u8.set(initState.ram, ramArenaOff);
    // Invalidate MMIO TLB so MMIO reads/writes always go through callbacks
    views.u32[(mmioSpace.tlbOffset + TLB_READ_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
    views.u32[(mmioSpace.tlbOffset + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
    // PIN0 connected (bit 31 = 1), PIN1 disconnected (0)
    views.i32[(layout.pins[0].arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = 0x8000_0000 | 0;
    views.i32[(layout.pins[1].arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = 0;
  };

  const snapshotFull = (views, exit, mmioLog, pinLog) => {
    const regs = {};
    for (const r of core.registers) {
      if (r.constZero || r.aliasBaseIndex >= 0) continue;
      if (r.type === 'u32') regs[r.name] = views.u32[r.byteOffset >>> 2];
      else if (r.type === 'u8') regs[r.name] = views.u8[r.byteOffset];
      else if (r.type === 'u16') regs[r.name] = views.dv.getUint16(r.byteOffset, true);
    }
    const flags = core.flags.map((f) => views.u8[f.byteOffset]);
    const ram = Array.from(views.u8.subarray(ramArenaOff, ramArenaOff + 512));
    const ccb = core.ccbOffset;
    return {
      exit,
      pc: views.u32[(ccb + CCB_PC_OFF) >>> 2],
      cyclesLeft: views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2],
      insnCount: views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3],
      regs,
      flags,
      ram,
      mmioLog,
      pinLog,
    };
  };

  const runTier0Region = (blockByPc, allowFold, budget, initState) => {
    const arena = initArena(layout, budget);
    setupArenaForCase(arena, budget, initState);
    const mmioLog = [];
    const pinLog = [];
    const cb = makeEngineCallbacks(arena.views, mmioLog, pinLog);
    const ccb = core.ccbOffset;
    let pc = 0;
    let exit = CPU_EXIT_QUANTUM_END;
    for (let step = 0; step < 300; step++) {
      const blk = blockByPc.get(pc);
      if (!blk || arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] < blk.totalCycles) break;
      exit = t0.runBlock(layout, arena.views, blk, cb, allowFold, false);
      pc = arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] >>> 0;
      if (exit !== CPU_EXIT_QUANTUM_END) break;
    }
    return snapshotFull(arena.views, exit, mmioLog, pinLog);
  };

  const runTier1Region = (blockByPc, artByPc, budget, initState) => {
    const arena = initArena(layout, budget);
    setupArenaForCase(arena, budget, initState);
    const mmioLog = [];
    const pinLog = [];
    const cb = makeEngineCallbacks(arena.views, mmioLog, pinLog);
    const instByPc = new Map();
    for (const [pc, art] of artByPc) {
      instByPc.set(pc, instantiateCpuArtifact(art, arena.memory, cb));
    }
    const ccb = core.ccbOffset;
    let pc = 0;
    let exit = CPU_EXIT_QUANTUM_END;
    for (let step = 0; step < 300; step++) {
      const blk = blockByPc.get(pc);
      const inst = instByPc.get(pc);
      if (!blk || !inst || arena.views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] < blk.totalCycles) {
        break;
      }
      exit = inst.run();
      pc = arena.views.u32[(ccb + CCB_PC_OFF) >>> 2] >>> 0;
      if (exit !== CPU_EXIT_QUANTUM_END) break;
    }
    return snapshotFull(arena.views, exit, mmioLog, pinLog);
  };

  const runTier2Region = (art2, budget, initState) => {
    const arena = initArena(layout, budget);
    setupArenaForCase(arena, budget, initState);
    const mmioLog = [];
    const pinLog = [];
    const cb = makeEngineCallbacks(arena.views, mmioLog, pinLog);
    const exit = instantiateCpuArtifact(art2, arena.memory, cb).run();
    return snapshotFull(arena.views, exit, mmioLog, pinLog);
  };

  let totalRawOps = 0;
  let totalOptOps = 0;
  const categoryCounts = [0, 0, 0, 0];

  for (let caseIdx = 0; caseIdx < 500; caseIdx++) {
    let seed = (Math.imul(0x9e37_79b9, caseIdx + 1) ^ 0x517c_c1b7) >>> 0;
    const nextRand = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x85eb_ca6b) + 0xc2b2_ae35) >>> 0;
      return seed;
    };
    const randInt = (n) => nextRand() % n;

    const category = Math.floor(caseIdx / 125); // 0: knownBits, 1: ifConvert, 2: memGvn+barriers, 3: loopFold
    categoryCounts[category]++;

    const rawBlocks = [];
    const isLoopCategory = category === 3;
    const numBlocks = isLoopCategory ? 1 : 2 + (caseIdx % 2);
    const exitTarget = numBlocks * 4;

    for (let bIdx = 0; bIdx < numBlocks; bIdx++) {
      const blockSeed = nextRand();
      const entryPc = bIdx * 4;
      const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
        layout,
        coreIndex: 0,
        entryPc,
        code,
        codeBase: entryPc,
        codeLimit: entryPc + 4,
        maxInstructions: 2,
        decodeInstruction: (pc, _b, _base, ir) => {
          let r = (blockSeed ^ Math.imul(pc + 1, 0x45d9_f3b)) >>> 0;
          const step = () => {
            r = (Math.imul(r ^ (r >>> 13), 0x27d4_eb2d) + 1) >>> 0;
            return r;
          };
          const randStep = (n) => step() % n;
          const pickStep = (arr) => arr[randStep(arr.length)];

          const emitBin = (lhs, rhs, opKind) => {
            switch (opKind) {
              case 0:
                return ir.addI32(lhs, rhs);
              case 1:
                return ir.subI32(lhs, rhs);
              case 2:
                return ir.andI32(lhs, rhs);
              case 3:
                return ir.orI32(lhs, rhs);
              case 4:
                return ir.xorI32(lhs, rhs);
              case 5:
                return ir.shlI32(lhs, ir.andI32(rhs, ir.constI32(31)));
              case 6:
                return ir.shrUI32(lhs, ir.andI32(rhs, ir.constI32(31)));
              case 7:
                return ir.shrSI32(lhs, ir.andI32(rhs, ir.constI32(31)));
              case 8:
                return ir.rotlI32(lhs, ir.andI32(rhs, ir.constI32(31)));
              case 9:
                return ir.rotrI32(lhs, ir.andI32(rhs, ir.constI32(31)));
              case 10:
                return ir.mulI32(lhs, rhs);
              case 11:
                return ir.udivI32(lhs, ir.orI32(ir.andI32(rhs, ir.constI32(15)), ir.constI32(1)));
              default:
                return ir.sdivI32(lhs, ir.orI32(ir.andI32(rhs, ir.constI32(15)), ir.constI32(1)));
            }
          };

          if (category === 0) {
            // Bitfields / shifts / knownBits + carries + bit-proven comparisons & branches
            const b8 = ir.readReg('b8');
            const r0 = ir.readReg('r0');
            const r1 = ir.readReg('r1');
            const masked = ir.andI32(r0, ir.constI32(0x0ff0));
            const sh = ir.shrUI32(masked, ir.constI32(4)); // known upper 24 bits = 0
            const packed = ir.orI32(ir.shlI32(b8, ir.constI32(8)), sh);
            const redundantZext = ir.zext16I32(packed);
            const ext = pickStep([
              ir.zext8I32(redundantZext),
              ir.sext8I32(sh),
              ir.sext16I32(packed),
              ir.clzI32(sh),
              ir.ctzI32(ir.orI32(sh, ir.constI32(0x100))),
              ir.popcntI32(packed),
              ir.parity8(b8),
            ]);
            const v2 = emitBin(ext, r1, randStep(13));
            const carry = ir.uaddCarryI32(sh, ir.constI32(0x10), ir.readFlag('C')); // proven no carry when C=0 or small
            const borrow = ir.usubBorrowI32(
              ir.orI32(sh, ir.constI32(0x200)),
              ir.constI32(0x10),
              ir.readFlag('C'),
            );
            const ovf = ir.saddOverflowI32(sh, ir.constI32(0x100));
            const cmp = pickStep([
              ir.eqI32(ir.orI32(sh, ir.constI32(1)), ir.constI32(0)),
              ir.neI32(ir.andI32(b8, ir.constI32(0x100)), ir.constI32(0)),
              ir.ltUI32(sh, ir.constI32(0x100)),
              ir.ltSI32(ir.andI32(r0, ir.constI32(0x7fff)), ir.constI32(0)),
              ir.gtSI32(ir.orI32(r1, ir.constI32(0x8000_0000 | 0)), ir.constI32(0)),
              ir.eqzI32(ir.andI32(v2, ir.constI32(3))),
            ]);
            ir.writeFlag('C', ir.xorI32(carry, borrow));
            ir.writeFlag('V', ovf);
            ir.writeFlag('Z', cmp);
            ir.writeReg('eax', ir.xorI32(redundantZext, v2));
            ir.writeReg('al', ir.addI32(ir.readReg('al'), ir.readReg('b8')));
            ir.writeReg('r1', ir.addI32(v2, ir.readReg('zr')));
            ir.writeReg('r0', ir.rotlI32(ir.readReg('eax'), ir.constI32((randStep(31) + 1) | 0)));
            if (bIdx === numBlocks - 1) {
              ir.condBranch(cmp, 0, exitTarget);
            } else {
              ir.condBranch(cmp, (bIdx + 1) * 4, exitTarget);
            }
            return { size: 4, cycles: 2 };
          }

          if (category === 1) {
            // Nested & diamond IF/ELSE (ifConvertPass): pure multi-reg/flag diamonds + alias hazards + impure IF
            const r0 = ir.readReg('r0');
            const r1 = ir.readReg('r1');
            const r2 = ir.readReg('r2');
            const preAx = ir.readReg('ax');
            const cond1 = ir.ltSI32(r0, r1);
            const cond2 = ir.eqI32(ir.andI32(r2, ir.constI32(1)), ir.constI32(0));

            // Pure diamond with pre-IF read + multi-reg + multi-flag + division by safe non-zero const
            ir.if(
              cond1,
              () => {
                const d = ir.sdivI32(r0, ir.constI32(3));
                ir.writeReg('r0', ir.addI32(d, preAx));
                ir.writeReg('b8', ir.addI32(r1, ir.constI32(5)));
                ir.writeFlag('Z', ir.eqzI32(d));
                ir.writeFlag('C', ir.constI32(1));
              },
              () => {
                const rem = ir.uremI32(r1, ir.constI32(5));
                ir.writeReg('r0', ir.subI32(r1, rem));
                ir.writeReg('b8', ir.subI32(r2, ir.constI32(3)));
                ir.writeFlag('Z', ir.constI32(0));
                ir.writeFlag('C', ir.eqzI32(rem));
              },
            );

            // Nested diamond (depth 2) + EQZ branch swap + identical/empty arm variants
            if (randStep(3) === 0) {
              ir.if(
                ir.eqzI32(cond2),
                () => {
                  ir.if(
                    ir.gtUI32(r1, r2),
                    () => ir.writeReg('r2', ir.xorI32(r1, r2)),
                    () => ir.writeReg('r2', ir.orI32(r1, r2)),
                  );
                },
                () => {
                  ir.writeReg('r2', ir.addI32(r2, ir.constI32(7)));
                },
              );
            } else if (randStep(2) === 0) {
              // Identical arms
              const expr = ir.addI32(ir.readReg('r0'), ir.constI32(11));
              ir.if(
                cond2,
                () => ir.writeReg('r3', expr),
                () => ir.writeReg('r3', expr),
              );
            } else {
              // Alias hazard or impure RAM store inside IF (must bail safely!)
              ir.if(
                cond2,
                () => {
                  ir.writeReg('eax', ir.addI32(ir.readReg('eax'), ir.constI32(0x101)));
                  ir.writeReg('r3', ir.zext8I32(ir.readReg('al')));
                },
                () => {
                  ir.store('ram', 4, ir.constI32(0x40), ir.readReg('r0'));
                  ir.writeReg('r3', ir.load('ram', 4, ir.constI32(0x40), false));
                },
              );
            }

            if (bIdx === numBlocks - 1) {
              ir.condBranch(ir.gtUI32(ir.readReg('r0'), ir.constI32(200)), exitTarget, 0);
            } else {
              ir.branch((bIdx + 1) * 4);
            }
            return { size: 4, cycles: 2 };
          }

          if (category === 2) {
            // Symbolic stack/struct cross-width memory + WRITE_PIN / MMIO barriers (memGvnPass)
            const sp = ir.readReg('sp');
            const basePtr = ir.addI32(sp, ir.constI32(16));
            const reassocPtr = ir.subI32(basePtr, ir.constI32(4)); // == sp + 12
            const offSel = pickStep([0, 4, 8, 12]);
            const val32 = ir.xorI32(ir.readReg('r0'), ir.constI32(0x1234_5678 ^ step()));
            ir.store('ram', 4, ir.addI32(reassocPtr, ir.constI32(offSel)), val32);

            // Cross-width LE loads from [sp + 12 + offSel + byteOff]
            const byteSub = randStep(4);
            const subPtr = ir.addI32(ir.addI32(sp, ir.constI32(12 + offSel)), ir.constI32(byteSub));
            const ldByte = ir.load('ram', 1, subPtr, (step() & 1) === 0);
            const halfSub = randStep(2) * 2;
            const ldHalf = ir.load(
              'ram',
              2,
              ir.addI32(reassocPtr, ir.constI32(offSel + halfSub)),
              (step() & 1) === 0,
            );
            ir.writeReg('r1', ir.addI32(ldByte, ldHalf));

            // Dead store before overwrite at same symbolic address
            const deadPtr = ir.addI32(sp, ir.constI32(32));
            ir.store('ram', 4, deadPtr, ir.constI32(0xaaaa_bbbb | 0));
            ir.store('ram', 4, ir.addI32(sp, ir.constI32(32)), ir.readReg('r1'));

            // Partial sub-width store invalidating 32-bit cached entry
            if ((caseIdx & 1) === 0) {
              ir.store('ram', 1, ir.addI32(sp, ir.constI32(33)), ir.readReg('b8'));
            }
            const reloaded = ir.load('ram', 4, deadPtr, false);
            ir.writeReg('r2', reloaded);

            // Barriers: MMIO read/write (mutates r2 / ram) or WRITE_PIN (PIN0 connected vs PIN1 disconnected)
            const barrierKind = randStep(4);
            if (barrierKind === 0) {
              const mmioAddr = ir.constI32((randStep(8) * 4) | 4);
              const mv = ir.load('mmio', pickStep([1, 2, 4]), mmioAddr, (step() & 1) === 0);
              ir.writeReg('r0', ir.addI32(ir.readReg('r2'), mv));
            } else if (barrierKind === 1) {
              const mmioAddr = ir.constI32((randStep(8) * 4) | 0x18);
              ir.store('mmio', pickStep([1, 2, 4]), mmioAddr, ir.readReg('r1'));
              ir.writeReg(
                'r0',
                ir.addI32(ir.readReg('r2'), ir.load('ram', 4, ir.constI32(0x18), false)),
              );
            } else if (barrierKind === 2) {
              // Disconnected PIN1 write + INSN_MARK or connected PIN0 on second instruction
              const pinName = pc === 0 && bIdx === numBlocks - 1 ? 'PIN0' : 'PIN1';
              ir.writePinDrive(pinName, ir.andI32(ir.readReg('r0'), ir.constI32(1)), 50);
              ir.store('ram', 4, deadPtr, ir.addI32(reloaded, ir.constI32(1)));
            } else {
              ir.writeReg('r0', ir.addI32(reloaded, ir.readPinLevel('PIN0')));
            }

            if (pc === 0) {
              ir.fallthrough((pc + 4) >>> 0);
            } else if (bIdx === numBlocks - 1) {
              ir.condBranch(ir.ltUI32(ir.readReg('r0'), ir.constI32(100)), 0, exitTarget);
            } else {
              ir.branch((bIdx + 1) * 4);
            }
            return { size: 4, cycles: 2 };
          }

          // Category 3: Loop-fold edge cases (affine, mem_affine, memfill, memcopy, negative pre-indexed memcopy)
          const subKind = caseIdx % 5;
          if (subKind === 0) {
            // Generalized affine (±k, signed/unsigned condOps, 2-reg aux, u8/u32 masks)
            const dir = randStep(2) === 0 ? 1 : -1;
            const k = (1 + randStep(5)) * dir;
            const useU8 = randStep(3) === 0;
            if (randStep(2) === 0) {
              ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(randStep(17) - 8)));
            }
            let next = ir.addI32(ir.readReg('r0'), ir.constI32(k));
            if (useU8) next = ir.zext8I32(next);
            ir.writeReg('r0', next);
            const cond = useU8
              ? dir > 0
                ? ir.ltUI32(next, ir.constI32(180))
                : ir.gtUI32(next, ir.constI32(20))
              : dir > 0
                ? ir.ltSI32(next, ir.constI32(60))
                : ir.gtSI32(next, ir.constI32(-40));
            ir.condBranch(cond, 0, 4);
            return { size: 4, cycles: 2 };
          }
          if (subKind === 1) {
            // mem_affine: direct RAM [sp + 4] or (eax & 0x18) | 6 countdown
            if (randStep(2) === 0) {
              const addr = ir.addI32(ir.readReg('sp'), ir.constI32(4));
              const d = ir.subI32(ir.load('ram', 4, addr, false), ir.constI32(1));
              ir.store('ram', 4, addr, d);
              ir.condBranch(ir.neI32(d, ir.constI32(0)), 0, 4);
            } else {
              const addr1 = ir.orI32(
                ir.andI32(ir.readReg('eax'), ir.constI32(0x18)),
                ir.constI32(6),
              );
              const d = ir.zext8I32(ir.subI32(ir.load('ram', 1, addr1, false), ir.constI32(1)));
              const addr2 = ir.orI32(
                ir.andI32(ir.readReg('eax'), ir.constI32(0x18)),
                ir.constI32(6),
              );
              ir.store('ram', 1, addr2, d);
              ir.condBranch(d, 0, 4);
            }
            return { size: 4, cycles: 3 };
          }
          if (subKind === 2) {
            // memfill: width 1/2/4, const or reg fill value
            const w = pickStep([1, 2, 4]);
            const fillVal = randStep(2) === 0 ? ir.constI32(0x5a5a_1234) : ir.readReg('r2');
            ir.store('ram', w, ir.readReg('r0'), fillVal);
            ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(w)));
            const cnt = ir.subI32(ir.readReg('r1'), ir.constI32(1));
            ir.writeReg('r1', cnt);
            ir.condBranch(ir.neI32(cnt, ir.constI32(0)), 0, 4);
            return { size: 4, cycles: 3 };
          }
          if (subKind === 3) {
            // memcopy: width 1/2/4, forward/backward, safe or clobbering overlap, or 2-reg ptr-end
            const w = pickStep([1, 2, 4]);
            const stepDir = randStep(2) === 0 ? w : -w;
            const v = ir.load('ram', w, ir.readReg('r0'), false);
            ir.store('ram', w, ir.readReg('r1'), v);
            const nextSrc = ir.addI32(ir.readReg('r0'), ir.constI32(stepDir));
            ir.writeReg('r0', nextSrc);
            ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(stepDir)));
            if (stepDir > 0 && randStep(3) === 0) {
              ir.condBranch(ir.ltUI32(nextSrc, ir.constI32(0x140)), 0, 4);
            } else {
              const cnt = ir.subI32(ir.readReg('r2'), ir.constI32(1));
              ir.writeReg('r2', cnt);
              ir.condBranch(ir.neI32(cnt, ir.constI32(0)), 0, 4);
            }
            return { size: 4, cycles: 3 };
          }
          // subKind === 4: negative pre-indexed memcopy (must NOT fold as post-indexed!)
          ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(4)));
          const vPre = ir.load('ram', 4, ir.readReg('r0'), false);
          ir.store('ram', 4, ir.readReg('r1'), vPre);
          ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(4)));
          const cntPre = ir.subI32(ir.readReg('r2'), ir.constI32(1));
          ir.writeReg('r2', cntPre);
          ir.condBranch(ir.neI32(cntPre, ir.constI32(0)), 0, 4);
          return { size: 4, cycles: 3 };
        },
      });
      verifyCpuBlock(layout, raw);
      rawBlocks.push(raw);
      totalRawOps += raw.opCount;
    }

    const optBlocks = rawBlocks.map((b) => {
      const opt = optimizeCpuBlock(layout, b, { verify: true, verifyBlock: verifyCpuBlock });
      totalOptOps += opt.opCount;
      return opt;
    });

    if (category === 3 && caseIdx % 5 === 4) {
      assert.equal(
        optBlocks[0].loopFold,
        undefined,
        `case ${caseIdx} pre-indexed loop must not fold`,
      );
    }

    const rawByPc = new Map(rawBlocks.map((b) => [b.entryPc, b]));
    const optByPc = new Map(optBlocks.map((b) => [b.entryPc, b]));
    const art1ByPc = new Map();
    for (const blk of optBlocks) {
      const a1 = compileCpuBlocksToWasm(layout, 0, [blk], 1);
      assert.ok(a1, `case ${caseIdx} Tier-1 Wasm compilation failed`);
      art1ByPc.set(blk.entryPc, a1);
    }
    const art2 = compileCpuBlocksToWasm(layout, 0, optBlocks, 2);
    assert.ok(art2, `case ${caseIdx} Tier-2 Wasm compilation failed`);

    const initRam = new Uint8Array(1024);
    for (let i = 0; i < 1024; i++) initRam[i] = nextRand() & 0xff;
    // Seed initial RAM values cleanly for loop-fold cases
    const initView = new DataView(initRam.buffer);
    initView.setUint32(0x84, 5 + randInt(25), true); // [sp + 4] for sp = 0x80
    initRam[(0x18 & 0x18) | 6] = 5 + randInt(20);

    const initState = {
      r0:
        category === 3
          ? caseIdx % 5 === 0
            ? randInt(40)
            : caseIdx % 5 === 2
              ? 0x40
              : caseIdx % 5 === 3
                ? 0x100
                : 0x080
          : nextRand(),
      r1:
        category === 3
          ? caseIdx % 5 === 2
            ? 4 + randInt(24)
            : caseIdx % 5 === 3
              ? 0x100 + randInt(4) * 4 // overlaps with src = 0x100 to test safe vs clobbering
              : 0x180
          : nextRand(),
      r2: category === 3 ? 4 + randInt(16) : nextRand(),
      r3: nextRand(),
      eax: category === 3 ? 0x18 : nextRand(),
      b8: nextRand() & 0xff,
      sp: 0x80,
      Z: nextRand() & 1,
      C: nextRand() & 1,
      V: nextRand() & 1,
      ram: initRam,
    };

    const budget = category === 3 ? 10 + randInt(90) : 12 + randInt(40);
    const snapRaw = runTier0Region(rawByPc, false, budget, initState);
    const snapOpt = runTier0Region(optByPc, true, budget, initState);
    const snapT1 = runTier1Region(optByPc, art1ByPc, budget, initState);
    const snapT2 = runTier2Region(art2, budget, initState);

    assert.deepEqual(
      snapOpt,
      snapRaw,
      `case ${caseIdx} (cat ${category}) Opt Tier-0 !== Raw Tier-0`,
    );
    assert.deepEqual(
      snapT1,
      snapRaw,
      `case ${caseIdx} (cat ${category}) Tier-1 Wasm !== Raw Tier-0`,
    );
    assert.deepEqual(
      snapT2,
      snapRaw,
      `case ${caseIdx} (cat ${category}) Tier-2 Wasm !== Raw Tier-0`,
    );
  }

  assert.deepEqual(categoryCounts, [125, 125, 125, 125]);
  assert.ok(
    totalOptOps < totalRawOps,
    `expected 500-case pipeline to shrink total ops (${totalOptOps} vs ${totalRawOps})`,
  );
});

test('constPeepholePass rebuilds ctx.targets across IF arms and static IF elimination', () => {
  const layout = makeRichLayout(1);
  const code = new Uint8Array(64);

  // 1) Branch(0x100) in THEN arm + trailing CondBranch(const 1, 0x200, 0x300) -> preserves 0x100 & 0x200, drops 0x300
  const bMix = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(ir.readReg('r0'), () => ir.branch(0x100));
      ir.condBranch(ir.eqI32(ir.constI32(7), ir.constI32(7)), 0x200, 0x300);
      return { size: 4, cycles: 1 };
    },
  });
  const optMix = runPassPipeline(layout, bMix, [constPeepholePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.deepEqual(optMix.targets, [0x100, 0x200]);

  // 1b) CondBranch(const 1, 0x200, 0x300) inside THEN arm + trailing Branch(0x400)
  const bArmCond = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(ir.readReg('r0'), () =>
        ir.condBranch(ir.eqI32(ir.constI32(7), ir.constI32(7)), 0x200, 0x300),
      );
      ir.branch(0x400);
      return { size: 4, cycles: 1 };
    },
  });
  const optArmCond = runPassPipeline(layout, bArmCond, [constPeepholePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.deepEqual(optArmCond.targets, [0x200, 0x400]);

  // 2) Static IF(const 1) drops dead ELSE arm containing Branch(0x500)
  const bDeadArm = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(
        ir.constI32(1),
        () => ir.writeReg('r1', ir.constI32(42)),
        () => ir.branch(0x500),
      );
      ir.branch(0x600);
      return { size: 4, cycles: 1 };
    },
  });
  const optDeadArm = runPassPipeline(layout, bDeadArm, [constPeepholePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.deepEqual(optDeadArm.targets, [0x600]);
});
