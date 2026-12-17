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
  Tier0Interpreter,
  buildCpuBlock,
  compactPass,
  compileCpuBlocksToWasm,
  computeCpuArenaLayout,
  constPeepholePass,
  createCpuArenaViews,
  dcePass,
  ifConvertPass,
  instantiateCpuArtifact,
  localCsePass,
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
      else if (reg.type === 'u64') views.i64[reg.byteOffset >>> 3] = BigInt(reg.initial ?? 0);
      else if (reg.type === 'f64') views.f64[reg.byteOffset >>> 3] = Number(reg.initial ?? 0);
    }
    for (const flag of core.flags) {
      views.u8[flag.byteOffset] = flag.initial ?? 0;
    }
  }
  return { memory, views };
}

function makeRichLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test32',
        codeSpace: 'ram',
        dataSpaces: { ram: 'ram' },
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
          { name: 'w16', type: 'u16', initial: 0, role: 'gpr' },
          { name: 'x64', type: 'u64', initial: 0n, role: 'gpr' },
          { name: 'd64', type: 'f64', initial: 0, role: 'fpu' },
          { name: 'zr', type: 'u32', initial: 0, constZero: true, role: 'gpr' },
        ],
        flags: [
          { name: 'Z', initial: 0 },
          { name: 'C', initial: 0 },
          { name: 'N', initial: 0 },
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
    ['PIN0'],
  );
}

