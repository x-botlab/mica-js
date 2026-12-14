import type { BinaryOperator, DeclarationIR, RegionIR, UnaryOperator } from '@mica-js/device-model';
import type { DirectJitFrame } from '../types.js';
import { type Primitive, fold } from '../analysis.js';
import {
  checkBoolean,
  checkDuration,
  checkPc,
  combineIntents,
  createBytes,
  equalValues,
  nonNull,
  readIndex,
} from '../values.js';

export const binary: Partial<Record<BinaryOperator, string>> = {
  add: '+',
  subtract: '-',
  multiply: '*',
  divide: '/',
  remainder: '%',
  power: '**',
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

export const unary: Partial<Record<UnaryOperator, string>> = {
  positive: '+',
  negate: '-',
  not: '!',
  bitNot: '~',
};

export const comparisons = new Set<BinaryOperator>([
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'equal',
  'notEqual',
]);

export const numeric = new Set([
  'isNaN',
  'isFinite',
  'isInteger',
  'isSafeInteger',
  'abs',
  'floor',
  'ceil',
  'trunc',
  'round',
  'sqrt',
  'min',
  'max',
  'pow',
]);

export const predicates = new Set(['isNaN', 'isFinite', 'isInteger', 'isSafeInteger']);

/** Operations whose results may stay outside the scalar number/bool slot set. */
export const wideResults = new Set([
  'field',
  'optional',
  'nonNull',
  'readSample',
  'resistor',
  'combineIntents',
  'bytes',
  // A string result is only produced by indexing a string, which stays a plain slot value.
  'index',
  // A wide select keeps its branches in one slot and never enters the state bank, so a
  // pin-intent choice such as `select(level, [resistor(...)], [])` stays direct.
  'select',
  'match',
]);

/**
 * Result types whose runtime value is an object, so `===` is not the host's value equality.
 * Bytes compare element by element in `equalValues`, and intents compare by branch content.
 */
export const referenceResults = new Set(['bytes', 'record', 'sample', 'intent', 'optional']);

/** Operations admitted only when the runtime supplied a direct host for the frame. */
export const hosted = new Set([
  'send',
  'notify',
  'readSample',
  'writeIntent',
  'resistor',
  'random',
  'assert',
  'debugTrap',
]);

export function offset(memory: Uint8Array, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new TypeError('offset must be a safe integer');
  if (value < 0) throw new RangeError('offset must be nonnegative');
  if (value >= memory.length) throw new RangeError('Memory range is out of bounds');
  return value;
}

function byte(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new TypeError('stored value must be a safe integer');
  return value;
}

function floatValue(value: unknown): number {
  if (typeof value !== 'number') throw new TypeError('stored value must be a number');
  return value;
}

const views = new WeakMap<Uint8Array, DataView>();

/** One cached wrapper per bank; wide accesses never assemble bytes or allocate per operation. */
function view(memory: Uint8Array): DataView {
  let cached = views.get(memory);
  if (cached === undefined) {
    cached = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    views.set(memory, cached);
  }
  return cached;
}

/** Address check order matches the generic host: safe integer, nonnegative, whole range. */
export function address(memory: Uint8Array, value: unknown, size: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new TypeError('offset must be a safe integer');
  if (value < 0) throw new RangeError('offset must be nonnegative');
  if (value > memory.length || size > memory.length - value)
    throw new RangeError('Memory range is out of bounds');
  return value;
}

function dataView(memory: Uint8Array, cached: DataView | undefined): DataView {
  return cached ?? view(memory);
}

function load16(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  little: boolean,
): number {
  return dataView(memory, cached).getUint16(address(memory, value, 2), little);
}

function load32(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  little: boolean,
): number {
  return dataView(memory, cached).getUint32(address(memory, value, 4), little);
}

function store16(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  stored: unknown,
  little: boolean,
): void {
  const at = address(memory, value, 2);
  dataView(memory, cached).setUint16(at, byte(stored), little);
}

function store32(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  stored: unknown,
  little: boolean,
): void {
  const at = address(memory, value, 4);
  dataView(memory, cached).setUint32(at, byte(stored), little);
}

function loadF32le(memory: Uint8Array, cached: DataView | undefined, value: unknown): number {
  return dataView(memory, cached).getFloat32(address(memory, value, 4), true);
}

function loadF64le(memory: Uint8Array, cached: DataView | undefined, value: unknown): number {
  return dataView(memory, cached).getFloat64(address(memory, value, 8), true);
}

function storeF32le(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  stored: unknown,
): void {
  const at = address(memory, value, 4);
  const f = floatValue(stored);
  const dv = dataView(memory, cached);
  if (f === f) dv.setFloat32(at, f, true);
  else dv.setUint32(at, 0x7fc00000, true);
}

function storeF64le(
  memory: Uint8Array,
  cached: DataView | undefined,
  value: unknown,
  stored: unknown,
): void {
  const at = address(memory, value, 8);
  const f = floatValue(stored);
  const dv = dataView(memory, cached);
  if (f === f) dv.setFloat64(at, f, true);
  else {
    dv.setUint32(at, 0, true);
    dv.setUint32(at + 4, 0x7ff80000, true);
  }
}

function shr(value: number, shift: number): number {
  return value >>> shift;
}

function u8(value: number): number {
  return value & 255;
}

function pauseInline(
  F: DirectJitFrame,
  deadline: number,
  resume: number,
  positive: boolean,
): 'deadline' | 'invalidated' | undefined {
  if (!positive) {
    if (F.due >= deadline) {
      F.resume = resume;
      F.time = deadline;
      return 'deadline';
    }
    if (F.stopAfterInstruction) return 'invalidated';
    if (F.fusedPending && !F.settleFused?.(F.time)) F.publishPending = true;
    if (F.publishPending) {
      if (F.finishCheckpoint?.(deadline, false) === true) return undefined;
      return 'invalidated';
    }
    return undefined;
  }
  F.resume = resume;
  if (F.fusedPending) {
    if (F.settleFused?.(F.time)) {
      if (F.due < deadline && !F.publishPending) {
        F.resume = 0;
        F.time = F.due;
        return undefined;
      }
    } else {
      F.publishPending = true;
    }
  }
  if (F.due < deadline && F.publishCheckpoint?.()) {
    F.resume = 0;
    F.time = F.due;
    F.stopAfterInstruction = true;
    if (!F.finishCheckpoint?.(deadline, true)) return 'invalidated';
    return undefined;
  }
  if (F.due < deadline || F.publishPending) return 'invalidated';
  F.time = deadline;
  return 'deadline';
}

for (let i = 0; i < 64; i++) {
  shr(0x80000000, i & 31);
  shr(1, 0);
  u8(0x80000000);
  u8(1);
}

export const helpers = Object.freeze({
  checkBoolean,
  checkDuration,
  checkPc,
  combineIntents,
  createBytes,
  equalValues,
  nonNull,
  readIndex,
  offset,
  byte,
  shr,
  u8,
  pauseInline,
  load16,
  load32,
  loadF32le,
  loadF64le,
  store16,
  store32,
  storeF32le,
  storeF64le,
});

export const unsupported = Symbol('unsupported direct instruction');

export function appendLines<T>(target: T[], items: readonly T[]): void {
  for (let i = 0; i < items.length; i++) {
    target.push(items[i]!);
  }
}

export function constantsOf(body: RegionIR): ReadonlyMap<number, Primitive> {
  return shapeOf(body).constants;
}

interface BodyShape {
  readonly operations: number;
  readonly nestedOperations: number;
  readonly constants: ReadonlyMap<number, Primitive>;
}

/** Counts and constant folding depend only on the immutable body. */
const shapes = new WeakMap<RegionIR, BodyShape>();

export function shapeOf(body: RegionIR): BodyShape {
  let shape = shapes.get(body);
  if (shape === undefined) {
    const constants = new Map<number, Primitive>();
    shape = Object.freeze({
      operations: body.operations.length,
      nestedOperations: analyzeRegion(body, constants),
      constants,
    });
    shapes.set(body, shape);
  }
  return shape;
}

export type DirectFunctionIR = Extract<DeclarationIR, { kind: 'function' }>;

/** One compile-time value and the literal source text that reproduces it exactly. */
export interface Folded {
  readonly value: Primitive;
  readonly text: string;
}

/**
 * Code budget for one generated shard. Emitted characters, not registers, predict where V8
 * stops optimizing a function: measured blocks slow down sharply from ~35 KB of source.
 */
export const SHARD_CODE_BUDGET = 45_000;

/** Default instruction count per resident shard; `DirectJitBinding.shardSize` overrides it. */
export const DIRECT_SHARD_SIZE = 48;

// Only outline a large, asymmetric branch: the extra call and slot copy should not
// be paid by both arms of a common conditional.
export const OUTLINE_MIN_LINES = 512;

export const OUTLINE_CHAIN_MIN_LINES = 64;

export const OUTLINE_MIN_RATIO = 8;

export const OUTLINE_CHAIN_MIN_RATIO = 4;

export const OUTLINE_MAX_SLOTS = 64;

/**
 * Below this summed source size the monolithic form stays inside the range V8 optimizes, and
 * it avoids the dispatcher hop; larger programs split into shards.
 */
export const MONOLITH_CODE_LIMIT = 48_000;

/** Above this many routes, a linear chain spends more time comparing bounds than dispatching. */
const SHARD_ROUTE_TREE_MIN = 16;

/** Largest representable wall-clock time in picoseconds, shared by every instruction emitter. */
export const MAX_TIME = 7_200_000_000_000_000;

interface ShardRoute {
  readonly bound: string;
  readonly call: string;
}

/**
 * Emit a balanced search tree over ordered range bounds. Leaves stay direct calls to named
 * shard functions so the call sites remain monomorphic; the extra miss leaf preserves exactly
 * the old fallback / unknown-continuation behaviour.
 */
export function emitShardRoutes(
  lines: string[],
  key: 'pc' | 'resume',
  routes: readonly ShardRoute[],
  miss: string,
): void {
  if (routes.length < SHARD_ROUTE_TREE_MIN) {
    routes.forEach((route, index) => {
      lines.push(`${index ? 'else if' : 'if'} (${key} <= ${route.bound}) ${route.call}`);
    });
    lines.push(`else ${miss}`);
    return;
  }
  const actions = [...routes.map((route) => route.call), miss];
  const emit = (lower: number, upper: number): void => {
    if (lower === upper) {
      lines.push(actions[lower]!);
      return;
    }
    const middle = (lower + upper) >>> 1;
    lines.push(`if (${key} <= ${routes[middle]!.bound}) {`);
    emit(lower, middle);
    lines.push('} else {');
    emit(middle + 1, upper);
    lines.push('}');
  };
  emit(0, routes.length);
}

/** Count operations and fold validated values in the full analyzer's preorder. */
function analyzeRegion(region: RegionIR, constants: Map<number, Primitive>): number {
  let total = 0;
  for (const operation of region.operations) {
    total++;
    if ('result' in operation) {
      const constant = fold(operation, constants);
      if (constant !== undefined) constants.set(operation.result, constant.value);
    }
    switch (operation.kind) {
      case 'if':
        total += analyzeRegion(operation.yes, constants);
        if (operation.no) total += analyzeRegion(operation.no, constants);
        break;
      case 'match':
        for (const arm of operation.arms) total += analyzeRegion(arm.body, constants);
        if (operation.otherwise) total += analyzeRegion(operation.otherwise, constants);
        break;
      case 'select':
        total +=
          analyzeRegion(operation.yes.body, constants) +
          analyzeRegion(operation.no.body, constants);
        break;
      case 'and':
      case 'or':
        total += analyzeRegion(operation.right.body, constants);
        break;
      case 'while':
        total +=
          analyzeRegion(operation.test.body, constants) + analyzeRegion(operation.body, constants);
        break;
      case 'loop':
        total += analyzeRegion(operation.body, constants);
        break;
      case 'assert':
        if (operation.message) total += analyzeRegion(operation.message.body, constants);
        break;
      default:
        break;
    }
  }
  return total;
}

/** Semicolons outside string literals: one per emitted statement (no line holds two). */
export function countStatements(line: string): number {
  let count = 0;
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quoted) {
      if (character === '\\') index++;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === ';') count++;
  }
  return count;
}

