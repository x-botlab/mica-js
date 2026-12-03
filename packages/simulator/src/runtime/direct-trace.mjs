// Record a guarded path through translated IR. Each trace must check every
// dependency and publication barrier before it commits any guest work.
export const decline = Symbol('unsupported direct trace');
const operators = {
  add: '+',
  subtract: '-',
  multiply: '*',
  lessThan: '<',
  lessThanOrEqual: '<=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  equal: '===',
  notEqual: '!==',
  bitAnd: '&',
  bitOr: '|',
  bitXor: '^',
  shiftLeft: '<<',
  shiftRight: '>>',
  shiftRightUnsigned: '>>>',
};
// Compile scalar operators only when recording a supported hot path.
const evaluate = new Map();
function literal(value) {
  if (typeof value !== 'boolean' && value !== null && !Number.isFinite(value)) throw decline;
  return { value, src: Object.is(value, -0) ? '(-0)' : String(value), constant: true };
}

function dirtyWords(slots) {
  const words = new Map();
  for (const slot of slots)
    words.set(slot >>> 5, (words.get(slot >>> 5) ?? 0) | (1 << (slot & 31)));
  return words;
}

export function recordPixelPath(jit, frame, start, loop) {
  return recordPath(jit, frame, start, loop ? 'pixel-loop' : 'pixel');
}

// Prove one stationary round. Only the service clock may change between rounds.
export function recordPollingPath(jit, frame, start) {
  return recordPath(jit, frame, start, 'poll');
}

