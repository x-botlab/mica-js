import type { OperationIR, ValueRegionIR } from '@mica-js/device-model';
import {
  type DirectFunctionIR,
  type FrameLine,
  type FrameOperand,
  binary,
  comparisons,
  numeric,
  predicates,
  unary,
  validIndex,
} from './helpers.js';

export type GuardComparisonOp =
  'equal' | 'notEqual' | 'lessThan' | 'lessThanOrEqual' | 'greaterThan' | 'greaterThanOrEqual';

export interface GuardAtomCheck {
  readonly name: string;
  readonly op: GuardComparisonOp;
  readonly value: number | boolean;
}

export interface GuardFacts {
  readonly stateConstants: ReadonlyMap<string, number | boolean>;
  readonly conjuncts: ReadonlySet<string>;
  readonly atomicConjuncts: ReadonlySet<string>;
  readonly atomChecks: ReadonlyMap<string, GuardAtomCheck>;
  readonly disjunctiveArms: readonly {
    readonly whole: string;
    readonly arms: readonly ReadonlySet<string>[];
  }[];
}

export interface CompiledPureBoolGuard {
  readonly parts: FrameLine;
  readonly readSlots: ReadonlySet<number>;
  readonly facts: GuardFacts;
  readonly needsHelper: boolean;
}

export interface CompilePureBoolGuardOptions {
  readonly states: ReadonlyMap<string, number>;
  readonly bindingConstant: (name: string) => number | boolean | string | undefined;
  readonly literal: (value: unknown) => string;
  readonly resolveFn: (name: string) => DirectFunctionIR | undefined;
  readonly useBitHelpers: boolean;
  readonly guaranteedBoolStates?: ReadonlySet<string>;
}

type GuardPart = string | FrameOperand;
type LiteralVal = number | boolean | string;

type SymExpr =
  | { readonly kind: 'and'; readonly key: string; readonly left: SymExpr; readonly right: SymExpr }
  | { readonly kind: 'or'; readonly key: string; readonly left: SymExpr; readonly right: SymExpr }
  | {
      readonly kind: 'not';
      readonly key: string;
      readonly inner: SymExpr;
      readonly eqState?: { readonly name: string; readonly value: boolean };
    }
  | {
      readonly kind: 'const';
      readonly key: string;
      readonly value: LiteralVal;
    }
  | {
      readonly kind: 'state';
      readonly key: string;
      readonly name: string;
      readonly isBool: boolean;
    }
  | {
      readonly kind: 'binary';
      readonly key: string;
      readonly op: string;
      readonly left: SymExpr;
      readonly right: SymExpr;
      readonly eqState?: { readonly name: string; readonly value: number | boolean } | undefined;
      readonly atomCheck?: GuardAtomCheck | undefined;
    }
  | {
      readonly kind: 'other';
      readonly key: string;
      readonly stateName?: string;
    };

const MAX_GUARD_CHARS = 2_500;
const COMMUTATIVE_OPS = new Set([
  'equal',
  'notEqual',
  'add',
  'multiply',
  'bitAnd',
  'bitOr',
  'bitXor',
]);

function partLen(parts: readonly GuardPart[]): number {
  let total = 0;
  for (const part of parts) total += typeof part === 'string' ? part.length : part.source.length;
  return total;
}

function mergeParts(...groups: (readonly GuardPart[] | GuardPart)[]): GuardPart[] | undefined {
  const out: GuardPart[] = [];
  let len = 0;
  const push = (part: GuardPart): boolean => {
    const l = typeof part === 'string' ? part.length : part.source.length;
    len += l;
    if (len > MAX_GUARD_CHARS) return false;
    if (typeof part === 'string' && out.length > 0 && typeof out[out.length - 1] === 'string') {
      out[out.length - 1] = (out[out.length - 1] as string) + part;
    } else {
      out.push(part);
    }
    return true;
  };
  for (const group of groups) {
    if (Array.isArray(group)) {
      for (const item of group) if (!push(item)) return undefined;
    } else {
      if (!push(group as GuardPart)) return undefined;
    }
  }
  return out;
}

