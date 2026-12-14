import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BB_EXIT_DEADLINE,
  BB_EXIT_MISS,
  BB_EXIT_QUANTUM_DONE,
  BB_EXIT_TRAP_FAULT,
  BB_EXIT_TRAP_MMIO,
  BB_EXIT_TRAP_SMC,
  BB_EXIT_TRAP_SYNC,
  CORE_CYCLE_PS_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_PC_OFFSET,
  CORE_TIME_PS_OFFSET,
  PAGE_TAG_CODE_EXEC,
  PAGE_TAG_MMIO,
  PAGE_TAG_RO_FLASH,
  PAGE_TAG_RW_RAM,
  PAGE_TAG_SHARED_SYNC,
  PAGE_TAG_UNMAPPED,
  compileBody,
  compileWasmBasicBlock,
  computeWasmBlockMemoryLayout,
  createWasmBlockMemoryBacking,
  createWasmBlockSession,
  optimizeWasmBasicBlock,
} from '../dist/index.js';

function num(value) {
  return { kind: 'number', value };
}

function makeStepBuilder() {
  let id = 0;
  let local = 0;
  const ops = [];
  const nextId = () => id++;
  const cNum = (value) => {
    const r = nextId();
    ops.push({ kind: 'constant', constant: num(value), result: r, type: { kind: 'number' } });
    return r;
  };
  const cBool = (value) => {
    const r = nextId();
    ops.push({
      kind: 'constant',
      constant: { kind: 'bool', value },
      result: r,
      type: { kind: 'bool' },
    });
    return r;
  };
  const readState = (name, type = 'number') => {
    const r = nextId();
    ops.push({ kind: 'read', resource: 'state', name, result: r, type: { kind: type } });
    return r;
  };
  const writeState = (name, value) => {
    ops.push({ kind: 'write', resource: 'state', name, value });
  };
  const bin = (operator, left, right, type = 'number') => {
    const r = nextId();
    ops.push({ kind: 'binary', operator, left, right, result: r, type: { kind: type } });
    return r;
  };
  const cmp = (operator, left, right) => bin(operator, left, right, 'bool');
  const sel = (condition, yesVal, noVal, type = 'number') => {
    const r = nextId();
    const yOps = [];
    const nOps = [];
    const yRes = yesVal(yOps, nextId);
    const nRes = noVal(nOps, nextId);
    yOps.push({ kind: 'yield', value: yRes });
    nOps.push({ kind: 'yield', value: nRes });
    ops.push({
      kind: 'select',
      condition,
      yes: { type: { kind: type }, body: { operations: yOps } },
      no: { type: { kind: type }, body: { operations: nOps } },
      result: r,
      type: { kind: type },
    });
    return r;
  };
  const selConst = (condition, yesConst, noConst) =>
    sel(
      condition,
      (sub, alloc) => {
        const res = alloc();
        sub.push({
          kind: 'constant',
          constant: num(yesConst),
          result: res,
          type: { kind: 'number' },
        });
        return res;
      },
      (sub, alloc) => {
        const res = alloc();
        sub.push({
          kind: 'constant',
          constant: num(noConst),
          result: res,
          type: { kind: 'number' },
        });
        return res;
      },
    );
  const elapse = (durationId) => ops.push({ kind: 'elapse', duration: durationId });
  const load = (kind, memName, offsetId) => {
    const r = nextId();
    const type = kind === 'loadF32le' || kind === 'loadF64le' ? 'number' : 'number';
    ops.push({
      kind,
      memory: { kind: 'memory', name: memName },
      offset: offsetId,
      result: r,
      type: { kind: type },
    });
    return r;
  };
  const store = (kind, memName, offsetId, valId) => {
    ops.push({ kind, memory: { kind: 'memory', name: memName }, offset: offsetId, value: valId });
  };
  return {
    ops,
    cNum,
    cBool,
    readState,
    writeState,
    bin,
    cmp,
    sel,
    selConst,
    elapse,
    load,
    store,
    nextLocal: () => local++,
    finish: () => ({ operations: ops }),
  };
}

/** Builds Cortex-M `SUBS R0, #1` + `BNE targetPc` step bodies. */
function makeSubsBneSteps({ subsPc, bnePc, loopTargetPc, fallthroughPc, cyclePs = 4000 }) {
  const subs = makeStepBuilder();
  const r0Pre = subs.readState('r0');
  const one = subs.cNum(1);
  const diff = subs.bin('subtract', r0Pre, one);
  const r0New = subs.bin('shiftRightUnsigned', diff, subs.cNum(0));
  subs.writeState('r0', r0New);

  const apsrPre = subs.readState('apsr');
  const bit31 = subs.cNum(0x80000000);
  const zero = subs.cNum(0);
  const newN = subs.selConst(
    subs.cmp('notEqual', subs.bin('bitAnd', r0New, bit31), zero),
    0x80000000,
    0,
  );
  const newZ = subs.selConst(subs.cmp('equal', r0New, zero), 0x40000000, 0);
  const newC = subs.selConst(subs.cmp('greaterThanOrEqual', r0Pre, one), 0x20000000, 0);
  const ov = subs.bin('bitAnd', subs.bin('bitXor', r0Pre, one), subs.bin('bitXor', r0Pre, r0New));
  const newV = subs.selConst(
    subs.cmp('notEqual', subs.bin('bitAnd', ov, bit31), zero),
    0x10000000,
    0,
  );

  // Left-associative APSR composition matching isa-cortex-m
  let apsr = subs.bin('bitAnd', apsrPre, subs.cNum(0x0fffffff));
  apsr = subs.bin('bitOr', apsr, newN);
  apsr = subs.bin('bitOr', apsr, newZ);
  apsr = subs.bin('bitOr', apsr, newC);
  apsr = subs.bin('bitOr', apsr, newV);
  subs.writeState('apsr', apsr);
  subs.elapse(subs.cNum(cyclePs));

  const bne = makeStepBuilder();
  const apsrCur = bne.readState('apsr');
  const cond = bne.cmp('equal', bne.bin('bitAnd', apsrCur, bne.cNum(0x40000000)), bne.cNum(0));
  const nextPc = bne.selConst(cond, loopTargetPc, fallthroughPc);
  bne.writeState('pc', nextPc);
  bne.elapse(bne.cNum(cyclePs));

  return [
    { pc: subsPc, body: subs.finish() },
    { pc: bnePc, body: bne.finish() },
  ];
}

function makeReferenceRunner(bodiesByPc, initialStates, memories = new Map()) {
  const states = new Map(initialStates);
  let now = 0;
  const compiled = new Map();
  for (const [pc, region] of bodiesByPc) {
    compiled.set(pc, compileBody(region));
  }
  const makeHost = () => ({
    read: (_res, name) => states.get(name),
    write: (name, value) => states.set(name, value),
    sample: () => undefined,
    intent: () => {},
    resistor: () => [],
    memoryLength: (mem) => memories.get(typeof mem === 'string' ? mem : mem.name).length,
    load: (kind, mem, offset) => {
      const bytes = memories.get(typeof mem === 'string' ? mem : mem.name);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (kind === 'load8') return bytes[offset];
      if (kind === 'load16le') return view.getUint16(offset, true);
      if (kind === 'load16be') return view.getUint16(offset, false);
      if (kind === 'load32le') return view.getUint32(offset, true);
      if (kind === 'load32be') return view.getUint32(offset, false);
      if (kind === 'loadF32le') return view.getFloat32(offset, true);
      if (kind === 'loadF64le') return view.getFloat64(offset, true);
      throw new Error(`Unsupported load ${kind}`);
    },
    store: (kind, mem, offset, value) => {
      const bytes = memories.get(typeof mem === 'string' ? mem : mem.name);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (kind === 'store8') bytes[offset] = value & 0xff;
      else if (kind === 'store16le') view.setUint16(offset, value, true);
      else if (kind === 'store16be') view.setUint16(offset, value, false);
      else if (kind === 'store32le') view.setUint32(offset, value, true);
      else if (kind === 'store32be') view.setUint32(offset, value, false);
      else if (kind === 'storeF32le') {
        if (value === value) view.setFloat32(offset, value, true);
        else view.setUint32(offset, 0x7fc00000, true);
      } else if (kind === 'storeF64le') {
        if (value === value) view.setFloat64(offset, value, true);
        else {
          view.setUint32(offset, 0, true);
          view.setUint32(offset + 4, 0x7ff80000, true);
        }
      }
    },
    copyBytes: () => new Uint8Array(),
    send: () => {},
    notify: () => {},
    now: () => now,
    random: () => 0,
    call: () => undefined,
    assert: () => {},
    debugTrap: () => {},
  });

  return {
    states,
    get now() {
      return now;
    },
    stepUntilExit(maxSteps) {
      let steps = 0;
      while (steps < maxSteps) {
        const pc = states.get('pc');
        const artifact = compiled.get(pc);
        if (!artifact) break;
        const seqPc = pc + 2;
        states.set('pc', seqPc);
        const gen = artifact(makeHost());
        let step = gen.next();
        while (!step.done) {
          if (step.value.kind === 'elapse') {
            now += step.value.duration;
          } else if (step.value.kind === 'redirect') {
            now += step.value.delay;
            states.set('pc', step.value.target);
          }
          step = gen.next();
        }
        steps++;
      }
      return steps;
    },
  };
}

