// Record a guarded path through translated IR. Each trace must check every
// dependency and publication barrier before it commits any guest work.
export const defaultTracePolicy = Object.freeze({
  samplePs: 1_000_000_000,
  reviewPs: 25_000_000_000,
  retryPs: 250_000_000_000,
  activeWrites: 4096,
  activeWindows: 2,
  hotVisits: 64,
  maxPollingHeads: 4,
  missLimit: 32,
  reviewCalls: 4096,
  refillPs: 5_000_000_000,
  recordingBudget: 4,
  maxRecordings: 48,
  maxRetryVisits: 1021,
  retireAfterRecordings: 16,
  callsPerRound: 4,
  minRoundsPerHit: 2,
  maxPaths: 10,
  maxBlocks: 32,
  maxOperations: 10000,
  maxCallDepth: 12,
});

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
function intFlags(value, exprObj) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value >>> 0 === value) exprObj.u32 = true;
    if ((value | 0) === value) exprObj.i32 = true;
  }
  return exprObj;
}

function literal(value) {
  if (typeof value === 'string')
    return {
      value,
      src: JSON.stringify(value)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029'),
      constant: true,
    };
  if (typeof value !== 'boolean' && value !== null && !Number.isFinite(value)) throw decline;
  return intFlags(value, {
    value,
    src: Object.is(value, -0) ? '(-0)' : String(value),
    constant: true,
  });
}

function constantLiteral(constant) {
  if (constant.kind === 'enum') return literal(constant.member);
  if (constant.kind === 'none') return literal(null);
  return literal(constant.value);
}

function dirtyWords(slots) {
  const words = new Map();
  for (const slot of slots)
    words.set(slot >>> 5, (words.get(slot >>> 5) ?? 0) | (1 << (slot & 31)));
  return words;
}

export function recordWritePath(jit, frame, start, loop, policy = defaultTracePolicy) {
  return recordPath(jit, frame, start, loop ? 'write-loop' : 'write', policy);
}

export function recordLoopPath(jit, frame, start, policy = defaultTracePolicy) {
  return recordPath(jit, frame, start, 'loop', policy);
}

const negateOp = {
  '<': '>=',
  '>=': '<',
  '<=': '>',
  '>': '<=',
  '===': '!==',
  '!==': '===',
};

// Prove one stationary round. Only the service clock (and optional single induction counter) may change between rounds.
export function recordPollingPath(jit, frame, start, policy = defaultTracePolicy) {
  const elapsed = jit.traceHints?.timing?.elapsed ?? jit.options.directTiming?.service?.elapsed;
  return recordPath(jit, frame, start, 'poll', policy, jit.directLayout.states.get(elapsed));
}

