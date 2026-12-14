import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  computeWasmBlockMemoryLayout,
  createWasmBlockMemoryBacking,
  createWasmBlockSession,
  optimizeWasmBasicBlock,
} from '../dist/index.js';

function makeStepBuilder() {
  let id = 0;
  const ops = [];
  const nextId = () => id++;
  const cNum = (value) => {
    const r = nextId();
    ops.push({
      kind: 'constant',
      constant: { kind: 'number', value },
      result: r,
      type: { kind: 'number' },
    });
    return r;
  };
  const readState = (name) => {
    const r = nextId();
    ops.push({ kind: 'read', resource: 'state', name, result: r, type: { kind: 'number' } });
    return r;
  };
  const writeState = (name, value) => ops.push({ kind: 'write', resource: 'state', name, value });
  const bin = (operator, left, right, type = 'number') => {
    const r = nextId();
    ops.push({ kind: 'binary', operator, left, right, result: r, type: { kind: type } });
    return r;
  };
  const cmp = (operator, left, right) => bin(operator, left, right, 'bool');
  const selConst = (condition, yesConst, noConst) => {
    const r = nextId();
    const yRes = nextId();
    const nRes = nextId();
    ops.push({
      kind: 'select',
      condition,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: yesConst },
              result: yRes,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: yRes },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: noConst },
              result: nRes,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: nRes },
          ],
        },
      },
      result: r,
      type: { kind: 'number' },
    });
    return r;
  };
  const load = (kind, memName, offsetId) => {
    const r = nextId();
    ops.push({
      kind,
      memory: { kind: 'memory', name: memName },
      offset: offsetId,
      result: r,
      type: { kind: 'number' },
    });
    return r;
  };
  const store = (kind, memName, offsetId, valId) =>
    ops.push({ kind, memory: { kind: 'memory', name: memName }, offset: offsetId, value: valId });
  const elapse = (durationId) => ops.push({ kind: 'elapse', duration: durationId });
  return {
    ops,
    cNum,
    readState,
    writeState,
    bin,
    cmp,
    selConst,
    load,
    store,
    elapse,
    finish: () => ({ operations: ops }),
  };
}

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
  bne.writeState('pc', bne.selConst(cond, loopTargetPc, fallthroughPc));
  bne.elapse(bne.cNum(cyclePs));

  return [
    { pc: subsPc, body: subs.finish() },
    { pc: bnePc, body: bne.finish() },
  ];
}

function benchWorkload(name, input, totalIterations, setup, { selfLoop = false } = {}) {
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
      { name: 'd2', kind: 'f64' },
    ],
    memories: [
      { name: 'ram', byteLength: 64 * 1024 },
      { name: 'vfp', byteLength: 256 },
    ],
  });

  const opt = optimizeWasmBasicBlock(input);
  assert.equal(opt.ok, true);

  const backing = createWasmBlockMemoryBacking(layout);
  const session = createWasmBlockSession(backing, { selfLoop });
  session.compileAndRegisterBlock(input);

  const runOnce = () => {
    backing.writeState('pc', input.entryPc);
    backing.writeState('r0', totalIterations);
    backing.writeState('apsr', 0x0a5a5a5a);
    setup(backing);
    session.setCoreState(0, input.entryPc, 0n);
    backing.view.setBigInt64(backing.coreContextOffset(0) + 32, 0n, true);

    const t0 = performance.now();
    // Simulate 64 x 0.2ms (50,000 instructions/quantum) host slices
    const deadlinePs = 100_000_000_000n;
    while (true) {
      const res = session.runCore(0, { budgetCycles: 50_000, deadlinePs });
      if (res.exitPc === input.fallthroughPc) {
        const wallMs = performance.now() - t0;
        return { wallMs, res };
      }
      assert.equal(
        res.exitPc,
        input.entryPc,
        `Unexpected exitReason=${res.exitReason} pc=${res.exitPc}`,
      );
    }
  };

  // Warmup
  runOnce();

  const samples = [];
  let lastRes;
  for (let i = 0; i < 5; i++) {
    const r = runOnce();
    samples.push(r.wallMs);
    lastRes = r;
  }
  samples.sort((a, b) => a - b);
  const medianMs = samples[2];
  const totalInsts = totalIterations * input.steps.length;
  const mips = (totalInsts / (medianMs * 1000)).toFixed(2);
  assert.equal(backing.readState('r0'), 0);
  assert.equal(backing.readState('apsr'), 0x6a5a5a5a);
  assert.equal(Number(lastRes.res.executedCycles), totalInsts);

  console.log(
    `${name}: ${totalInsts.toLocaleString()} insts, hotOps=${opt.block.stats.hotOpCount}, deferredWrites=${opt.block.stats.deferredWriteCount}, median=${medianMs.toFixed(2)} ms (${mips} MIPS)`,
  );
  return Number(mips);
}