test('wasm-bb layout supports >512KB guest memory and zero-copy typed slices', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 3,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
      { name: 'd0', kind: 'f64' },
    ],
    memories: [
      { name: 'flash', byteLength: 256 * 1024 },
      { name: 'ram', byteLength: 1024 * 1024 },
    ],
  });
  assert.ok(layout.guestMemoriesByteLength >= 1280 * 1024);
  assert.ok(layout.wasmPages >= 20);

  const backing = createWasmBlockMemoryBacking(layout);
  const ram = backing.guestMemories.get('ram');
  const flash = backing.guestMemories.get('flash');
  assert.equal(ram.buffer, backing.memory.buffer);
  assert.equal(flash.buffer, backing.memory.buffer);
  assert.equal(ram.length, 1024 * 1024);
  assert.equal(backing.getPageTag('flash', 0), PAGE_TAG_RO_FLASH);
  assert.equal(backing.getPageTag('ram', 0), PAGE_TAG_RW_RAM);

  backing.setPageTag('ram', 4096, 4096, PAGE_TAG_MMIO);
  assert.equal(backing.getPageTag('ram', 4096), PAGE_TAG_MMIO);
  assert.equal(backing.getPageTag('ram', 0), PAGE_TAG_RW_RAM);
});

test('wasm-bb dead-flag elimination + self-edge sinking matches compileBody on SUBS+BNE (including quantum preemption)', () => {
  const steps = makeSubsBneSteps({
    subsPc: 0x100,
    bnePc: 0x102,
    loopTargetPc: 0x100,
    fallthroughPc: 0x104,
  });

  const opt = optimizeWasmBasicBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps,
  });
  assert.equal(opt.ok, true);
  assert.equal(opt.block.selfPc, 0x100);
  assert.equal(opt.block.deferredWrites.length, 1);
  assert.equal(opt.block.deferredWrites[0].state, 'apsr');
  assert.equal(
    opt.block.hotOps.some((o) => o.kind === 'readState' && o.state === 'apsr'),
    false,
  );
  assert.equal(
    opt.block.hotOps.some((o) => o.kind === 'writeState' && o.state === 'apsr'),
    false,
  );

  for (const [initR0, initApsr] of [
    [1, 0x0a5a5a5a],
    [5, 0x0a5a5a5a],
    [1000, 0x0a5a5a5a],
    [0x80000001, 0x01234567], // tests overflow/N/C on first step if limited by budget
  ]) {
    const layout = computeWasmBlockMemoryLayout({
      coreCount: 1,
      states: [
        { name: 'pc', kind: 'u32' },
        { name: 'r0', kind: 'u32' },
        { name: 'apsr', kind: 'u32' },
      ],
      memories: [{ name: 'ram', byteLength: 4096 }],
    });
    const backing = createWasmBlockMemoryBacking(layout);
    const session = createWasmBlockSession(backing);
    session.compileAndRegisterBlock({
      entryPc: 0x100,
      fallthroughPc: 0x104,
      pcState: 'pc',
      steps,
    });

    backing.writeState('pc', 0x100);
    backing.writeState('r0', initR0);
    backing.writeState('apsr', initApsr);
    session.setCoreState(0, 0x100, 0n);

    // Preempt mid-loop after 10 instructions (5 iterations), check exact APSR materialization!
    const sliceRes = session.runCore(0, {
      budgetCycles: 10,
      deadlinePs: 1_000_000_000n,
    });
    const ref = makeReferenceRunner(
      new Map([
        [0x100, steps[0].body],
        [0x102, steps[1].body],
      ]),
      new Map([
        ['pc', 0x100],
        ['r0', initR0],
        ['apsr', initApsr],
      ]),
    );
    ref.stepUntilExit(10);

    assert.equal(sliceRes.exitReason, initR0 < 5 ? BB_EXIT_MISS : BB_EXIT_QUANTUM_DONE);
    assert.equal(backing.readState('r0'), ref.states.get('r0'));
    assert.equal(backing.readState('apsr'), ref.states.get('apsr'));
    assert.equal(backing.readState('pc'), ref.states.get('pc'));
    assert.equal(Number(sliceRes.timePs), ref.now);

    // Finish remaining iterations if small count and not yet finished
    if (initR0 >= 5 && initR0 <= 1000) {
      const doneRes = session.runCore(0, {
        budgetCycles: 10_000,
        deadlinePs: 1_000_000_000n,
      });
      ref.stepUntilExit(10_000);
      assert.equal(doneRes.exitReason, BB_EXIT_MISS);
      assert.equal(backing.readState('r0'), ref.states.get('r0'));
      assert.equal(backing.readState('apsr'), ref.states.get('apsr'));
      assert.equal(backing.readState('pc'), 0x104);
      assert.equal(doneRes.exitPc, 0x104);
      assert.equal(Number(doneRes.timePs), ref.now);
    }
  }
});

