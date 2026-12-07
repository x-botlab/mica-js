import type { DirectJitBinding } from '../types.js';
import type { MemoryRefIR, OperationIR, RegionIR } from '@mica-js/device-model';
import type { Primitive } from '../analysis.js';
import {
  MAX_TIME,
  afterString,
  constantsOf,
  dirty,
  helpers,
  isWordCode,
  maxSlots,
  prelude,
  publish,
  validIndex,
} from './helpers.js';
import { Instruction } from './instruction.js';
import type { LoopAddressStamp, LoopStamp, ResidentStep } from './artifacts.js';
import { elapsed, residentStepFinish } from './shards.js';

/** Session-fixed timing slots plus the compiled pure guard call target. */
export interface PreparedTiming {
  readonly elapsed: number;
  readonly deadline: number;
  readonly blocked: TimingGuard | undefined;
}

export interface TimingGuard {
  readonly name: string;
  readonly target: string;
  readonly states: ReadonlySet<number>;
  readonly memories: ReadonlySet<number>;
}

export interface TimingWrite {
  readonly kind: 'accumulate' | 'tick';
  readonly accumulator: number;
}

type LoopTail = { readonly kind: 'preserve' } | TimingWrite;

/** A proven self-jump; the session turns it into an entry guard wrapper. */
export interface LoopPlan {
  readonly kind: 'spin' | 'decrement8';
  readonly instruction: Instruction;
  readonly duration: number;
  readonly memoryIndex: number | undefined;
  readonly addressExpression: string | undefined;
  readonly timing: PreparedTiming | undefined;
  readonly tail: LoopTail;
}

/** A proven fused span; `prefix` excludes the terminal member. */
export interface SpanMember {
  readonly instruction: Instruction;
  readonly tail: TimingWrite | undefined;
}

export interface SpanPlan {
  readonly pcs: readonly number[];
  readonly prefix: readonly SpanMember[];
  readonly terminal: Instruction;
  readonly duration: number;
  readonly timing: PreparedTiming | undefined;
  readonly barrier: readonly string[];
}

export interface InstalledWrapper {
  readonly kind: 'loop' | 'span';
  readonly plan: LoopPlan | SpanPlan;
  readonly id: number;
  readonly source: string;
  readonly factory: OptimizedStepFactory;
  normal: ResidentStep;
  wrapper: ResidentStep;
}

export type OptimizedStepFactory = (
  constants: readonly unknown[],
  runtimeHelpers: typeof helpers,
  normal: ResidentStep,
  counters: { spanRuns: number; loopRounds: number },
) => ResidentStep;

/** Word masks that make an entry write barrier from one instruction's IR writes. */
export function barrierWords(
  entries: readonly Instruction[],
  field: 'writeStates' | 'writeMemories',
  slots: ReadonlyMap<string, number>,
  bank: 'BS' | 'BM',
): string[] {
  const words = new Map<number, number>();
  for (const entry of entries)
    for (const name of entry[field]) {
      const index = slots.get(name);
      if (!validIndex(index)) continue;
      words.set(index >>> 5, (words.get(index >>> 5) ?? 0) | (1 << (index & 31)));
    }
  return [...words]
    .sort(([left], [right]) => left - right)
    .map(
      ([word, mask]) => `if (${bank}[${word}] & ${mask >>> 0}) return NORMAL(F, deadline, pc, C);`,
    );
}

/**
 * Label identifiers emitted by `Instruction` are function-scoped. A fused span joins several
 * bodies into one function, so each member's labels receive a stable tag. String literals are
 * data and stay untouched.
 */
function renameLabels(lines: readonly string[], tag: string): string[] {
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

function registersOf(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `v${index}`);
}

