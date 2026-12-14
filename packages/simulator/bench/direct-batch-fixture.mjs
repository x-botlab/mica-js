/** A tagged PC identifies one of three independent SUB, BNE and SRAM instructions. */
export const PERIODS_PS = [10_000, 4_000, 4_000];
export const FIRST_READY_PS = [0, 2_000, 6_000];
export const RELOAD = [255, 256, 256];
const INITIAL_REMAINING = [255, 193, 71];
const SUB = 0;
const BNE = 1;
const SRAM = 2;
const REWRITTEN_SUB = 3;
const SRAM_BASE = 0x20000000;
const CORES = [0, 1, 2];
const OPS = [SUB, BNE, SRAM];
const taggedPc = (core, pc) => core * OPS.length + pc;
const firmware = Uint8Array.from(CORES.flatMap(() => OPS));
const members = CORES.flatMap((core) => [taggedPc(core, SUB), taggedPc(core, BNE)]);
const summaryName = 'summarizeRegisterLoop';

function stateFields(types) {
  const { number, bool } = types;
  return Object.fromEntries([
    ...CORES.flatMap((core) => [
      ['remaining' + core, number],
      ['zero' + core, bool],
      ['corePc' + core, number],
      ['ready' + core, number],
    ]),
    ['lastCore', number],
  ]);
}