test('wasm-bb matches compileBody on VLDR.F64 + VMLA.F64 + VSTR.F64 + SUBS + BNE and canonical NaN', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
      { name: 'r1', kind: 'u32' },
      { name: 'r2', kind: 'u32' },
      { name: 'apsr', kind: 'u32' },
      { name: 'd0', kind: 'f64' },
      { name: 'd1', kind: 'f64' },
    ],
    memories: [{ name: 'ram', byteLength: 8192 }],
  });

  // Step A (0x200): VLDR.F64 d1, [r1]
  const vldr = makeStepBuilder();
  vldr.writeState('d1', vldr.load('loadF64le', 'ram', vldr.readState('r1')));
  vldr.elapse(vldr.cNum(4000));

  // Step B (0x202): d0 += d1 * 1.125; VSTR.F64 d0, [r2]
  const vmla = makeStepBuilder();
  const d0New = vmla.bin(
    'add',
    vmla.readState('d0'),
    vmla.bin('multiply', vmla.readState('d1'), vmla.cNum(1.125)),
  );
  vmla.writeState('d0', d0New);
  vmla.store('storeF64le', 'ram', vmla.readState('r2'), d0New);
  vmla.elapse(vmla.cNum(4000));

  const subsBne = makeSubsBneSteps({
    subsPc: 0x204,
    bnePc: 0x206,
    loopTargetPc: 0x200,
    fallthroughPc: 0x208,
  });

  const blockSteps = [
    { pc: 0x200, body: vldr.finish() },
    { pc: 0x202, body: vmla.finish() },
    ...subsBne,
  ];

  const backing = createWasmBlockMemoryBacking(layout);
  const ram = backing.guestMemories.get('ram');
  new DataView(ram.buffer, ram.byteOffset, ram.byteLength).setFloat64(64, 0.375, true);

  const session = createWasmBlockSession(backing);
  session.compileAndRegisterBlock({
    entryPc: 0x200,
    fallthroughPc: 0x208,
    pcState: 'pc',
    steps: blockSteps,
  });

  backing.writeState('pc', 0x200);
  backing.writeState('r0', 200);
  backing.writeState('r1', 64);
  backing.writeState('r2', 128);
  backing.writeState('apsr', 0x05555555);
  backing.writeState('d0', 1.5);
  backing.writeState('d1', 0);
  session.setCoreState(0, 0x200, 0n);

  const refRam = new Uint8Array(ram);
  const ref = makeReferenceRunner(
    new Map([
      [0x200, blockSteps[0].body],
      [0x202, blockSteps[1].body],
      [0x204, blockSteps[2].body],
      [0x206, blockSteps[3].body],
    ]),
    new Map([
      ['pc', 0x200],
      ['r0', 200],
      ['r1', 64],
      ['r2', 128],
      ['apsr', 0x05555555],
      ['d0', 1.5],
      ['d1', 0],
    ]),
    new Map([['ram', refRam]]),
  );

  const wasmRes = session.runCore(0, {
    budgetCycles: 10_000,
    deadlinePs: 1_000_000_000n,
  });
  ref.stepUntilExit(10_000);

  assert.equal(backing.readState('r0'), ref.states.get('r0'));
  assert.equal(backing.readState('d0'), ref.states.get('d0'));
  assert.equal(backing.readState('apsr'), ref.states.get('apsr'));
  assert.equal(wasmRes.exitPc, 0x208);
  assert.equal(Number(wasmRes.timePs), ref.now);
  assert.equal(
    new DataView(ram.buffer, ram.byteOffset, ram.byteLength).getFloat64(128, true),
    new DataView(refRam.buffer).getFloat64(128, true),
  );

  // Canonical NaN test for storeF32le and storeF64le
  const nanB = makeStepBuilder();
  nanB.store('storeF32le', 'ram', nanB.cNum(0), nanB.cNum(NaN));
  nanB.store('storeF64le', 'ram', nanB.cNum(8), nanB.cNum(NaN));
  nanB.elapse(nanB.cNum(4000));
  session.compileAndRegisterBlock({
    entryPc: 0x300,
    fallthroughPc: 0x304,
    pcState: 'pc',
    steps: [{ pc: 0x300, body: nanB.finish() }],
  });
  session.setCoreState(0, 0x300, 0n);
  session.runCore(0, { budgetCycles: 10, deadlinePs: 1_000_000n });
  const ramView = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  assert.equal(ramView.getUint32(0, true), 0x7fc00000);
  assert.equal(ramView.getUint32(8, true), 0x00000000);
  assert.equal(ramView.getUint32(12, true), 0x7ff80000);
});

test('wasm-bb enforces 4KB page tags, traps accurately, and supports dynamic block invalidation', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'addr', kind: 'u32' },
      { name: 'out', kind: 'u32' },
    ],
    memories: [{ name: 'mem', byteLength: 16384 }],
  });
  const backing = createWasmBlockMemoryBacking(layout);
  backing.setPageTag('mem', 0x0000, 4096, PAGE_TAG_RW_RAM);
  backing.setPageTag('mem', 0x1000, 4096, PAGE_TAG_CODE_EXEC);
  backing.setPageTag('mem', 0x2000, 4096, PAGE_TAG_MMIO);
  backing.setPageTag('mem', 0x3000, 4096, PAGE_TAG_SHARED_SYNC);

  const session = createWasmBlockSession(backing);

  const storeB = makeStepBuilder();
  storeB.store('store32le', 'mem', storeB.readState('addr'), storeB.cNum(0x12345678));
  storeB.elapse(storeB.cNum(4000));
  session.compileAndRegisterBlock({
    entryPc: 0x400,
    fallthroughPc: 0x404,
    pcState: 'pc',
    steps: [{ pc: 0x400, body: storeB.finish() }],
  });

  const loadB = makeStepBuilder();
  loadB.writeState('out', loadB.load('load32le', 'mem', loadB.readState('addr')));
  loadB.elapse(loadB.cNum(4000));
  session.compileAndRegisterBlock({
    entryPc: 0x500,
    fallthroughPc: 0x504,
    pcState: 'pc',
    steps: [{ pc: 0x500, body: loadB.finish() }],
  });

  // SMC store trap on CODE_EXEC page
  backing.writeState('addr', 0x1004);
  session.setCoreState(0, 0x400, 0n);
  let res = session.runCore(0, { budgetCycles: 5, deadlinePs: 100_000n });
  assert.equal(res.exitReason, BB_EXIT_TRAP_SMC);
  assert.equal(res.trapAddr, 0x1004);
  assert.equal(res.trapPageTag, PAGE_TAG_CODE_EXEC);
  assert.equal(res.trapMemoryIndex, 0);

  // SYNC store trap on SHARED_SYNC page
  backing.writeState('addr', 0x3000);
  session.setCoreState(0, 0x400, 0n);
  res = session.runCore(0, { budgetCycles: 5, deadlinePs: 100_000n });
  assert.equal(res.exitReason, BB_EXIT_TRAP_SYNC);
  assert.equal(res.trapPageTag, PAGE_TAG_SHARED_SYNC);
  assert.equal(res.trapMemoryIndex, 0);

  // MMIO load trap
  backing.writeState('addr', 0x2010);
  session.setCoreState(0, 0x500, 0n);
  res = session.runCore(0, { budgetCycles: 5, deadlinePs: 100_000n });
  assert.equal(res.exitReason, BB_EXIT_TRAP_MMIO);
  assert.equal(res.trapPageTag, PAGE_TAG_MMIO);
  assert.equal(res.trapMemoryIndex, 0);

  // UNMAPPED page fault & out-of-bounds fault
  backing.setPageTag('mem', 0x0000, 4096, PAGE_TAG_UNMAPPED);
  backing.writeState('addr', 0x10);
  session.setCoreState(0, 0x500, 0n);
  res = session.runCore(0, { budgetCycles: 5, deadlinePs: 100_000n });
  assert.equal(res.exitReason, BB_EXIT_TRAP_FAULT);
  assert.equal(res.trapMemoryIndex, 0);

  backing.writeState('addr', 20000);
  session.setCoreState(0, 0x500, 0n);
  res = session.runCore(0, { budgetCycles: 5, deadlinePs: 100_000n });
  assert.equal(res.exitReason, BB_EXIT_TRAP_FAULT);
  assert.equal(res.trapMemoryIndex, 0);

  // invalidateBlock recompilation
  assert.equal(session.invalidateBlock(0x500), true);
  assert.equal(session.hasBlock(0x500), false);
  backing.setPageTag('mem', 0x0000, 4096, PAGE_TAG_RW_RAM);
  const ram = backing.guestMemories.get('mem');
  new DataView(ram.buffer, ram.byteOffset, ram.byteLength).setUint32(0x10, 0xdeadbeef, true);
  backing.writeState('addr', 0x10);
  session.setCoreState(0, 0x500, 0n);
  res = session.runCore(0, {
    budgetCycles: 1,
    deadlinePs: 100_000n,
    resolveBlock: (pc) =>
      pc === 0x500
        ? {
            entryPc: 0x500,
            fallthroughPc: 0x504,
            pcState: 'pc',
            steps: [{ pc: 0x500, body: loadB.finish() }],
          }
        : undefined,
  });
  assert.equal(res.blocksCompiled, 1);
  assert.equal(backing.readState('out'), 0xdeadbeef);
});