function constSym(value: LiteralVal): SymExpr {
  const tag =
    typeof value === 'boolean'
      ? `b:${value}`
      : typeof value === 'string'
        ? `s:${JSON.stringify(value)}`
        : Object.is(value, -0)
          ? 'n:-0'
          : `n:${value}`;
  return { kind: 'const', key: tag, value };
}

function isExactConstForState(value: LiteralVal): value is number | boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  return false;
}

function flipComparison(op: GuardComparisonOp): GuardComparisonOp {
  switch (op) {
    case 'lessThan':
      return 'greaterThan';
    case 'lessThanOrEqual':
      return 'greaterThanOrEqual';
    case 'greaterThan':
      return 'lessThan';
    case 'greaterThanOrEqual':
      return 'lessThanOrEqual';
    case 'equal':
      return 'equal';
    case 'notEqual':
      return 'notEqual';
  }
}

function makeBinarySym(op: string, rawLeft: SymExpr, rawRight: SymExpr): SymExpr {
  let atomCheck: GuardAtomCheck | undefined;
  if (
    op === 'equal' ||
    op === 'notEqual' ||
    op === 'lessThan' ||
    op === 'lessThanOrEqual' ||
    op === 'greaterThan' ||
    op === 'greaterThanOrEqual'
  ) {
    if (
      rawLeft.kind === 'state' &&
      rawRight.kind === 'const' &&
      isExactConstForState(rawRight.value)
    ) {
      atomCheck = { name: rawLeft.name, op, value: rawRight.value };
    } else if (
      rawRight.kind === 'state' &&
      rawLeft.kind === 'const' &&
      isExactConstForState(rawLeft.value)
    ) {
      atomCheck = { name: rawRight.name, op: flipComparison(op), value: rawLeft.value };
    }
  }

  let canonOp = op;
  let left = rawLeft;
  let right = rawRight;
  if (canonOp === 'greaterThan') {
    canonOp = 'lessThan';
    [left, right] = [right, left];
  } else if (canonOp === 'greaterThanOrEqual') {
    canonOp = 'lessThanOrEqual';
    [left, right] = [right, left];
  } else if (COMMUTATIVE_OPS.has(canonOp) && right.key < left.key) {
    [left, right] = [right, left];
  }

  const eqState =
    canonOp === 'equal' && atomCheck !== undefined
      ? { name: atomCheck.name, value: atomCheck.value }
      : undefined;

  return {
    kind: 'binary',
    key: `(${left.key} ${canonOp} ${right.key})`,
    op: canonOp,
    left,
    right,
    eqState,
    atomCheck,
  };
}

function negateSym(expr: SymExpr): SymExpr {
  if (expr.kind === 'const' && typeof expr.value === 'boolean') {
    return constSym(!expr.value);
  }
  if (expr.kind === 'not') {
    return expr.inner;
  }
  if (expr.kind === 'binary') {
    if (expr.op === 'equal') return makeBinarySym('notEqual', expr.left, expr.right);
    if (expr.op === 'notEqual') return makeBinarySym('equal', expr.left, expr.right);
  }
  if (expr.kind === 'state' && expr.isBool) {
    return {
      kind: 'not',
      key: `!(${expr.key})`,
      inner: expr,
      eqState: { name: expr.name, value: false },
    };
  }
  return { kind: 'not', key: `!(${expr.key})`, inner: expr };
}

function makeAndSym(left: SymExpr, right: SymExpr): SymExpr {
  const key = left.key <= right.key ? `(${left.key}&&${right.key})` : `(${right.key}&&${left.key})`;
  return { kind: 'and', key, left, right };
}

function makeOrSym(left: SymExpr, right: SymExpr): SymExpr {
  const key = left.key <= right.key ? `(${left.key}||${right.key})` : `(${right.key}||${left.key})`;
  return { kind: 'or', key, left, right };
}