/** Generated span step: timing admission, one observer check, then fused members. */
export function spanStepSource(
  plan: SpanPlan,
  id: number,
  binding: DirectJitBinding,
  host: boolean,
): string {
  const pcIndex = binding.pc.index;
  const slots = maxSlots([...plan.prefix.map((member) => member.instruction), plan.terminal]);
  const lines = [
    `function stepSpan${id}(F, deadline, pc, C) {`,
    ...prelude(registersOf(slots)),
    'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return NORMAL(F, deadline, pc, C);',
  ];
  const timing = plan.timing;
  if (timing !== undefined) {
    lines.push(
      `const spanElapsed = S[${timing.elapsed}], spanDeadline = S[${timing.deadline}];`,
      'if (!(typeof spanElapsed === "number" && Number.isSafeInteger(spanElapsed) && spanElapsed >= 0 && typeof spanDeadline === "number" && Number.isSafeInteger(spanDeadline) && spanDeadline >= 0)) return NORMAL(F, deadline, pc, C);',
    );
    if (timing.blocked !== undefined)
      lines.push(`if (${timing.blocked.target}(F)) return NORMAL(F, deadline, pc, C);`);
    lines.push(
      'let spanLimit = deadline;',
      'if (spanDeadline > 0) {',
      'const spanRemain = spanDeadline > spanElapsed ? spanDeadline - spanElapsed : 0;',
      'const spanAbsolute = F.time + spanRemain;',
      'if (!Number.isSafeInteger(spanAbsolute)) return NORMAL(F, deadline, pc, C);',
      'if (spanAbsolute < spanLimit) spanLimit = spanAbsolute;',
      '}',
    );
    if (plan.prefix.some((member) => member.tail !== undefined))
      lines.push(
        `if (!Number.isSafeInteger(spanElapsed + ${plan.duration})) return NORMAL(F, deadline, pc, C);`,
      );
  } else {
    lines.push('const spanLimit = deadline;');
  }
  lines.push(
    ...plan.barrier,
    `if (!(F.time + ${plan.duration} < spanLimit)) return NORMAL(F, deadline, pc, C);`,
  );
  lines.push('if (F.directMetrics) F.directMetrics.spanRuns++;', 'COUNT.spanRuns++;');
  plan.prefix.forEach(({ instruction: member, tail }, index) => {
    lines.push(
      `S[${pcIndex}] = ${member.nextPc};`,
      dirty('SD', pcIndex),
      ...renameLabels(member.prefix, `s${id}_${index}`),
      `F.due = F.time + ${member.duration};`,
      `if (F.due > ${MAX_TIME}) throw new RangeError("Time out of range");`,
      'F.time = F.due;',
      ...(tail === undefined
        ? renameLabels(member.suffix, `s${id}_${index}`)
        : timingWriteLines(tail, `S[${tail.accumulator}]`, member.duration!, 'spanDeadline')),
    );
  });
  const terminal = plan.terminal;
  lines.push(
    '{',
    ...renameLabels(terminal.barrier, `s${id}_t`),
    ...renameLabels(terminal.guard, `s${id}_t`),
    `S[${pcIndex}] = ${terminal.nextPc};`,
    dirty('SD', pcIndex),
    ...renameLabels(terminal.prefix, `s${id}_t`),
    ...elapsed(terminal, terminal.resumeId, host),
    ...renameLabels(terminal.suffix, `s${id}_t`),
    terminal.isolated ? publish : residentStepFinish(terminal, undefined, binding),
    '}',
    '}',
  );
  return lines.join('\n');
}

/** Generated loop head: the normal entry barrier, a fold, then exactly one real round. */
export function loopStepSource(plan: LoopPlan, id: number, blocking: readonly string[]): string {
  const lines = [
    `function stepLoop${id}(F, deadline, pc, C) {`,
    ...prelude([]),
    ...blocking,
    ...loopFoldLines(plan),
    'return NORMAL(F, deadline, pc, C);',
    '}',
  ];
  return lines.join('\n');
}

/**
 * Time budget shared by spans and loops. The fold is skipped (never approximated) when any
 * timing slot is malformed or the service horizon cannot be represented exactly.
 */