test('wasm-bb normalizes terminal if/redirect blocks and enforces deadline', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
    ],
    memories: [{ name: 'ram', byteLength: 4096 }],
  });

  // Single step using `if (r0 > 1) { r0 -= 1? Wait: put decrement before if, then if (r0 !== 0) redirect(0x600, 4000) else elapse(4000) }`
  let id = 0;
  const r0 = id++;
  const one = id++;
  const r0New = id++;
  const zero = id++;
  const cond = id++;
  const tTarget = id++;
  const delay = id;
  const stepBody = {
    operations: [
      { kind: 'read', resource: 'state', name: 'r0', result: r0, type: { kind: 'number' } },
      { kind: 'constant', constant: num(1), result: one, type: { kind: 'number' } },
      {
        kind: 'binary',
        operator: 'subtract',
        left: r0,
        right: one,
        result: r0New,
        type: { kind: 'number' },
      },
      { kind: 'write', resource: 'state', name: 'r0', value: r0New },
      { kind: 'constant', constant: num(0), result: zero, type: { kind: 'number' } },
      {
        kind: 'binary',
        operator: 'notEqual',
        left: r0New,
        right: zero,
        result: cond,
        type: { kind: 'bool' },
      },
      { kind: 'constant', constant: num(0x600), result: tTarget, type: { kind: 'number' } },
      { kind: 'constant', constant: num(4000), result: delay, type: { kind: 'number' } },
      {
        kind: 'if',
        condition: cond,
        yes: { operations: [{ kind: 'redirect', target: tTarget, delay }] },
        no: { operations: [{ kind: 'elapse', duration: delay }] },
      },
    ],
  };

  const opt = optimizeWasmBasicBlock({
    entryPc: 0x600,
    fallthroughPc: 0x602,
    pcState: 'pc',
    steps: [{ pc: 0x600, body: stepBody }],
  });
  assert.equal(opt.ok, true);
  assert.equal(opt.block.exitTarget.kind, 'conditional');
  assert.equal(opt.block.selfPc, 0x600);

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing);
  session.registerBlock(compileWasmBasicBlock(opt.block, layout).block);

  backing.writeState('r0', 10);
  session.setCoreState(0, 0x600, 0n);
  const res = session.runCore(0, { budgetCycles: 100, deadlinePs: 16_000n });
  assert.equal(res.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res.timePs, 16_000n);
  assert.equal(backing.readState('r0'), 6);
});

test('wasm-bb selfLoop + APSR_T + Cortex-M fallthrough-then-if-branch matches compileBody', () => {
  // Build isa-cortex-m shape:
  // SUBS r0, #1 with APSR_T = 0x01000000 OR'd into apsr
  // BNE with writeState('pc', 0x104); if (Z == 0) { writeState('pc', 0x100) }; elapse(4000)
  const subs = makeStepBuilder();
  const r0Pre = subs.readState('r0');
  const one = subs.cNum(1);
  const diff = subs.bin('subtract', r0Pre, one);
  const r0New = subs.bin('shiftRightUnsigned', diff, subs.cNum(0));
  subs.writeState('r0', r0New);
  const apsrPre = subs.readState('apsr');
  const bit31 = subs.cNum(0x80000000);
  const zero = subs.cNum(0);
  const newN = subs.selConst(
    subs.cmp('notEqual', subs.bin('bitAnd', r0New, bit31), zero),
    0x80000000,
    0,
  );
  const newZ = subs.selConst(subs.cmp('equal', r0New, zero), 0x40000000, 0);
  const newC = subs.selConst(subs.cmp('greaterThanOrEqual', r0Pre, one), 0x20000000, 0);
  const ov = subs.bin('bitAnd', subs.bin('bitXor', r0Pre, one), subs.bin('bitXor', r0Pre, r0New));
  const newV = subs.selConst(
    subs.cmp('notEqual', subs.bin('bitAnd', ov, bit31), zero),
    0x10000000,
    0,
  );
  let apsr = subs.bin('bitAnd', apsrPre, subs.cNum(0x0fffffff));
  apsr = subs.bin('bitOr', apsr, newN);
  apsr = subs.bin('bitOr', apsr, newZ);
  apsr = subs.bin('bitOr', apsr, newC);
  apsr = subs.bin('bitOr', apsr, newV);
  apsr = subs.bin('bitOr', apsr, subs.cNum(0x01000000)); // APSR_T
  subs.writeState('apsr', apsr);
  subs.elapse(subs.cNum(4000));

  const bne = makeStepBuilder();
  bne.writeState('pc', bne.cNum(0x104));
  const zFlag = bne.cmp(
    'equal',
    bne.bin('bitAnd', bne.readState('apsr'), bne.cNum(0x40000000)),
    bne.cNum(0),
  );
  bne.ops.push({
    kind: 'if',
    condition: zFlag,
    yes: { operations: [{ kind: 'write', resource: 'state', name: 'pc', value: bne.cNum(0x100) }] },
    no: { operations: [] },
  });
  bne.elapse(bne.cNum(4000));

  const steps = [
    { pc: 0x100, cycles: 1, body: subs.finish() },
    { pc: 0x102, cycles: 1, body: bne.finish() },
  ];

  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
      { name: 'apsr', kind: 'u32' },
    ],
    memories: [{ name: 'ram', byteLength: 4096 }],
  });
  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });
  const compiled = session.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps,
  });
  assert.equal(compiled.selfPc, 0x100);
  assert.equal(compiled.stats.deferredWriteCount, 1);

  backing.writeState('pc', 0x100);
  backing.writeState('r0', 50);
  backing.writeState('apsr', 0x01000000);
  session.setCoreState(0, 0x100, 0n);

  const ref = makeReferenceRunner(
    new Map([
      [0x100, steps[0].body],
      [0x102, steps[1].body],
    ]),
    new Map([
      ['pc', 0x100],
      ['r0', 50],
      ['apsr', 0x01000000],
    ]),
  );

  // Mid-loop quantum preemption (20 cycles = 10 iterations)
  const mid = session.runCore(0, { budgetCycles: 20, deadlinePs: 1_000_000_000n });
  ref.stepUntilExit(20);
  assert.equal(mid.exitReason, BB_EXIT_QUANTUM_DONE);
  assert.equal(backing.readState('r0'), ref.states.get('r0'));
  assert.equal(backing.readState('apsr'), ref.states.get('apsr'));
  assert.equal(backing.readState('pc'), ref.states.get('pc'));
  assert.equal(Number(mid.timePs), ref.now);

  // Complete remaining iterations to 0x104
  const done = session.runCore(0, { budgetCycles: 1000, deadlinePs: 1_000_000_000n });
  ref.stepUntilExit(1000);
  assert.equal(done.exitReason, BB_EXIT_MISS);
  assert.equal(done.exitPc, 0x104);
  assert.equal(backing.readState('r0'), 0);
  assert.equal(backing.readState('apsr'), ref.states.get('apsr'));
  assert.equal(Number(done.timePs), ref.now);
});

test('wasm-bb deadline transition allows shorter next block before deadlinePs', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
    ],
    memories: [{ name: 'ram', byteLength: 4096 }],
  });

  // Block at 0x100 takes 12,000 ps and branches to 0x104
  const b1 = makeStepBuilder();
  b1.writeState('r0', b1.bin('add', b1.readState('r0'), b1.cNum(1)));
  b1.writeState('pc', b1.cNum(0x104));
  b1.elapse(b1.cNum(12000));

  // Block at 0x104 takes 4,000 ps and branches to 0x108
  const b2 = makeStepBuilder();
  b2.writeState('r0', b2.bin('add', b2.readState('r0'), b2.cNum(10)));
  b2.writeState('pc', b2.cNum(0x108));
  b2.elapse(b2.cNum(4000));

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });
  session.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps: [{ pc: 0x100, cycles: 3, body: b1.finish() }],
  });
  session.compileAndRegisterBlock({
    entryPc: 0x104,
    fallthroughPc: 0x108,
    pcState: 'pc',
    steps: [{ pc: 0x104, cycles: 1, body: b2.finish() }],
  });

  backing.writeState('pc', 0x100);
  backing.writeState('r0', 0);
  session.setCoreState(0, 0x100, 0n);

  // Deadline is 16_000 ps: b1 (12_000 ps) should NOT stop early for deadline since b2 (4_000 ps) fits!
  // After b2 finishes at 16_000 ps == deadlinePs, runCore exits with BB_EXIT_DEADLINE and exitPc=0x108.
  const res = session.runCore(0, { budgetCycles: 100, deadlinePs: 16_000n });
  assert.equal(res.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res.exitPc, 0x108);
  assert.equal(res.timePs, 16_000n);
  assert.equal(backing.readState('r0'), 11);
});

