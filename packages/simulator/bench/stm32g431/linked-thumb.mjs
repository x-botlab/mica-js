// Experimental CPU for the STM32 benchmark's instruction and cycle contract.
// Quiet regions are decoded from current Flash. MMIO, exception handling and the
// instruction straddling an event stay with the original Builder model.
import { decodeThumb, ThumbDecodeError } from './cpu.mjs';
import { EXC_RETURN, FLASH_BASE, SRAM_BASE } from './constants.mjs';

const maxInstructions = 128;
const blockLimit = 16;
const conditions = [
  'z',
  '!z',
  'c',
  '!c',
  'n',
  '!n',
  'v',
  '!v',
  'c && !z',
  '!c || z',
  'n === v',
  'n !== v',
  '!z && n === v',
  'z || n !== v',
];
const nz = 'n = (value | 0) < 0; z = value === 0;';

function arithmetic(left, right, subtract, destination) {
  const overflow = subtract ? '(a ^ b) & (a ^ value)' : '(a ^ value) & (b ^ value)';
  return `a = ${left}; b = ${right}; value = (a ${subtract ? '-' : '+'} b) >>> 0;
    c = ${subtract ? 'a >= b' : 'a + b > 0xffffffff'}; v = ((${overflow}) | 0) < 0;
    ${nz} ${destination ? destination + ' = value;' : ''}`;
}

function memoryOp(i, flashBase, ramBase) {
  const read = i.kind === 'ld';
  const address = i.literal
    ? String(((i.pc + 4) & ~3) + i.imm)
    : `(r${i.rn} + ${i.rm === null ? i.imm : 'r' + i.rm}) >>> 0`;
  const width = i.width;
  const method = `${read ? 'get' : 'set'}${read && i.signed ? 'Int' : 'Uint'}${width * 8}`;
  const offset = (base) => `address - ${base}`;
  const valid = (base, bank) =>
    `address >= ${base} && address - ${base} <= ${bank}.byteLength - ${width}`;
  if (read)
    return `address = ${address};
    if (${valid(ramBase, 'ram')}) value = ram.${method}(${offset(ramBase)}, true);
    else if (${valid(flashBase, 'flash')}) value = flash.${method}(${offset(flashBase)}, true);
    else { EXIT_INSTRUCTION }
    r${i.rt} = value >>> 0;`;
  return `address = ${address}; if (!(${valid(ramBase, 'ram')})) { EXIT_INSTRUCTION }
    ram.${method}(${offset(ramBase)}, r${i.rt}, true); ramWritten = true;`;
}

export function lowerThumb(i, flashBase = FLASH_BASE, ramBase = SRAM_BASE) {
  if (i.itstate) return;
  const rd = 'r' + i.rd,
    rm = 'r' + i.rm;
  switch (i.kind) {
    case 'add-sub':
      if (i.mov) return `value = ${rd} = ${i.imm}; ${nz}`;
      return arithmetic(
        'r' + i.rn,
        i.rm === null ? i.imm : rm,
        i.sub || !i.withResult,
        i.withResult && rd,
      );
    case 'dp-reg': {
      if (i.dp === 8) return `value = (${rd} & ${rm}) >>> 0; ${nz}`;
      if (i.dp === 10) return arithmetic(rd, rm, true);
      const op = { 0: '&', 1: '^', 12: '|' }[i.dp];
      if (op) return `value = ${rd} = (${rd} ${op} ${rm}) >>> 0; ${nz}`;
      return;
    }
    case 'hi-mov':
      if (i.rd < 15 && i.rm < 15) return `${rd} = ${rm};`;
      return;
    case 'shift-imm': {
      if (!i.imm && i.shift === 0) return `value = ${rd} = ${rm}; ${nz}`;
      const left = i.shift === 0,
        amount = i.imm || 32;
      const carryBit = left ? 32 - amount : amount - 1;
      const shift = left ? '<<' : i.shift === 1 ? '>>>' : '>>';
      const expr = amount === 32 && i.shift === 1 ? '0' : `${rm} ${shift} ${Math.min(amount, 31)}`;
      return `c = ((${rm} >>> ${carryBit}) & 1) !== 0; value = ${rd} = (${expr}) >>> 0; ${nz}`;
    }
    case 'ld':
    case 'st':
      return memoryOp(i, flashBase, ramBase);
    case 'push':
    case 'pop': {
      if (i.registers.includes(15)) return;
      const push = i.kind === 'push',
        size = i.registers.length * 4;
      const accesses = i.registers.map((reg, k) =>
        push
          ? `ram.setUint32(address + ${k * 4}, r${reg}, true);`
          : `r${reg} = ram.getUint32(address + ${k * 4}, true);`,
      );
      return `address = (r13 - ${push ? size : 0}) >>> 0;
        if (address < ${ramBase} || address - ${ramBase} > ram.byteLength - ${size}) { EXIT_INSTRUCTION }
        address -= ${ramBase}; ${accesses.join('\n')}
        r13 = (r13 ${push ? '-' : '+'} ${size}) >>> 0; ${push ? 'ramWritten = true;' : ''}`;
    }
    case 'b':
    case 'b-cond':
      return '';
    case 'bl':
      return `r14 = ${i.nextPc | 1};`;
    case 'bx':
      if (i.rm < 15) return `if (${rm} === ${EXC_RETURN}) { EXIT_INSTRUCTION }`;
  }
}