function recordPath(jit, frame, start, mode) {
  const polling = mode === 'poll';
  const loop = mode !== 'pixel';
  const layout = jit.directLayout,
    state = new Map(),
    writes = new Map();
  let gramStore, gramInputs;
  const guards = new Set(),
    expressions = new Map(),
    prefix = [];
  const clockSlot = layout.states.get('cpuCyclePs');
  const pcSlot = layout.states.get(polling ? jit.options.pc : 'pc'),
    gram = layout.memories.get('gram');
  const pendingSlot = polling
    ? layout.states.get(jit.options.directTiming?.service?.elapsed ?? 'pendingPs')
    : undefined;
  const storedBanks = new Set();
  const sram = layout.memories.get('sram');
  const savedWords = new Map();
  let readsMemory = false;
  let elapsed = 0,
    work = 0;

  function expr(src, value, inputs = [], stateSlot, memoryBank) {
    if (!expressions.has(src)) {
      const name = 'v' + expressions.size;
      const result = { src: name, value };
      prefix.push({ line: `const ${name} = ${src};`, inputs, result, stateSlot, memoryBank });
      expressions.set(src, result);
    }
    return expressions.get(src);
  }
  function guard(src, ...inputs) {
    if (!guards.has(src)) {
      guards.add(src);
      prefix.push({ line: `if (!(${src})) return ${loop && !polling ? 'rounds' : '0'};`, inputs });
    }
  }
  function branch(v) {
    if (typeof v.value !== 'boolean') throw decline;
    if (!v.constant) guard(v.value ? v.src : '!' + v.src, v);
    return v.value;
  }
  function read(slot) {
    if (slot === undefined) throw decline;
    if (!state.has(slot)) {
      const value = frame.states[slot];
      if (typeof value !== 'boolean' && !Number.isFinite(value)) throw decline;
      const input = expr(`S[${slot}]`, value, [], slot);
      if (polling && slot === pendingSlot) input.clock = true;
      if (loop && (slot === clockSlot || typeof value === 'boolean')) {
        const sampled = literal(value);
        guard(`${input.src} === ${sampled.src}`, input);
        state.set(slot, sampled);
      } else state.set(slot, input);
    }
    return state.get(slot);
  }
  function write(slot, value) {
    if (
      slot === undefined ||
      !(typeof value.value === 'number' || typeof value.value === 'boolean')
    )
      throw decline;
    if (polling && value.clock && slot !== pendingSlot) throw decline;
    if (frame.blockedStates[slot >>> 5] & (1 << (slot & 31))) throw decline;
    state.set(slot, value);
    writes.set(slot, value);
  }

  // The path specializes stack addresses, not register values. An ordinary SRAM
  // read after a PUSH must either see the saved bytes or stay disjoint on replay.
  function forwardedLoad(offset, width) {
    for (const [at, word] of savedWords) {
      if (offset.value + width <= at) {
        if (!offset.constant) guard(`${offset.src} + ${width} <= ${at}`, offset);
      } else if (offset.value >= at + 4) {
        if (!offset.constant) guard(`${offset.src} >= ${at + 4}`, offset);
      } else {
        if (offset.value < at || offset.value + width > at + 4) throw decline;
        if (!offset.constant) guard(`${offset.src} === ${offset.value}`, offset);
        if (width === 4) return word;
        const shift = 8 * (offset.value - at);
        const mask = width === 1 ? 0xff : 0xffff;
        return expr(`((${word.src} >>> ${shift}) & ${mask})`, (word.value >>> shift) & mask, [
          word,
        ]);
      }
    }
  }
  // Each IR value carries its value on this sample and the expression for replay.
  // Shadow writes forward to later blocks and calls. Only the final commit touches F.
  function traceBody(body, args = [], depth = 0) {
    if (depth > 12) throw decline;
    const values = [],
      locals = [];
    function visit(region) {
      for (const op of region.operations) {
        if (++work > 10000) throw decline;
        const v = values[op.value];
        let result;
        switch (op.kind) {
          case 'constant':
            result = literal(op.constant.value);
            break;
          case 'read':
            if (op.resource === 'state') result = read(layout.states.get(op.name));
            else if (op.resource === 'const') result = literal(jit.instance.constants.get(op.name));
            else throw decline;
            break;
          case 'write':
            if (op.resource !== 'state') throw decline;
            write(layout.states.get(op.name), v);
            break;
          case 'parameter':
            result = args[op.index];
            break;
          case 'local':
            locals[op.local] = values[op.initial];
            break;
          case 'localRead':
            result = locals[op.local];
            break;
          case 'localWrite':
            locals[op.local] = v;
            break;
          case 'binary': {
            const a = values[op.left],
              b = values[op.right],
              token = operators[op.operator];
            if (!token) throw decline;
            let fn = evaluate.get(token);
            if (!fn) {
              fn = new Function('a', 'b', `return a ${token} b;`);
              evaluate.set(token, fn);
            }
            const n = fn(a.value, b.value);
            result =
              a.constant && b.constant
                ? literal(n)
                : expr(`(${a.src} ${token} ${b.src})`, n, [a, b]);
            if (polling && (a.clock || b.clock)) {
              // A clock expression is P + k. Its only allowed observations are
              // integer threshold comparisons, which can change truth once.
              if (token === '+' && !(a.clock && b.clock)) {
                result.clock = true;
                guard(
                  `Number.isSafeInteger(${a.src}) && Number.isSafeInteger(${b.src}) && ${a.src} >= 0 && ${b.src} >= 0 && ${result.src} <= Number.MAX_SAFE_INTEGER - windowPs`,
                  a,
                  b,
                  result,
                );
              } else if (a.clock && !b.clock && (token === '>=' || token === '<')) {
                guard(`Number.isSafeInteger(${b.src}) && ${b.src} >= 0`, b);
                prefix.push({
                  line: `if (${a.src} < ${b.src}) rounds = Math.min(rounds, Math.ceil((${b.src} - ${a.src}) / period));`,
                  inputs: [a, b],
                });
              } else throw decline;
            }
            break;
          }
          case 'unary': {
            const token = { negate: '-', not: '!', bitNot: '~' }[op.operator];
            if (!token || v.clock) throw decline;
            const n = token === '-' ? -v.value : token === '!' ? !v.value : ~v.value;
            result = v.constant ? literal(n) : expr(`(${token}${v.src})`, n, [v]);
            break;
          }
          case 'if': {
            const selected = branch(values[op.condition]) ? op.yes : op.no;
            const exit = selected && visit(selected);
            if (exit) return exit;
            break;
          }
          case 'select':
            result = visit((branch(values[op.condition]) ? op.yes : op.no).body).value;
            break;
          case 'and':
          case 'or':
            result =
              branch(values[op.left]) === (op.kind === 'and')
                ? visit(op.right.body).value
                : values[op.left];
            break;
          case 'yield':
            return { value: v };
          case 'returnValue':
            if (!depth) throw decline;
            return { value: v };
          case 'return':
            if (!depth) throw decline;
            return {};
          case 'optional':
            result = v;
            break;
          case 'isNone':
            if (v.clock) throw decline;
            result = v.constant
              ? literal(v.value === null)
              : expr(`${v.src} === null`, v.value === null, [v]);
            break;
          case 'nonNull':
            if (v.value === null) throw decline;
            if (!v.constant) guard(`${v.src} !== null`, v);
            result = v;
            break;
          case 'callValue':
          case 'call': {
            const fn = jit.functions?.get(op.name) ?? jit.instance.declarations.get(op.name);
            if (!fn || fn.kind !== 'function' || op.args.some((a) => a.kind !== 'value'))
              throw decline;
            result = traceBody(
              fn.body,
              op.args.map((a) => values[a.value]),
              depth + 1,
            );
            break;
          }
          case 'load8':
          case 'load16le':
          case 'load32le':
          case 'store8':
          case 'store32le':
          case 'store16le': {
            if (op.memory.kind !== 'memory') throw decline;
            const bank = layout.memories.get(op.memory.name),
              offset = values[op.offset];
            const view = frame.memoryViews[bank];
            const store = op.kind.startsWith('store');
            if (offset.clock || (store && v.clock)) throw decline;
            const width = op.kind.endsWith('8') ? 1 : op.kind.endsWith('32le') ? 4 : 2;
            if (
              !view ||
              !Number.isInteger(offset.value) ||
              offset.value < 0 ||
              offset.value > view.byteLength - width
            )
              throw decline;
            if (!offset.constant)
              guard(
                `Number.isInteger(${offset.src}) && ${offset.src} >= 0 && ${offset.src} <= ${view.byteLength - width}`,
                offset,
              );
            if (polling && store) {
              // PUSH/POP may repeatedly touch the same stack words. Require each
              // individual store to preserve every byte, including aliased loads.
              if (jit.instance.isCodeMemory(op.memory.name) || !Number.isSafeInteger(v.value))
                throw decline;
              const normalized =
                width === 4 ? `(${v.src} >>> 0)` : `(${v.src} & ${width === 1 ? 255 : 65535})`;
              guard(
                `Number.isSafeInteger(${v.src}) && V[${bank}].getUint${width * 8}(${offset.src}, true) === ${normalized}`,
                offset,
                v,
              );
              storedBanks.add(bank);
            } else if (op.kind === 'store32le' && bank === sram) {
              const at = offset.value;
              if (
                jit.instance.isCodeMemory(op.memory.name) ||
                at % 4 !== 0 ||
                (!savedWords.has(at) && savedWords.size >= 8) ||
                !Number.isSafeInteger(v.value)
              )
                throw decline;
              if (!offset.constant) guard(`${offset.src} === ${at}`, offset);
              if (!v.constant) guard(`Number.isSafeInteger(${v.src})`, v);
              const word = v.constant
                ? literal(v.value >>> 0)
                : expr(`(${v.src} >>> 0)`, v.value >>> 0, [v]);
              savedWords.set(at, word);
              storedBanks.add(bank);
            } else if (store) {
              if (op.kind !== 'store16le') throw decline;
              if (
                gramStore !== undefined ||
                bank !== gram ||
                jit.instance.isCodeMemory(op.memory.name) ||
                !Number.isSafeInteger(v.value)
              )
                throw decline;
              if (!v.constant) guard(`Number.isSafeInteger(${v.src})`, v);
              gramInputs = [offset, v];
              gramStore = `V[${gram}].setUint16(${offset.src}, ${v.src}, true);`;
              storedBanks.add(bank);
            } else {
              readsMemory = true;
              if (bank === gram && gramStore !== undefined) throw decline;
              if (bank === sram && savedWords.size) {
                result = forwardedLoad(offset, width);
                if (result) break;
              }
              const method = 'getUint' + width * 8;
              result = expr(
                `V[${bank}].${method}(${offset.src}, true)`,
                view[method](offset.value, true),
                [offset],
                undefined,
                bank,
              );
            }
            break;
          }
          case 'elapse': {
            // Only the terminal elapse of a complete model instruction is admitted.
            if (depth !== 0 || op !== body.operations.at(-1)) throw decline;
            const duration = values[op.duration];
            if (duration.clock || !Number.isSafeInteger(duration.value) || duration.value < 0)
              throw decline;
            if (!duration.constant) guard(`${duration.src} === ${duration.value}`, duration);
            elapsed += duration.value;
            break;
          }
          default:
            throw decline;
        }
        if (op.result !== undefined) {
          if (!result) throw decline;
          values[op.result] = result;
        }
      }
    }
    return visit(body)?.value;
  }

  let pc = start;
  // The LCD may enter the same GPIO service for several edges of one pixel.
  // Close the round at its original head; bound all other visits, including
  // zero-time services that never return to the caller.
  const seen = polling ? new Set() : undefined;
  for (let count = 0; count < (polling ? 18 : 32) && (!count || pc !== start); count++) {
    if (seen?.has(pc)) break;
    const entry = jit.cache.get(pc);
    if (
      !entry ||
      !jit.direct.session.has(pc) ||
      entry.polling ||
      entry.batch ||
      entry.loop ||
      entry.span ||
      jit.delays.has(pc) ||
      jit.polling.has(pc) ||
      jit.metadata?.delays.has(pc) ||
      jit.metadata?.polling.has(pc)
    )
      break;
    if (entry.body.operations.at(-1)?.kind !== 'elapse') break;
    seen?.add(pc);
    if (polling && entry.codeRegion?.memory !== jit.options.code) throw decline;
    write(pcSlot, literal(entry.nextPc));
    traceBody(entry.body);
    const next = state.get(pcSlot);
    pc = next.value;
    if (!Number.isFinite(pc)) throw decline;
    if (!loop && !next.constant && gramStore !== undefined)
      guard(`Number.isFinite(${next.src})`, next);
    // A single pixel ends at the latch. A repeating path follows the caller
    // back to its head.
    if (!loop && gramStore !== undefined) break;
    if (!next.constant) guard(`${next.src} === ${pc}`, next);
  }
  if (
    (loop && pc !== start) ||
    (polling ? !readsMemory : gramStore === undefined) ||
    elapsed <= 0 ||
    !Number.isSafeInteger(elapsed)
  )
    throw decline;
  const barrier = [],
    dirty = [];
  for (const [slots, mask, dirtyBank] of [
    [writes.keys(), 'blockedStates', 'stateDirty'],
    [storedBanks, 'blockedMemories', 'memoryDirty'],
  ]) {
    for (const [word, bits] of dirtyWords(slots)) {
      if (frame[mask][word] & bits) throw decline;
      barrier.push(`if (F.${mask}[${word}] & ${bits}) return 0;`);
      dirty.push(`F.${dirtyBank}[${word}] |= ${bits};`);
    }
  }
  if (polling) return emitPollingPath(elapsed, pendingSlot, writes, prefix, barrier, dirty);
  const commit = [gramStore, ...dirty];
  for (const [at, word] of savedWords)
    commit.push(`V[${sram}].setUint32(${at}, ${word.src}, true);`);
  for (const [slot, v] of writes) commit.push(`S[${slot}] = ${v.src};`);
  const fixed = [],
    varying = [];
  if (loop) {
    // Keep every guard, including bounds checks on otherwise unused loads.
    // Only values independent of this iteration's state and memory writes can move.
    const needed = new Set([...writes.values(), ...gramInputs, ...savedWords.values()]);
    const live = [];
    for (let i = prefix.length - 1; i >= 0; i--) {
      const op = prefix[i];
      if (op.result && !needed.has(op.result)) continue;
      for (const input of op.inputs) needed.add(input);
      live.push(op);
    }
    const invariants = new Set();
    for (const op of live.reverse()) {
      const stable =
        !writes.has(op.stateSlot) &&
        !storedBanks.has(op.memoryBank) &&
        op.inputs.every((input) => input.constant || invariants.has(input));
      if (stable && op.result) invariants.add(op.result);
      (stable ? fixed : varying).push(op.line);
    }
  } else for (const op of prefix) varying.push(op.line);
  const iteration = `${varying.join('\n')}
    ${commit.join('\n')}
    F.time += ${elapsed};`;
  const code = loop
    ? `let rounds=0;
    if (S[${layout.states.get('tickActive')}])
      end = Math.min(end, F.time + (S[${layout.states.get('tickPs')}] - S[${layout.states.get('pendingPs')}]));
    ${fixed.join('\n')}
    while (F.time + ${elapsed} < end && !S[${layout.states.get('serviceMask')}] &&
      (!S[${layout.states.get('tickActive')}] || S[${layout.states.get('pendingPs')}] + ${elapsed} < S[${layout.states.get('tickPs')}])) {
      ${iteration}
      rounds++;
    }
    return rounds;`
    : `if (F.time + ${elapsed} >= end) return 0;
    ${iteration}
    return 1;`;
  return new Function(
    'F',
    'end',
    `"use strict";
    const S=F.states, V=F.memoryViews;
    ${barrier.join('\n')}
    ${code}`,
  );
}