test('wasm-bb selfLoop promotes static-offset vfp memory slots across VMLA.F64 loop', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 1,
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
      { name: 'apsr', kind: 'u32' },
    ],
    memories: [{ name: 'vfp', byteLength: 256 }],
  });

  const vmla = makeStepBuilder();
  const d0 = vmla.load('loadF64le', 'vfp', vmla.cNum(0));
  const d1 = vmla.load('loadF64le', 'vfp', vmla.cNum(8));
  const d2 = vmla.load('loadF64le', 'vfp', vmla.cNum(16));
  vmla.store('storeF64le', 'vfp', vmla.cNum(0), vmla.bin('add', d0, vmla.bin('multiply', d1, d2)));
  vmla.elapse(vmla.cNum(4000));

  const steps = [
    { pc: 0x200, cycles: 1, body: vmla.finish() },
    ...makeSubsBneSteps({
      subsPc: 0x204,
      bnePc: 0x206,
      loopTargetPc: 0x200,
      fallthroughPc: 0x208,
    }),
  ];

  const backing = createWasmBlockMemoryBacking(layout);
  const vfpView = new DataView(
    backing.guestMemories.get('vfp').buffer,
    backing.guestMemories.get('vfp').byteOffset,
    256,
  );
  vfpView.setFloat64(0, 1.0, true);
  vfpView.setFloat64(8, 1.5, true);
  vfpView.setFloat64(16, 0.5, true);
  backing.writeState('pc', 0x200);
  backing.writeState('r0', 100);
  backing.writeState('apsr', 0);

  const session = createWasmBlockSession(backing, { selfLoop: true });
  const compiled = session.compileAndRegisterBlock({
    entryPc: 0x200,
    fallthroughPc: 0x208,
    pcState: 'pc',
    steps,
  });
  assert.equal(compiled.selfPc, 0x200);

  session.setCoreState(0, 0x200, 0n);
  // Preempt mid-loop at 15 cycles (5 iterations = 3 cycles * 5) and verify memory flush
  const mid = session.runCore(0, { budgetCycles: 15, deadlinePs: 1_000_000_000n });
  assert.equal(mid.exitReason, BB_EXIT_QUANTUM_DONE);
  assert.equal(vfpView.getFloat64(0, true), 1.0 + 5 * 0.75);
  assert.equal(backing.readState('r0'), 95);

  const done = session.runCore(0, { budgetCycles: 1000, deadlinePs: 1_000_000_000n });
  assert.equal(done.exitReason, BB_EXIT_MISS);
  assert.equal(done.exitPc, 0x208);
  assert.equal(vfpView.getFloat64(0, true), 1.0 + 100 * 0.75);
  assert.equal(backing.readState('r0'), 0);
});

test('wasm-bb supports mutable locals across if, trapCallNames, and per-core coreIndex isolation', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 2,
    states: [
      { name: 'c0_pc', kind: 'u32' },
      { name: 'c0_r0', kind: 'u32' },
      { name: 'c1_pc', kind: 'u32' },
      { name: 'c1_r0', kind: 'u32' },
    ],
    memories: [{ name: 'ram', byteLength: 4096 }],
  });

  // Core 0: local slot set inside if, then written to c0_r0; or trap if c0_r0 === 99
  const b0 = makeStepBuilder();
  const r0Val = b0.readState('c0_r0');
  const condTrap = b0.cmp('equal', r0Val, b0.cNum(99));
  const loc = b0.nextLocal();
  const locZero = b0.cNum(0);
  b0.ops.push({ kind: 'local', local: loc, initial: locZero, type: { kind: 'number' } });
  const cAdd = b0.cNum(7);
  b0.ops.push({
    kind: 'if',
    condition: condTrap,
    yes: { operations: [{ kind: 'call', name: '__wasmBbTrapMmio', args: [] }] },
    no: {
      operations: [{ kind: 'localWrite', local: loc, value: cAdd }],
    },
  });
  const readLoc = b0.ops.length + 100;
  b0.ops.push({ kind: 'localRead', local: loc, result: readLoc, type: { kind: 'number' } });
  b0.writeState('c0_r0', readLoc);
  b0.writeState('c0_pc', b0.cNum(0x104));
  b0.elapse(b0.cNum(4000));

  // Core 1 at the exact same entryPc=0x100 writes +100 to c1_r0
  const b1 = makeStepBuilder();
  b1.writeState('c1_r0', b1.bin('add', b1.readState('c1_r0'), b1.cNum(100)));
  b1.writeState('c1_pc', b1.cNum(0x104));
  b1.elapse(b1.cNum(4000));

  const backing = createWasmBlockMemoryBacking(layout);
  const s0 = createWasmBlockSession(backing, { coreIndex: 0, selfLoop: true });
  const s1 = createWasmBlockSession(backing, { coreIndex: 1, selfLoop: true });

  s0.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'c0_pc',
    trapCallNames: new Map([['__wasmBbTrapMmio', BB_EXIT_TRAP_MMIO]]),
    steps: [{ pc: 0x100, body: b0.finish() }],
  });
  s1.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'c1_pc',
    steps: [{ pc: 0x100, body: b1.finish() }],
  });

  // Core 0 normal execution
  backing.writeState('c0_pc', 0x100);
  backing.writeState('c0_r0', 1);
  backing.writeState('c1_pc', 0x100);
  backing.writeState('c1_r0', 5);
  s0.setCoreState(0, 0x100, 0n);
  s1.setCoreState(1, 0x100, 0n);

  const res0 = s0.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(res0.exitReason, BB_EXIT_MISS);
  assert.equal(backing.readState('c0_r0'), 7);
  assert.equal(res0.timePs, 4000n);

  // Core 1 independent block at same PC 0x100
  const res1 = s1.runCore(1, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(res1.exitReason, BB_EXIT_MISS);
  assert.equal(backing.readState('c1_r0'), 105);

  // Core 0 trap path leaves c0_r0 & time untouched
  backing.writeState('c0_pc', 0x100);
  backing.writeState('c0_r0', 99);
  s0.setCoreState(0, 0x100, 10_000n);
  const trapRes = s0.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(trapRes.exitReason, BB_EXIT_TRAP_MMIO);
  assert.equal(trapRes.exitPc, 0x100);
  assert.equal(trapRes.timePs, 10_000n);
  assert.equal(backing.readState('c0_r0'), 99);
});