function flattenAnd(expr: SymExpr, out: SymExpr[]): void {
  if (expr.kind === 'and') {
    flattenAnd(expr.left, out);
    flattenAnd(expr.right, out);
    return;
  }
  out.push(expr);
}

function flattenOr(expr: SymExpr, out: SymExpr[]): void {
  if (expr.kind === 'or') {
    flattenOr(expr.left, out);
    flattenOr(expr.right, out);
    return;
  }
  out.push(expr);
}

function collectArmKeys(
  expr: SymExpr,
  target: Set<string>,
  atomChecks: Map<string, GuardAtomCheck>,
): void {
  if (expr.kind === 'and') {
    collectArmKeys(expr.left, target, atomChecks);
    collectArmKeys(expr.right, target, atomChecks);
    return;
  }
  target.add(expr.key);
  if (expr.kind === 'binary' && expr.atomCheck !== undefined) {
    atomChecks.set(expr.key, expr.atomCheck);
  }
}

function extractGuardFacts(root: SymExpr): GuardFacts {
  const topConjuncts: SymExpr[] = [];
  flattenAnd(root, topConjuncts);

  const conjuncts = new Set<string>();
  const atomicConjuncts = new Set<string>();
  const atomChecks = new Map<string, GuardAtomCheck>();
  const disjunctiveArms: {
    readonly whole: string;
    readonly arms: readonly ReadonlySet<string>[];
  }[] = [];
  const stateConstants = new Map<string, number | boolean>();
  const conflictingStates = new Set<string>();

  const recordConst = (name: string, value: number | boolean): void => {
    if (conflictingStates.has(name)) return;
    const prev = stateConstants.get(name);
    if (prev !== undefined) {
      if (prev !== value) {
        stateConstants.delete(name);
        conflictingStates.add(name);
      }
      return;
    }
    stateConstants.set(name, value);
  };

  for (const item of topConjuncts) {
    conjuncts.add(item.key);
    if (item.kind === 'or') {
      const branches: SymExpr[] = [];
      flattenOr(item, branches);
      const arms = branches.map((branch) => {
        const keys = new Set<string>();
        collectArmKeys(branch, keys, atomChecks);
        return keys as ReadonlySet<string>;
      });
      disjunctiveArms.push({ whole: item.key, arms });
      continue;
    }
    atomicConjuncts.add(item.key);
    if (item.kind === 'binary' && item.atomCheck !== undefined) {
      atomChecks.set(item.key, item.atomCheck);
    }
    if (item.kind === 'binary' && item.eqState !== undefined) {
      recordConst(item.eqState.name, item.eqState.value);
    } else if (item.kind === 'state' && item.isBool) {
      recordConst(item.name, true);
    } else if (item.kind === 'not' && item.eqState !== undefined) {
      recordConst(item.eqState.name, item.eqState.value);
    }
  }

  return {
    stateConstants,
    conjuncts,
    atomicConjuncts,
    atomChecks,
    disjunctiveArms,
  };
}

function evalAtomCheck(check: GuardAtomCheck, actual: number | boolean): boolean {
  switch (check.op) {
    case 'equal':
      return actual === check.value;
    case 'notEqual':
      return actual !== check.value;
    case 'lessThan':
      return typeof actual === 'number' && typeof check.value === 'number' && actual < check.value;
    case 'lessThanOrEqual':
      return typeof actual === 'number' && typeof check.value === 'number' && actual <= check.value;
    case 'greaterThan':
      return typeof actual === 'number' && typeof check.value === 'number' && actual > check.value;
    case 'greaterThanOrEqual':
      return typeof actual === 'number' && typeof check.value === 'number' && actual >= check.value;
  }
}