function loopFoldLines(plan: LoopPlan): string[] {
  const duration = plan.duration;
  const lines: string[] = [];
  const timing = plan.timing;
  const decrement = plan.kind === 'decrement8';
  const tail = plan.tail.kind === 'preserve' ? undefined : plan.tail;
  const close: string[] = [];
  if (timing !== undefined) {
    lines.push(
      'if (!F.stopAfterInstruction && !F.publishPending && !F.fusedPending && Number.isSafeInteger(F.time)) {',
      `const foldElapsed = S[${timing.elapsed}], foldDeadline = S[${timing.deadline}];`,
      'if (typeof foldElapsed === "number" && Number.isSafeInteger(foldElapsed) && foldElapsed >= 0 && typeof foldDeadline === "number" && Number.isSafeInteger(foldDeadline) && foldDeadline >= 0) {',
      'let foldLimit = deadline;',
      'let foldTimingOk = Number.isSafeInteger(foldLimit);',
      'if (foldTimingOk && foldDeadline > 0) {',
      'const foldRemain = foldDeadline > foldElapsed ? foldDeadline - foldElapsed : 0;',
      'const foldAbsolute = F.time + foldRemain;',
      'if (Number.isSafeInteger(foldAbsolute)) { if (foldAbsolute < foldLimit) foldLimit = foldAbsolute; } else foldTimingOk = false;',
      '}',
    );
    if (timing.blocked !== undefined)
      lines.push(`if (foldTimingOk && !${timing.blocked.target}(F)) {`);
    else lines.push('if (foldTimingOk) {');
    close.push('}', '}', '}');
  } else {
    lines.push(
      'if (!F.stopAfterInstruction && !F.publishPending && !F.fusedPending && Number.isSafeInteger(deadline) && Number.isSafeInteger(F.time)) {',
    );
    close.push('}');
  }
  const limit = timing === undefined ? 'deadline' : 'foldLimit';
  lines.push(
    `let rounds = ${limit} > F.time ? Math.floor((${limit} - F.time - 1) / ${duration}) : 0;`,
  );
  if (decrement) {
    lines.push(
      `const foldAt = ${plan.addressExpression};`,
      `const foldTarget = ${plan.memoryIndex};`,
      'let foldCounter = 0;',
      'if (rounds > 0) {',
      'foldCounter = M[foldTarget][foldAt];',
      'const foldExit = (foldCounter === 0 ? 256 : foldCounter) - 1;',
      'if (rounds > foldExit) rounds = foldExit;',
      '}',
    );
  }
  const delta = `rounds * ${duration}`;
  const eligibility = [
    'rounds > 0',
    `Number.isSafeInteger(${delta})`,
    `Number.isSafeInteger(F.time + ${delta})`,
    `F.time + ${delta} <= ${MAX_TIME}`,
  ];
  if (decrement) {
    const index = plan.memoryIndex!;
    eligibility.push(`!(BM[${index >>> 5}] & ${(1 << (index & 31)) >>> 0})`);
  }
  if (tail !== undefined) {
    const accumulator = tail.accumulator;
    eligibility.push(
      `Number.isSafeInteger(foldElapsed + ${delta})`,
      `foldElapsed + ${delta} <= ${MAX_TIME}`,
      `!(BS[${accumulator >>> 5}] & ${(1 << (accumulator & 31)) >>> 0})`,
    );
  }
  lines.push(`if (${eligibility.join(' && ')}) {`, `const foldDelta = ${delta};`);
  if (decrement) {
    const index = plan.memoryIndex!;
    lines.push(
      'M[foldTarget][foldAt] = (foldCounter - rounds) & 255;',
      `MD[${index >>> 5}] |= ${(1 << (index & 31)) >>> 0};`,
    );
  }
  lines.push(
    'F.time += foldDelta;',
    'F.due = F.time;',
    `if (F.time > ${MAX_TIME}) throw new RangeError("Time out of range");`,
  );
  if (tail !== undefined)
    lines.push(...timingWriteLines(tail, 'foldElapsed', 'foldDelta', 'foldDeadline'));
  lines.push(
    'if (F.directMetrics) F.directMetrics.loopRounds += rounds;',
    'COUNT.loopRounds += rounds;',
    '}',
    ...close,
  );
  return lines;
}

function timingWriteLines(
  tail: TimingWrite,
  elapsed: string,
  delta: string,
  deadline: string,
): string[] {
  const added = `${elapsed} + ${delta}`;
  const value = tail.kind === 'tick' ? `${deadline} > 0 ? ${added} : 0` : added;
  return [`S[${tail.accumulator}] = ${value};`, dirty('SD', tail.accumulator)];
}

/** Constant integer value of a result after the reference analyzer's propagation. */
function constantNumber(constants: ReadonlyMap<number, Primitive>, id: number): number | undefined {
  const value = constants.get(id);
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function operationMap(body: RegionIR): ReadonlyMap<number, OperationIR> {
  const operations = new Map<number, OperationIR>();
  for (const operation of body.operations)
    if ('result' in operation) operations.set(operation.result, operation);
  return operations;
}

function memoryWidth(kind: OperationIR['kind']): number {
  if (kind === 'load8' || kind === 'store8') return 1;
  if (kind === 'load16le' || kind === 'load16be' || kind === 'store16le' || kind === 'store16be')
    return 2;
  return 4;
}

function memoryName(memory: MemoryRefIR): string | undefined {
  return memory.kind === 'memory' ? memory.name : undefined;
}

function memoryInRange(
  binding: DirectJitBinding,
  memory: string,
  offset: number,
  width: number,
): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0) return false;
  const length = binding.memoryLengths?.get(memory);
  return validIndex(length) && width <= length && offset <= length - width;
}

/** Prefix operations a fused span may execute; control flow and host effects stay normal. */
const spanPrefixKinds = new Set<OperationIR['kind']>([
  'constant',
  'read',
  'unary',
  'binary',
  'numeric',
  'optional',
  'isNone',
  'nonNull',
  'refEqual',
  'length',
  'field',
  'index',
  'local',
  'localRead',
  'localWrite',
  'write',
  'load8',
  'load16le',
  'load16be',
  'load32le',
  'load32be',
  'store8',
  'store16le',
  'store16be',
  'store32le',
  'store32be',
  'elapse',
]);