/** ASCII digits and the JavaScript `\w` set: the boundaries of an emitted `v<slot>` token. */
export function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

export function isWordCode(code: number): boolean {
  return (
    isAsciiDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  );
}

/** Skip a JSON-encoded literal; its contents are data, including text such as `v0`. */
export function afterString(line: string, start: number): number {
  let index = start + 1;
  while (index < line.length) {
    const code = line.charCodeAt(index++);
    if (code === 92) index++;
    else if (code === 34) break;
  }
  return index;
}

/** `select<digits>: {` is the only emitted statement shape counted as a select block. */
export function isSelectLabel(line: string): boolean {
  if (!line.startsWith('select')) return false;
  let index = 'select'.length;
  const digits = index;
  while (index < line.length) {
    if (!isAsciiDigit(line.charCodeAt(index))) break;
    index++;
  }
  return index > digits && line.startsWith(': {', index);
}

/**
 * `BS` / `BM` are the runtime write barriers: word masks of the state and memory slots the
 * simulator currently observes. They stay outside `DirectJitFrame` because the runtime
 * mutates them in place, so one compiled program stays valid across observer changes. A frame
 * built without them (compiler tests) yields an empty mask and never blocks.
 */
export const prelude = (slots: readonly string[]): string[] => [
  'const S = F.states, M = F.memories, L = F.locals, SD = F.stateDirty, MD = F.memoryDirty, MV = F.memoryViews ?? [], P = F.pins, R = F.resistors;',
  'const BS = F.blockedStates ?? [], BM = F.blockedMemories ?? [];',
  ...(slots.length ? [`let ${slots.join(',')};`] : []),
];