export function createDirectBatchFixture(api, modelApi, options = {}) {
  const {
    batchExecution = false,
    directBatchDiagnostics,
    execution = 'throughput',
    cpuQuantum,
    mark = 'none',
    reportStores = false,
    rewriteAt,
    observer,
    observePcFrom,
    observeSram = false,
    competitorAt,
    enableBatchAt,
  } = options;
  const { createDeviceBuilder, types } = modelApi;
  const { number } = types;
  const builder = createDeviceBuilder({ name: 'ThreeClockRegisterLoop' });
  const fields = stateFields(types);
  const initial = {
    lastCore: 2,
    ...Object.fromEntries(
      CORES.flatMap((core) => [
        ['remaining' + core, INITIAL_REMAINING[core]],
        ['zero' + core, false],
        ['corePc' + core, SUB],
        ['ready' + core, FIRST_READY_PS[core]],
      ]),
    ),
  };
  const read = (body, key) => body.readState(key, fields[key]);
  for (const [name, type] of Object.entries(fields))
    builder.state({ name, type, initial: initial[name] });
  builder.state({ name: 'pc', type: number, initial: 0 });
  builder.state({ name: 'rewritten', type: number, initial: 0 });
  builder.state({
    name: 'summaryEnabled',
    type: types.bool,
    initial: mark !== 'decline' && enableBatchAt === undefined,
  });
  if (enableBatchAt !== undefined) {
    builder.start((body) => {
      body.wait(enableBatchAt);
      body.writeState('summaryEnabled', true);
    });
  }
  builder.memory({ name: 'code', length: firmware.length });
  builder.memory({ name: 'sram', length: CORES.length * 4, public: true });
  if (reportStores) {
    builder.channel({ name: 'store', direction: 'output', type: number, capacity: 64 });
    builder.notification({ name: 'stored', direction: 'output' });
  }
  if (observer !== undefined || observePcFrom !== undefined) {
    const source = observePcFrom === undefined ? observer : 'watchedPc';
    if (observePcFrom !== undefined) {
      builder.state({ name: 'watchPc', type: types.bool, initial: false });
      builder.start((body) => {
        body.wait(observePcFrom);
        body.writeState('watchPc', true);
      });
      builder.derived({ name: 'watchedPc', type: number }, (body) => {
        body.if(
          body.readState('watchPc', types.bool),
          (observed) => observed.returnValue(observed.readState('pc', number)),
          (quiet) => quiet.returnValue(-1),
        );
      });
    }
    builder.channel({ name: 'observed', direction: 'output', type: number, capacity: 65_536 });
    builder.on({ name: 'watchState', sourcePath: [source] }, (body) => {
      const value =
        observePcFrom === undefined
          ? body.readState(source, number)
          : body.readDerived(source, number);
      body.send('observed', value);
    });
  }
  if (observeSram) {
    builder.derived({ name: 'sramWatch', type: number }, (body) =>
      body.returnValue(body.load32le('sram', 0)),
    );
    builder.on({ name: 'watchSram', sourcePath: ['sramWatch'] }, (body) => {
      body.readDerived('sramWatch', number);
    });
  }
  if (rewriteAt !== undefined) {
    builder.start((body) => {
      body.wait(rewriteAt);
      body.store8('code', 0, REWRITTEN_SUB);
    });
  }
  if (mark !== 'none') defineSummary(builder, types, fields);
  let context;
  let markingSupported = false;
  const effects = [];
  const cpu = {
    id: 'cpu',
    model: builder.finish(),
    create(device) {
      context = device;
      const binding = device.attachJit({
        entry: 'cpu',
        code: 'code',
        codeRegions: [{ memory: 'sram', base: SRAM_BASE, size: CORES.length * 4 }],
        pc: 'pc',
        translate(input, block) {
          const core = Math.floor(input.pc / OPS.length);
          const slot = input.pc % OPS.length;
          const op = input.code[input.pc - input.codeBase];
          const supported =
            core >= 0 &&
            core < CORES.length &&
            (op === slot || (slot === SUB && op === REWRITTEN_SUB));
          if (
            supported &&
            slot !== SRAM &&
            mark !== 'none' &&
            members.every((pc) => input.code[pc - input.codeBase] === pc % OPS.length)
          ) {
            markingSupported ||= typeof input.markDirectBatch === 'function';
            input.markDirectBatch?.({
              pc: input.pc,
              members: mark === 'unsupported' ? [...members, taggedPc(0, SRAM)] : members,
              summarize: summaryName,
            });
          }
          block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => {
            if (!supported) {
              body.stop();
              return;
            }
            let ownNextPc;
            if (slot === SUB) {
              const remaining = body.subtract(read(body, 'remaining' + core), 1);
              body.writeState('remaining' + core, remaining);
              body.writeState('zero' + core, body.equal(number, remaining, 0));
              ownNextPc = BNE;
              if (op === REWRITTEN_SUB)
                body.writeState('rewritten', body.add(body.readState('rewritten', number), 1));
            } else if (slot === BNE) {
              ownNextPc = body.select(
                number,
                read(body, 'zero' + core),
                () => SRAM,
                () => SUB,
              );
            } else {
              const count = body.add(body.load32le('sram', core * 4), 1);
              body.store32le('sram', core * 4, count);
              if (reportStores) {
                body.send('store', body.add(body.multiply(count, CORES.length), core));
                body.notify('stored');
              }
              body.writeState('remaining' + core, RELOAD[core]);
              ownNextPc = SUB;
            }
            const ready = read(body, 'ready' + core);
            const ownNextReady = body.add(ready, PERIODS_PS[core]);
            body.writeState('corePc' + core, ownNextPc);
            body.writeState('ready' + core, ownNextReady);
            body.writeState('lastCore', core);
            // Earliest ready time wins; ties scan from the core after this one.
            const first = (core + 1) % CORES.length;
            const second = (core + 2) % CORES.length;
            const firstAt = read(body, 'ready' + first);
            const secondAt = read(body, 'ready' + second);
            const firstBeforeSecond = body.lessThanOrEqual(firstAt, secondAt);
            const otherAt = body.min(firstAt, secondAt);
            const otherPc = body.select(
              number,
              firstBeforeSecond,
              (yes) => yes.add(taggedPc(first, 0), read(yes, 'corePc' + first)),
              (no) => no.add(taggedPc(second, 0), read(no, 'corePc' + second)),
            );
            const nextPc = body.select(
              number,
              body.lessThanOrEqual(otherAt, ownNextReady),
              () => otherPc,
              (no) => no.add(taggedPc(core, 0), ownNextPc),
            );
            body.redirect(nextPc, body.subtract(body.min(otherAt, ownNextReady), ready));
          });
          return block.finish();
        },
      });
      device.loadBytes('code', firmware);
      return {
        sync(batch) {
          for (const message of batch.outputs.store ?? [])
            effects.push(['store', message.time, message.value]);
          for (const message of batch.outputs.observed ?? [])
            effects.push(['observed', message.time, message.value]);
          if (batch.outputs.stored) effects.push(['notification', batch.outputs.stored.time]);
        },
        dispose: () => binding.dispose(),
      };
    },
  };
  const entries = [cpu];
  const instances = [{ id: 'cpu', type: 'cpu' }];
  if (competitorAt !== undefined) {
    const competitor = createDeviceBuilder({ name: 'SameTimeEvent' });
    competitor.channel({ name: 'event', direction: 'output', type: number, capacity: 8 });
    competitor.start((body) => {
      body.wait(competitorAt);
      body.send('event', 1);
    });
    entries.push({
      id: 'competitor',
      model: competitor.finish(),
      create() {
        return {
          sync(batch) {
            for (const message of batch.outputs.event ?? [])
              effects.push(['event', message.time, message.value]);
          },
          dispose() {},
        };
      },
    });
    instances.push({ id: 'competitor', type: 'competitor' });
  }
  const board = api.createBoard(
    api.createDeviceLibrary(entries),
    { instances, nets: [] },
    {
      execution,
      batchExecution,
      ...(directBatchDiagnostics === undefined ? {} : { directBatchDiagnostics }),
      ...(cpuQuantum === undefined ? {} : { cpuQuantum }),
    },
  );
  return {
    board,
    effects,
    get markingSupported() {
      return markingSupported;
    },
    snapshot() {
      return Object.fromEntries(
        [...Object.keys(fields), 'pc', 'rewritten'].map((name) => [
          name,
          context.debug.readState(name),
        ]),
      );
    },
    controller() {
      return context.debug.getJitController('cpu');
    },
    counters() {
      const bytes = Uint8Array.from(context.memory.sram);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return CORES.map((core) => view.getUint32(core * 4, true));
    },
    dispose: () => board.dispose(),
  };
}