test('wasm-bb runMultiCore schedules 3 staggered clocks with round-robin fairness', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 3,
    states: [
      { name: 'c0_pc', kind: 'u32' },
      { name: 'c0_r0', kind: 'i32' },
      { name: 'c1_pc', kind: 'u32' },
      { name: 'c1_r0', kind: 'i32' },
      { name: 'c2_pc', kind: 'u32' },
      { name: 'c2_r0', kind: 'i32' },
    ],
    memories: [{ name: 'sram', byteLength: 4096 }],
  });
  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });

  const makeLoopBlock = (coreIndex, cyclePs) => {
    const pcState = `c${coreIndex}_pc`;
    const r0State = `c${coreIndex}_r0`;
    const entryPc = 0x100 + coreIndex * 0x10;
    const b = makeStepBuilder();
    b.writeState(r0State, b.bin('add', b.readState(r0State), b.cNum(1)));
    b.writeState(pcState, b.cNum(entryPc));
    b.elapse(b.cNum(cyclePs));
    return {
      entryPc,
      fallthroughPc: entryPc + 4,
      pcState,
      steps: [{ pc: entryPc, body: b.finish() }],
    };
  };

  // Staggered periods matching 100 MHz + 2x250 MHz with staggered initial phases:
  // core 0: 10_000 ps starting at 0 ps -> ends at 200_000 ps (20 cycles)
  // core 1: 4_000 ps starting at 2_000 ps -> 49 cycles -> ends at 198_000 ps (next at 202_000 > 200_000)
  // core 2: 4_000 ps starting at 6_000 ps -> 48 cycles -> ends at 198_000 ps (next at 202_000 > 200_000)
  const periods = [10_000, 4_000, 4_000];
  const starts = [0n, 2_000n, 6_000n];
  for (let c = 0; c < 3; c++) {
    const entryPc = 0x100 + c * 0x10;
    backing.writeState(`c${c}_pc`, entryPc);
    backing.writeState(`c${c}_r0`, 0);
    session.setCoreState(c, entryPc, starts[c]);
    backing.view.setInt32(backing.coreContextOffset(c) + CORE_CYCLE_PS_OFFSET, periods[c], true);
  }

  const res = session.runMultiCore({
    activeCoreMask: 0b111,
    lastCore: 2,
    deadlinePs: 200_000n,
    quantumPs: 20_000n,
    resolveBlock: (coreIndex) => makeLoopBlock(coreIndex, periods[coreIndex]),
  });

  // First zero-progress boundary occurs when core 1 reaches 198_000 ps (remaining 2_000 < 4_000).
  // Core 0 ran [180_000 .. 200_000) in its preceding quantum slice because 180_000 < 182_000.
  assert.equal(res.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res.exitCore, 1);
  assert.equal(res.blocksCompiled, 3);
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(0) + CORE_TIME_PS_OFFSET, true),
    200_000n,
  );
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(1) + CORE_TIME_PS_OFFSET, true),
    198_000n,
  );

  // Core 1 cannot make further progress before 200_000 ps; exclude core 1 and finish core 2.
  const res2 = session.runMultiCore({
    activeCoreMask: 0b101,
    lastCore: res.lastCore,
    deadlinePs: 200_000n,
    quantumPs: 20_000n,
  });
  assert.equal(res2.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res2.exitCore, 2);
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(0) + CORE_TIME_PS_OFFSET, true),
    200_000n,
  );
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(2) + CORE_TIME_PS_OFFSET, true),
    198_000n,
  );

  // Exclude core 2 as well -> only core 0 left at 200_000 -> immediate BB_EXIT_DEADLINE
  const res3 = session.runMultiCore({
    activeCoreMask: 0b001,
    lastCore: res2.lastCore,
    deadlinePs: 200_000n,
    quantumPs: 20_000n,
  });
  assert.equal(res3.exitReason, BB_EXIT_DEADLINE);
  assert.equal(backing.readState('c0_r0'), 20);
  assert.equal(backing.readState('c1_r0'), 49);
  assert.equal(backing.readState('c2_r0'), 48);
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(0) + CORE_EXECUTED_CYCLES_OFFSET, true),
    20n,
  );
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(1) + CORE_EXECUTED_CYCLES_OFFSET, true),
    49n,
  );
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(2) + CORE_EXECUTED_CYCLES_OFFSET, true),
    48n,
  );
});

test('wasm-bb runMultiCore parks PAGE_TAG_SHARED_SYNC core until peer catches up', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 2,
    states: [
      { name: 'c0_pc', kind: 'u32' },
      { name: 'c0_r0', kind: 'i32' },
      { name: 'c1_pc', kind: 'u32' },
      { name: 'c1_r0', kind: 'i32' },
    ],
    memories: [
      { name: 'ram', byteLength: 4096, initialTag: PAGE_TAG_RW_RAM },
      { name: 'shared', byteLength: 4096, initialTag: PAGE_TAG_SHARED_SYNC },
    ],
  });
  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });

  // Core 0: step at 0x100 writes to RAM (+1) -> moves to 0x104;
  // step at 0x104 writes to shared sync memory (traps BB_EXIT_TRAP_SYNC at t=4000).
  const c0Step1 = makeStepBuilder();
  c0Step1.writeState('c0_r0', c0Step1.bin('add', c0Step1.readState('c0_r0'), c0Step1.cNum(1)));
  c0Step1.writeState('c0_pc', c0Step1.cNum(0x104));
  c0Step1.elapse(c0Step1.cNum(4_000));

  const c0Step2 = makeStepBuilder();
  c0Step2.store('store32le', 'shared', c0Step2.cNum(0x10), c0Step2.cNum(42));
  c0Step2.writeState('c0_pc', c0Step2.cNum(0x108));
  c0Step2.elapse(c0Step2.cNum(4_000));

  // Core 1: pure self-loop incrementing c1_r0 in 4_000 ps steps
  const c1Step = makeStepBuilder();
  c1Step.writeState('c1_r0', c1Step.bin('add', c1Step.readState('c1_r0'), c1Step.cNum(1)));
  c1Step.writeState('c1_pc', c1Step.cNum(0x200));
  c1Step.elapse(c1Step.cNum(4_000));

  session.compileAndRegisterBlock(
    {
      entryPc: 0x100,
      fallthroughPc: 0x104,
      pcState: 'c0_pc',
      steps: [{ pc: 0x100, body: c0Step1.finish() }],
    },
    0,
  );
  session.compileAndRegisterBlock(
    {
      entryPc: 0x104,
      fallthroughPc: 0x108,
      pcState: 'c0_pc',
      steps: [{ pc: 0x104, body: c0Step2.finish() }],
    },
    0,
  );
  session.compileAndRegisterBlock(
    {
      entryPc: 0x200,
      fallthroughPc: 0x204,
      pcState: 'c1_pc',
      steps: [{ pc: 0x200, body: c1Step.finish() }],
    },
    1,
  );

  backing.writeState('c0_pc', 0x100);
  backing.writeState('c0_r0', 0);
  backing.writeState('c1_pc', 0x200);
  backing.writeState('c1_r0', 0);
  session.setCoreState(0, 0x100, 0n);
  session.setCoreState(1, 0x200, 0n);
  backing.view.setInt32(backing.coreContextOffset(0) + CORE_CYCLE_PS_OFFSET, 4_000, true);
  backing.view.setInt32(backing.coreContextOffset(1) + CORE_CYCLE_PS_OFFSET, 4_000, true);

  const res = session.runMultiCore({
    activeCoreMask: 0b11,
    lastCore: 1,
    deadlinePs: 40_000n,
    quantumPs: 16_000n,
  });

  // Core 0 hit BB_EXIT_TRAP_SYNC at t=4000, parked until Core 1 caught up to exactly t=4000 (1 cycle).
  assert.equal(res.exitReason, BB_EXIT_TRAP_SYNC);
  assert.equal(res.exitCore, 0);
  assert.equal(res.exitPc, 0x104);
  assert.equal(res.trapPageTag, PAGE_TAG_SHARED_SYNC);
  assert.equal(res.trapAddr, 0x10);
  assert.equal(res.trapMemoryIndex, 1);
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(0) + CORE_TIME_PS_OFFSET, true),
    4_000n,
  );
  assert.equal(
    backing.view.getBigInt64(backing.coreContextOffset(1) + CORE_TIME_PS_OFFSET, true),
    4_000n,
  );
  assert.equal(backing.readState('c0_r0'), 1);
  assert.equal(backing.readState('c1_r0'), 1);
});