const FUNCTION_PRELUDE_BANKS: readonly (readonly [RegExp, string])[] = [
  [/\bS\[/, 'S = F.states'],
  [/\bM\[/, 'M = F.memories'],
  [/\bL\[/, 'L = F.locals'],
  [/\bSD\[/, 'SD = F.stateDirty'],
  [/\bMD\[/, 'MD = F.memoryDirty'],
  [/\bMV\[/, 'MV = F.memoryViews ?? []'],
  [/\bP\[/, 'P = F.pins'],
  [/\bR\[/, 'R = F.resistors'],
  [/\bBS\[/, 'BS = F.blockedStates ?? []'],
  [/\bBM\[/, 'BM = F.blockedMemories ?? []'],
];

/** Emit only the frame bank aliases actually read/written by a compiled Direct JIT helper. */
export function functionPrelude(slots: readonly string[], bodyLines: readonly string[]): string[] {
  const source = bodyLines.join('\n');
  const bindings: string[] = [];
  for (const [pattern, binding] of FUNCTION_PRELUDE_BANKS) {
    if (pattern.test(source)) bindings.push(binding);
  }
  return [
    ...(bindings.length ? [`const ${bindings.join(', ')};`] : []),
    ...(slots.length ? [`let ${slots.join(',')};`] : []),
  ];
}

export const publish = 'return "invalidated";';

export function intersectSets(left: ReadonlySet<number>, right: ReadonlySet<number>): Set<number> {
  const result = new Set<number>();
  for (const item of left) if (right.has(item)) result.add(item);
  return result;
}

// The lowering pass records frame operands before register compaction. Control
// characters are escaped in model literals, so these private operand references
// can travel through expression composition without inspecting JavaScript syntax.
export type FrameOperand =
  | { kind: 'state' | 'dirty'; slot: number; source: string }
  | { kind: 'time' | 'host' | 'helper'; source: string };

export type FrameLine = readonly (string | FrameOperand)[];

export type CallEffects = {
  readonly slots: ReadonlySet<number>;
  readonly usesTime: boolean;
  readonly cold?: boolean;
};

export function finish(stop: boolean): string {
  return stop
    ? 'return "stopped";'
    : 'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; continue;';
}

export function splitFinish(stop: boolean): string {
  return stop
    ? 'return "stopped";'
    : 'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; return "next";';
}

/**
 * A condition slot holds a boolean in every conforming program, so the type check is a
 * `typeof` test inlined at the use site; the host helper only runs on the failure path.
 * A call per condition dominated small instruction blocks.
 */
export function guard(condition: string): string {
  return `(typeof ${condition} === "boolean" ? ${condition} : H.checkBoolean(${condition}))`;
}

/**
 * A shard keeps executing while the next PC still routes to it, which removes the
 * dispatcher hop (and its range checks) from every instruction inside one shard. The
 * bounds repeat the dispatcher's own routing predicate, so a PC outside them returns
 * exactly as before.
 */
export function stepFinish(
  stop: boolean,
  lower: string | undefined,
  upper: string,
  pcIndex: number,
): string {
  if (stop) return 'return "stopped";';
  const inside = lower === undefined ? `pc <= ${upper}` : `pc <= ${upper} && pc > ${lower}`;
  // The finite-number guard is inlined: a call per instruction costs more than the test.
  return `if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; pc = S[${pcIndex}]; if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc); if (${inside}) continue; return "next";`;
}

export function dirty(bank: 'SD' | 'MD', index: number): string {
  return `${bank}[${index >>> 5}] |= ${1 << (index & 31)};`;
}

export function validIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function maxSlots(entries: readonly { readonly slots: readonly string[] }[]): number {
  let total = 0;
  for (const entry of entries) if (entry.slots.length > total) total = entry.slots.length;
  return total;
}

export function registersOf(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `v${index}`);
}

/**
 * Label identifiers emitted by `Instruction` are function-scoped. A fused body joins several
 * instructions into one function, so each member's labels receive a stable tag. String literals
 * are data and stay untouched.
 */
export function renameLabels(lines: readonly string[], tag: string): string[] {
  return lines.map((line) => {
    let output = '';
    let cursor = 0;
    let scan = 0;
    while (scan < line.length) {
      const code = line.charCodeAt(scan);
      if (code === 34) {
        scan = afterString(line, scan);
        continue;
      }
      if (!isWordCode(code)) {
        scan++;
        continue;
      }
      let end = scan;
      while (end < line.length && isWordCode(line.charCodeAt(end))) end++;
      const token = line.slice(scan, end);
      const replaced = token.replace(/^(exit|select|loopTest|and|or)(\d+)$/, `$1_${tag}_$2`);
      if (replaced !== token) {
        output += line.slice(cursor, scan) + replaced;
        cursor = end;
      }
      scan = end;
    }
    return cursor === 0 ? line : output + line.slice(cursor);
  });
}

export interface ResidentStateView {
  slot(index: number): string | undefined;
  dirty(index: number): string;
  checkpoint(call: string): string;
  call(line: string, effects?: CallEffects): string[];
  render(
    parts: FrameLine,
    entry: { readonly stateCalls: ReadonlyMap<string, CallEffects> },
  ): string[];
}