export function expectedCounters(targetPs) {
  return expectedInstructions(targetPs).map((instructions, core) => {
    const first = 2 * INITIAL_REMAINING[core] + 1;
    return instructions < first
      ? 0
      : 1 + Math.floor((instructions - first) / (2 * RELOAD[core] + 1));
  });
}

export function expectedInstructions(targetPs) {
  return CORES.map((core) =>
    Math.max(0, Math.ceil((targetPs - FIRST_READY_PS[core]) / PERIODS_PS[core])),
  );
}

/** Closed form for verifying hardware progress independently of the summary. */
export function expectedCoreStates(targetPs) {
  return expectedInstructions(targetPs).map((total, core) => {
    const firstStore = 2 * INITIAL_REMAINING[core] + 1;
    const reloaded = total >= firstStore;
    const start = reloaded ? RELOAD[core] : INITIAL_REMAINING[core];
    const steps = reloaded ? (total - firstStore) % (2 * start + 1) : total;
    const remaining = start - Math.ceil(steps / 2);
    return {
      remaining,
      zero: remaining === 0 || (reloaded && steps === 0),
      corePc: steps === 2 * start ? SRAM : steps % 2,
      ready: FIRST_READY_PS[core] + total * PERIODS_PS[core],
    };
  });
}

/**
 * Build the repeating issue order once. A unique issue pins the rotor, so later
 * ties have the same order in every phase. Decline during startup, while the
 * independent initial ready times can still skip positions on this grid.
 */
function phaseSchedule(periods, ready) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const length = periods.reduce((a, b) => (a / gcd(a, b)) * b);
  if (periods.reduce((sum, period) => sum + length / period, 0) > 64)
    throw new Error('fixture clock phase exceeds 64 issue positions');
  const groups = new Map();
  for (const core of CORES) {
    for (let at = ready[core] % periods[core]; at < length; at += periods[core]) {
      if (!groups.has(at)) groups.set(at, []);
      groups.get(at).push(core);
    }
  }
  const sorted = [...groups].sort(([a], [b]) => a - b);
  const anchor = sorted.findIndex(([, due]) => due.length === 1);
  if (anchor < 0) throw new Error('fixture clock phase has no unique issue');
  const anchorAt = sorted[anchor][0];
  const startPs = anchorAt + Math.ceil((Math.max(...ready) - anchorAt) / length) * length;
  const ordered = sorted.slice(anchor).concat(sorted.slice(0, anchor));
  let lastCore = 0;
  const rows = ordered.map(([phase, due]) => {
    const row = { phase, previous: lastCore, order: [] };
    for (let step = 1; step <= CORES.length; step++) {
      const core = (lastCore + step) % CORES.length;
      if (due.includes(core)) row.order.push(core);
    }
    lastCore = row.order.at(-1);
    return row;
  });
  rows[0].previous = lastCore;
  return { length, startPs, rows };
}