export function guardImplies(strong: GuardFacts, weak: GuardFacts): boolean {
  if (weak.atomicConjuncts.size === 0 && weak.disjunctiveArms.length === 0) return false;
  const atomImplied = (key: string): boolean => {
    if (strong.conjuncts.has(key)) return true;
    const check = weak.atomChecks.get(key);
    if (check === undefined) return false;
    const actual = strong.stateConstants.get(check.name);
    return actual !== undefined && evalAtomCheck(check, actual);
  };
  for (const key of weak.atomicConjuncts) {
    if (!atomImplied(key)) return false;
  }
  for (const disj of weak.disjunctiveArms) {
    if (strong.conjuncts.has(disj.whole)) continue;
    if (!disj.arms.some((arm) => [...arm].every(atomImplied))) return false;
  }
  return true;
}

export function compilePureBoolGuardIR(
  fn: DirectFunctionIR,
  options: CompilePureBoolGuardOptions,
  depth = 0,
  active = new Set<string>(),
): CompiledPureBoolGuard | undefined {
  const result = compilePureBoolGuardInternal(fn, options, depth, active);
  if (result === undefined) return undefined;
  return {
    parts: Object.freeze(result.parts),
    readSlots: result.readSlots,
    facts: extractGuardFacts(result.sym),
    needsHelper: result.needsHelper,
  };
}

