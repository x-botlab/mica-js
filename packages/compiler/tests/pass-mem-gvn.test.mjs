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
  dcePass,
  instantiateCpuArtifact,
  memGvnPass,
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

function make32BitLayout(coreCount = 1, includeRomAndMmio = false) {
  const makeCore = (index) => ({
    id: `c${index}`,
    isaId: 'test32',
    codeSpace: 'ram',
    dataSpaces: includeRomAndMmio ? { ram: 'ram', rom: 'rom', mmio: 'mmio' } : { ram: 'ram' },
    endianness: 'little',
    registers: [
      { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
      { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'r3', type: 'u32', initial: 0, role: 'gpr' },
      { name: 'sp', type: 'u32', initial: 0x100, role: 'sp' },
    ],
    flags: [{ name: 'Z', initial: 0 }],
  });
  const spaces = [
    {
      name: 'ram',
      addressBits: 32,
      pageBits: 12,
      unmapped: 'zero',
      directSlice: { memory: 'sram', offset: 0, size: 4096, writable: true, executable: false },
    },
  ];
  const memories = [{ name: 'sram', size: 4096 }];
  if (includeRomAndMmio) {
    spaces.push(
      {
        name: 'rom',
        addressBits: 32,
        pageBits: 12,
        unmapped: 'zero',
        directSlice: { memory: 'flash', offset: 0, size: 4096, writable: false, executable: true },
      },
      {
        name: 'mmio',
        addressBits: 12,
        pageBits: 12,
        unmapped: 'zero',
      },
    );
    memories.push({ name: 'flash', size: 4096 });
  }
  return computeCpuArenaLayout(
    Array.from({ length: coreCount }, (_, i) => makeCore(i)),
    spaces,
    memories,
    includeRomAndMmio ? ['PIN0'] : [],
  );
}

function make8BitLayout() {
  return computeCpuArenaLayout(
    [
      {
        id: 'c0',
        isaId: 'test8',
        codeSpace: 'ram',
        dataSpaces: { ram: 'ram' },
        endianness: 'little',
        registers: [
          { name: 'pc', type: 'u16', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
          { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
        ],
        flags: [],
      },
    ],
    [
      {
        name: 'ram',
        addressBits: 8,
        pageBits: 8,
        unmapped: 'zero',
        directSlice: { memory: 'sram', offset: 0, size: 512, writable: true, executable: false },
      },
    ],
    [{ name: 'sram', size: 512 }],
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

function snapshotState(layout, views, memBytes = 256) {
  const core = layout.cores[0];
  const regs = {};
  for (const r of core.registers) {
    if (r.constZero || r.aliasBaseIndex >= 0) continue;
    if (r.type === 'u32') regs[r.name] = views.u32[r.byteOffset >>> 2];
    else if (r.type === 'u8') regs[r.name] = views.u8[r.byteOffset];
    else if (r.type === 'u16') regs[r.name] = views.dv.getUint16(r.byteOffset, true);
  }
  const flags = core.flags.map((f) => views.u8[f.byteOffset]);
  const ram = Array.from(
    views.u8.subarray(layout.memories[0].arenaOffset, layout.memories[0].arenaOffset + memBytes),
  );
  const pc = views.u32[(core.ccbOffset + CCB_PC_OFF) >>> 2];
  return { regs, flags, ram, pc };
}

function verifyParity(layout, raw, opt, setupArena) {
  verifyCpuBlock(layout, opt);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const wasmCache = new CpuWasmArtifactCache();

  const aRaw = initArena(layout, 500);
  if (setupArena) setupArena(aRaw.views);
  t0.runBlock(layout, aRaw.views, raw, cb, false, false);

  const aOpt = initArena(layout, 500);
  if (setupArena) setupArena(aOpt.views);
  t0.runBlock(layout, aOpt.views, opt, cb, true, false);

  const aWasm = initArena(layout, 500);
  if (setupArena) setupArena(aWasm.views);
  const art = compileCpuBlocksToWasm(layout, 0, [opt], 1, wasmCache);
  assert.ok(art !== undefined, 'Wasm compile failed');
  instantiateCpuArtifact(art, aWasm.memory, cb).run();

  const snapRaw = snapshotState(layout, aRaw.views);
  assert.deepEqual(snapshotState(layout, aOpt.views), snapRaw, 'Optimized Tier-0 != Raw Tier-0');
  assert.deepEqual(snapshotState(layout, aWasm.views), snapRaw, 'Wasm Tier-1 != Raw Tier-0');
}

test('memGvnPass: symbolic stack-frame forwarding, SP add/sub reassociation, and DSE', () => {
  const layout = make32BitLayout(1);
  const code = new Uint8Array(64);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 2,
    decodeInstruction: (pc, _b, _base, ir) => {
      if (pc === 0) {
        const sp0 = ir.readReg('sp');
        const sp1 = ir.subI32(sp0, ir.constI32(16));
        ir.store('ram', 4, ir.addI32(sp1, ir.constI32(4)), ir.readReg('r0')); // [sp0 - 12]
        ir.store('ram', 4, ir.addI32(sp1, ir.constI32(8)), ir.readReg('r1')); // [sp0 - 8]
        // Overwrite unread [sp0 - 12] after non-aliasing [sp0 - 8] -> dead store eliminated!
        ir.store('ram', 4, ir.addI32(sp1, ir.constI32(4)), ir.constI32(0xdead_beef));
        const sp2 = ir.addI32(sp1, ir.constI32(16)); // cancels back to sp0!
        ir.writeReg('sp', sp2);
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      }
      const spCur = ir.readReg('sp');
      ir.writeReg('r2', ir.load('ram', 4, ir.subI32(spCur, ir.constI32(12)), false));
      ir.writeReg('r3', ir.load('ram', 4, ir.subI32(spCur, ir.constI32(8)), false));
      ir.branch(8);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = runPassPipeline(layout, raw, [memGvnPass, dcePass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // First store eliminated (2 stores left), both loads forwarded (0 loads left!)
  assert.equal(opCountOf(opt, CpuOp.STORE), 2);
  assert.equal(opCountOf(opt, CpuOp.LOAD), 0);

  verifyParity(layout, raw, opt, (views) => {
    const core = layout.cores[0];
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x1122_3344;
    views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x5566_7788;
    views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x200;
  });
});

test('memGvnPass: reassociates all ADD/SUB constant chain combinations cleanly', () => {
  const layout = make32BitLayout(1);
  const code = new Uint8Array(64);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      // ADD(ADD(sp, 10), 6) -> sp + 16
      const a1 = ir.addI32(ir.addI32(sp, ir.constI32(10)), ir.constI32(6));
      // SUB(ADD(sp, 20), 4) -> sp + 16 (matches a1!)
      const a2 = ir.subI32(ir.addI32(sp, ir.constI32(20)), ir.constI32(4));
      // ADD(SUB(sp, 8), 24) -> sp + 16 (matches a1!)
      const a3 = ir.addI32(ir.subI32(sp, ir.constI32(8)), ir.constI32(24));
      // SUB(SUB(sp, 4), 12) -> sp - 16
      const b1 = ir.subI32(ir.subI32(sp, ir.constI32(4)), ir.constI32(12));
      // ADD(10, ADD(sp, 6)) -> sp + 16 (commutative LHS const)
      const a4 = ir.addI32(ir.constI32(10), ir.addI32(sp, ir.constI32(6)));

      ir.store('ram', 4, a1, ir.readReg('r0'));
      ir.store('ram', 4, b1, ir.readReg('r1'));
      const l2 = ir.load('ram', 4, a2, false);
      const l3 = ir.load('ram', 4, a3, false);
      const l4 = ir.load('ram', 4, a4, false);
      ir.writeReg('r2', ir.addI32(l2, ir.addI32(l3, l4)));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = runPassPipeline(layout, raw, [memGvnPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(opt, CpuOp.LOAD), 0);

  verifyParity(layout, raw, opt, (views) => {
    const core = layout.cores[0];
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x1234_5678;
    views.u32[core.regByName.get('r1').byteOffset >>> 2] = 0x9abc_def0;
    views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x180;
  });
});

test('memGvnPass: cross-width little-endian Store-to-Load forwarding & partial-store invalidation', () => {
  const layout = make32BitLayout(1);
  const code = new Uint8Array(64);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      const r0 = ir.readReg('r0');
      // STORE u32 [sp + 0], r0 -> extract all 4 bytes (both u8 and s8) & both u16/s16 halves!
      ir.store('ram', 4, sp, r0);
      const b0u = ir.load('ram', 1, sp, false);
      const b1s = ir.load('ram', 1, ir.addI32(sp, ir.constI32(1)), true);
      const b2u = ir.load('ram', 1, ir.addI32(sp, ir.constI32(2)), false);
      const b3s = ir.load('ram', 1, ir.addI32(sp, ir.constI32(3)), true);
      const h0s = ir.load('ram', 2, sp, true);
      const h2u = ir.load('ram', 2, ir.addI32(sp, ir.constI32(2)), false);

      // STORE u16 [sp + 16], r1 -> extract bytes 0 and 1
      ir.store('ram', 2, ir.addI32(sp, ir.constI32(16)), ir.readReg('r1'));
      const w16b0s = ir.load('ram', 1, ir.addI32(sp, ir.constI32(16)), true);
      const w16b1s = ir.load('ram', 1, ir.addI32(sp, ir.constI32(17)), true);

      // Partial-width overwrite invalidates full u32!
      ir.store('ram', 4, ir.addI32(sp, ir.constI32(32)), r0);
      ir.store('ram', 1, ir.addI32(sp, ir.constI32(33)), ir.constI32(0xaa));
      const reloaded = ir.load('ram', 4, ir.addI32(sp, ir.constI32(32)), false);

      const sum = ir.addI32(
        ir.addI32(b0u, b1s),
        ir.addI32(ir.addI32(b2u, b3s), ir.addI32(h0s, h2u)),
      );
      ir.writeReg('r2', ir.addI32(sum, ir.addI32(w16b0s, w16b1s)));
      ir.writeReg('r3', reloaded);
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = runPassPipeline(layout, raw, [memGvnPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // Only the partial-overwrite `reloaded` LOAD remains!
  assert.equal(opCountOf(opt, CpuOp.LOAD), 1);

  for (const [r0Val, r1Val] of [
    [0x8090_a07f, 0xffff_81fe],
    [0x1234_5678, 0x00ff_7f80],
    [0xffff_ffff, 0x0000_0000],
  ]) {
    verifyParity(layout, raw, opt, (views) => {
      const core = layout.cores[0];
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = r0Val >>> 0;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = r1Val >>> 0;
      views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x80;
    });
  }
});

test('memGvnPass: duplicate Load-to-Load GVN on RAM and read-only ROM, invalidated by aliasing store', () => {
  const layout = make32BitLayout(1, true);
  const code = new Uint8Array(64);
  const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      // 1) Duplicate RAM load across non-aliasing store
      const v1 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(4)), false);
      ir.store('ram', 4, ir.addI32(sp, ir.constI32(8)), ir.constI32(0x7777));
      const v2 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(4)), false);

      // 2) Duplicate ROM (read-only directMode) load
      const c1 = ir.load('rom', 4, ir.readReg('r0'), false);
      const c2 = ir.load('rom', 4, ir.readReg('r0'), false);

      // 3) Aliasing store invalidates RAM load cache
      ir.store('ram', 1, ir.addI32(sp, ir.constI32(5)), ir.constI32(0xee));
      const v3 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(4)), false);

      ir.writeReg('r1', ir.addI32(v1, v2));
      ir.writeReg('r2', ir.addI32(c1, c2));
      ir.writeReg('r3', v3);
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const opt = runPassPipeline(layout, raw, [memGvnPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // v1 (ram), c1 (rom), v3 (ram after aliasing store) = 3 loads left (v2 & c2 eliminated!)
  assert.equal(opCountOf(opt, CpuOp.LOAD), 3);

  verifyParity(layout, raw, opt, (views) => {
    const core = layout.cores[0];
    const ramOff = layout.memories[0].arenaOffset;
    const romOff = layout.memories[1].arenaOffset;
    views.u32[(ramOff + 0x44) >>> 2] = 0x1122_3344;
    views.u32[(romOff + 0x10) >>> 2] = 0xabcd_ef01;
    views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x40;
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x10;
  });
});

test('memGvnPass: 8-bit wraparound safety (aliasing +256/+254 and boundary cross-width bailout)', () => {
  const layout = make8BitLayout();
  const code = new Uint8Array(64);

  // Case A: [r0 + 0] vs [r0 + 256] wrap to identical 8-bit address; [r0 + 0] vs [r0 + 254] overlap!
  const blockA = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      ir.store('ram', 4, r0, ir.constI32(0x1122_3344));
      // Overlaps [r0+0..3] on 8-bit space when +254 wraps around 256!
      ir.store('ram', 4, ir.addI32(r0, ir.constI32(254)), ir.constI32(0x5566_7788));
      const v = ir.load('ram', 4, r0, false);

      // [r0+16] and [r0+272] (16 + 256) are the same 8-bit address!
      ir.store('ram', 1, ir.addI32(r0, ir.constI32(16)), ir.constI32(0x11));
      ir.store('ram', 1, ir.addI32(r0, ir.constI32(272)), ir.constI32(0x99));
      const b = ir.load('ram', 1, ir.addI32(r0, ir.constI32(16)), false);

      ir.writeReg('r1', v);
      ir.writeReg('r2', b);
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const optA = runPassPipeline(layout, blockA, [memGvnPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  verifyParity(layout, blockA, optA, (views) => {
    views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0x10;
  });

  // Case B: r0 = 0xfe; STORE u32 [r0 + 0], val; LOAD u8 [r0 + 2] wraps to addr 0x00!
  const blockB = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const r0 = ir.readReg('r0');
      ir.store('ram', 4, r0, ir.constI32(0x1122_3344));
      ir.writeReg('r1', ir.load('ram', 1, ir.addI32(r0, ir.constI32(2)), false));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  const optB = runPassPipeline(layout, blockB, [memGvnPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  verifyParity(layout, blockB, optB, (views) => {
    const ramOff = layout.memories[0].arenaOffset;
    views.u8[ramOff + 0x00] = 0x5a;
    views.u32[layout.cores[0].regByName.get('r0').byteOffset >>> 2] = 0xfe;
  });
});

test('memGvnPass: respects multi-core bailout, WRITE_PIN->INSN_MARK, MMIO, IF/ELSE, and LL/SC barriers', () => {
  const layout2 = make32BitLayout(2);
  const layout1 = make32BitLayout(1, true);
  const code = new Uint8Array(64);

  // 1) Multi-core bailout
  const multiBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout: layout2,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      ir.store('ram', 4, sp, ir.constI32(42));
      ir.writeReg('r0', ir.load('ram', 4, sp, false));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const optMulti = runPassPipeline(layout2, multiBlock, [memGvnPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(optMulti, CpuOp.LOAD), 1);

  // 2) WRITE_PIN -> INSN_MARK preserves prior store before potential pin exit
  const pinBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout: layout1,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 2,
    decodeInstruction: (pc, _b, _base, ir) => {
      if (pc === 0) {
        ir.writePinDrive('PIN0', ir.constI32(1), 25);
        ir.store('ram', 4, ir.readReg('sp'), ir.constI32(111));
        ir.fallthrough(4);
        return { size: 4, cycles: 1 };
      }
      ir.store('ram', 4, ir.readReg('sp'), ir.constI32(222));
      ir.branch(8);
      return { size: 4, cycles: 1 };
    },
  });
  const optPin = runPassPipeline(layout1, pinBlock, [memGvnPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  assert.equal(opCountOf(optPin, CpuOp.STORE), 2);

  // 3) MMIO / LL/SC / IF-ELSE barriers
  const barrierBlock = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout: layout1,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      ir.store('ram', 4, sp, ir.constI32(0x1111));
      // Non-direct MMIO load clears tracked state
      ir.writeReg('r0', ir.load('mmio', 4, ir.constI32(0), false));
      const v1 = ir.load('ram', 4, sp, false);

      // LL/SC clears tracked state
      ir.store('ram', 4, ir.addI32(sp, ir.constI32(4)), ir.constI32(0x2222));
      ir.writeReg('r1', ir.loadLink('ram', 4, ir.addI32(sp, ir.constI32(12))));
      const v2 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(4)), false);

      // IF/ELSE clears tracked state
      ir.if(
        ir.readReg('r0'),
        () => ir.store('ram', 4, ir.addI32(sp, ir.constI32(8)), ir.constI32(0x3333)),
        () => ir.store('ram', 4, ir.addI32(sp, ir.constI32(8)), ir.constI32(0x4444)),
      );
      const v3 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(8)), false);

      ir.writeReg('r2', ir.addI32(v1, ir.addI32(v2, v3)));
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });
  const optBarrier = runPassPipeline(layout1, barrierBlock, [memGvnPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });
  // v1, v2, v3 + mmio load = 4 loads must all remain!
  assert.equal(opCountOf(optBarrier, CpuOp.LOAD), 4);

  const arena = initArena(layout1, 500);
  const mmioSpace = layout1.spaces[2];
  arena.views.u32[(mmioSpace.tlbOffset + TLB_READ_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
  arena.views.u32[(mmioSpace.tlbOffset + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
  const ramOff = layout1.memories[0].arenaOffset;
  const cb = {
    ...createDummyCallbacks(),
    mmioRead32: () => {
      // Simulate DMA/MMIO side-effect mutating RAM[sp]
      arena.views.u32[(ramOff + 0x100) >>> 2] = 0x5555;
      return 1;
    },
  };
  new Tier0Interpreter().runBlock(layout1, arena.views, optBarrier, cb, false, false);
  assert.equal(
    arena.views.u32[layout1.cores[0].regByName.get('r2').byteOffset >>> 2],
    (0x5555 + 0x2222 + 0x3333) >>> 0,
  );
});

test('memGvnPass: safely grows tightly-sized tape/valKinds and bails out on big-endian store forwarding', () => {
  const layout = make32BitLayout(1);
  const code = new Uint8Array(64);
  const rawBuilt = buildCpuBlock(new CpuIrSessionBuilder(), {
    layout,
    coreIndex: 0,
    entryPc: 0,
    code,
    codeBase: 0,
    codeLimit: 16,
    maxInstructions: 1,
    decodeInstruction: (_pc, _b, _base, ir) => {
      const sp = ir.readReg('sp');
      const r0 = ir.readReg('r0');
      // 1) Big-endian store must NOT forward to little-endian load (or cross-width),
      //    but duplicate identical big-endian loads DO deduplicate.
      ir.store('ram', 4, ir.addI32(sp, ir.constI32(64)), r0, 'big');
      const be1 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(64)), false, 'big');
      const be2 = ir.load('ram', 4, ir.addI32(sp, ir.constI32(64)), false, 'big');
      ir.writeReg('r1', ir.addI32(be1, be2));

      // 2) Emit many cross-width byte extractions & SP reassociations to force tape/valKinds growth
      let acc = ir.constI32(0);
      for (let slot = 0; slot < 8; slot++) {
        const ptr = ir.addI32(ir.addI32(sp, ir.constI32(slot * 4)), ir.constI32(4));
        ir.store('ram', 4, ptr, ir.addI32(r0, ir.constI32(slot)));
        const b1 = ir.load('ram', 1, ir.addI32(ptr, ir.constI32(1)), false);
        const b2 = ir.load('ram', 1, ir.addI32(ptr, ir.constI32(2)), true);
        acc = ir.addI32(acc, ir.addI32(b1, b2));
      }
      ir.writeReg('r2', acc);
      ir.branch(4);
      return { size: 4, cycles: 1 };
    },
  });

  // Trim tape & valKinds to exact tight capacity
  const raw = {
    ...rawBuilt,
    tape: rawBuilt.tape.slice(0, rawBuilt.opCount * IR_STRIDE),
    valKinds: rawBuilt.valKinds.slice(0, rawBuilt.valCount),
  };

  const opt = runPassPipeline(layout, raw, [memGvnPass, compactPass], {
    verify: true,
    verifyBlock: verifyCpuBlock,
  });

  // Only be1 remains (be2 deduplicated, all 16 byte extractions forwarded!)
  assert.equal(opCountOf(opt, CpuOp.LOAD), 1);

  verifyParity(layout, raw, opt, (views) => {
    const core = layout.cores[0];
    views.u32[core.regByName.get('r0').byteOffset >>> 2] = 0x81a2_b3c4;
    views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x100;
  });
});

test('memGvnPass: 200-case randomized differential fuzzer (standalone & full pipeline vs raw Tier-0 & Wasm)', () => {
  const layout = make32BitLayout(1, true);
  const code = new Uint8Array(256);
  const t0 = new Tier0Interpreter();
  const cb = createDummyCallbacks();
  const wasmCache = new CpuWasmArtifactCache();
  const core = layout.cores[0];
  const ramOff = layout.memories[0].arenaOffset;
  const romOff = layout.memories[1].arenaOffset;

  let seed = 0x2468_ace1;
  const rnd = () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x85eb_ca6b) + 0xc2b2_ae35) >>> 0;
    return seed;
  };

  for (let c = 0; c < 200; c++) {
    const insnCount = 1 + (rnd() % 3);
    const insnSpecs = Array.from({ length: insnCount }, () => rnd());

    const raw = buildCpuBlock(new CpuIrSessionBuilder(), {
      layout,
      coreIndex: 0,
      entryPc: 0,
      code,
      codeBase: 0,
      codeLimit: insnCount * 4,
      maxInstructions: insnCount,
      decodeInstruction: (pc, _b, _base, ir) => {
        const idx = pc >>> 2;
        let s = insnSpecs[idx];
        const nextR = () => {
          s = (Math.imul(s ^ (s >>> 13), 0x45d9_f3b) + 1) >>> 0;
          return s;
        };

        const gprs = ['r0', 'r1', 'r2', 'r3'];
        const widths = [1, 2, 4];
        const baseChoices = [() => ir.readReg('sp'), () => ir.constI32(0x180)];

        for (let step = 0; step < 5; step++) {
          const base = baseChoices[nextR() % 2]();
          const c1 = ((nextR() % 16) - 8) * 4;
          const c2 = nextR() & 3;
          let addr = ir.addI32(base, ir.constI32(c1));
          if ((nextR() & 1) === 0) addr = ir.addI32(addr, ir.constI32(c2));
          else addr = ir.subI32(addr, ir.constI32(-c2));

          const w = widths[nextR() % 3];
          if ((nextR() & 1) === 0) {
            const val =
              (nextR() & 1) === 0 ? ir.readReg(gprs[nextR() % 4]) : ir.constI32(nextR() | 0);
            ir.store('ram', w, addr, val);
          } else {
            const signed = (nextR() & 1) === 0;
            const space = (nextR() & 7) === 0 ? 'rom' : 'ram';
            const loaded = ir.load(space, w, addr, signed);
            ir.writeReg(gprs[nextR() % 4], loaded);
          }
        }

        if ((nextR() & 3) === 0) {
          const sp = ir.readReg('sp');
          ir.if(
            ir.andI32(ir.readReg('r0'), ir.constI32(1)),
            () => ir.store('ram', 4, ir.addI32(sp, ir.constI32(64)), ir.readReg('r1')),
            () => ir.store('ram', 4, ir.addI32(sp, ir.constI32(64)), ir.readReg('r2')),
          );
          ir.writeReg('r3', ir.load('ram', 4, ir.addI32(sp, ir.constI32(64)), false));
        }

        if ((nextR() & 7) === 0) {
          ir.writeReg('sp', ir.addI32(ir.readReg('sp'), ir.constI32(8)));
        }

        if (idx + 1 < insnCount) ir.fallthrough((pc + 4) >>> 0);
        else ir.branch(insnCount * 4);
        return { size: 4, cycles: 2 };
      },
    });

    const optStandalone = runPassPipeline(layout, raw, [memGvnPass], {
      verify: true,
      verifyBlock: verifyCpuBlock,
    });
    const optPipeline = runPassPipeline(layout, raw, DEFAULT_CPU_PASSES, {
      verify: true,
      verifyBlock: verifyCpuBlock,
    });

    const init = (views) => {
      views.u32[core.regByName.get('r0').byteOffset >>> 2] = (0x1234_0000 + c * 17) >>> 0;
      views.u32[core.regByName.get('r1').byteOffset >>> 2] = (0x8090_a0b0 ^ (c * 31)) >>> 0;
      views.u32[core.regByName.get('r2').byteOffset >>> 2] = (0xffff_8123 + c) >>> 0;
      views.u32[core.regByName.get('r3').byteOffset >>> 2] = 0x55aa_33cc;
      views.u32[core.regByName.get('sp').byteOffset >>> 2] = 0x100;
      for (let m = 0; m < 256; m++) {
        views.u8[ramOff + m] = (m * 3 + c) & 0xff;
        views.u8[romOff + m] = (m * 5 + c) & 0xff;
      }
    };

    const aRaw = initArena(layout, 500);
    init(aRaw.views);
    t0.runBlock(layout, aRaw.views, raw, cb, false, false);

    const aSolo = initArena(layout, 500);
    init(aSolo.views);
    t0.runBlock(layout, aSolo.views, optStandalone, cb, true, false);

    const aPipe = initArena(layout, 500);
    init(aPipe.views);
    t0.runBlock(layout, aPipe.views, optPipeline, cb, true, false);

    const aWasm = initArena(layout, 500);
    init(aWasm.views);
    const art = compileCpuBlocksToWasm(layout, 0, [optPipeline], 1, wasmCache);
    assert.ok(art !== undefined, `Wasm compile failed at case ${c}`);
    instantiateCpuArtifact(art, aWasm.memory, cb).run();

    const snapRaw = snapshotState(layout, aRaw.views, 256);
    assert.deepEqual(
      snapshotState(layout, aSolo.views, 256),
      snapRaw,
      `Standalone memGvn mismatch at case ${c}`,
    );
    assert.deepEqual(
      snapshotState(layout, aPipe.views, 256),
      snapRaw,
      `Pipeline memGvn mismatch at case ${c}`,
    );
    assert.deepEqual(
      snapshotState(layout, aWasm.views, 256),
      snapRaw,
      `Wasm Tier-1 mismatch at case ${c}`,
    );
  }
});