function defineSummary(builder, types, fields) {
  const { number, bool } = types;
  const record = builder.record({
    name: 'SchedulerUpdates',
    fields: { nextAtPs: number, nextPc: number, instructions: number, ...fields },
  });
  const { length, startPs, rows } = phaseSchedule(PERIODS_PS, FIRST_READY_PS);
  builder.pureFn(
    {
      name: summaryName,
      params: [
        { name: 'nowPs', type: number },
        { name: 'endExclusivePs', type: number },
        { name: 'entryPc', type: number },
      ],
      returns: types.optional(record),
    },
    (b, { nowPs, endExclusivePs }) => {
      b.if(b.not(b.readState('summaryEnabled', bool)), (disabled) => disabled.returnValue(null));
      b.if(b.lessThan(nowPs, startPs), (early) => early.returnValue(null));
      const ready = CORES.map((core) => b.readState('ready' + core, number));
      const remaining = CORES.map((core) => b.readState('remaining' + core, number));
      const pc = CORES.map((core) => b.readState('corePc' + core, number));
      const onBranch = pc.map((value) => b.equal(number, value, BNE));
      const stepsToStore = CORES.map((core) =>
        b.select(
          number,
          b.equal(number, pc[core], SRAM),
          () => 0,
          (live) =>
            live.add(
              live.multiply(remaining[core], 2),
              live.select(
                number,
                onBranch[core],
                () => 1,
                () => 0,
              ),
            ),
        ),
      );
      const memoryAt = CORES.map((core) =>
        b.add(ready[core], b.multiply(stepsToStore[core], PERIODS_PS[core])),
      );
      // Leave an ordinary issue strictly before the host limit so any wait or
      // in-flight continuation at the limit is produced by the original IR.
      const lastBeforeEnd = CORES.map((core) => {
        const period = PERIODS_PS[core];
        const beforeEnd = b.subtract(b.subtract(endExclusivePs, 1), ready[core]);
        return b.add(ready[core], b.multiply(b.floor(b.divide(beforeEnd, period)), period));
      }).reduce((a, c) => b.max(a, c));
      const nextAtPs = memoryAt.reduce((a, c) => b.min(a, c), lastBeforeEnd);
      b.if(b.lessThanOrEqual(nextAtPs, nowPs), (short) => short.returnValue(null));

      // At the cut time fold only the prefix that precedes the first SRAM
      // instruction in rotor order. Otherwise leave the whole group ordinary.
      const phase = b.remainder(nextAtPs, length);
      const nextCore = b.local(number, 0);
      const lastCore = b.local(number, 0);
      const includeAtCut = b.local(number, 0);
      for (const { phase: offset, previous, order } of rows) {
        b.if(b.equal(number, phase, offset), (row) => {
          row.setLocal(nextCore, order[0]);
          row.setLocal(lastCore, previous);
          for (let rank = order.length - 1; rank > 0; rank--) {
            const core = order[rank];
            row.if(row.equal(number, memoryAt[core], nextAtPs), (cut) => {
              cut.setLocal(nextCore, core);
              cut.setLocal(lastCore, order[rank - 1]);
              cut.setLocal(
                includeAtCut,
                order.slice(0, rank).reduce((mask, i) => mask | (1 << i), 0),
              );
            });
          }
          if (order.length > 1) {
            row.if(row.equal(number, memoryAt[order[0]], nextAtPs), (cut) => {
              cut.setLocal(nextCore, order[0]);
              cut.setLocal(lastCore, previous);
              cut.setLocal(includeAtCut, 0);
            });
          }
        });
      }

      let instructions = b.constant(number, 0);
      const updated = { lastCore: b.getLocal(lastCore) };
      const corePc = [];
      for (const core of CORES) {
        const period = PERIODS_PS[core];
        const span = b.subtract(nextAtPs, ready[core]);
        const past = b.max(0, b.floor(b.divide(b.add(span, period - 1), period)));
        const atCut = b.select(
          number,
          b.notEqual(number, b.bitAnd(b.getLocal(includeAtCut), 1 << core), 0),
          () => 1,
          () => 0,
        );
        const count = b.add(past, atCut);
        const subtracts = b.floor(
          b.divide(
            b.add(
              count,
              b.select(
                number,
                onBranch[core],
                () => 0,
                () => 1,
              ),
            ),
            2,
          ),
        );
        const left = b.subtract(remaining[core], subtracts);
        const nextPc = b.select(
          number,
          b.equal(number, count, stepsToStore[core]),
          () => SRAM,
          (loop) => loop.remainder(loop.add(pc[core], count), 2),
        );
        corePc.push(nextPc);
        updated['corePc' + core] = nextPc;
        updated['remaining' + core] = left;
        updated['ready' + core] = b.add(ready[core], b.multiply(count, period));
        updated['zero' + core] = b.select(
          bool,
          b.equal(number, subtracts, 0),
          (unchanged) => unchanged.readState('zero' + core, bool),
          (changed) => changed.equal(number, left, 0),
        );
        instructions = b.add(instructions, count);
      }
      const resumeCore = b.getLocal(nextCore);
      const nextPc = b.select(
        number,
        b.equal(number, resumeCore, 0),
        () => corePc[0],
        (other) =>
          other.select(
            number,
            other.equal(number, resumeCore, 1),
            (one) => one.add(taggedPc(1, 0), corePc[1]),
            (two) => two.add(taggedPc(2, 0), corePc[2]),
          ),
      );
      b.returnValue(b.optional(b.record(record, { nextAtPs, nextPc, instructions, ...updated })));
    },
  );
}