test('wasm-bb preserves nested pcState writes across structured if (Cortex-M bx lr)', () => {
  const layout = computeWasmBlockMemoryLayout({
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'lr', kind: 'u32' },
    ],
    memories: [{ name: 'sram', byteLength: 4096 }],
  });

  // Mirror Cortex-M `bx lr` lowered IR:
  //   writeState(pc, 0x102);
  //   if ((lr >>> 0) < 0xffffffe0) {
  //     writeState(pc, lr & ~1);
  //   } else {
  //     if ((lr & 0xf) === 1) { call(__wasmBbTrapMmio) } else { writeState(pc, lr & ~1) }
  //   }
  const b = makeStepBuilder();
  b.writeState('pc', b.cNum(0x102));
  const lr = b.readState('lr');
  const lrMasked = b.bin('bitAnd', lr, b.cNum(0xffff_fffe));
  const isNormal = b.cmp(
    'lessThan',
    b.bin('shiftRightUnsigned', lr, b.cNum(0)),
    b.cNum(0xffff_ffe0),
  );
  const isExcReturn = b.cmp('equal', b.bin('bitAnd', lr, b.cNum(0xf)), b.cNum(1));
  b.ops.push({
    kind: 'if',
    condition: isNormal,
    yes: {
      operations: [{ kind: 'write', resource: 'state', name: 'pc', value: lrMasked }],
    },
    no: {
      operations: [
        {
          kind: 'if',
          condition: isExcReturn,
          yes: { operations: [{ kind: 'call', name: '__wasmBbTrapMmio', args: [] }] },
          no: {
            operations: [{ kind: 'write', resource: 'state', name: 'pc', value: lrMasked }],
          },
        },
      ],
    },
  });
  b.elapse(b.cNum(4000));

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });
  session.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x102,
    pcState: 'pc',
    trapCallNames: new Map([['__wasmBbTrapMmio', BB_EXIT_TRAP_MMIO]]),
    steps: [{ pc: 0x100, body: b.finish() }],
  });

  // 1) Normal return: jumps to lr & ~1 (NOT fallthroughPc 0x102)
  backing.writeState('pc', 0x100);
  backing.writeState('lr', 0x205);
  session.setCoreState(0, 0x100, 0n);
  const normal = session.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(normal.exitReason, BB_EXIT_MISS);
  assert.equal(normal.exitPc, 0x204);
  assert.equal(backing.readState('pc'), 0x204);

  // 2) Exception return: traps MMIO cleanly with CORE_PC and pcState at entryPc
  backing.writeState('pc', 0x100);
  backing.writeState('lr', 0xffff_fff1);
  session.setCoreState(0, 0x100, 10_000n);
  const exc = session.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(exc.exitReason, BB_EXIT_TRAP_MMIO);
  assert.equal(exc.exitPc, 0x100);
  assert.equal(backing.readState('pc'), 0x100);
  assert.equal(
    backing.view.getInt32(backing.coreContextOffset(0) + CORE_PC_OFFSET, true) >>> 0,
    0x100,
  );
});

test('wasm-bb handles conditional partial pcState write inside one-armed if', () => {
  const layout = computeWasmBlockMemoryLayout({
    states: [
      { name: 'pc', kind: 'u32' },
      { name: 'r0', kind: 'u32' },
    ],
    memories: [{ name: 'sram', byteLength: 4096 }],
  });

  const b = makeStepBuilder();
  const r0 = b.readState('r0');
  const take = b.cmp('notEqual', r0, b.cNum(0));
  b.ops.push({
    kind: 'if',
    condition: take,
    yes: {
      operations: [
        { kind: 'write', resource: 'state', name: 'pc', value: b.cNum(0x300) },
        { kind: 'write', resource: 'state', name: 'r0', value: b.cNum(1) },
      ],
    },
  });
  b.elapse(b.cNum(4000));

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });
  session.compileAndRegisterBlock({
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps: [{ pc: 0x100, body: b.finish() }],
  });

  // Condition true -> jumps to 0x300
  backing.writeState('pc', 0x100);
  backing.writeState('r0', 5);
  session.setCoreState(0, 0x100, 0n);
  const taken = session.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(taken.exitReason, BB_EXIT_MISS);
  assert.equal(taken.exitPc, 0x300);
  assert.equal(backing.readState('pc'), 0x300);
  assert.equal(backing.readState('r0'), 1);

  // Condition false -> falls through to 0x104
  backing.writeState('pc', 0x100);
  backing.writeState('r0', 0);
  session.setCoreState(0, 0x100, 0n);
  const fall = session.runCore(0, { budgetCycles: 10, deadlinePs: 100_000n });
  assert.equal(fall.exitReason, BB_EXIT_MISS);
  assert.equal(fall.exitPc, 0x104);
  assert.equal(backing.readState('pc'), 0x104);
  assert.equal(backing.readState('r0'), 0);
});

test('wasm-bb runMultiCore realigns lagging core at nearest peer timestamp without flipping lastCore', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 3,
    states: [
      { name: 'c1_pc', kind: 'u32' },
      { name: 'c1_r0', kind: 'i32' },
      { name: 'c2_pc', kind: 'u32' },
      { name: 'c2_r0', kind: 'i32' },
    ],
    memories: [{ name: 'sram', byteLength: 4096 }],
  });
  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });

  const makeLoop = (coreIndex, cyclePs) => {
    const entryPc = 0x100 + coreIndex * 0x10;
    const b = makeStepBuilder();
    b.writeState(`c${coreIndex}_r0`, b.bin('add', b.readState(`c${coreIndex}_r0`), b.cNum(1)));
    b.writeState(`c${coreIndex}_pc`, b.cNum(entryPc));
    b.elapse(b.cNum(cyclePs));
    return {
      entryPc,
      fallthroughPc: entryPc + 4,
      pcState: `c${coreIndex}_pc`,
      steps: [{ pc: entryPc, body: b.finish() }],
    };
  };

  for (const c of [1, 2]) {
    backing.writeState(`c${c}_pc`, 0x100 + c * 0x10);
    backing.writeState(`c${c}_r0`, 0);
    backing.view.setInt32(backing.coreContextOffset(c) + CORE_CYCLE_PS_OFFSET, 4_000, true);
  }
  // Core 1 already at 4_000n, Core 2 lagging at 0n, lastCore = 1.
  // Core 2 must catch up only to 4_000n (not quantum-overshoot past Core 1), setting lastCore = 2
  // before both execute tied cycles cleanly and finish at 40_000n with lastCore = 2.
  session.setCoreState(1, 0x110, 4_000n);
  session.setCoreState(2, 0x120, 0n);

  const res = session.runMultiCore({
    activeCoreMask: 0b110,
    lastCore: 1,
    deadlinePs: 40_000n,
    quantumPs: 20_000n,
    resolveBlock: (coreIndex) => makeLoop(coreIndex, 4_000),
  });

  assert.equal(res.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res.lastCore, 2);
  assert.equal(backing.readState('c1_r0'), 9);
  assert.equal(backing.readState('c2_r0'), 10);
});