const m1 = benchWorkload(
  'subs_bne (selfLoop=0)',
  {
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps: makeSubsBneSteps({
      subsPc: 0x100,
      bnePc: 0x102,
      loopTargetPc: 0x100,
      fallthroughPc: 0x104,
    }),
  },
  1_600_000,
  () => {},
);

const vmlaReg = makeStepBuilder();
vmlaReg.writeState(
  'd0',
  vmlaReg.bin(
    'add',
    vmlaReg.readState('d0'),
    vmlaReg.bin('multiply', vmlaReg.readState('d1'), vmlaReg.readState('d2')),
  ),
);
vmlaReg.elapse(vmlaReg.cNum(4000));

const m2 = benchWorkload(
  'vmla_f64_reg_subs_bne (selfLoop=0)',
  {
    entryPc: 0x200,
    fallthroughPc: 0x206,
    pcState: 'pc',
    steps: [
      { pc: 0x200, body: vmlaReg.finish() },
      ...makeSubsBneSteps({
        subsPc: 0x202,
        bnePc: 0x204,
        loopTargetPc: 0x200,
        fallthroughPc: 0x206,
      }),
    ],
  },
  1_066_667,
  (backing) => {
    backing.writeState('d0', 1.0);
    backing.writeState('d1', 0.25);
    backing.writeState('d2', 0.5);
  },
);

const vldrStep = makeStepBuilder();
vldrStep.writeState('d1', vldrStep.load('loadF64le', 'ram', vldrStep.readState('r1')));
vldrStep.elapse(vldrStep.cNum(4000));

const vmlaMemStep = makeStepBuilder();
vmlaMemStep.writeState(
  'd0',
  vmlaMemStep.bin(
    'add',
    vmlaMemStep.readState('d0'),
    vmlaMemStep.bin('multiply', vmlaMemStep.readState('d1'), vmlaMemStep.readState('d2')),
  ),
);
vmlaMemStep.elapse(vmlaMemStep.cNum(4000));

const vstrStep = makeStepBuilder();
vstrStep.store('storeF64le', 'ram', vstrStep.readState('r2'), vstrStep.readState('d0'));
vstrStep.elapse(vstrStep.cNum(4000));

const m3 = benchWorkload(
  'vldr_vmla_vstr_subs_bne (selfLoop=0)',
  {
    entryPc: 0x300,
    fallthroughPc: 0x30a,
    pcState: 'pc',
    steps: [
      { pc: 0x300, body: vldrStep.finish() },
      { pc: 0x302, body: vmlaMemStep.finish() },
      { pc: 0x304, body: vstrStep.finish() },
      ...makeSubsBneSteps({
        subsPc: 0x306,
        bnePc: 0x308,
        loopTargetPc: 0x300,
        fallthroughPc: 0x30a,
      }),
    ],
  },
  640_000,
  (backing) => {
    const ram = backing.guestMemories.get('ram');
    new DataView(ram.buffer, ram.byteOffset, ram.byteLength).setFloat64(64, 0.25, true);
    backing.writeState('r1', 64);
    backing.writeState('r2', 128);
    backing.writeState('d0', 1.0);
    backing.writeState('d1', 0);
    backing.writeState('d2', 0.5);
  },
);