/** The canonical IR proof for every non-terminal member of a span. */
export function spanPrefixProof(
  operations: readonly OperationIR[],
  constants: ReadonlyMap<number, Primitive>,
  binding: DirectJitBinding,
  timing: PreparedTiming | undefined,
): boolean {
  const timingSlots =
    timing === undefined ? undefined : new Set<number>([timing.elapsed, timing.deadline]);
  let elapsed = 0;
  for (const operation of operations) {
    if (!spanPrefixKinds.has(operation.kind)) return false;
    switch (operation.kind) {
      case 'write': {
        const index = binding.states.get(operation.name);
        if (!validIndex(index)) return false;
        if (index === binding.pc.index) return false;
        if (binding.entryBlockedStates?.has(operation.name)) return false;
        if (binding.blockedStates?.has(operation.name)) return false;
        if (timingSlots?.has(index)) return false;
        if (timing?.blocked?.states.has(index)) return false;
        break;
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be': {
        const name = memoryName(operation.memory);
        if (name === undefined) return false;
        const index = binding.memories.get(name);
        if (!validIndex(index)) return false;
        const offset = constantNumber(constants, operation.offset);
        if (offset === undefined) return false;
        if (!memoryInRange(binding, name, offset, memoryWidth(operation.kind))) return false;
        if (operation.kind.startsWith('store')) {
          if (binding.codeMemories?.has(name)) return false;
          if (binding.entryBlockedMemories?.has(name)) return false;
          if (binding.blockedMemories?.has(name)) return false;
          if (timing?.blocked?.memories.has(index)) return false;
        }
        break;
      }
      case 'elapse': {
        elapsed++;
        const duration = constantNumber(constants, operation.duration);
        if (duration === undefined || duration <= 0) return false;
        break;
      }
      default:
        break;
    }
  }
  return elapsed === 1;
}

/** Prove the executed suffix preserves elapsed or adds exactly one round's duration. */
function timingTailProof(
  operations: readonly OperationIR[],
  timing: PreparedTiming | undefined,
  binding: DirectJitBinding,
  constants: ReadonlyMap<number, Primitive>,
  duration: number,
): LoopTail | undefined {
  if (operations.length === 0) return { kind: 'preserve' };
  if (
    timing === undefined ||
    timing.elapsed === timing.deadline ||
    timing.elapsed === binding.pc.index
  )
    return undefined;

  const [read, add, write, extra] = operations.filter(
    (operation) => operation.kind !== 'constant' || operation.constant.kind !== 'number',
  );
  if (
    extra !== undefined ||
    read?.kind !== 'read' ||
    read.resource !== 'state' ||
    read.type.kind !== 'number' ||
    binding.states.get(read.name) !== timing.elapsed ||
    add?.kind !== 'binary' ||
    add.operator !== 'add' ||
    add.type.kind !== 'number' ||
    write?.kind !== 'write' ||
    write.value !== add.result ||
    binding.states.get(write.name) !== timing.elapsed
  )
    return undefined;
  if (
    (add.left === read.result && constantNumber(constants, add.right) === duration) ||
    (add.right === read.result && constantNumber(constants, add.left) === duration)
  )
    return { kind: 'accumulate', accumulator: timing.elapsed };
  return undefined;
}

function yieldsValue(operations: readonly OperationIR[], value: number): boolean {
  const [operation] = operations;
  return operations.length === 1 && operation?.kind === 'yield' && operation.value === value;
}

/** Prove the arm taken while the registered guard is false and a round ends before service. */
export function guardedTimingTail(
  operations: readonly OperationIR[],
  timing: PreparedTiming | undefined,
  binding: DirectJitBinding,
  constants: ReadonlyMap<number, Primitive>,
  duration: number,
): TimingWrite | undefined {
  const guard = timing?.blocked;
  if (
    timing === undefined ||
    guard === undefined ||
    timing.elapsed === timing.deadline ||
    timing.elapsed === binding.pc.index ||
    timing.deadline === binding.pc.index ||
    guard.states.has(binding.pc.index) ||
    guard.states.has(timing.elapsed)
  )
    return undefined;

  const [elapsed, deadline, active, pending, due, blocked, slow, branch, extra] = operations.filter(
    (operation) => operation.kind !== 'constant' || operation.constant.kind !== 'number',
  );
  if (
    extra !== undefined ||
    elapsed?.kind !== 'read' ||
    elapsed.resource !== 'state' ||
    binding.states.get(elapsed.name) !== timing.elapsed ||
    deadline?.kind !== 'read' ||
    deadline.resource !== 'state' ||
    binding.states.get(deadline.name) !== timing.deadline ||
    active?.kind !== 'binary' ||
    active.operator !== 'notEqual' ||
    active.left !== deadline.result ||
    constantNumber(constants, active.right) !== 0 ||
    pending?.kind !== 'binary' ||
    pending.operator !== 'add' ||
    pending.left !== elapsed.result ||
    constantNumber(constants, pending.right) !== duration ||
    due?.kind !== 'and' ||
    due.left !== active.result ||
    blocked?.kind !== 'callValue' ||
    !blocked.pure ||
    blocked.name !== guard.name ||
    blocked.args.length !== 0 ||
    slow?.kind !== 'or' ||
    slow.left !== blocked.result ||
    !yieldsValue(slow.right.body.operations, due.result) ||
    branch?.kind !== 'if' ||
    branch.condition !== slow.result ||
    branch.no === undefined
  )
    return undefined;

  const [comparison, result] = due.right.body.operations;
  if (
    due.right.body.operations.length !== 2 ||
    comparison?.kind !== 'binary' ||
    comparison.operator !== 'greaterThanOrEqual' ||
    comparison.left !== pending.result ||
    comparison.right !== deadline.result ||
    result?.kind !== 'yield' ||
    result.value !== comparison.result
  )
    return undefined;

  const quiet = branch.no.operations;
  const write = quiet.at(-1);
  if (write?.kind !== 'write' || binding.states.get(write.name) !== timing.elapsed)
    return undefined;
  if (quiet.length === 1 && write.value === pending.result)
    return { kind: 'accumulate', accumulator: timing.elapsed };

  const [choose] = quiet;
  const zero = choose?.kind === 'select' ? choose.no.body.operations[0] : undefined;
  if (
    quiet.length === 2 &&
    choose?.kind === 'select' &&
    choose.condition === active.result &&
    write.value === choose.result &&
    yieldsValue(choose.yes.body.operations, pending.result) &&
    zero?.kind === 'yield' &&
    Object.is(constantNumber(constants, zero.value), 0) &&
    yieldsValue(choose.no.body.operations, zero.value)
  )
    return { kind: 'tick', accumulator: timing.elapsed };
  return undefined;
}