test('wasm-bb runMultiCore services PAGE_TAG_SHARED_SYNC and straddles in-Wasm across 3 staggered cores', () => {
  const layout = computeWasmBlockMemoryLayout({
    coreCount: 3,
    states: [
      { name: 'c0_pc', kind: 'u32' },
      { name: 'c0_r0', kind: 'u32' },
      { name: 'c0_r2', kind: 'u32' },
      { name: 'c1_pc', kind: 'u32' },
      { name: 'c1_r0', kind: 'u32' },
      { name: 'c1_r2', kind: 'u32' },
      { name: 'c2_pc', kind: 'u32' },
      { name: 'c2_r0', kind: 'u32' },
      { name: 'c2_r2', kind: 'u32' },
    ],
    memories: [{ name: 'sram', byteLength: 4096, initialTag: PAGE_TAG_SHARED_SYNC }],
  });

  const periods = [10_000, 4_000, 4_000];
  const starts = [0n, 0n, 2_000n];
  const iters = [3, 5, 4];

  const makeStepsForCore = (c) => {
    const cyclePs = periods[c];
    const base = 0x1000 + c * 0x100;
    const pcState = `c${c}_pc`;
    const r0State = `c${c}_r0`;
    const r2State = `c${c}_r2`;

    const s0 = makeStepBuilder();
    s0.writeState(r2State, s0.bin('subtract', s0.readState(r2State), s0.cNum(1)));
    s0.writeState(pcState, s0.cNum(base + 4));
    s0.elapse(s0.cNum(cyclePs));

    const s1 = makeStepBuilder();
    const loopMore = s1.cmp('notEqual', s1.readState(r2State), s1.cNum(0));
    s1.writeState(pcState, s1.selConst(loopMore, base, base + 8));
    s1.elapse(s1.cNum(cyclePs));

    const s2 = makeStepBuilder();
    s2.writeState(r0State, s2.load('load32le', 'sram', s2.cNum(0)));
    s2.writeState(pcState, s2.cNum(base + 12));
    s2.elapse(s2.cNum(cyclePs));

    const s3 = makeStepBuilder();
    s3.writeState(r0State, s3.bin('add', s3.readState(r0State), s3.cNum(c + 1)));
    s3.writeState(pcState, s3.cNum(base + 16));
    s3.elapse(s3.cNum(cyclePs));

    const s4 = makeStepBuilder();
    s4.store('store32le', 'sram', s4.cNum(0), s4.readState(r0State));
    s4.writeState(r2State, s4.cNum(iters[c]));
    s4.writeState(pcState, s4.cNum(base));
    s4.elapse(s4.cNum(cyclePs));

    const steps = [
      { pc: base, body: s0.finish() },
      { pc: base + 4, body: s1.finish() },
      { pc: base + 8, body: s2.finish() },
      { pc: base + 12, body: s3.finish() },
      { pc: base + 16, body: s4.finish() },
    ];
    return new Map([
      [base, { entryPc: base, fallthroughPc: base + 8, pcState, steps: steps.slice(0, 2) }],
      [base + 4, { entryPc: base + 4, fallthroughPc: base + 8, pcState, steps: steps.slice(1, 2) }],
      [
        base + 8,
        { entryPc: base + 8, fallthroughPc: base + 16, pcState, steps: steps.slice(2, 4) },
      ],
      [
        base + 12,
        { entryPc: base + 12, fallthroughPc: base + 16, pcState, steps: steps.slice(3, 4) },
      ],
      [
        base + 16,
        { entryPc: base + 16, fallthroughPc: base + 20, pcState, steps: steps.slice(4, 5) },
      ],
    ]);
  };

  const blocksByCore = [0, 1, 2].map(makeStepsForCore);

  // Strict chronological cycle-by-cycle reference model
  const runReferenceWindow = (refState, deadlinePs) => {
    while (true) {
      let bestCore = -1;
      let bestTime = deadlinePs;
      for (let off = 1; off <= 3; off++) {
        const c = (refState.lastCore + off) % 3;
        if (refState.timePs[c] < bestTime) {
          bestTime = refState.timePs[c];
          bestCore = c;
        }
      }
      if (bestCore < 0) return { exitCore: refState.lastCore, lastCore: refState.lastCore };
      if (bestTime + BigInt(periods[bestCore]) > deadlinePs) {
        return { exitCore: bestCore, lastCore: refState.lastCore };
      }
      const base = 0x1000 + bestCore * 0x100;
      const stepOff = (refState.pc[bestCore] - base) >>> 0;
      if (stepOff === 0) {
        refState.r2[bestCore] = (refState.r2[bestCore] - 1) >>> 0;
        refState.pc[bestCore] = base + 4;
      } else if (stepOff === 4) {
        refState.pc[bestCore] = refState.r2[bestCore] !== 0 ? base : base + 8;
      } else if (stepOff === 8) {
        refState.r0[bestCore] = refState.sram0 >>> 0;
        refState.pc[bestCore] = base + 12;
      } else if (stepOff === 12) {
        refState.r0[bestCore] = (refState.r0[bestCore] + bestCore + 1) >>> 0;
        refState.pc[bestCore] = base + 16;
      } else if (stepOff === 16) {
        refState.sram0 = refState.r0[bestCore] >>> 0;
        refState.r2[bestCore] = iters[bestCore];
        refState.pc[bestCore] = base;
      }
      refState.timePs[bestCore] += BigInt(periods[bestCore]);
      refState.lastCore = bestCore;
    }
  };

  const refState = {
    timePs: [...starts],
    pc: [0, 1, 2].map((c) => 0x1000 + c * 0x100),
    r0: [0, 0, 0],
    r2: [...iters],
    sram0: 0,
    lastCore: 2,
  };

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop: true });
  for (let c = 0; c < 3; c++) {
    const base = 0x1000 + c * 0x100;
    backing.writeState(`c${c}_pc`, base);
    backing.writeState(`c${c}_r0`, 0);
    backing.writeState(`c${c}_r2`, iters[c]);
    session.setCoreState(c, base, starts[c]);
    backing.view.setInt32(backing.coreContextOffset(c) + CORE_CYCLE_PS_OFFSET, periods[c], true);
  }

  const resolveBlock = (coreIndex, pc) => blocksByCore[coreIndex].get(pc);
  const resolveSingleStep = (coreIndex, pc) => {
    const blk = blocksByCore[coreIndex].get(pc);
    return blk ? { ...blk, fallthroughPc: blk.steps[0].pc + 4, steps: [blk.steps[0]] } : undefined;
  };

  const snapshot = () => {
    const sramRegion = layout.memoryByName.get('sram');
    return {
      sram0: backing.view.getUint32(sramRegion.dataOffset, true),
      timePs: [0, 1, 2].map((c) =>
        backing.view.getBigInt64(backing.coreContextOffset(c) + CORE_TIME_PS_OFFSET, true),
      ),
      pc: [0, 1, 2].map((c) => backing.readState(`c${c}_pc`)),
      r0: [0, 1, 2].map((c) => backing.readState(`c${c}_r0`)),
      r2: [0, 1, 2].map((c) => backing.readState(`c${c}_r2`)),
    };
  };

  // Window 1: compiles blocks and single steps on demand, finishes in one runMultiCore call
  const refW1 = runReferenceWindow(refState, 200_000n);
  const res1 = session.runMultiCore({
    activeCoreMask: 0b111,
    lastCore: 2,
    deadlinePs: 200_000n,
    quantumPs: 40_000n,
    resolveBlock,
    resolveSingleStep,
  });
  assert.equal(res1.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res1.exitCore, refW1.exitCore);
  assert.equal(res1.lastCore, refW1.lastCore);
  assert.deepEqual(snapshot(), {
    sram0: refState.sram0,
    timePs: refState.timePs,
    pc: refState.pc,
    r0: refState.r0,
    r2: refState.r2,
  });

  // Window 2 & 3: verify warm caches converge to 1 Wasm dispatch per window (0 JS trap exits)
  const refW2 = runReferenceWindow(refState, 400_000n);
  const res2 = session.runMultiCore({
    activeCoreMask: 0b111,
    lastCore: res1.lastCore,
    deadlinePs: 400_000n,
    quantumPs: 40_000n,
    resolveBlock,
    resolveSingleStep,
  });
  assert.equal(res2.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res2.exitCore, refW2.exitCore);
  assert.equal(res2.lastCore, refW2.lastCore);
  assert.deepEqual(snapshot(), {
    sram0: refState.sram0,
    timePs: refState.timePs,
    pc: refState.pc,
    r0: refState.r0,
    r2: refState.r2,
  });

  const refW3 = runReferenceWindow(refState, 800_000n);
  const res3 = session.runMultiCore({
    activeCoreMask: 0b111,
    lastCore: res2.lastCore,
    deadlinePs: 800_000n,
    quantumPs: 40_000n,
    resolveBlock,
    resolveSingleStep,
  });
  assert.equal(res3.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res3.exitCore, refW3.exitCore);
  assert.equal(res3.lastCore, refW3.lastCore);
  assert.equal(res3.dispatches, res3.blocksCompiled + 1);
  assert.deepEqual(snapshot(), {
    sram0: refState.sram0,
    timePs: refState.timePs,
    pc: refState.pc,
    r0: refState.r0,
    r2: refState.r2,
  });

  const refW4 = runReferenceWindow(refState, 1_600_000n);
  const res4 = session.runMultiCore({
    activeCoreMask: 0b111,
    lastCore: res3.lastCore,
    deadlinePs: 1_600_000n,
    quantumPs: 40_000n,
    resolveBlock,
    resolveSingleStep,
  });
  assert.equal(res4.exitReason, BB_EXIT_DEADLINE);
  assert.equal(res4.exitCore, refW4.exitCore);
  assert.equal(res4.lastCore, refW4.lastCore);
  assert.equal(res4.blocksCompiled, 0);
  assert.equal(res4.dispatches, 1);
  assert.deepEqual(snapshot(), {
    sram0: refState.sram0,
    timePs: refState.timePs,
    pc: refState.pc,
    r0: refState.r0,
    r2: refState.r2,
  });
});