const vmlaVfp = makeStepBuilder();
const vd0 = vmlaVfp.load('loadF64le', 'vfp', vmlaVfp.cNum(0));
const vd1 = vmlaVfp.load('loadF64le', 'vfp', vmlaVfp.cNum(8));
const vd2 = vmlaVfp.load('loadF64le', 'vfp', vmlaVfp.cNum(16));
vmlaVfp.store(
  'storeF64le',
  'vfp',
  vmlaVfp.cNum(0),
  vmlaVfp.bin('add', vd0, vmlaVfp.bin('multiply', vd1, vd2)),
);
vmlaVfp.elapse(vmlaVfp.cNum(4000));

const vfpLoopInput = {
  entryPc: 0x400,
  fallthroughPc: 0x406,
  pcState: 'pc',
  steps: [
    { pc: 0x400, body: vmlaVfp.finish() },
    ...makeSubsBneSteps({
      subsPc: 0x402,
      bnePc: 0x404,
      loopTargetPc: 0x400,
      fallthroughPc: 0x406,
    }),
  ],
};

const setupVfp = (backing) => {
  const vfp = backing.guestMemories.get('vfp');
  const view = new DataView(vfp.buffer, vfp.byteOffset, vfp.byteLength);
  view.setFloat64(0, 1.0, true);
  view.setFloat64(8, 0.25, true);
  view.setFloat64(16, 0.5, true);
};

const m4 = benchWorkload(
  'vmla_f64_vfp_mem_subs_bne (selfLoop=0)',
  vfpLoopInput,
  1_066_667,
  setupVfp,
  {
    selfLoop: false,
  },
);

const m1Loop = benchWorkload(
  'subs_bne (selfLoop=1)',
  {
    entryPc: 0x100,
    fallthroughPc: 0x104,
    pcState: 'pc',
    steps: makeSubsBneSteps({
      subsPc: 0x100,
      bnePc: 0x102,
      loopTargetPc: 0x100,
      fallthroughPc: 0x104,
    }),
  },
  1_600_000,
  () => {},
  { selfLoop: true },
);

const m2Loop = benchWorkload(
  'vmla_f64_reg_subs_bne (selfLoop=1)',
  {
    entryPc: 0x200,
    fallthroughPc: 0x206,
    pcState: 'pc',
    steps: [
      { pc: 0x200, body: vmlaReg.finish() },
      ...makeSubsBneSteps({
        subsPc: 0x202,
        bnePc: 0x204,
        loopTargetPc: 0x200,
        fallthroughPc: 0x206,
      }),
    ],
  },
  1_066_667,
  (backing) => {
    backing.writeState('d0', 1.0);
    backing.writeState('d1', 0.25);
    backing.writeState('d2', 0.5);
  },
  { selfLoop: true },
);

const m3Loop = benchWorkload(
  'vldr_vmla_vstr_subs_bne (selfLoop=1)',
  {
    entryPc: 0x300,
    fallthroughPc: 0x30a,
    pcState: 'pc',
    steps: [
      { pc: 0x300, body: vldrStep.finish() },
      { pc: 0x302, body: vmlaMemStep.finish() },
      { pc: 0x304, body: vstrStep.finish() },
      ...makeSubsBneSteps({
        subsPc: 0x306,
        bnePc: 0x308,
        loopTargetPc: 0x300,
        fallthroughPc: 0x30a,
      }),
    ],
  },
  640_000,
  (backing) => {
    const ram = backing.guestMemories.get('ram');
    new DataView(ram.buffer, ram.byteOffset, ram.byteLength).setFloat64(64, 0.25, true);
    backing.writeState('r1', 64);
    backing.writeState('r2', 128);
    backing.writeState('d0', 1.0);
    backing.writeState('d1', 0);
    backing.writeState('d2', 0.5);
  },
  { selfLoop: true },
);

const m4Loop = benchWorkload(
  'vmla_f64_vfp_mem_subs_bne (selfLoop=1)',
  vfpLoopInput,
  1_066_667,
  setupVfp,
  {
    selfLoop: true,
  },
);

assert.ok(
  m1 > 0 && m2 > 0 && m3 > 0 && m4 > 0 && m1Loop > 0 && m2Loop > 0 && m3Loop > 0 && m4Loop > 0,
);