function compilePureBoolGuardInternal(
  fn: DirectFunctionIR,
  options: CompilePureBoolGuardOptions,
  depth: number,
  active: Set<string>,
):
  | {
      readonly parts: GuardPart[];
      readonly readSlots: Set<number>;
      readonly sym: SymExpr;
      readonly needsHelper: boolean;
    }
  | undefined {
  if (fn.params.length !== 0 || fn.returns?.kind !== 'bool' || depth > 3 || active.has(fn.name)) {
    return undefined;
  }
  const nextActive = new Set(active);
  nextActive.add(fn.name);

  const readSlots = new Set<number>();
  let needsHelper = false;

  const ensureBool = (
    parts: readonly GuardPart[],
    guaranteed: boolean,
  ): GuardPart[] | undefined => {
    if (guaranteed) return [...parts];
    needsHelper = true;
    if (parts.length === 1 && typeof parts[0] !== 'string') {
      const op = parts[0]!;
      return mergeParts('(typeof ', op, ' === "boolean" ? ', op, ' : H.checkBoolean(', op, '))');
    }
    return mergeParts('H.checkBoolean(', parts, ')');
  };

  const lowerPureOp = (
    op: OperationIR,
    values: Map<number, GuardPart[]>,
    syms: Map<number, SymExpr>,
    boolValues: Set<number>,
  ): boolean => {
    if (!('result' in op)) return false;
    switch (op.kind) {
      case 'constant': {
        const c = op.constant;
        if (c.kind !== 'number' && c.kind !== 'bool' && c.kind !== 'string' && c.kind !== 'enum') {
          return false;
        }
        const raw = c.kind === 'enum' ? c.member : c.value;
        const lit = options.literal(raw);
        if (lit.length > MAX_GUARD_CHARS) return false;
        if (c.kind === 'bool') boolValues.add(op.result);
        values.set(op.result, [lit]);
        syms.set(op.result, constSym(raw));
        return true;
      }
      case 'read': {
        if (op.resource === 'state') {
          const slot = options.states.get(op.name);
          if (!validIndex(slot)) return false;
          readSlots.add(slot);
          const isBool = options.guaranteedBoolStates?.has(op.name) === true;
          if (isBool) boolValues.add(op.result);
          values.set(op.result, [{ kind: 'state', slot, source: `S[${slot}]` }]);
          syms.set(op.result, { kind: 'state', key: `s:${op.name}`, name: op.name, isBool });
          return true;
        }
        if (op.resource === 'const') {
          const constant = options.bindingConstant(op.name);
          if (
            constant === undefined ||
            (typeof constant !== 'number' &&
              typeof constant !== 'boolean' &&
              typeof constant !== 'string')
          ) {
            return false;
          }
          const lit = options.literal(constant);
          if (lit.length > MAX_GUARD_CHARS) return false;
          if (typeof constant === 'boolean') boolValues.add(op.result);
          values.set(op.result, [lit]);
          syms.set(op.result, constSym(constant));
          return true;
        }
        return false;
      }
      case 'unary': {
        const operator = unary[op.operator];
        const val = values.get(op.value);
        const symVal = syms.get(op.value);
        if (!operator || !val || !symVal) return false;
        const expr = mergeParts(`(${operator}`, val, ')');
        if (!expr) return false;
        if (op.operator === 'not') {
          boolValues.add(op.result);
          syms.set(op.result, negateSym(symVal));
        } else {
          syms.set(op.result, { kind: 'other', key: `u:${op.operator}(${symVal.key})` });
        }
        values.set(op.result, expr);
        return true;
      }
      case 'binary': {
        const operator = binary[op.operator];
        const left = values.get(op.left);
        const right = values.get(op.right);
        const symLeft = syms.get(op.left);
        const symRight = syms.get(op.right);
        if (!operator || !left || !right || !symLeft || !symRight) return false;
        let expr: GuardPart[] | undefined;
        if (op.operator === 'shiftRightUnsigned') {
          if (options.useBitHelpers) {
            needsHelper = true;
            expr = mergeParts('H.shr(', left, ',', right, ')');
          } else {
            expr = mergeParts('(', left, ' >>> ', right, ')');
          }
        } else if (op.operator === 'bitAnd' && right.length === 1 && right[0] === '255') {
          if (options.useBitHelpers) {
            needsHelper = true;
            expr = mergeParts('H.u8(', left, ')');
          } else {
            expr = mergeParts('(', left, ' & 255)');
          }
        } else {
          expr = mergeParts('(', left, ` ${operator} `, right, ')');
        }
        if (!expr) return false;
        if (comparisons.has(op.operator)) boolValues.add(op.result);
        values.set(op.result, expr);
        syms.set(op.result, makeBinarySym(op.operator, symLeft, symRight));
        return true;
      }
      case 'numeric': {
        if (!numeric.has(op.builtin)) return false;
        const groups: (readonly GuardPart[] | GuardPart)[] = [];
        const argKeys: string[] = [];
        const owner = predicates.has(op.builtin) ? 'Number' : 'Math';
        groups.push(`${owner}.${op.builtin}(`);
        for (let i = 0; i < op.args.length; i++) {
          const arg = values.get(op.args[i]!);
          const symArg = syms.get(op.args[i]!);
          if (!arg || !symArg) return false;
          if (i > 0) groups.push(',');
          groups.push(arg);
          argKeys.push(symArg.key);
        }
        groups.push(')');
        const expr = mergeParts(...groups);
        if (!expr) return false;
        if (predicates.has(op.builtin)) boolValues.add(op.result);
        values.set(op.result, expr);
        syms.set(op.result, { kind: 'other', key: `num:${op.builtin}(${argKeys.join(',')})` });
        return true;
      }
      case 'and':
      case 'or': {
        const left = values.get(op.left);
        const symLeft = syms.get(op.left);
        if (!left || !symLeft) return false;
        const checkedLeft = ensureBool(left, boolValues.has(op.left));
        if (!checkedLeft) return false;
        const right = lowerValueRegion(op.right, values, syms, boolValues);
        if (!right) return false;
        const checkedRight = ensureBool(right.parts, right.isBool);
        if (!checkedRight) return false;
        const expr = mergeParts(
          '(',
          checkedLeft,
          op.kind === 'and' ? ' && ' : ' || ',
          checkedRight,
          ')',
        );
        if (!expr) return false;
        boolValues.add(op.result);
        values.set(op.result, expr);
        syms.set(
          op.result,
          op.kind === 'and' ? makeAndSym(symLeft, right.sym) : makeOrSym(symLeft, right.sym),
        );
        return true;
      }
      case 'select': {
        const cond = values.get(op.condition);
        const symCond = syms.get(op.condition);
        if (!cond || !symCond) return false;
        const checkedCond = ensureBool(cond, boolValues.has(op.condition));
        if (!checkedCond) return false;
        const yes = lowerValueRegion(op.yes, values, syms, boolValues);
        const no = yes ? lowerValueRegion(op.no, values, syms, boolValues) : undefined;
        if (!yes || !no) return false;
        if (op.type.kind === 'bool' && no.parts.length === 1 && no.parts[0] === 'false') {
          const checkedYes = ensureBool(yes.parts, yes.isBool);
          if (!checkedYes) return false;
          const expr = mergeParts('(', checkedCond, ' && ', checkedYes, ')');
          if (!expr) return false;
          boolValues.add(op.result);
          values.set(op.result, expr);
          syms.set(op.result, makeAndSym(symCond, yes.sym));
          return true;
        }
        if (op.type.kind === 'bool' && yes.parts.length === 1 && yes.parts[0] === 'true') {
          const checkedNo = ensureBool(no.parts, no.isBool);
          if (!checkedNo) return false;
          const expr = mergeParts('(', checkedCond, ' || ', checkedNo, ')');
          if (!expr) return false;
          boolValues.add(op.result);
          values.set(op.result, expr);
          syms.set(op.result, makeOrSym(symCond, no.sym));
          return true;
        }
        if (op.type.kind === 'bool' && yes.parts.length === 1 && yes.parts[0] === 'false') {
          const checkedNo = ensureBool(no.parts, no.isBool);
          if (!checkedNo) return false;
          const expr = mergeParts('(!', checkedCond, ' && ', checkedNo, ')');
          if (!expr) return false;
          boolValues.add(op.result);
          values.set(op.result, expr);
          syms.set(op.result, makeAndSym(negateSym(symCond), no.sym));
          return true;
        }
        if (op.type.kind === 'bool' && no.parts.length === 1 && no.parts[0] === 'true') {
          const checkedYes = ensureBool(yes.parts, yes.isBool);
          if (!checkedYes) return false;
          const expr = mergeParts('(!', checkedCond, ' || ', checkedYes, ')');
          if (!expr) return false;
          boolValues.add(op.result);
          values.set(op.result, expr);
          syms.set(op.result, makeOrSym(negateSym(symCond), yes.sym));
          return true;
        }
        const expr = mergeParts('(', checkedCond, ' ? ', yes.parts, ' : ', no.parts, ')');
        if (!expr) return false;
        if (op.type.kind === 'bool' && yes.isBool && no.isBool) boolValues.add(op.result);
        values.set(op.result, expr);
        syms.set(op.result, {
          kind: 'other',
          key: `sel(${symCond.key}?${yes.sym.key}:${no.sym.key})`,
        });
        return true;
      }
      case 'callValue': {
        if (op.args.length !== 0 || op.type.kind !== 'bool') return false;
        const subFn = options.resolveFn(op.name);
        if (subFn === undefined || subFn.params.length !== 0 || subFn.returns?.kind !== 'bool') {
          return false;
        }
        const subRes = compilePureBoolGuardInternal(subFn, options, depth + 1, nextActive);
        if (!subRes) return false;
        for (const s of subRes.readSlots) readSlots.add(s);
        if (subRes.needsHelper) needsHelper = true;
        boolValues.add(op.result);
        values.set(op.result, [...subRes.parts]);
        syms.set(op.result, subRes.sym);
        return partLen(subRes.parts) <= MAX_GUARD_CHARS;
      }
      default:
        return false;
    }
  };

  const lowerValueRegion = (
    vr: ValueRegionIR,
    outerValues: ReadonlyMap<number, GuardPart[]>,
    outerSyms: ReadonlyMap<number, SymExpr>,
    outerBools: ReadonlySet<number>,
  ): { parts: GuardPart[]; isBool: boolean; sym: SymExpr } | undefined => {
    const k = vr.type.kind;
    if (k !== 'number' && k !== 'bool' && k !== 'string' && k !== 'enum') return undefined;
    const ops = vr.body.operations;
    const last = ops[ops.length - 1];
    if (last?.kind !== 'yield') return undefined;
    const values = new Map(outerValues);
    const syms = new Map(outerSyms);
    const boolValues = new Set(outerBools);
    for (let i = 0; i < ops.length - 1; i++) {
      if (!lowerPureOp(ops[i]!, values, syms, boolValues)) return undefined;
    }
    const res = values.get(last.value);
    const symRes = syms.get(last.value);
    if (!res || !symRes) return undefined;
    return { parts: res, isBool: boolValues.has(last.value), sym: symRes };
  };

  const lowerBlock = (
    ops: readonly OperationIR[],
    outerValues: ReadonlyMap<number, GuardPart[]>,
    outerSyms: ReadonlyMap<number, SymExpr>,
    outerBools: ReadonlySet<number>,
  ): { parts: GuardPart[]; sym: SymExpr } | undefined => {
    const values = new Map(outerValues);
    const syms = new Map(outerSyms);
    const boolValues = new Set(outerBools);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (op.kind === 'returnValue') {
        const res = values.get(op.value);
        const symRes = syms.get(op.value);
        if (!res || !symRes) return undefined;
        const checked = ensureBool(res, boolValues.has(op.value));
        if (!checked) return undefined;
        return { parts: checked, sym: symRes };
      }
      if (op.kind === 'if') {
        const cond = values.get(op.condition);
        const symCond = syms.get(op.condition);
        if (!cond || !symCond) return undefined;
        const checkedCond = ensureBool(cond, boolValues.has(op.condition));
        if (!checkedCond) return undefined;
        const yes = lowerBlock(op.yes.operations, values, syms, boolValues);
        if (!yes) return undefined;
        const no =
          op.no !== undefined
            ? lowerBlock(op.no.operations, values, syms, boolValues)
            : lowerBlock(ops.slice(i + 1), values, syms, boolValues);
        if (!no) return undefined;
        if (no.parts.length === 1 && no.parts[0] === 'false') {
          const parts = mergeParts('(', checkedCond, ' && ', yes.parts, ')');
          return parts ? { parts, sym: makeAndSym(symCond, yes.sym) } : undefined;
        }
        if (yes.parts.length === 1 && yes.parts[0] === 'false') {
          const parts = mergeParts('(!', checkedCond, ' && ', no.parts, ')');
          return parts ? { parts, sym: makeAndSym(negateSym(symCond), no.sym) } : undefined;
        }
        if (yes.parts.length === 1 && yes.parts[0] === 'true') {
          const parts = mergeParts('(', checkedCond, ' || ', no.parts, ')');
          return parts ? { parts, sym: makeOrSym(symCond, no.sym) } : undefined;
        }
        if (no.parts.length === 1 && no.parts[0] === 'true') {
          const parts = mergeParts('(!', checkedCond, ' || ', yes.parts, ')');
          return parts ? { parts, sym: makeOrSym(negateSym(symCond), yes.sym) } : undefined;
        }
        const parts = mergeParts('(', checkedCond, ' ? ', yes.parts, ' : ', no.parts, ')');
        if (!parts) return undefined;
        return {
          parts,
          sym: { kind: 'other', key: `if(${symCond.key}?${yes.sym.key}:${no.sym.key})` },
        };
      }
      if (!lowerPureOp(op, values, syms, boolValues)) return undefined;
    }
    return undefined;
  };

  const lowered = lowerBlock(fn.body.operations, new Map(), new Map(), new Set());
  if (!lowered || partLen(lowered.parts) > MAX_GUARD_CHARS) return undefined;
  return { parts: lowered.parts, readSlots, sym: lowered.sym, needsHelper };
}