function recordPath(jit, frame, start, mode, policy, pendingSlot, induction) {
  // A model with a callable admission predicate needs ordinary dispatch to re-evaluate it.
  if (jit.options.directTiming?.blocked) throw decline;
  const polling = mode === 'poll';
  const loop = mode !== 'write';
  const requireDestination = mode === 'write' || mode === 'write-loop';
  const layout = jit.directLayout,
    state = new Map(),
    writes = new Map();
  const stores = [];
  let writesDestination = false;
  const guards = new Set(),
    expressions = new Map(),
    prefix = [];
  const hints = jit.traceHints;
  const clockSlot = layout.states.get(hints?.timing?.cycle);
  const pcSlot = layout.states.get(jit.options.pc);
  const destination = layout.memories.get(hints?.writes?.destination);
  const storedBanks = new Set();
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
      prefix.push({ line: `if (!(${src})) return 0;`, guardExpr: src, inputs });
    }
  }
  function guardSafe(v) {
    if (!Number.isSafeInteger(v.value)) throw decline;
    if (!v.constant) guard(`Number.isSafeInteger(${v.src})`, v);
  }
  function boundSafe(v) {
    const d = v.indStep;
    if (!d) return;
    if (!Number.isSafeInteger(d)) throw decline;
    guardSafe(v);
    if (d > 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((Number.MAX_SAFE_INTEGER - Math.max(0, ${v.src})) / ${d}) + 1);`,
        inputs: [v],
      });
    } else {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((Math.min(0, ${v.src}) - Number.MIN_SAFE_INTEGER) / ${-d}) + 1);`,
        inputs: [v],
      });
    }
  }
  function boundInterval(v, lo, hi) {
    if (!Number.isSafeInteger(v.value) || v.value < lo || v.value > hi) throw decline;
    guard(`Number.isSafeInteger(${v.src}) && ${v.src} >= ${lo} && ${v.src} <= ${hi}`, v);
    const d = v.indStep;
    if (!d) return;
    if (d > 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((${hi} - ${v.src}) / ${d}) + 1);`,
        inputs: [v],
      });
    } else {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((${v.src} - ${lo}) / ${-d}) + 1);`,
        inputs: [v],
      });
    }
  }
  function constSignBit(v) {
    if (v.clock) throw decline;
    if (v.bitOp) {
      const left = constSignBit(v.left);
      const right = constSignBit(v.right);
      const n =
        v.bitOp === '&'
          ? left.value & right.value
          : v.bitOp === '|'
            ? left.value | right.value
            : left.value ^ right.value;
      return left.constant && right.constant
        ? literal(n)
        : expr(`(${left.src} ${v.bitOp} ${right.src})`, n, [left, right]);
    }
    if (v.indStep) {
      const half = 0x80000000;
      const lo = Math.floor(v.value / half) * half;
      const hi = lo + half - 1;
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) throw decline;
      boundInterval(v, lo, hi);
      return literal(v.value & 0x80000000);
    }
    if (typeof v.value !== 'number') throw decline;
    return v.constant
      ? literal(v.value & 0x80000000)
      : expr(`(${v.src} & 0x80000000)`, v.value & 0x80000000, [v]);
  }
  function boundCompare(a, b, token, outcome) {
    const da = a.indStep ?? 0;
    const db = b.indStep ?? 0;
    const d = da - db;
    guardSafe(a);
    guardSafe(b);
    if (d === 0) {
      return a.constant && b.constant
        ? literal(outcome)
        : expr(`(${a.src} ${token} ${b.src})`, outcome, [a, b]);
    }
    const eff = outcome ? token : negateOp[token];
    if (eff === '===') throw decline;
    if (!Number.isSafeInteger(a.value - b.value)) throw decline;
    guard(`Number.isSafeInteger(${a.src} - ${b.src}) && (${a.src} ${eff} ${b.src})`, a, b);
    if (eff === '<' && d > 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.ceil((${b.src} - ${a.src}) / ${d}));`,
        inputs: [a, b],
      });
    } else if (eff === '<=' && d > 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((${b.src} - ${a.src}) / ${d}) + 1);`,
        inputs: [a, b],
      });
    } else if (eff === '>' && d < 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.ceil((${a.src} - ${b.src}) / ${-d}));`,
        inputs: [a, b],
      });
    } else if (eff === '>=' && d < 0) {
      prefix.push({
        line: `rounds = Math.min(rounds, Math.floor((${a.src} - ${b.src}) / ${-d}) + 1);`,
        inputs: [a, b],
      });
    } else if (eff === '!==') {
      const delta = expr(`(${b.src} - ${a.src})`, b.value - a.value, [a, b]);
      prefix.push({
        line: `if (${d > 0 ? `${delta.src} > 0` : `${delta.src} < 0`} && ${delta.src} % ${d} === 0) rounds = Math.min(rounds, ${delta.src} / ${d});`,
        inputs: [delta],
      });
    }
    return literal(outcome);
  }
  function branch(v) {
    if (v.kind === 'pinSample' || v.bitOp || v.indStep || typeof v.value !== 'boolean')
      throw decline;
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
      if (polling && induction && slot === induction.slot) {
        guardSafe(input);
        input.indStep = induction.step;
        state.set(slot, input);
      } else if (loop && (slot === clockSlot || typeof value === 'boolean')) {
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
      value.kind === 'pinSample' ||
      value.bitOp ||
      !(typeof value.value === 'number' || typeof value.value === 'boolean')
    )
      throw decline;
    if (polling && value.clock && value.indStep) throw decline;
    if (polling && value.clock && slot !== pendingSlot) throw decline;
    if (polling && value.indStep && slot !== induction?.slot) throw decline;
    if (frame.blockedStates[slot >>> 5] & (1 << (slot & 31))) throw decline;
    state.set(slot, value);
    writes.set(slot, value);
  }

  // Replay memory stays untouched until the round commits. Reconstruct a dependent
  // load from the latest store to each byte, guarding the sampled alias relationships.
  function load(bank, offset, width) {
    const method = 'getUint' + width * 8;
    const view = frame.memoryViews[bank];
    const raw = () =>
      expr(
        `V[${bank}].${method}(${offset.src}, true)`,
        view[method](offset.value, true),
        [offset],
        undefined,
        bank,
      );
    if (!storedBanks.has(bank) || polling) return raw();
    const bytes = Array(width);
    let covered = 0;
    for (let i = stores.length - 1; i >= 0; i--) {
      if (++work > policy.maxOperations) throw decline;
      const store = stores[i];
      if (store.bank !== bank) continue;
      const address = store.offset;
      const delta = offset.value - address.value;
      if (offset !== address && !(offset.constant && address.constant)) {
        const relation =
          delta >= store.width
            ? `>= ${store.width}`
            : delta <= -width
              ? `<= ${-width}`
              : `=== ${delta}`;
        guard(`(${offset.src} - ${address.src}) ${relation}`, offset, address);
      }
      if (delta === 0 && width === store.width && !covered) return store.word;
      for (let j = 0; j < width; j++) {
        const k = delta + j;
        if (!bytes[j] && k >= 0 && k < store.width) {
          bytes[j] = { word: store.word, index: k };
          covered++;
        }
      }
      if (covered === width) break;
    }
    if (!covered) return raw();
    let sample = 0;
    const parts = [],
      inputs = [];
    for (let j = 0; j < width; j++) {
      const part = bytes[j] ?? { word: raw(), index: j };
      const { word, index } = part;
      sample |= ((word.value >>> (8 * index)) & 255) << (8 * j);
      parts.push(`(((${word.src} >>> ${8 * index}) & 255) << ${8 * j})`);
      inputs.push(word);
    }
    return expr(`((${parts.join(' | ')}) >>> 0)`, sample >>> 0, inputs);
  }
  // Each IR value carries its value on this sample and the expression for replay.
  // Shadow writes forward to later blocks and calls. Only the final commit touches F.
  function traceBody(body, args = [], depth = 0) {
    if (depth > policy.maxCallDepth) throw decline;
    const values = [],
      locals = [];
    function visit(region) {
      for (const op of region.operations) {
        if (++work > policy.maxOperations) throw decline;
        const v = values[op.value];
        let result;
        switch (op.kind) {
          case 'constant':
            result = constantLiteral(op.constant);
            break;
          case 'read':
            if (op.resource === 'state') result = read(layout.states.get(op.name));
            else if (op.resource === 'const') result = literal(jit.instance.constants.get(op.name));
            else throw decline;
            break;
          case 'readSample': {
            if (op.pin.kind !== 'pin') throw decline;
            const pinIndex = layout.pins.get(op.pin.name);
            if (pinIndex === undefined) throw decline;
            const sample = frame.pins[pinIndex]?.sample;
            const electricalSlot = layout.pinElectricalSlots[pinIndex];
            if (
              sample === undefined ||
              electricalSlot === undefined ||
              jit.instance.board.deadElectricalSlots[electricalSlot] !== 0
            )
              throw decline;
            result = { kind: 'pinSample', pinIndex, sample };
            break;
          }
          case 'field': {
            if (v?.kind !== 'pinSample' || !['level', 'status', 'voltage'].includes(op.field))
              throw decline;
            const val = v.sample[op.field];
            if (
              op.field === 'voltage'
                ? val !== null && !Number.isFinite(val)
                : typeof val !== 'string'
            )
              throw decline;
            result = expr(`P[${v.pinIndex}].sample.${op.field}`, val, []);
            break;
          }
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
            if (!token || a.kind === 'pinSample' || b.kind === 'pinSample') throw decline;
            if (
              (typeof a.value === 'string' || typeof b.value === 'string') &&
              token !== '===' &&
              token !== '!=='
            )
              throw decline;
            let fn = evaluate.get(token);
            if (!fn) {
              fn = new Function('a', 'b', `return a ${token} b;`);
              evaluate.set(token, fn);
            }
            const n = fn(a.value, b.value);
            if (polling && (a.indStep || b.indStep || a.bitOp || b.bitOp)) {
              if (a.clock || b.clock || typeof a.value !== 'number' || typeof b.value !== 'number')
                throw decline;
              if (
                token === '&' &&
                ((a.constant && a.value === 0x80000000) || (b.constant && b.value === 0x80000000))
              ) {
                result = constSignBit(a.constant && a.value === 0x80000000 ? b : a);
              } else if (token === '&' || token === '|' || token === '^') {
                const maskSide =
                  !a.bitOp && !b.bitOp && token === '&'
                    ? b.constant && !b.indStep && a.indStep
                      ? { x: a, m: b.value }
                      : a.constant && !a.indStep && b.indStep
                        ? { x: b, m: a.value }
                        : undefined
                    : undefined;
                if (
                  maskSide &&
                  Number.isInteger(maskSide.m) &&
                  maskSide.m > 0 &&
                  maskSide.m <= 0xffffffff &&
                  (maskSide.m === 0xffffffff || ((maskSide.m + 1) & maskSide.m) === 0)
                ) {
                  const mod = maskSide.m + 1;
                  const x = maskSide.x;
                  if (!Number.isSafeInteger(x.value)) throw decline;
                  const bucket = Math.floor(x.value / mod) * mod;
                  boundInterval(x, bucket, bucket + maskSide.m);
                  const resVal = x.value - bucket;
                  if (bucket === 0) result = { value: resVal, src: x.src, indStep: x.indStep };
                  else {
                    result = expr(`(${x.src} - (${bucket}))`, resVal, [x]);
                    result.indStep = x.indStep;
                  }
                } else {
                  result = { value: n, bitOp: token, left: a, right: b };
                }
              } else if (a.bitOp || b.bitOp) {
                throw decline;
              } else if (token === '>>>' && a.indStep && b.constant && b.value === 0) {
                if (!Number.isSafeInteger(a.value)) throw decline;
                const bucket = Math.floor(a.value / 0x100000000) * 0x100000000;
                boundInterval(a, bucket, bucket + 0xffffffff);
                const resVal = a.value - bucket;
                if (bucket === 0) result = { value: resVal, src: a.src, indStep: a.indStep };
                else {
                  result = expr(`(${a.src} - (${bucket}))`, resVal, [a]);
                  result.indStep = a.indStep;
                }
              } else if (token === '+' || token === '-') {
                const da = a.indStep ?? 0;
                const db = b.indStep ?? 0;
                const d = token === '+' ? da + db : da - db;
                if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d)) throw decline;
                guardSafe(a);
                guardSafe(b);
                result = expr(`(${a.src} ${token} ${b.src})`, n, [a, b]);
                if (d !== 0) {
                  result.indStep = d;
                  boundSafe(result);
                }
              } else if (
                token === '*' &&
                ((a.indStep && b.constant && Number.isSafeInteger(b.value)) ||
                  (b.indStep && a.constant && Number.isSafeInteger(a.value)))
              ) {
                const d = (a.indStep ?? 0) * b.value + (b.indStep ?? 0) * a.value;
                if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d)) throw decline;
                guardSafe(a);
                guardSafe(b);
                result = expr(`(${a.src} * ${b.src})`, n, [a, b]);
                if (d !== 0) {
                  result.indStep = d;
                  boundSafe(result);
                }
              } else if (
                token === '<' ||
                token === '<=' ||
                token === '>' ||
                token === '>=' ||
                token === '===' ||
                token === '!=='
              ) {
                result = boundCompare(a, b, token, n);
              } else {
                throw decline;
              }
            } else if (
              !polling &&
              !a.bitOp &&
              !b.bitOp &&
              !a.indStep &&
              !b.indStep &&
              !a.clock &&
              !b.clock &&
              ((token === '>>>' && b.constant && b.value === 0 && a.u32) ||
                (token === '&' && b.constant && b.value === -1 && a.i32) ||
                (token === '|' && b.constant && b.value === 0 && a.i32) ||
                ((token === '+' || token === '-') &&
                  b.constant &&
                  b.value === 0 &&
                  (a.u32 || a.i32)))
            ) {
              result = a;
            } else if (
              !polling &&
              !a.bitOp &&
              !b.bitOp &&
              !a.indStep &&
              !b.indStep &&
              !a.clock &&
              !b.clock &&
              ((token === '&' && a.constant && a.value === -1 && b.i32) ||
                (token === '|' && a.constant && a.value === 0 && b.i32) ||
                (token === '+' && a.constant && a.value === 0 && (b.u32 || b.i32)))
            ) {
              result = b;
            } else {
              result =
                a.constant && b.constant
                  ? literal(n)
                  : expr(`(${a.src} ${token} ${b.src})`, n, [a, b]);
              if (!polling && typeof n === 'number' && Number.isInteger(n)) {
                if (token === '>>>' && b.constant && b.value === 0 && n >>> 0 === n)
                  result.u32 = true;
                else if (
                  (token === '&' ||
                    token === '|' ||
                    token === '^' ||
                    token === '<<' ||
                    token === '>>') &&
                  (n | 0) === n
                )
                  result.i32 = true;
              }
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
            }
            break;
          }
          case 'unary': {
            const token = { negate: '-', not: '!', bitNot: '~' }[op.operator];
            if (
              !token ||
              v.kind === 'pinSample' ||
              typeof v.value === 'string' ||
              v.clock ||
              v.bitOp
            )
              throw decline;
            if (v.indStep) {
              if (token !== '-') throw decline;
              const n = -v.value;
              const d = -v.indStep;
              if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d)) throw decline;
              guardSafe(v);
              result = expr(`(-${v.src})`, n, [v]);
              result.indStep = d;
              boundSafe(result);
            } else {
              const n = token === '-' ? -v.value : token === '!' ? !v.value : ~v.value;
              result = v.constant ? literal(n) : expr(`(${token}${v.src})`, n, [v]);
            }
            break;
          }
          case 'if': {
            const selected = branch(values[op.condition]) ? op.yes : op.no;
            const exit = selected && visit(selected);
            if (exit) return exit;
            break;
          }
          case 'match': {
            if (v.clock || v.indStep || v.bitOp || v.kind === 'pinSample') throw decline;
            let selected = op.otherwise;
            for (const { pattern, body } of op.arms) {
              const pat = constantLiteral(pattern);
              const matched = v.value === pat.value;
              if (!v.constant) guard(`${v.src} ${matched ? '===' : '!=='} ${pat.src}`, v);
              if (matched) {
                selected = body;
                break;
              }
            }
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
            if (v.kind === 'pinSample') throw decline;
            return { value: v };
          case 'returnValue':
            if (!depth || v.kind === 'pinSample') throw decline;
            return { value: v };
          case 'return':
            if (!depth) throw decline;
            return {};
          case 'optional':
            result = v;
            break;
          case 'isNone':
            if (v.clock || v.indStep || v.bitOp || v.kind === 'pinSample') throw decline;
            result = v.constant
              ? literal(v.value === null)
              : expr(`${v.src} === null`, v.value === null, [v]);
            break;
          case 'nonNull':
            if (v.indStep || v.bitOp || v.kind === 'pinSample' || v.value === null) throw decline;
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
            if (
              offset.clock ||
              offset.indStep ||
              offset.bitOp ||
              (store && (v.clock || v.indStep || v.bitOp))
            )
              throw decline;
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
            } else if (store) {
              if (jit.instance.isCodeMemory(op.memory.name) || !Number.isSafeInteger(v.value))
                throw decline;
              if (!v.constant) guard(`Number.isSafeInteger(${v.src})`, v);
              const bits = width * 8;
              const mask = 2 ** bits - 1;
              const normalized = width === 4 ? v.value >>> 0 : v.value & mask;
              const word = v.constant
                ? literal(normalized)
                : expr(width === 4 ? `(${v.src} >>> 0)` : `(${v.src} & ${mask})`, normalized, [v]);
              stores.push({ bank, offset, width, word, value: v });
              storedBanks.add(bank);
              if (bank === destination) writesDestination = true;
            } else {
              result = load(bank, offset, width);
            }
            break;
          }
          case 'elapse': {
            // Only the terminal elapse of a complete model instruction is admitted.
            if (depth !== 0 || op !== body.operations.at(-1)) throw decline;
            const duration = values[op.duration];
            if (
              duration.clock ||
              duration.indStep ||
              duration.bitOp ||
              !Number.isSafeInteger(duration.value) ||
              duration.value < 0
            )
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
  // A round may invoke one service repeatedly before returning to its original head.
  for (let count = 0; count < policy.maxBlocks && (!count || pc !== start); count++) {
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
    if (polling && entry.codeRegion !== undefined && entry.codeRegion.memory !== jit.options.code)
      throw decline;
    write(pcSlot, literal(entry.nextPc));
    traceBody(entry.body);
    const next = state.get(pcSlot);
    if (next.indStep || next.bitOp) throw decline;
    pc = next.value;
    if (!Number.isFinite(pc)) throw decline;
    if (!loop && !next.constant && writesDestination) guard(`Number.isFinite(${next.src})`, next);
    // Single-pass replay finishes at the first instruction that writes the destination.
    if (!loop && writesDestination) break;
    if (!next.constant) guard(`${next.src} === ${pc}`, next);
  }
  if (
    (loop && pc !== start) ||
    (requireDestination && !writesDestination) ||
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
  const timing = hints?.timing;
  const service = jit.options.directTiming?.service;
  const timingGuards = [];
  const iterationGuards = [];
  const horizonSpecs = [];
  for (const horizon of [timing, service]) {
    if (!horizon) continue;
    const deadlineSlot = layout.states.get(horizon.deadline);
    const pendingSlot = layout.states.get(horizon.elapsed);
    const activeSlot = horizon.active ? layout.states.get(horizon.active) : undefined;
    const blockedSlot = horizon.blocked ? layout.states.get(horizon.blocked) : undefined;
    const deadline = `S[${deadlineSlot}]`,
      pending = `S[${pendingSlot}]`;
    const active = activeSlot !== undefined ? `S[${activeSlot}]` : `${deadline} !== 0`;
    const valid = [pending, deadline]
      .map((value) => `Number.isSafeInteger(${value}) && ${value} >= 0`)
      .join(' && ');
    timingGuards.push(`if (!(${valid})) return 0;`);
    if (blockedSlot !== undefined) {
      const ready = `!S[${blockedSlot}]`;
      timingGuards.push(`if (!(${ready})) return 0;`);
      if (polling || !loop) iterationGuards.push(ready);
    }
    timingGuards.push(`if (${active}) end = Math.min(end, F.time + (${deadline} - ${pending}));`);
    if (polling || !loop)
      iterationGuards.push(`(!(${active}) || ${pending} + ${elapsed} < ${deadline})`);
    horizonSpecs.push({ deadlineSlot, pendingSlot, activeSlot, blockedSlot });
  }
  if (polling) {
    // Older models may omit timing declarations. A sampled delta only nominates a
    // candidate. Re-record with affine-clock validation before permitting a fold.
    if (pendingSlot === undefined) {
      for (const [slot, value] of writes) {
        if (
          typeof value.value === 'number' &&
          typeof frame.states[slot] === 'number' &&
          value.value - frame.states[slot] === elapsed
        )
          return recordPath(jit, frame, start, mode, policy, slot, induction);
      }
    }
    if (induction === undefined) {
      const changed = [...writes].filter(
        ([slot, value]) => slot !== pendingSlot && !Object.is(value.value, frame.states[slot]),
      );
      if (changed.length === 1) {
        const [slot, value] = changed[0];
        const initial = frame.states[slot];
        const delta =
          typeof value.value === 'number' && typeof initial === 'number'
            ? value.value - initial
            : Number.NaN;
        if (slot !== pcSlot && slot !== clockSlot && Number.isSafeInteger(delta) && delta !== 0)
          return recordPath(jit, frame, start, mode, policy, pendingSlot, { slot, step: delta });
      }
    }
    return emitPollingPath(
      elapsed,
      pendingSlot,
      induction,
      writes,
      prefix,
      [...barrier, ...timingGuards],
      dirty,
    );
  }
  // A later write to exactly the same bytes supersedes the earlier one. Record-time
  // forwarding has already preserved all intermediate reads and their guards.
  const lastStores = new Map();
  for (const store of stores) {
    const key = store.bank + '/' + store.offset.src + '/' + store.width;
    lastStores.delete(key);
    lastStores.set(key, store);
  }
  const publishedStores = [...lastStores.values()];
  const elapsedSlot = layout.states.get(timing?.elapsed ?? service?.elapsed);
  if (
    mode === 'loop' &&
    publishedStores.length === 0 &&
    [...writes].every(
      ([slot, value]) =>
        slot === elapsedSlot ||
        Object.is(value.value, frame.states[slot]) ||
        (typeof value.value === 'number' &&
          typeof frame.states[slot] === 'number' &&
          value.value - frame.states[slot] === elapsed),
    )
  ) {
    throw decline;
  }
  let code;
  if (loop) {
    // Keep every guard, including bounds checks on otherwise unused loads.
    // Only values independent of this iteration's state and memory writes can move.
    const fixed = [];
    const varying = [];
    const needed = new Set([
      ...writes.values(),
      ...publishedStores.flatMap(({ offset, value }) => [offset, value]),
    ]);
    const live = [];
    for (let i = prefix.length - 1; i >= 0; i--) {
      const op = prefix[i];
      if (op.result && !needed.has(op.result)) continue;
      for (const input of op.inputs) needed.add(input);
      live.push(op);
    }
    const invariants = new Set();
    const varyingOps = [];
    for (const op of live.reverse()) {
      const stable =
        !writes.has(op.stateSlot) &&
        !storedBanks.has(op.memoryBank) &&
        op.inputs.every((input) => input.constant || invariants.has(input));
      if (stable && op.result) invariants.add(op.result);
      if (stable) fixed.push(op.line);
      else varyingOps.push(op);
    }
    const varyingReadSlots = new Set();
    for (const op of varyingOps) {
      if (op.stateSlot !== undefined) varyingReadSlots.add(op.stateSlot);
    }
    const scalarSlots = new Set();
    for (const slot of writes.keys()) {
      if (varyingReadSlots.has(slot)) scalarSlots.add(slot);
    }
    for (const spec of horizonSpecs) {
      for (const slot of [spec.deadlineSlot, spec.pendingSlot, spec.activeSlot, spec.blockedSlot]) {
        if (slot !== undefined && writes.has(slot)) scalarSlots.add(slot);
      }
    }
    const slotRef = (slot) => (scalarSlots.has(slot) ? `s${slot}` : `S[${slot}]`);
    for (const spec of horizonSpecs) {
      const deadline = slotRef(spec.deadlineSlot),
        pending = slotRef(spec.pendingSlot);
      const active = spec.activeSlot !== undefined ? slotRef(spec.activeSlot) : `${deadline} !== 0`;
      if (spec.blockedSlot !== undefined) iterationGuards.push(`!${slotRef(spec.blockedSlot)}`);
      iterationGuards.push(`(!(${active}) || ${pending} + ${elapsed} < ${deadline})`);
    }
    for (const op of varyingOps) {
      if (op.guardExpr !== undefined) {
        varying.push(`if (!(${op.guardExpr})) break;`);
      } else if (op.stateSlot !== undefined && scalarSlots.has(op.stateSlot)) {
        varying.push(`const ${op.result.src} = s${op.stateSlot};`);
      } else {
        varying.push(op.line);
      }
    }
    const loopInit = ['let rounds = 0, t = F.time;'];
    const loopWrites = publishedStores.map(
      ({ bank, width, offset, value }) =>
        `V[${bank}].setUint${width * 8}(${offset.src}, ${value.src}, true);`,
    );
    const exitCommits = ['F.time = t;', ...dirty];
    for (const [slot, v] of writes) {
      if (scalarSlots.has(slot)) {
        loopInit.push(`let s${slot} = S[${slot}];`);
        loopWrites.push(`s${slot} = ${v.src};`);
        exitCommits.push(`S[${slot}] = s${slot};`);
      } else if (v.constant || invariants.has(v)) {
        exitCommits.push(`S[${slot}] = ${v.src};`);
      } else {
        loopInit.push(`let w${slot};`);
        loopWrites.push(`w${slot} = ${v.src};`);
        exitCommits.push(`S[${slot}] = w${slot};`);
      }
    }
    const admitted = [`t + ${elapsed} < end`, ...iterationGuards].join(' && ');
    code = `${fixed.join('\n')}
    ${loopInit.join('\n')}
    while (${admitted}) {
      ${varying.join('\n')}
      ${loopWrites.join('\n')}
      t += ${elapsed};
      rounds++;
    }
    if (rounds) {
      ${exitCommits.join('\n')}
    }
    return rounds;`;
  } else {
    const commit = publishedStores.map(
      ({ bank, width, offset, value }) =>
        `V[${bank}].setUint${width * 8}(${offset.src}, ${value.src}, true);`,
    );
    commit.push(...dirty);
    for (const [slot, v] of writes) commit.push(`S[${slot}] = ${v.src};`);
    const admitted = [`F.time + ${elapsed} < end`, ...iterationGuards].join(' && ');
    code = `if (!(${admitted})) return 0;
    ${prefix.map((op) => op.line).join('\n')}
    ${commit.join('\n')}
    F.time += ${elapsed};
    return 1;`;
  }
  const fn = new Function(
    'F',
    'end',
    `"use strict";
    const S=F.states, V=F.memoryViews;
    const P = F.pins;
    ${barrier.join('\n')}
    ${timingGuards.join('\n')}
    ${code}`,
  );
  fn.writesDestination = writesDestination;
  return fn;
}

// Once all non-induction architectural state and stored bytes are invariant at the head,
// affine induction permits O(1) repetition guarded by clock, barrier, and exit bounds.
function emitPollingPath(elapsed, pendingSlot, induction, writes, prefix, barrier, dirty) {
  if (induction !== undefined && !writes.has(induction.slot)) throw decline;
  const checks = prefix.map((op) => op.line);
  const clock = writes.get(pendingSlot);
  for (const [slot, v] of writes) {
    if (v.bitOp) throw decline;
    if (slot === pendingSlot) {
      if (!v.clock || v.indStep) throw decline;
      checks.push(`if (${v.src} !== S[${slot}] + period) return 0;`);
    } else if (slot === induction?.slot) {
      if (v.clock || v.indStep !== induction.step) throw decline;
      checks.push(`if (${v.src} !== S[${slot}] + (${induction.step})) return 0;`);
    } else {
      if (v.clock || v.indStep) throw decline;
      checks.push(`if (!Object.is(S[${slot}], ${v.src})) return 0;`);
    }
  }
  return new Function(
    'F',
    'end',
    `"use strict";
      const S = F.states, V = F.memoryViews, period = ${elapsed};
      const P = F.pins;
      ${barrier.join('\n')}
      const windowPs = end - F.time;
      if (!Number.isSafeInteger(F.time) || !Number.isSafeInteger(end) || windowPs <= period) return 0;
      let rounds = Math.floor((windowPs - 1) / period);
      ${checks.join('\n')}
      if (rounds < 2) return 0;
      ${
        induction !== undefined
          ? `const nextInd = S[${induction.slot}] + rounds * (${induction.step});
      if (!Number.isSafeInteger(nextInd)) return 0;`
          : ''
      }
      const duration = rounds * period;
      ${clock ? `S[${pendingSlot}] += duration;` : ''}
      ${induction !== undefined ? `S[${induction.slot}] = nextInd;` : ''}
      ${dirty.join('\n')}
      F.time += duration;
      return rounds;`,
  );
}

export function writesState(body, name) {
  for (const op of body.operations) {
    if (op.kind === 'write' && op.resource === 'state' && op.name === name) return true;
    if (op.kind === 'if' && (writesState(op.yes, name) || (op.no && writesState(op.no, name))))
      return true;
    if (op.kind === 'select' && (writesState(op.yes.body, name) || writesState(op.no.body, name)))
      return true;
    if ((op.kind === 'and' || op.kind === 'or') && writesState(op.right.body, name)) return true;
  }
  return false;
}