// Once all architectural state and all stored bytes are invariant at the head,
// induction permits O(1) repetition. Guard the one affine clock separately.
function emitPollingPath(elapsed, pendingSlot, writes, prefix, barrier, dirty) {
  const checks = prefix.map((op) => op.line);
  const clock = writes.get(pendingSlot);
  for (const [slot, v] of writes) {
    if (slot === pendingSlot) {
      if (!v.clock) throw decline;
      checks.push(`if (${v.src} !== S[${slot}] + period) return 0;`);
    } else checks.push(`if (!Object.is(S[${slot}], ${v.src})) return 0;`);
  }
  return new Function(
    'F',
    'end',
    `"use strict";
      const S = F.states, V = F.memoryViews, period = ${elapsed};
      const windowPs = end - F.time;
      if (!Number.isSafeInteger(F.time) || !Number.isSafeInteger(end) || windowPs <= period) return 0;
      let rounds = Math.floor((windowPs - 1) / period);
      ${barrier.join('\n')}
      ${checks.join('\n')}
      if (rounds < 2) return 0;
      const duration = rounds * period;
      ${clock ? `S[${pendingSlot}] += duration;` : ''}
      ${dirty.join('\n')}
      F.time += duration;
      return rounds;`,
  );
}

export function writesChipSelect(body) {
  for (const op of body.operations) {
    if (op.kind === 'write' && op.name === 'fusedWire18') return true;
    if (op.kind === 'if' && (writesChipSelect(op.yes) || (op.no && writesChipSelect(op.no))))
      return true;
  }
  return false;
}