// Explore both static successors. Indirect exits dispatch through the same
// compiled region if their target is a known leader, or return to the scheduler.
function compileRegion(code, start) {
  const pending = [start],
    leaders = new Set([start]),
    nodes = new Map();
  for (let cursor = 0; cursor < pending.length && nodes.size < maxInstructions; cursor++) {
    let pc = pending[cursor];
    while (!nodes.has(pc) && nodes.size < maxInstructions) {
      let i;
      try {
        i = decodeThumb(code, pc);
      } catch (error) {
        if (error instanceof ThumbDecodeError) break;
        throw error;
      }
      const source = lowerThumb(i);
      if (source === undefined) break;
      nodes.set(pc, { i, source });
      if (i.terminal) {
        const edges = [];
        if (i.target !== undefined) edges.push(i.target);
        if (i.kind === 'b-cond' || i.kind === 'bl') edges.push(i.nextPc);
        for (const edge of edges)
          if (!leaders.has(edge)) {
            leaders.add(edge);
            pending.push(edge);
          }
        break;
      }
      pc = i.nextPc;
    }
  }
  if (!nodes.size) return;
  const blocks = [];
  let block = [];
  for (const node of [...nodes.values()].sort((l, r) => l.i.pc - r.i.pc)) {
    const last = block.at(-1)?.i;
    if (
      !last ||
      leaders.has(node.i.pc) ||
      last.terminal ||
      last.nextPc !== node.i.pc ||
      block.length >= blockLimit
    ) {
      block = [];
      blocks.push(block);
    }
    block.push(node);
  }

  return emitThumbRegion(blocks);
}

// The full-board experiment supplies its existing indivisible instruction batches.
export function emitThumbRegion(blocks, banks) {
  const cases = blocks
    .map((group) => {
      const last = group.at(-1).i;
      const maxCycles = group.reduce((sum, { i }) => sum + i.cycles, 0);
      const lines = [`case ${group[0].i.pc}: if (cycles + ${maxCycles} >= budget) break run;`];
      let before = 0;
      for (const [index, { i, source }] of group.entries()) {
        const bail = `cycles += ${before}; issued += ${index}; pc = ${i.pc}; break run;`;
        lines.push(source.replaceAll('EXIT_INSTRUCTION', bail));
        before += i.cycles;
      }
      if (last.kind === 'b-cond') {
        lines.push(`if (${conditions[last.cond]}) { pc = ${last.target}; cycles += ${maxCycles}; }
        else { pc = ${last.nextPc}; cycles += ${maxCycles - last.cycles + 1}; }`);
      } else {
        const next = last.kind === 'bx' ? `(r${last.rm} & ~1) >>> 0` : (last.target ?? last.nextPc);
        lines.push(`pc = ${next}; cycles += ${maxCycles};`);
      }
      lines.push(`issued += ${group.length}; continue;`);
      return lines.join('\n');
    })
    .join('\n');
  const variables = [...new Set(cases.match(/\b(?:r\d+|[nzcv])\b/g) ?? [])];
  const read = (name) => banks?.read(name) ?? `host.read("${name}")`;
  const write = (name) => banks?.write(name) ?? `host.write("${name}", ${name});`;
  const load = variables.map((name) => `let ${name} = ${read(name)};`).join('\n');
  const flush = banks
    ? banks.flush(variables)
    : variables.map((name) => `if (${name} !== ${read(name)}) ${write(name)}`).join('\n');
  // All interpolated operands come from the decoder or the benchmark's validated bank layout.
  const run = new Function(
    'host',
    'flash',
    'ram',
    'pc',
    'budget',
    'stats',
    `"use strict";
    ${banks?.prelude ?? ''}
    ${load}
    let cycles = 0, issued = 0, ramWritten = false, value, a, b, address;
    run: while (true) { switch (pc) { ${cases} default: break run; } }
    if (issued === 0) return;
    ${flush}
    ${write('pc')}
    stats.issued += issued; stats.runs++; stats.ramWritten = ramWritten;
    return cycles;`,
  );
  return { run, entries: blocks.map(([{ i }]) => i.pc) };
}

export function linkedThumb(cyclePs) {
  let environment, generation;
  const routes = new Map();
  const stats = { regions: 0, issued: 0, runs: 0, ramWritten: false };
  return {
    attach(board) {
      const [jit] = board.jits;
      const instance = jit.instance;
      const flash = instance.memoryPlan('code'),
        ram = instance.memoryPlan('ram');
      const resources = [
        'pc',
        'n',
        'z',
        'c',
        'v',
        ...Array.from({ length: 15 }, (_, i) => 'r' + i),
      ].map((name) => instance.stateResources.get(name));
      resources.push(ram.slot);
      if (instance.isCodeMemory('ram')) throw new Error('Linked Thumb requires data-only SRAM');
      environment = { board, jit, flash, ram, resources };
    },
    decode({ pc, code, codeVersion }) {
      if (codeVersion !== generation) {
        routes.clear();
        generation = codeVersion;
      }
      if (!routes.has(pc)) {
        const region = compileRegion(code, pc);
        if (!region) return;
        stats.regions++;
        for (const entry of region.entries) if (!routes.has(entry)) routes.set(entry, region.run);
      }
      const run = routes.get(pc);
      return {
        resident: true,
        run(host) {
          const { board, jit, flash, ram, resources } = environment;
          if (
            !board.canContinueDirect(jit, board.time) ||
            !board.boundaryIsClean() ||
            resources.some((slot) => slot.subscribers.size) ||
            host.read('itstate') !== 0
          )
            return;
          const horizon = Math.min(
            board.executionEnd,
            board.events.time,
            board.time + board.cpuQuantum,
          );
          const cycles = run(
            host,
            flash.view,
            ram.view,
            pc,
            (horizon - board.time) / cyclePs,
            stats,
          );
          if (cycles === undefined) return;
          if (stats.ramWritten) jit.instance.memoryChanged('ram');
          return cycles * cyclePs;
        },
      };
    },
    profile() {
      const { regions, issued, runs } = stats;
      return { regions, issued, runs };
    },
  };
}