interface AddressParts {
  readonly kind: 'constant' | 'maskedByte';
  readonly memory?: string;
  readonly offset: number;
  readonly mask?: number;
  readonly bits?: number;
}

function addressParts(
  id: number,
  constants: ReadonlyMap<number, Primitive>,
  operations: ReadonlyMap<number, OperationIR>,
): AddressParts | undefined {
  const direct = constantNumber(constants, id);
  if (direct !== undefined) return { kind: 'constant', offset: direct };
  const operation = operations.get(id);
  if (operation === undefined) return undefined;
  if (operation.kind === 'unary' && operation.operator === 'positive')
    return addressParts(operation.value, constants, operations);
  if (operation.kind !== 'binary') return undefined;
  if (operation.operator === 'bitOr') {
    const masked = maskedAnd(operation.left, constants, operations);
    const bits = constantNumber(constants, operation.right);
    if (masked !== undefined && bits !== undefined && bits >= 0 && bits <= 255)
      return { ...masked, kind: 'maskedByte', bits };
    const reverse = maskedAnd(operation.right, constants, operations);
    const reverseBits = constantNumber(constants, operation.left);
    if (
      reverse !== undefined &&
      reverseBits !== undefined &&
      reverseBits >= 0 &&
      reverseBits <= 255
    )
      return { ...reverse, kind: 'maskedByte', bits: reverseBits };
    return undefined;
  }
  if (operation.operator === 'bitAnd') {
    const masked = maskedAnd(id, constants, operations);
    return masked === undefined ? undefined : { ...masked, kind: 'maskedByte', bits: 0 };
  }
  return undefined;
}

function maskedAnd(
  id: number,
  constants: ReadonlyMap<number, Primitive>,
  operations: ReadonlyMap<number, OperationIR>,
): { readonly memory: string; readonly offset: number; readonly mask: number } | undefined {
  const operation = operations.get(id);
  if (operation === undefined) return undefined;
  if (operation.kind === 'unary' && operation.operator === 'positive')
    return maskedAnd(operation.value, constants, operations);
  if (operation.kind !== 'binary' || operation.operator !== 'bitAnd') return undefined;
  const leftMask = constantNumber(constants, operation.left);
  const rightMask = constantNumber(constants, operation.right);
  const loadId = leftMask === undefined ? operation.left : operation.right;
  const mask = leftMask ?? rightMask;
  if (mask === undefined || mask < 0 || mask > 255) return undefined;
  const load = operations.get(loadId);
  if (load?.kind !== 'load8') return undefined;
  const memory = memoryName(load.memory);
  const offset = constantNumber(constants, load.offset);
  if (memory === undefined || offset === undefined || offset < 0) return undefined;
  return { memory, offset, mask };
}

function sameAddress(left: AddressParts | undefined, right: AddressParts | undefined): boolean {
  if (left === undefined || right === undefined || left.kind !== right.kind) return false;
  if (left.kind === 'constant') return right.kind === 'constant' && left.offset === right.offset;
  return (
    right.kind === 'maskedByte' &&
    left.memory === right.memory &&
    left.offset === right.offset &&
    left.mask === right.mask &&
    left.bits === right.bits
  );
}

function candidateAddress(candidate: LoopAddressStamp): AddressParts {
  return candidate.kind === 'constant'
    ? { kind: 'constant', offset: candidate.offset }
    : {
        kind: 'maskedByte',
        memory: candidate.memory,
        offset: candidate.offset,
        mask: candidate.mask,
        bits: candidate.bits,
      };
}