function opCountOf(block, opCode) {
  let count = 0;
  for (let i = 0; i < block.opCount; i++) {
    if (block.tape[i * IR_STRIDE] === opCode) count++;
  }
  return count;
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
    else if (r.type === 'u64') regs[r.name] = views.i64[r.byteOffset >>> 3];
    else if (r.type === 'f64') regs[r.name] = views.f64[r.byteOffset >>> 3];
  }
  const flags = core.flags.map((f) => views.u8[f.byteOffset]);
  const ram = Array.from(views.u8.subarray(memLayout.arenaOffset, memLayout.arenaOffset + 64));
  const pc = views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2];
  const cyclesLeft = views.i32[(core.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2];
  const insnCount = views.u64[(core.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3];
  return { regs, flags, ram, pc, cyclesLeft, insnCount };
}

function assertBitExact(layout, raw, opt, setupFn, wasmCache) {
  verifyCpuBlock(layout, opt);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();

  const aRaw = initArena(layout, 200);
  setupFn(aRaw.views, layout.cores[0], layout.memories[0]);
  t0.runBlock(layout, aRaw.views, raw, cb, false, false);

  const aOpt = initArena(layout, 200);
  setupFn(aOpt.views, layout.cores[0], layout.memories[0]);
  t0.runBlock(layout, aOpt.views, opt, cb, false, false);

  const aWasm = initArena(layout, 200);
  setupFn(aWasm.views, layout.cores[0], layout.memories[0]);
  const art = compileCpuBlocksToWasm(layout, 0, [opt], 1, wasmCache);
  assert.ok(art !== undefined, 'Wasm compilation failed');
  instantiateCpuArtifact(art, aWasm.memory, cb).run();

  const sRaw = snapshotArena(layout, aRaw.views);
  const sOpt = snapshotArena(layout, aOpt.views);
  const sWasm = snapshotArena(layout, aWasm.views);
  assert.deepEqual(sOpt, sRaw, 'Optimized Tier-0 mismatch against raw Tier-0');
  assert.deepEqual(sWasm, sRaw, 'Wasm Tier-1 mismatch against raw Tier-0');
}

test('ifConvertPass: lowers min, max, abs, clamp pure diamonds to branchless SELECT', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      const r1 = ir.readReg('r1');
      // min(r0, r1) -> r2
      ir.if(
        ir.ltSI32(r0, r1),
        () => ir.writeReg('r2', r0),
        () => ir.writeReg('r2', r1),
      );
      // abs(r0) -> r3 (single-arm IF without ELSE)
      ir.writeReg('r3', r0);
      ir.if(ir.ltSI32(r0, ir.constI32(0)), () => {
        ir.writeReg('r3', ir.subI32(ir.constI32(0), r0));
      });
      // clamp(r1, -10, 10) -> r1
      const cLo = ir.constI32(-10);
      const cHi = ir.constI32(10);
      ir.if(
        ir.ltSI32(r1, cLo),
        () => ir.writeReg('r1', cLo),
        () => {
          ir.if(ir.gtSI32(r1, cHi), () => ir.writeReg('r1', cHi));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 2 };
    },
  });

  const opt = runPassPipeline(layout, raw, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.IF), 0);
  assert.ok(opCountOf(opt, CpuOp.SELECT) >= 4);

  for (const [v0, v1] of [
    [5, 12],
    [12, 5],
    [-25, 100],
    [-0x80000000, -1],
    [0, 0],
    [0x7fffffff, -0x7fffffff],
  ]) {
    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.i32[core.regByName.get('r0').byteOffset >>> 2] = v0;
        views.i32[core.regByName.get('r1').byteOffset >>> 2] = v1;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: Cortex-M IT block multi-reg & multi-flag lowering with pre-IF reads', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const z = ir.readFlag('Z');
      // ITTEE EQ: true arm updates r0 & C; false arm updates r1 & N, and reads r0!
      ir.if(
        z,
        () => {
          const sum = ir.addI32(ir.readReg('r0'), ir.readReg('r2'));
          ir.writeReg('r0', sum);
          ir.writeFlag('C', ir.eqzI32(sum));
        },
        () => {
          const diff = ir.subI32(ir.readReg('r0'), ir.readReg('r1'));
          ir.writeReg('r1', diff);
          ir.writeFlag('N', ir.ltSI32(diff, ir.constI32(0)));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 2 };
    },
  });

  const opt = runPassPipeline(layout, raw, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  assert.equal(opCountOf(opt, CpuOp.IF), 0);
  assert.equal(opCountOf(opt, CpuOp.SELECT), 4);

  for (const [zVal, r0v, r1v, r2v] of [
    [1, 10, 3, -10],
    [1, 10, 3, 5],
    [0, 10, 25, 5],
    [0, 30, 5, 5],
  ]) {
    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.u8[core.flagByName.get('Z').byteOffset] = zVal;
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = r0v >>> 0;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = r1v >>> 0;
        views.u32[core.regByName.get('r2').byteOffset >>> 2] = r2v >>> 0;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: 8051 CJNE diamond, u8/u16 masking, intra-arm RAW & flag 0/1 normalization', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const acc = ir.readReg('b8');
      const imm = ir.constI32(0x42);
      // 8051 CJNE A, #0x42: sets C = (A <u #0x42), and conditionally updates b8/r0/r1/Z
      ir.writeFlag('C', ir.ltUI32(acc, imm));
      ir.if(
        ir.neI32(acc, imm),
        () => {
          // Unmasked write to b8 (0x12345), followed by intra-arm READ_REG(b8) -> must be 0x45!
          ir.writeReg('b8', ir.constI32(0x12345));
          ir.writeReg('r0', ir.readReg('b8'));
          // Non-bool write to Z (5), followed by intra-arm READ_FLAG(Z) -> must be 1!
          ir.writeFlag('Z', ir.constI32(5));
          ir.writeReg('r1', ir.readFlag('Z'));
        },
        () => {
          ir.writeReg('b8', ir.addI32(acc, ir.constI32(0x1f0)));
          ir.writeFlag('Z', ir.constI32(0));
        },
      );
      // Separate u16 diamond: unmasked write to w16 (0x9999_abcd), followed by READ_REG(w16) -> 0xabcd!
      ir.if(ir.ltUI32(acc, imm), () => {
        ir.writeReg('w16', ir.constI32(0x9999_abcd | 0));
        ir.writeReg('r2', ir.readReg('w16'));
      });
      ir.branch(4);
      return { size: 4, cycles: 2 };
    },
  });

  const opt = runPassPipeline(layout, raw, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt, CpuOp.IF), 0);

  for (const b8Init of [0x10, 0x42, 0xff]) {
    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.u8[core.regByName.get('b8').byteOffset] = b8Init;
        views.dv.setUint16(core.regByName.get('w16').byteOffset, 0x1122, true);
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0xaaaa;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0xbbbb;
        views.u32[core.regByName.get('r2').byteOffset >>> 2] = 0xcccc;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: hoists safe total SDIV/UDIV/SREM/UREM without trapping', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const a = ir.readReg('r0');
      const b = ir.readReg('r1');
      ir.if(
        ir.neI32(b, ir.constI32(0)),
        () => {
          ir.writeReg('r2', ir.sdivI32(a, b));
          ir.writeReg('r3', ir.uremI32(a, b));
        },
        () => {
          ir.writeReg('r2', ir.constI32(-1));
          ir.writeReg('r3', ir.constI32(99));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 2 };
    },
  });

  const opt = runPassPipeline(layout, raw, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt, CpuOp.IF), 0);

  for (const [a, b] of [
    [100, 0],
    [-0x80000000, -1],
    [-0x80000000, 0],
    [12345, 7],
  ]) {
    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.i32[core.regByName.get('r0').byteOffset >>> 2] = a;
        views.i32[core.regByName.get('r1').byteOffset >>> 2] = b;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: respects alias-group hazards, lowers safe alias reg, and bails on side effects / >16 ops', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  // 1) Alias-group hazard: armA writes al, armB writes eax -> must NOT lower!
  const hazardBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(
        ir.readReg('r0'),
        () => ir.writeReg('al', ir.constI32(0x11)),
        () => ir.writeReg('eax', ir.constI32(0x22334455)),
      );
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const hazardOpt = runPassPipeline(layout, hazardBlock, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(hazardOpt, CpuOp.IF), 1);

  // 2) Alias-group read-after-write hazard across alias regs: writes eax and reads al -> must NOT lower!
  const hazardRawBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(ir.readReg('r0'), () => {
        ir.writeReg('eax', ir.constI32(0x12345678));
        ir.writeReg('r1', ir.readReg('al'));
      });
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const hazardRawOpt = runPassPipeline(layout, hazardRawBlock, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(hazardRawOpt, CpuOp.IF), 1);

  // 3) Safe alias reg: only `al` touched in alias group -> lowers & preserves upper bytes of `eax`!
  const safeAliasBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(ir.readReg('r0'), () => {
        ir.writeReg('al', ir.constI32(0x99));
      });
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const safeAliasOpt = runPassPipeline(layout, safeAliasBlock, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(safeAliasOpt, CpuOp.IF), 0);
  for (const cond of [0, 1]) {
    assertBitExact(
      layout,
      safeAliasBlock,
      safeAliasOpt,
      (views, core) => {
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = cond;
        views.u32[core.regByName.get('eax').byteOffset >>> 2] = 0x12345678;
      },
      wasmCache,
    );
  }

  // 4) Side-effect / >16 op bailout: inner pure IF lowers, outer STORE-containing IF stays!
  const mixedNested = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(
        ir.readReg('r0'),
        () => {
          ir.if(
            ir.readReg('r1'),
            () => ir.writeReg('r2', ir.constI32(11)),
            () => ir.writeReg('r2', ir.constI32(22)),
          );
        },
        () => {
          ir.store('ram', 4, ir.constI32(16), ir.constI32(33));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const mixedOpt = runPassPipeline(layout, mixedNested, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(mixedOpt, CpuOp.IF), 1);
  assert.equal(opCountOf(mixedOpt, CpuOp.SELECT), 1);
  for (const [r0v, r1v] of [
    [1, 1],
    [1, 0],
    [0, 1],
  ]) {
    assertBitExact(
      layout,
      mixedNested,
      mixedOpt,
      (views, core) => {
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = r0v;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = r1v;
      },
      wasmCache,
    );
  }

  // 5) > 16 body ops bailout
  const bigDiamond = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.if(ir.readReg('r0'), () => {
        let acc = ir.readReg('r1');
        for (let k = 0; k < 9; k++) acc = ir.addI32(acc, ir.constI32(1));
        ir.writeReg('r1', acc);
      });
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const bigOpt = runPassPipeline(layout, bigDiamond, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(bigOpt, CpuOp.IF), 1);
});

test('ifConvertPass: grows tape and valKinds cleanly when diamond expands ops & values', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  // Single-arm diamond writing 6 distinct registers/flags: 8 body ops -> expands to > 18 ops!
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const c = ir.readReg('r0');
      const v = ir.constI32(77);
      ir.if(c, () => {
        ir.writeReg('r1', v);
        ir.writeReg('r2', v);
        ir.writeReg('r3', v);
        ir.writeReg('b8', v);
        ir.writeReg('w16', v);
        ir.writeReg('x64', ir.constI64(1234567890123n));
        ir.writeReg('d64', ir.constF64(3.5));
        ir.writeFlag('Z', v);
      });
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  // Pass exact-sized tape and valKinds (no slack!)
  const opt = runPassPipeline(layout, raw, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt, CpuOp.IF), 0);
  assert.ok(opt.opCount > raw.opCount);
  assert.ok(opt.valCount > raw.valCount);

  for (const cond of [0, 1]) {
    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = cond;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = 1;
        views.i64[core.regByName.get('x64').byteOffset >>> 3] = 99n;
        views.f64[core.regByName.get('d64').byteOffset >>> 3] = 1.25;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: branch & select canonicalization (identical, empty, EQZ swaps, COND_BRANCH, SELECT)', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  // 1) Identical arms with alpha-renamed SSA ops + STORE, empty IF, and IF(EQZ) swap
  const b1 = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      const r1 = ir.readReg('r1');
      // Empty IF/ELSE
      ir.if(
        r0,
        () => {},
        () => {},
      );
      // Identical arms with different SSA valIds and STORE
      ir.if(
        r0,
        () => {
          const tA = ir.addI32(r1, ir.constI32(5));
          ir.store('ram', 4, ir.constI32(0), tA);
        },
        () => {
          const tB = ir.addI32(r1, ir.constI32(5));
          ir.store('ram', 4, ir.constI32(0), tB);
        },
      );
      // IF(EQZ(r0)) { store 11 } ELSE { store 22 } -> swapped to IF(r0) { store 22 } ELSE { store 11 }
      ir.if(
        ir.eqzI32(r0),
        () => ir.store('ram', 4, ir.constI32(8), ir.constI32(11)),
        () => ir.store('ram', 4, ir.constI32(8), ir.constI32(22)),
      );
      // COND_BRANCH(EQZ(r0), 0x100, 0x200) -> COND_BRANCH(r0, 0x200, 0x100)
      ir.condBranch(ir.eqzI32(r0), 0x100, 0x200);
      return { size: 4, cycles: 1 };
    },
  });

  const opt1 = runPassPipeline(layout, b1, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt1, CpuOp.IF), 1);
  // Check that the remaining IF uses r0 (not EQZ(r0)) and COND_BRANCH uses r0 with swapped targets
  let condBranchPc = -1;
  for (let i = 0; i < opt1.opCount; i++) {
    const base = i * IR_STRIDE;
    if (opt1.tape[base] === CpuOp.COND_BRANCH) {
      condBranchPc = opt1.tape[base + 3];
      assert.equal(opt1.tape[base + 4], 0x100);
    }
  }
  assert.equal(condBranchPc, 0x200);
  for (const r0v of [0, 1, 7]) {
    assertBitExact(
      layout,
      b1,
      opt1,
      (views, core) => {
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = r0v;
        views.u32[core.regByName.get('r1').byteOffset >>> 2] = 10;
      },
      wasmCache,
    );
  }

  // 2) COND_BRANCH(cond, T, T) -> BRANCH(T) and updates ctx.targets
  const b2 = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      ir.condBranch(ir.readReg('r0'), 0x300, 0x300);
      return { size: 4, cycles: 1 };
    },
  });
  const opt2 = runPassPipeline(layout, b2, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt2, CpuOp.COND_BRANCH), 0);
  assert.equal(opCountOf(opt2, CpuOp.BRANCH), 1);
  assert.deepEqual(opt2.targets, [0x300]);

  // 3) SELECT canonicalization: EQZ swap, (c, x, x) -> COPY, (c, 1, 0), (c, 0, 1)
  const b3 = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0'); // arbitrary i32 (e.g. 0, 1, 5)
      const boolCond = ir.ltSI32(ir.readReg('r1'), ir.constI32(10));
      const c1 = ir.constI32(1);
      const c0 = ir.constI32(0);
      // SELECT(EQZ(r0), 100, 200) -> SELECT(r0, 200, 100)
      ir.writeReg('r2', ir.select(ir.eqzI32(r0), ir.constI32(100), ir.constI32(200)));
      // SELECT(r0, x64, x64) -> COPY x64
      const x64 = ir.readReg('x64');
      ir.writeReg('x64', ir.select(r0, x64, x64));
      // SELECT(boolCond, 1, 0) -> COPY boolCond
      ir.writeReg('r3', ir.select(boolCond, c1, c0));
      // SELECT(r0, 1, 0) -> NE_I32(r0, 0)
      ir.writeReg('eax', ir.select(r0, c1, c0));
      // SELECT(r0, 0, 1) -> EQZ_I32(r0)
      ir.writeReg('b8', ir.select(r0, c0, c1));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const opt3 = runPassPipeline(layout, b3, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  // Only 1 SELECT remains (r2), the other 4 canonicalized away!
  assert.equal(opCountOf(opt3, CpuOp.SELECT), 1);
  assert.ok(opCountOf(opt3, CpuOp.COPY) >= 2);
  assert.ok(opCountOf(opt3, CpuOp.NE_I32) >= 1);

  for (const [r0v, r1v] of [
    [0, 5],
    [1, 5],
    [5, 20],
    [-7, 10],
  ]) {
    assertBitExact(
      layout,
      b3,
      opt3,
      (views, core) => {
        views.i32[core.regByName.get('r0').byteOffset >>> 2] = r0v;
        views.i32[core.regByName.get('r1').byteOffset >>> 2] = r1v;
        views.i64[core.regByName.get('x64').byteOffset >>> 3] = 0x1122334455667788n;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: intra-branch condition dominance (bool vs non-bool c, pre-IF & in-arm EQZ)', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(64);
  const wasmCache = new CpuWasmArtifactCache();

  // Case A: bool condition `c = LTU(r0, 10)` inside non-lowerable IF (uses STORE)
  const boolDom = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const c = ir.ltUI32(ir.readReg('r0'), ir.constI32(10));
      const preEqz = ir.eqzI32(c);
      ir.if(
        c,
        () => {
          // c -> 1, preEqz -> 0, in-arm eqz(c) -> 0
          ir.store('ram', 4, ir.constI32(0), ir.addI32(c, ir.constI32(10)));
          ir.store('ram', 4, ir.constI32(4), preEqz);
          ir.store('ram', 4, ir.constI32(8), ir.eqzI32(c));
          // Nested IF(c) collapses to unconditional true arm!
          ir.if(
            c,
            () => ir.store('ram', 4, ir.constI32(12), ir.constI32(111)),
            () => ir.store('ram', 4, ir.constI32(12), ir.constI32(222)),
          );
        },
        () => {
          // c -> 0, preEqz -> 1, in-arm eqz(c) -> 1
          ir.store('ram', 4, ir.constI32(0), ir.addI32(c, ir.constI32(20)));
          ir.store('ram', 4, ir.constI32(4), preEqz);
          ir.store('ram', 4, ir.constI32(8), ir.eqzI32(c));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const optBoolDom = runPassPipeline(layout, boolDom, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  // Nested IF(c) collapsed, leaving only 1 IF!
  assert.equal(opCountOf(optBoolDom, CpuOp.IF), 1);

  for (const r0v of [0, 5, 10, 99]) {
    assertBitExact(
      layout,
      boolDom,
      optBoolDom,
      (views, core) => {
        views.u32[core.regByName.get('r0').byteOffset >>> 2] = r0v;
      },
      wasmCache,
    );
  }

  // Case B: non-bool condition `r0` (e.g. 42) must NOT fold r0 -> 1 in true arm, ONLY EQZ(r0) -> 0!
  const nonBoolDom = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const c = ir.readReg('r0');
      const preEqz = ir.eqzI32(c);
      ir.if(
        c,
        () => {
          // c MUST remain 42, NOT 1! preEqz & eqz(c) fold to 0!
          ir.store('ram', 4, ir.constI32(0), c);
          ir.store('ram', 4, ir.constI32(4), preEqz);
          ir.store('ram', 4, ir.constI32(8), ir.eqzI32(c));
        },
        () => {
          // c folds to 0, preEqz & eqz(c) fold to 1!
          ir.store('ram', 4, ir.constI32(0), c);
          ir.store('ram', 4, ir.constI32(4), preEqz);
          ir.store('ram', 4, ir.constI32(8), ir.eqzI32(c));
        },
      );
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const optNonBoolDom = runPassPipeline(layout, nonBoolDom, [ifConvertPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  for (const r0v of [0, 1, 42, -5]) {
    assertBitExact(
      layout,
      nonBoolDom,
      optNonBoolDom,
      (views, core) => {
        views.i32[core.regByName.get('r0').byteOffset >>> 2] = r0v;
      },
      wasmCache,
    );
  }
});

test('ifConvertPass: 50-case seeded differential fuzzer in full pipeline (raw Tier-0 == opt Tier-0 == Wasm Tier-1)', () => {
  const layout = makeRichLayout();
  const code = new Uint8Array(256);
  const wasmCache = new CpuWasmArtifactCache();
  const gprs = ['r0', 'r1', 'r2', 'r3', 'b8', 'w16'];
  const flags = ['Z', 'C', 'N'];

  for (let caseIdx = 0; caseIdx < 50; caseIdx++) {
    let rng = (0x9e37_79b9 * (caseIdx + 1)) >>> 0;
    const nextRand = () => {
      rng = (Math.imul(rng ^ (rng >>> 15), 0x85eb_ca6b) + 0xc2b2_ae35) >>> 0;
      return rng;
    };
    const pick = (arr) => arr[nextRand() % arr.length];

    const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: 16,
      maxInstructions: 2,
      decodeInstruction: (pc, _b, _base, ir) => {
        const cond1 =
          (nextRand() & 1) === 0
            ? ir.eqzI32(ir.readReg(pick(gprs)))
            : ir.ltSI32(ir.readReg('r0'), ir.readReg('r1'));
        const cond2 =
          (nextRand() & 1) === 0
            ? ir.readFlag(pick(flags))
            : ir.andI32(ir.readReg('r2'), ir.constI32(1));

        ir.if(
          cond1,
          () => {
            ir.if(
              cond2,
              () => {
                ir.writeReg(
                  pick(gprs),
                  ir.addI32(ir.readReg(pick(gprs)), ir.constI32(nextRand() & 0xff)),
                );
                ir.writeFlag(pick(flags), ir.constI32(nextRand() & 3));
              },
              () => {
                ir.writeReg(pick(gprs), ir.sremI32(ir.readReg('r0'), ir.readReg('r1')));
                ir.writeFlag(pick(flags), ir.eqzI32(cond2));
              },
            );
          },
          () => {
            ir.writeReg(pick(gprs), ir.select(cond2, ir.readReg('r2'), ir.constI32(42)));
            ir.writeFlag(pick(flags), cond1);
          },
        );

        if (pc === 0) {
          ir.fallthrough(4);
          return { size: 4, cycles: 1 };
        }
        if ((nextRand() & 3) === 0) {
          ir.condBranch(ir.eqzI32(ir.readFlag('Z')), 8, 8);
        } else {
          ir.condBranch(ir.eqzI32(ir.readFlag('Z')), 8, 12);
        }
        return { size: 4, cycles: 1 };
      },
    });

    const opt = runPassPipeline(
      layout,
      raw,
      [
        regForwardPass,
        constPeepholePass,
        ifConvertPass,
        localCsePass,
        constPeepholePass,
        dcePass,
        compactPass,
      ],
      { verify: true, verifyBlock: verifyCpuBlock },
    );

    assertBitExact(
      layout,
      raw,
      opt,
      (views, core) => {
        views.i32[core.regByName.get('r0').byteOffset >>> 2] = (caseIdx * 17 - 30) | 0;
        views.i32[core.regByName.get('r1').byteOffset >>> 2] = caseIdx % 5 === 0 ? 0 : caseIdx - 10;
        views.u32[core.regByName.get('r2').byteOffset >>> 2] = caseIdx * 131;
        views.u32[core.regByName.get('r3').byteOffset >>> 2] = 0x55aa;
        views.u8[core.regByName.get('b8').byteOffset] = (caseIdx * 9) & 0xff;
        views.dv.setUint16(core.regByName.get('w16').byteOffset, (caseIdx * 313) & 0xffff, true);
        views.u8[core.flagByName.get('Z').byteOffset] = caseIdx & 1;
        views.u8[core.flagByName.get('C').byteOffset] = (caseIdx >>> 1) & 1;
        views.u8[core.flagByName.get('N').byteOffset] = (caseIdx >>> 2) & 1;
      },
      wasmCache,
    );
  }
});