/** `(base - 1) & 255` from the stored value's defining operations. */
function minusOneBase(
  id: number,
  constants: ReadonlyMap<number, Primitive>,
  operations: ReadonlyMap<number, OperationIR>,
): number | undefined {
  let operation = operations.get(id);
  if (operation?.kind !== 'binary' || operation.operator !== 'bitAnd') return undefined;
  // Byte-oriented stores can mask the already wrapped decrement a second time.
  while (operation.kind === 'binary' && operation.operator === 'bitAnd') {
    const leftMask = constantNumber(constants, operation.left);
    const rightMask = constantNumber(constants, operation.right);
    const input =
      leftMask === 255 ? operation.right : rightMask === 255 ? operation.left : undefined;
    if (input === undefined) return undefined;
    operation = operations.get(input);
    if (operation === undefined) return undefined;
  }
  if (operation.kind !== 'binary' || operation.operator !== 'subtract') return undefined;
  if (constantNumber(constants, operation.right) !== 1) return undefined;
  if (constantNumber(constants, operation.left) !== undefined) return undefined;
  return operation.left;
}

type ZeroTest = 'nonZero' | 'zero';

function zeroTest(
  id: number,
  counterLoad: number,
  constants: ReadonlyMap<number, Primitive>,
  operations: ReadonlyMap<number, OperationIR>,
): ZeroTest | undefined {
  const operation = operations.get(id);
  if (operation === undefined) return undefined;
  if (operation.kind === 'unary' && operation.operator === 'not') {
    const inner = zeroTest(operation.value, counterLoad, constants, operations);
    return inner === undefined ? undefined : inner === 'zero' ? 'nonZero' : 'zero';
  }
  if (operation.kind !== 'binary') return undefined;
  const left = constantNumber(constants, operation.left);
  const right = constantNumber(constants, operation.right);
  if (right === 0 && minusOneBase(operation.left, constants, operations) === counterLoad) {
    if (operation.operator === 'notEqual' || operation.operator === 'greaterThan') return 'nonZero';
    if (operation.operator === 'equal') return 'zero';
    return undefined;
  }
  if (left === 0 && minusOneBase(operation.right, constants, operations) === counterLoad) {
    if (operation.operator === 'notEqual' || operation.operator === 'lessThan') return 'nonZero';
    if (operation.operator === 'equal') return 'zero';
    return undefined;
  }
  return undefined;
}

type BranchAction = 'self' | 'fallthrough';

/** One conditional arm may only write the logical PC and must not repeat the counter store. */
function branchAction(
  region: RegionIR,
  pc: number,
  nextPc: number,
  duration: number,
  pcName: string,
  constants: ReadonlyMap<number, Primitive>,
): BranchAction | undefined {
  let action: BranchAction | undefined;
  const pure = new Set<OperationIR['kind']>([
    'constant',
    'unary',
    'binary',
    'numeric',
    'optional',
    'isNone',
    'nonNull',
    'local',
    'localRead',
    'localWrite',
  ]);
  for (const operation of region.operations) {
    if (operation.kind === 'write' && operation.name === pcName) {
      const target = constantNumber(constants, operation.value);
      if (target !== pc && target !== nextPc) return undefined;
      const nextAction: BranchAction = target === pc ? 'self' : 'fallthrough';
      if (action !== undefined && action !== nextAction) return undefined;
      action = nextAction;
      continue;
    }
    if (operation.kind === 'redirect') {
      const target = constantNumber(constants, operation.target);
      const delay = constantNumber(constants, operation.delay);
      if (delay !== duration || (target !== pc && target !== nextPc)) return undefined;
      const nextAction: BranchAction = target === pc ? 'self' : 'fallthrough';
      if (action !== undefined && action !== nextAction) return undefined;
      action = nextAction;
      continue;
    }
    if (!pure.has(operation.kind)) return undefined;
  }
  return action ?? 'fallthrough';
}

export function sameOptimizationPlan(
  left: LoopPlan | SpanPlan,
  right: LoopPlan | SpanPlan,
): boolean {
  if (left === right) return true;
  const leftSpan = 'pcs' in left;
  const rightSpan = 'pcs' in right;
  if (leftSpan !== rightSpan) return false;
  if (leftSpan) {
    const a = left as SpanPlan;
    const b = right as SpanPlan;
    return (
      a.duration === b.duration &&
      a.terminal === b.terminal &&
      a.timing === b.timing &&
      a.prefix.length === b.prefix.length &&
      a.prefix.every(
        (entry, index) =>
          entry.instruction === b.prefix[index]!.instruction &&
          entry.tail?.kind === b.prefix[index]!.tail?.kind,
      ) &&
      a.pcs.length === b.pcs.length &&
      a.pcs.every((entry, index) => entry === b.pcs[index]) &&
      a.barrier.length === b.barrier.length &&
      a.barrier.every((entry, index) => entry === b.barrier[index])
    );
  }
  const a = left as LoopPlan;
  const b = right as LoopPlan;
  return (
    a.kind === b.kind &&
    a.instruction === b.instruction &&
    a.duration === b.duration &&
    a.memoryIndex === b.memoryIndex &&
    a.addressExpression === b.addressExpression &&
    a.timing === b.timing &&
    a.tail.kind === b.tail.kind
  );
}

/** Recursive pure-expression/read proof for the device blocking helper. */
export function guardRegion(
  region: RegionIR,
  binding: DirectJitBinding,
  constants: ReadonlyMap<number, Primitive>,
): boolean {
  for (const operation of region.operations) {
    switch (operation.kind) {
      case 'constant':
        if (operation.constant.kind === 'bytes' || operation.constant.kind === 'record')
          return false;
        break;
      case 'read':
        if (operation.resource !== 'state') return false;
        break;
      case 'unary':
      case 'binary':
      case 'numeric':
      case 'optional':
      case 'isNone':
      case 'local':
      case 'localRead':
      case 'localWrite':
      case 'yield':
      case 'returnValue':
        break;
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be': {
        const name = memoryName(operation.memory);
        const offset = constantNumber(constants, operation.offset);
        if (
          name === undefined ||
          offset === undefined ||
          !memoryInRange(binding, name, offset, memoryWidth(operation.kind))
        )
          return false;
        break;
      }
      case 'if':
        if (!guardRegion(operation.yes, binding, constants)) return false;
        if (operation.no !== undefined && !guardRegion(operation.no, binding, constants))
          return false;
        break;
      case 'match':
        for (const arm of operation.arms)
          if (!guardRegion(arm.body, binding, constants)) return false;
        if (operation.otherwise && !guardRegion(operation.otherwise, binding, constants))
          return false;
        break;
      case 'select':
        if (
          !guardRegion(operation.yes.body, binding, constants) ||
          !guardRegion(operation.no.body, binding, constants)
        )
          return false;
        break;
      case 'and':
      case 'or':
        if (!guardRegion(operation.right.body, binding, constants)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/** Structural proof behind `DirectJitLoopCandidate`. */
export function loopProof(
  pc: number,
  body: RegionIR,
  instruction: Instruction,
  binding: DirectJitBinding,
  candidate: LoopStamp,
  timing: PreparedTiming | undefined,
): LoopPlan | undefined {
  if (instruction.isolated || instruction.stop || instruction.guard.length !== 0) return undefined;
  if (candidate.address === undefined)
    return candidate.kind === 'spin'
      ? spinProof(pc, body, instruction, binding, timing)
      : undefined;
  return decrementProof(pc, body, instruction, binding, candidate, timing);
}

function spinProof(
  pc: number,
  body: RegionIR,
  instruction: Instruction,
  binding: DirectJitBinding,
  timing: PreparedTiming | undefined,
): LoopPlan | undefined {
  const constants = constantsOf(body);
  let duration: number | undefined;
  let sawTarget = false;
  let terminator = -1;
  body.operations.forEach((operation, index) => {
    if (terminator < 0 && (operation.kind === 'elapse' || operation.kind === 'redirect'))
      terminator = index;
  });
  if (terminator < 0) return undefined;
  const prefix = body.operations.slice(0, terminator);
  const terminatorOperation = body.operations[terminator]!;
  const pure = new Set<OperationIR['kind']>([
    'constant',
    'unary',
    'binary',
    'numeric',
    'optional',
    'isNone',
    'nonNull',
    'local',
    'localRead',
    'localWrite',
    'read',
  ]);
  for (const operation of prefix) {
    if (operation.kind === 'write' && operation.name === binding.pc.name) {
      const target = constantNumber(constants, operation.value);
      if (target !== pc) return undefined;
      sawTarget = true;
      continue;
    }
    if (!pure.has(operation.kind)) return undefined;
  }
  if (terminatorOperation.kind === 'elapse') {
    const value = constantNumber(constants, terminatorOperation.duration);
    if (value === undefined || value <= 0) return undefined;
    duration = value;
  } else {
    if (terminatorOperation.kind !== 'redirect') return undefined;
    const target = constantNumber(constants, terminatorOperation.target);
    const delay = constantNumber(constants, terminatorOperation.delay);
    if (target !== pc || delay === undefined || delay <= 0) return undefined;
    duration = delay;
    sawTarget = true;
  }
  if (!sawTarget || duration === undefined) return undefined;
  const suffix = body.operations.slice(terminator + 1);
  const tail =
    timingTailProof(suffix, timing, binding, constants, duration) ??
    guardedTimingTail(suffix, timing, binding, constants, duration);
  if (tail === undefined) return undefined;
  return {
    kind: 'spin',
    instruction,
    duration,
    memoryIndex: undefined,
    addressExpression: undefined,
    timing,
    tail,
  };
}

function decrementProof(
  pc: number,
  body: RegionIR,
  instruction: Instruction,
  binding: DirectJitBinding,
  candidate: LoopStamp,
  timing: PreparedTiming | undefined,
): LoopPlan | undefined {
  const constants = constantsOf(body);
  const operations = operationMap(body);
  const lengths = binding.memoryLengths;
  if (candidate.memory === undefined || candidate.address === undefined || lengths === undefined)
    return undefined;
  if (binding.codeMemories?.has(candidate.memory)) return undefined;
  if (
    binding.blockedMemories?.has(candidate.memory) ||
    binding.entryBlockedMemories?.has(candidate.memory)
  )
    return undefined;
  const memoryIndex = binding.memories.get(candidate.memory);
  if (!validIndex(memoryIndex)) return undefined;
  const address = candidateAddress(candidate.address);
  if (address.kind === 'maskedByte') {
    // The selector byte must not alias the counter store, or a folded write would change
    // the address of later rounds.
    if (address.memory === candidate.memory) return undefined;
    const selectorLength = lengths.get(address.memory!);
    if (!validIndex(selectorLength) || address.offset >= selectorLength) return undefined;
    if (!validIndex(binding.memories.get(address.memory!))) return undefined;
    const counterLength = lengths.get(candidate.memory);
    const last = (address.mask! | address.bits!) >>> 0;
    if (!validIndex(counterLength) || last >= counterLength) return undefined;
  } else if (!memoryInRange(binding, candidate.memory, address.offset, 1)) {
    return undefined;
  }
  let elapseIndex = -1;
  body.operations.forEach((operation, index) => {
    if (operation.kind === 'elapse') elapseIndex = index;
  });
  if (elapseIndex < 0) return undefined;
  const elapse = body.operations[elapseIndex]!;
  if (elapse.kind !== 'elapse') return undefined;
  const duration = constantNumber(constants, elapse.duration);
  if (duration === undefined || duration <= 0) return undefined;
  const prefix = body.operations.slice(0, elapseIndex);
  let store = -1;
  prefix.forEach((operation, index) => {
    if (operation.kind === 'store8') store = index;
  });
  if (store < 0) return undefined;
  const storeOperation = prefix[store]!;
  if (storeOperation.kind !== 'store8') return undefined;
  if (memoryName(storeOperation.memory) !== candidate.memory) return undefined;
  const storeAddress = addressParts(storeOperation.offset, constants, operations);
  if (!sameAddress(storeAddress, address)) return undefined;
  const counter = minusOneBase(storeOperation.value, constants, operations);
  if (counter === undefined) return undefined;
  const load = operations.get(counter);
  if (load?.kind !== 'load8' || memoryName(load.memory) !== candidate.memory) return undefined;
  const loadAddress = addressParts(load.offset, constants, operations);
  if (!sameAddress(loadAddress, address)) return undefined;

  let conditional = false;
  const pure = new Set<OperationIR['kind']>([
    'constant',
    'unary',
    'binary',
    'numeric',
    'optional',
    'isNone',
    'nonNull',
    'local',
    'localRead',
    'localWrite',
    'read',
    'load8',
  ]);
  for (let index = 0; index < prefix.length; index++) {
    const operation = prefix[index]!;
    if (index === store) continue;
    if (
      operation.kind === 'load8' ||
      operation.kind === 'load16le' ||
      operation.kind === 'load16be' ||
      operation.kind === 'load32le' ||
      operation.kind === 'load32be'
    ) {
      if (
        operation.kind === 'load8' &&
        sameAddress(addressParts(operation.offset, constants, operations), address)
      )
        continue;
      const name = memoryName(operation.memory);
      const offset = constantNumber(constants, operation.offset);
      if (
        name === undefined ||
        offset === undefined ||
        !memoryInRange(binding, name, offset, memoryWidth(operation.kind))
      )
        return undefined;
      continue;
    }
    if (operation.kind === 'if') {
      if (conditional) return undefined;
      const test = zeroTest(operation.condition, counter, constants, operations);
      if (test === undefined) return undefined;
      const yes = branchAction(
        operation.yes,
        pc,
        instruction.nextPcValue,
        duration,
        binding.pc.name,
        constants,
      );
      const no =
        operation.no === undefined
          ? 'fallthrough'
          : branchAction(
              operation.no,
              pc,
              instruction.nextPcValue,
              duration,
              binding.pc.name,
              constants,
            );
      if (yes === undefined || no === undefined) return undefined;
      if (
        test === 'nonZero'
          ? yes !== 'self' || no !== 'fallthrough'
          : yes !== 'fallthrough' || no !== 'self'
      )
        return undefined;
      conditional = true;
      continue;
    }
    if (operation.kind === 'store8' || operation.kind === 'write' || operation.kind === 'redirect')
      return undefined;
    if (!pure.has(operation.kind)) return undefined;
  }
  if (!conditional) return undefined;
  const suffix = body.operations.slice(elapseIndex + 1);
  const tail =
    timingTailProof(suffix, timing, binding, constants, duration) ??
    (timing?.blocked?.memories.has(memoryIndex)
      ? undefined
      : guardedTimingTail(suffix, timing, binding, constants, duration));
  if (tail === undefined) return undefined;
  return {
    kind: 'decrement8',
    instruction,
    duration,
    memoryIndex,
    addressExpression:
      address.kind === 'constant'
        ? String(address.offset)
        : `(((M[${binding.memories.get(address.memory!)}][${address.offset}] & ${address.mask}) | ${address.bits}))`,
    timing,
    tail,
  };
}
