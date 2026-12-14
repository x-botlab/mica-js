import type { DirectJitBinding, DirectJitPinSample } from '../types.js';
import type { OperationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import { type Primitive, fold } from '../analysis.js';
import {
  type CallEffects,
  type DirectFunctionIR,
  appendLines,
  comparisons,
  predicates,
} from './helpers.js';

/** Whether a redirect sits inside a nested statement branch rather than at the top level. */
export function hasBranchRedirect(region: RegionIR): boolean {
  return region.operations.some(redirectInOperation);
}

/** A redirect anywhere in this region, including its own operation list. */
function regionHasRedirect(region: RegionIR): boolean {
  return region.operations.some(
    (operation) => operation.kind === 'redirect' || redirectInOperation(operation),
  );
}

function redirectInOperation(operation: OperationIR): boolean {
  switch (operation.kind) {
    case 'redirect':
      // A top-level redirect keeps the original linear terminal path.
      return false;
    case 'if':
      return (
        regionHasRedirect(operation.yes) ||
        (operation.no !== undefined && regionHasRedirect(operation.no))
      );
    case 'match':
      return (
        operation.arms.some((arm) => regionHasRedirect(arm.body)) ||
        (operation.otherwise !== undefined && regionHasRedirect(operation.otherwise))
      );
    case 'while':
      return regionHasRedirect(operation.test.body) || regionHasRedirect(operation.body);
    case 'loop':
      return regionHasRedirect(operation.body);
    case 'and':
    case 'or':
      return regionHasRedirect(operation.right.body);
    case 'select':
      return regionHasRedirect(operation.yes.body) || regionHasRedirect(operation.no.body);
    case 'assert':
      return operation.message !== undefined && regionHasRedirect(operation.message.body);
    default:
      return false;
  }
}

interface PinWriteCounts {
  readonly counts: Map<string, number>;
  unknown: boolean;
}

function mergePinWriteCounts(
  target: PinWriteCounts,
  source: PinWriteCounts,
  mode: 'sum' | 'max',
): void {
  if (source.unknown) target.unknown = true;
  for (const [pin, n] of source.counts) {
    const prev = target.counts.get(pin) ?? 0;
    target.counts.set(pin, mode === 'sum' ? Math.min(2, prev + n) : Math.max(prev, n));
  }
}

function scanPinWrites(
  region: RegionIR,
  functions: ReadonlyMap<string, DirectFunctionIR> | undefined,
  memo: Map<string, PinWriteCounts>,
  visiting: Set<string>,
): PinWriteCounts {
  const out: PinWriteCounts = { counts: new Map(), unknown: false };
  const visitOp = (op: OperationIR): void => {
    switch (op.kind) {
      case 'writeIntent':
        if (op.pin.kind === 'pin') {
          out.counts.set(op.pin.name, Math.min(2, (out.counts.get(op.pin.name) ?? 0) + 1));
        } else {
          out.unknown = true;
        }
        return;
      case 'call':
      case 'callValue': {
        const fn = functions?.get(op.name);
        if (fn === undefined || visiting.has(op.name)) {
          out.unknown = true;
          return;
        }
        let fnCounts = memo.get(op.name);
        if (fnCounts === undefined) {
          visiting.add(op.name);
          fnCounts = scanPinWrites(fn.body, functions, memo, visiting);
          visiting.delete(op.name);
          memo.set(op.name, fnCounts);
        }
        mergePinWriteCounts(out, fnCounts, 'sum');
        return;
      }
      case 'if': {
        const branch = scanPinWrites(op.yes, functions, memo, visiting);
        if (op.no) {
          mergePinWriteCounts(branch, scanPinWrites(op.no, functions, memo, visiting), 'max');
        }
        mergePinWriteCounts(out, branch, 'sum');
        return;
      }
      case 'match': {
        const branch: PinWriteCounts = { counts: new Map(), unknown: false };
        for (const arm of op.arms) {
          mergePinWriteCounts(branch, scanPinWrites(arm.body, functions, memo, visiting), 'max');
        }
        if (op.otherwise) {
          mergePinWriteCounts(
            branch,
            scanPinWrites(op.otherwise, functions, memo, visiting),
            'max',
          );
        }
        mergePinWriteCounts(out, branch, 'sum');
        return;
      }
      case 'select': {
        const branch = scanPinWrites(op.yes.body, functions, memo, visiting);
        mergePinWriteCounts(branch, scanPinWrites(op.no.body, functions, memo, visiting), 'max');
        mergePinWriteCounts(out, branch, 'sum');
        return;
      }
      case 'while': {
        const both = scanPinWrites(op.test.body, functions, memo, visiting);
        mergePinWriteCounts(both, scanPinWrites(op.body, functions, memo, visiting), 'sum');
        if (both.unknown) out.unknown = true;
        for (const pin of both.counts.keys()) out.counts.set(pin, 2);
        return;
      }
      case 'loop': {
        const body = scanPinWrites(op.body, functions, memo, visiting);
        if (body.unknown) out.unknown = true;
        for (const pin of body.counts.keys()) out.counts.set(pin, 2);
        return;
      }
      case 'and':
      case 'or':
        mergePinWriteCounts(out, scanPinWrites(op.right.body, functions, memo, visiting), 'sum');
        return;
      case 'assert':
        if (op.message) {
          mergePinWriteCounts(
            out,
            scanPinWrites(op.message.body, functions, memo, visiting),
            'sum',
          );
        }
        return;
      default:
        return;
    }
  };
  for (const op of region.operations) visitOp(op);
  return out;
}

interface BindingScanMemo {
  readonly pinWrites: Map<string, PinWriteCounts>;
  readonly readsSample: Map<string, boolean>;
}

const bindingScanMemos = new WeakMap<DirectJitBinding, BindingScanMemo>();

export function bindingScanMemo(binding: DirectJitBinding): BindingScanMemo {
  let memo = bindingScanMemos.get(binding);
  if (memo === undefined) {
    memo = { pinWrites: new Map(), readsSample: new Map() };
    bindingScanMemos.set(binding, memo);
  }
  return memo;
}

export function computeSingleWritePins(
  region: RegionIR,
  functions: ReadonlyMap<string, DirectFunctionIR> | undefined,
  memo: Map<string, PinWriteCounts> = new Map(),
): ReadonlySet<string> {
  const result = scanPinWrites(region, functions, memo, new Set());
  const single = new Set<string>();
  if (result.unknown) return single;
  for (const [pin, count] of result.counts) {
    if (count === 1) single.add(pin);
  }
  return single;
}

/** Whether `region` or any statically reachable callee reads a non-constant pin sample or derived declaration. */
export function regionReadsSample(
  region: RegionIR,
  functions?: ReadonlyMap<string, DirectFunctionIR>,
  constantPinSamples?: ReadonlyMap<string, DirectJitPinSample>,
  memo?: Map<string, boolean>,
): boolean {
  const visiting = new Set<string>();
  let cycleHit = false;
  const visit = (sub: RegionIR): boolean => {
    for (const operation of sub.operations) {
      switch (operation.kind) {
        case 'readSample':
          if (operation.pin.kind === 'pin' && constantPinSamples?.has(operation.pin.name)) break;
          return true;
        case 'read':
          if (operation.resource === 'derived') return true;
          break;
        case 'call':
        case 'callValue': {
          if (functions === undefined) return true;
          const callee = functions.get(operation.name);
          if (callee === undefined) return true;
          const cached = memo?.get(operation.name);
          if (cached !== undefined) {
            if (cached) return true;
            break;
          }
          if (visiting.has(operation.name)) {
            cycleHit = true;
            break;
          }
          visiting.add(operation.name);
          const prevCycle = cycleHit;
          cycleHit = false;
          const hits = visit(callee.body);
          const subCycle = cycleHit;
          cycleHit = prevCycle || subCycle;
          visiting.delete(operation.name);
          if (hits || !subCycle) memo?.set(operation.name, hits);
          if (hits) return true;
          break;
        }
        case 'if':
          if (visit(operation.yes) || (operation.no !== undefined && visit(operation.no)))
            return true;
          break;
        case 'match':
          if (
            operation.arms.some((arm) => visit(arm.body)) ||
            (operation.otherwise !== undefined && visit(operation.otherwise))
          )
            return true;
          break;
        case 'while':
          if (visit(operation.test.body) || visit(operation.body)) return true;
          break;
        case 'loop':
          if (visit(operation.body)) return true;
          break;
        case 'and':
        case 'or':
          if (visit(operation.right.body)) return true;
          break;
        case 'select':
          if (visit(operation.yes.body) || visit(operation.no.body)) return true;
          break;
        case 'assert':
          if (operation.message !== undefined && visit(operation.message.body)) return true;
          break;
        default:
          break;
      }
    }
    return false;
  };
  return visit(region);
}

const EMPTY_STATE_SLOTS: ReadonlySet<number> = new Set();

export const STATE_FREE_HOST_EFFECTS: CallEffects = { slots: EMPTY_STATE_SLOTS, usesTime: true };
export const STATE_AND_TIME_FREE_HOST_EFFECTS: CallEffects = {
  slots: EMPTY_STATE_SLOTS,
  usesTime: false,
};

export function collectLocalWriteInfo(
  region: RegionIR,
  written: Set<number>,
  nonBooleanWritten: Set<number>,
  staticBools = new Set<number>(),
): void {
  const visitRegion = (sub: RegionIR): void => {
    for (const op of sub.operations) visitOp(op);
  };
  const visitOp = (op: OperationIR): void => {
    switch (op.kind) {
      case 'constant':
        if (op.constant.kind === 'bool') staticBools.add(op.result);
        return;
      case 'unary':
        if (op.operator === 'not') staticBools.add(op.result);
        return;
      case 'binary':
        if (comparisons.has(op.operator)) staticBools.add(op.result);
        return;
      case 'numeric':
        if (predicates.has(op.builtin)) staticBools.add(op.result);
        return;
      case 'refEqual':
      case 'isNone':
        staticBools.add(op.result);
        return;
      case 'localWrite':
        written.add(op.local);
        if (!staticBools.has(op.value)) nonBooleanWritten.add(op.local);
        return;
      case 'if':
        visitRegion(op.yes);
        if (op.no !== undefined) visitRegion(op.no);
        return;
      case 'match':
        for (const arm of op.arms) visitRegion(arm.body);
        if (op.otherwise !== undefined) visitRegion(op.otherwise);
        return;
      case 'while':
        visitRegion(op.test.body);
        visitRegion(op.body);
        return;
      case 'loop':
        visitRegion(op.body);
        return;
      case 'select': {
        visitRegion(op.yes.body);
        visitRegion(op.no.body);
        const yesTail = op.yes.body.operations.at(-1);
        const noTail = op.no.body.operations.at(-1);
        if (
          yesTail?.kind === 'yield' &&
          noTail?.kind === 'yield' &&
          staticBools.has(yesTail.value) &&
          staticBools.has(noTail.value)
        ) {
          staticBools.add(op.result);
        }
        return;
      }
      case 'and':
      case 'or':
        visitRegion(op.right.body);
        staticBools.add(op.result);
        return;
      case 'assert':
        if (op.message !== undefined) visitRegion(op.message.body);
        return;
      default:
        return;
    }
  };
  visitRegion(region);
}

/** Merge consecutive `if (c)` statements (no `else`) sharing the same condition value or unwritten local. */
export function mergeAdjacentIfs(
  ops: readonly OperationIR[],
  writtenLocals: ReadonlySet<number>,
): readonly OperationIR[] {
  let changed = false;
  let normalized: OperationIR[] | undefined;
  let ifWithoutElse = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]!;
    const next = normalizeIfChildren(op, writtenLocals);
    if (next !== op) {
      if (normalized === undefined) normalized = ops.slice();
      normalized[idx] = next;
      changed = true;
    }
    if (next.kind === 'if' && next.no === undefined) ifWithoutElse++;
  }
  const source = normalized ?? ops;
  if (ifWithoutElse < 2) return source;

  const unwrittenLocalOf = new Map<number, number>();
  for (const op of source) {
    if (op.kind === 'localRead' && !writtenLocals.has(op.local)) {
      unwrittenLocalOf.set(op.result, op.local);
    }
  }
  const conditionKey = (id: number): string => {
    const local = unwrittenLocalOf.get(id);
    return local !== undefined ? `L${local}` : `V${id}`;
  };

  const merged: OperationIR[] = [];
  let i = 0;
  while (i < source.length) {
    const op = source[i]!;
    if (op.kind !== 'if' || op.no !== undefined) {
      merged.push(op);
      i++;
      continue;
    }
    const key = conditionKey(op.condition);
    let combinedYes: OperationIR[] | undefined;
    let cursor = i + 1;
    while (cursor < source.length) {
      const skipped: OperationIR[] = [];
      let probe = cursor;
      while (probe < source.length) {
        const candidate = source[probe]!;
        if (
          (candidate.kind === 'localRead' && !writtenLocals.has(candidate.local)) ||
          (candidate.kind === 'constant' && candidate.constant.kind !== 'bytes')
        ) {
          skipped.push(candidate);
          probe++;
          continue;
        }
        break;
      }
      const next = probe < source.length ? source[probe]! : undefined;
      if (next?.kind !== 'if' || next.no !== undefined || conditionKey(next.condition) !== key) {
        break;
      }
      if (skipped.length > 0) appendLines(merged, skipped);
      if (combinedYes === undefined) combinedYes = [...op.yes.operations];
      appendLines(combinedYes, next.yes.operations);
      changed = true;
      cursor = probe + 1;
    }
    if (combinedYes !== undefined) {
      merged.push({ ...op, yes: { ...op.yes, operations: combinedYes } });
      i = cursor;
    } else {
      merged.push(op);
      i++;
    }
  }
  return changed ? merged : ops;
}

function normalizeIfChildren(op: OperationIR, writtenLocals: ReadonlySet<number>): OperationIR {
  switch (op.kind) {
    case 'if': {
      const yesOps = mergeAdjacentIfs(op.yes.operations, writtenLocals);
      const noOps = op.no ? mergeAdjacentIfs(op.no.operations, writtenLocals) : undefined;
      if (yesOps === op.yes.operations && (!op.no || noOps === op.no.operations)) return op;
      return {
        ...op,
        yes: yesOps === op.yes.operations ? op.yes : { ...op.yes, operations: yesOps },
        ...(op.no
          ? { no: noOps === op.no.operations ? op.no : { ...op.no, operations: noOps! } }
          : {}),
      };
    }
    case 'match': {
      let changed = false;
      const arms = op.arms.map((arm) => {
        const nextOps = mergeAdjacentIfs(arm.body.operations, writtenLocals);
        if (nextOps === arm.body.operations) return arm;
        changed = true;
        return { ...arm, body: { ...arm.body, operations: nextOps } };
      });
      const otherwiseOps = op.otherwise
        ? mergeAdjacentIfs(op.otherwise.operations, writtenLocals)
        : undefined;
      if (op.otherwise && otherwiseOps !== op.otherwise.operations) changed = true;
      if (!changed) return op;
      return {
        ...op,
        arms,
        ...(op.otherwise
          ? {
              otherwise:
                otherwiseOps === op.otherwise.operations
                  ? op.otherwise
                  : { ...op.otherwise, operations: otherwiseOps! },
            }
          : {}),
      };
    }
    case 'while': {
      const bodyOps = mergeAdjacentIfs(op.body.operations, writtenLocals);
      return bodyOps === op.body.operations
        ? op
        : { ...op, body: { ...op.body, operations: bodyOps } };
    }
    case 'loop': {
      const bodyOps = mergeAdjacentIfs(op.body.operations, writtenLocals);
      return bodyOps === op.body.operations
        ? op
        : { ...op, body: { ...op.body, operations: bodyOps } };
    }
    default:
      return op;
  }
}

function regionHasStateOrLocalOrEffect(region: RegionIR): boolean {
  for (const op of region.operations) {
    switch (op.kind) {
      case 'constant':
        if (op.constant.kind === 'bytes') return true;
        break;
      case 'unary':
      case 'binary':
      case 'numeric':
      case 'yield':
        break;
      case 'select':
        if (
          regionHasStateOrLocalOrEffect(op.yes.body) ||
          regionHasStateOrLocalOrEffect(op.no.body)
        ) {
          return true;
        }
        break;
      case 'and':
      case 'or':
        if (regionHasStateOrLocalOrEffect(op.right.body)) return true;
        break;
      default:
        return true;
    }
  }
  return false;
}

/** Straight-line dead store elimination for overwritten `state` and `local` writes. */
export function findDeadStores(
  ops: readonly OperationIR[],
  tracksEntryBlockedState: (name: string) => boolean,
  ignoredReads?: ReadonlySet<OperationIR>,
): Set<OperationIR> {
  const dead = new Set<OperationIR>();
  const scan = (list: readonly OperationIR[]): void => {
    if (list.length < 2) {
      if (list.length === 1) {
        const op = list[0]!;
        if (op.kind === 'if') {
          scan(op.yes.operations);
          if (op.no !== undefined) scan(op.no.operations);
        } else if (op.kind === 'match') {
          for (const arm of op.arms) scan(arm.body.operations);
          if (op.otherwise !== undefined) scan(op.otherwise.operations);
        } else if (op.kind === 'while' || op.kind === 'loop') {
          scan(op.body.operations);
        }
      }
      return;
    }
    let overwrittenStates: Set<string> | undefined;
    let overwrittenLocals: Set<number> | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const op = list[i]!;
      switch (op.kind) {
        case 'constant':
        case 'unary':
        case 'binary':
        case 'numeric':
        case 'field':
        case 'optional':
        case 'isNone':
        case 'nonNull':
        case 'length':
        case 'index':
        case 'bytes':
        case 'refEqual':
        case 'record':
        case 'memoryLength':
        case 'combineIntents':
        case 'parameter':
        case 'reactionValue':
        case 'reactionCapture':
        case 'now':
          break;
        case 'select':
          if (
            regionHasStateOrLocalOrEffect(op.yes.body) ||
            regionHasStateOrLocalOrEffect(op.no.body)
          ) {
            overwrittenStates?.clear();
            overwrittenLocals?.clear();
          }
          break;
        case 'and':
        case 'or':
          if (regionHasStateOrLocalOrEffect(op.right.body)) {
            overwrittenStates?.clear();
            overwrittenLocals?.clear();
          }
          break;
        case 'read':
          if (op.resource === 'state') {
            if (!ignoredReads?.has(op)) overwrittenStates?.delete(op.name);
          } else {
            overwrittenStates?.clear();
            overwrittenLocals?.clear();
          }
          break;
        case 'write':
          if (overwrittenStates?.has(op.name) && !tracksEntryBlockedState(op.name)) {
            dead.add(op);
          } else {
            (overwrittenStates ??= new Set()).add(op.name);
          }
          break;
        case 'localRead':
          overwrittenLocals?.delete(op.local);
          break;
        case 'localWrite':
          if (overwrittenLocals?.has(op.local)) {
            dead.add(op);
          } else {
            (overwrittenLocals ??= new Set()).add(op.local);
          }
          break;
        case 'local':
          overwrittenLocals?.delete(op.local);
          break;
        case 'if':
          scan(op.yes.operations);
          if (op.no !== undefined) scan(op.no.operations);
          overwrittenStates?.clear();
          overwrittenLocals?.clear();
          break;
        case 'match':
          for (const arm of op.arms) scan(arm.body.operations);
          if (op.otherwise !== undefined) scan(op.otherwise.operations);
          overwrittenStates?.clear();
          overwrittenLocals?.clear();
          break;
        case 'while':
          scan(op.body.operations);
          overwrittenStates?.clear();
          overwrittenLocals?.clear();
          break;
        case 'loop':
          scan(op.body.operations);
          overwrittenStates?.clear();
          overwrittenLocals?.clear();
          break;
        default:
          overwrittenStates?.clear();
          overwrittenLocals?.clear();
          break;
      }
    }
  };
  scan(ops);
  return dead;
}

/** Side-effect-free IR operations whose statement and SSA slot can be skipped when dead. */
export function isPureEliminableOp(op: OperationIR): boolean {
  switch (op.kind) {
    case 'constant':
      return op.constant.kind !== 'bytes';
    case 'localRead':
    case 'unary':
    case 'binary':
    case 'numeric':
    case 'field':
    case 'isNone':
    case 'nonNull':
    case 'optional':
      return true;
    case 'read':
      return op.resource === 'state';
    case 'select':
      return (
        !regionHasStateOrLocalOrEffect(op.yes.body) && !regionHasStateOrLocalOrEffect(op.no.body)
      );
    default:
      return false;
  }
}

export type UsedValueSet = Uint8Array | ReadonlySet<number>;

export function isValueUsed(used: UsedValueSet, id: number): boolean {
  return used instanceof Uint8Array ? (id < used.length ? used[id] !== 0 : false) : used.has(id);
}

/** Backward liveness pass over SSA value IDs, ignoring `deadOps`. */
export function findUsedValues(
  ops: readonly OperationIR[],
  deadOps: ReadonlySet<OperationIR>,
  constBools?: ReadonlyMap<number, boolean>,
): UsedValueSet {
  let flat: Uint8Array | undefined = new Uint8Array(2048);
  let overflow: Set<number> | undefined;
  const ensureCapacity = (id: number): Uint8Array => {
    let size = flat!.length;
    while (size <= id) size <<= 1;
    const next = new Uint8Array(size);
    next.set(flat!);
    flat = next;
    return next;
  };
  const addUsed = (id: number): void => {
    if (overflow !== undefined) {
      overflow.add(id);
      return;
    }
    if (id >= 65_536) {
      overflow = new Set();
      const buf = flat!;
      for (let i = 0; i < buf.length; i++) if (buf[i] !== 0) overflow.add(i);
      overflow.add(id);
      flat = undefined;
      return;
    }
    const buf = id < flat!.length ? flat! : ensureCapacity(id);
    buf[id] = 1;
  };
  const hasUsed = (id: number): boolean =>
    overflow !== undefined ? overflow.has(id) : id < flat!.length && flat![id] !== 0;

  const markRegionInputs = (region: RegionIR): void => {
    for (let i = region.operations.length - 1; i >= 0; i--) {
      markOp(region.operations[i]!, true);
    }
  };

  const markValueRegion = (valueRegion: ValueRegionIR): void => {
    markRegionInputs(valueRegion.body);
  };

  const markOp = (op: OperationIR, forceLive: boolean): void => {
    if (deadOps.has(op)) return;
    if (!forceLive && 'result' in op && isPureEliminableOp(op) && !hasUsed(op.result)) {
      return;
    }
    switch (op.kind) {
      case 'unary':
      case 'field':
      case 'length':
      case 'optional':
      case 'isNone':
      case 'nonNull':
        addUsed(op.value);
        return;
      case 'binary':
        addUsed(op.left);
        addUsed(op.right);
        return;
      case 'numeric':
        for (const arg of op.args) addUsed(arg);
        return;
      case 'record':
        for (const field of op.fields) addUsed(field.value);
        return;
      case 'bytes':
        for (const el of op.elements) addUsed(el);
        return;
      case 'index':
        addUsed(op.value);
        addUsed(op.index);
        return;
      case 'local':
        addUsed(op.initial);
        return;
      case 'localWrite':
      case 'write':
      case 'writeIntent':
      case 'send':
      case 'returnValue':
      case 'yield':
        addUsed(op.value);
        return;
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
      case 'loadF32le':
      case 'loadF64le':
        addUsed(op.offset);
        return;
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
      case 'storeF32le':
      case 'storeF64le':
        addUsed(op.offset);
        addUsed(op.value);
        return;
      case 'copyBytes':
        addUsed(op.offset);
        addUsed(op.length);
        return;
      case 'resistor':
        addUsed(op.resistance);
        return;
      case 'combineIntents':
        for (const v of op.values) addUsed(v);
        return;
      case 'call':
      case 'callValue':
        for (const arg of op.args) {
          if (arg.kind === 'value') addUsed(arg.value);
        }
        return;
      case 'assert':
        addUsed(op.condition);
        if (op.message !== undefined) markValueRegion(op.message);
        return;
      case 'debugTrap':
        if (op.pc !== undefined) addUsed(op.pc);
        return;
      case 'wait':
      case 'elapse':
        addUsed(op.duration);
        return;
      case 'redirect':
        addUsed(op.target);
        addUsed(op.delay);
        return;
      case 'if':
        if (op.no !== undefined) {
          for (let i = op.no.operations.length - 1; i >= 0; i--) {
            markOp(op.no.operations[i]!, false);
          }
        }
        for (let i = op.yes.operations.length - 1; i >= 0; i--) {
          markOp(op.yes.operations[i]!, false);
        }
        addUsed(op.condition);
        return;
      case 'match':
        if (op.otherwise !== undefined) {
          for (let i = op.otherwise.operations.length - 1; i >= 0; i--) {
            markOp(op.otherwise.operations[i]!, false);
          }
        }
        for (let i = op.arms.length - 1; i >= 0; i--) {
          const armOps = op.arms[i]!.body.operations;
          for (let j = armOps.length - 1; j >= 0; j--) markOp(armOps[j]!, false);
        }
        addUsed(op.value);
        return;
      case 'while':
        for (let i = op.body.operations.length - 1; i >= 0; i--) {
          markOp(op.body.operations[i]!, false);
        }
        markValueRegion(op.test);
        return;
      case 'loop':
        for (let i = op.body.operations.length - 1; i >= 0; i--) {
          markOp(op.body.operations[i]!, false);
        }
        return;
      case 'and':
      case 'or':
        markValueRegion(op.right);
        addUsed(op.left);
        return;
      case 'select': {
        const condBool = constBools?.get(op.condition);
        if (condBool === true && isPrunableDeadValueRegion(op.no.body)) {
          markValueRegion(op.yes);
          addUsed(op.condition);
          return;
        }
        if (condBool === false && isPrunableDeadValueRegion(op.yes.body)) {
          markValueRegion(op.no);
          addUsed(op.condition);
          return;
        }
        markValueRegion(op.no);
        markValueRegion(op.yes);
        addUsed(op.condition);
        return;
      }
      default:
        return;
    }
  };

  for (let i = ops.length - 1; i >= 0; i--) {
    markOp(ops[i]!, false);
  }
  return flat ?? overflow!;
}

function isPrunableDeadValueRegion(region: RegionIR): boolean {
  for (const op of region.operations) {
    switch (op.kind) {
      case 'constant':
        if (op.constant.kind === 'bytes') return false;
        break;
      case 'unary':
      case 'binary':
      case 'numeric':
      case 'localRead':
      case 'combineIntents':
      case 'yield':
        break;
      case 'read':
        if (op.resource !== 'state') return false;
        break;
      case 'resistor':
        if (op.to.kind !== 'pin') return false;
        break;
      case 'select':
        if (!isPrunableDeadValueRegion(op.yes.body) || !isPrunableDeadValueRegion(op.no.body))
          return false;
        break;
      case 'and':
      case 'or':
        if (!isPrunableDeadValueRegion(op.right.body)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

interface KnownBits {
  readonly mayOne: number;
  readonly mustOne: number;
  readonly isInt32: boolean;
}

const UNKNOWN_BITS: KnownBits = { mayOne: 0xffffffff, mustOne: 0, isInt32: false };

export interface StraightLineOptResult {
  readonly operations: readonly OperationIR[];
  readonly forwardedReads: ReadonlySet<OperationIR>;
  readonly constBools: ReadonlyMap<number, boolean>;
}

type StripResult =
  | { readonly kind: 'zero' }
  | { readonly kind: 'id'; readonly id: number }
  | { readonly kind: 'or'; readonly left: number; readonly right: number }
  | undefined;

/**
 * Sound intra-region pass combining straight-line state load-after-store forwarding,
 * uint32 known-bits propagation, distributive bit-mask stripping (so overwritten flag bits
 * uncover dead stores cleanly), constant folding, and dominator CSE for pure scalar ops.
 */
export function optimizeStraightLineIR(ops: readonly OperationIR[]): StraightLineOptResult {
  if (ops.length === 0) {
    return { operations: ops, forwardedReads: new Set(), constBools: new Map() };
  }
  const alias = new Map<number, number>();
  const constValues = new Map<number, Primitive>();
  const knownBits = new Map<number, KnownBits>();
  const bitOrDef = new Map<number, { readonly left: number; readonly right: number }>();
  const stateValue = new Map<string, number>();
  const exprTable = new Map<string, number>();
  const exprUndo: string[] = [];
  const scalarIds = new Set<number>();
  const forwardedReads = new Set<OperationIR>();
  const constBools = new Map<number, boolean>();
  let anyChanged = false;

  const resolve = (id: number): number => {
    let cur = id;
    let next = alias.get(cur);
    while (next !== undefined && next !== cur) {
      cur = next;
      next = alias.get(cur);
    }
    return cur;
  };

  const rewriteDirectInputs = (op: OperationIR): OperationIR => {
    switch (op.kind) {
      case 'unary':
      case 'field':
      case 'length':
      case 'optional':
      case 'isNone':
      case 'nonNull':
      case 'localWrite':
      case 'write':
      case 'writeIntent':
      case 'send':
      case 'match':
      case 'returnValue':
      case 'yield': {
        const next = resolve(op.value);
        return next === op.value ? op : { ...op, value: next };
      }
      case 'binary': {
        const left = resolve(op.left);
        const right = resolve(op.right);
        return left === op.left && right === op.right ? op : { ...op, left, right };
      }
      case 'numeric': {
        const nextArgs = mapIdsIfChanged(op.args, resolve);
        return nextArgs === op.args ? op : { ...op, args: nextArgs };
      }
      case 'record': {
        let changed = false;
        const fields = op.fields.map((field) => {
          const next = resolve(field.value);
          if (next === field.value) return field;
          changed = true;
          return { ...field, value: next };
        });
        return changed ? { ...op, fields } : op;
      }
      case 'bytes': {
        const elements = mapIdsIfChanged(op.elements, resolve);
        return elements === op.elements ? op : { ...op, elements };
      }
      case 'index': {
        const value = resolve(op.value);
        const index = resolve(op.index);
        return value === op.value && index === op.index ? op : { ...op, value, index };
      }
      case 'local': {
        const initial = resolve(op.initial);
        return initial === op.initial ? op : { ...op, initial };
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
      case 'loadF32le':
      case 'loadF64le': {
        const offset = resolve(op.offset);
        return offset === op.offset ? op : { ...op, offset };
      }
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
      case 'storeF32le':
      case 'storeF64le': {
        const offset = resolve(op.offset);
        const value = resolve(op.value);
        return offset === op.offset && value === op.value ? op : { ...op, offset, value };
      }
      case 'copyBytes': {
        const offset = resolve(op.offset);
        const length = resolve(op.length);
        return offset === op.offset && length === op.length ? op : { ...op, offset, length };
      }
      case 'resistor': {
        const resistance = resolve(op.resistance);
        return resistance === op.resistance ? op : { ...op, resistance };
      }
      case 'combineIntents': {
        const values = mapIdsIfChanged(op.values, resolve);
        return values === op.values ? op : { ...op, values };
      }
      case 'call':
      case 'callValue': {
        let changed = false;
        const args = op.args.map((arg) => {
          if (arg.kind !== 'value') return arg;
          const next = resolve(arg.value);
          if (next === arg.value) return arg;
          changed = true;
          return { ...arg, value: next };
        });
        return changed ? { ...op, args } : op;
      }
      case 'if':
      case 'select':
      case 'assert': {
        const condition = resolve(op.condition);
        return condition === op.condition ? op : { ...op, condition };
      }
      case 'and':
      case 'or': {
        const left = resolve(op.left);
        return left === op.left ? op : { ...op, left };
      }
      case 'wait':
      case 'elapse': {
        const duration = resolve(op.duration);
        return duration === op.duration ? op : { ...op, duration };
      }
      case 'redirect': {
        const target = resolve(op.target);
        const delay = resolve(op.delay);
        return target === op.target && delay === op.delay ? op : { ...op, target, delay };
      }
      case 'debugTrap': {
        if (op.pc === undefined) return op;
        const pc = resolve(op.pc);
        return pc === op.pc ? op : { ...op, pc };
      }
      default:
        return op;
    }
  };

  const makeNumberConst = (
    result: number,
    source: OperationIR,
    value: number,
  ): Extract<OperationIR, { kind: 'constant' }> => ({
    kind: 'constant',
    result,
    type: 'type' in source ? source.type : { kind: 'number' },
    constant: { kind: 'number', value },
  });

  const makeBoolConst = (
    result: number,
    source: OperationIR,
    value: boolean,
  ): Extract<OperationIR, { kind: 'constant' }> => ({
    kind: 'constant',
    result,
    type: 'type' in source ? source.type : { kind: 'bool' },
    constant: { kind: 'bool', value },
  });

  const stripMask = (id: number, mask: number, depth: number): StripResult => {
    const kb = knownBits.get(id) ?? UNKNOWN_BITS;
    if ((kb.mayOne & mask) === 0) return { kind: 'zero' };
    if (kb.isInt32 && (kb.mayOne & ~mask) === 0) return { kind: 'id', id };
    if (depth >= 8) return undefined;
    const def = bitOrDef.get(id);
    if (def === undefined) return undefined;
    const leftBits = knownBits.get(def.left) ?? UNKNOWN_BITS;
    const rightBits = knownBits.get(def.right) ?? UNKNOWN_BITS;
    if ((leftBits.mayOne & mask) === 0) return stripMask(def.right, mask, depth + 1);
    if ((rightBits.mayOne & mask) === 0) return stripMask(def.left, mask, depth + 1);
    const sa = stripMask(def.left, mask, depth + 1);
    const sb = stripMask(def.right, mask, depth + 1);
    if (
      sa !== undefined &&
      sa.kind === 'id' &&
      sb !== undefined &&
      sb.kind === 'id' &&
      (sa.id !== def.left || sb.id !== def.right)
    ) {
      return { kind: 'or', left: sa.id, right: sb.id };
    }
    return undefined;
  };

  const numberKnownBits = (value: number): KnownBits => {
    const bits = (value | 0) >>> 0;
    return {
      mayOne: bits,
      mustOne: bits,
      isInt32: !Object.is(value, -0) && (value | 0) === value,
    };
  };

  const recordConstant = (id: number, value: Primitive): void => {
    constValues.set(id, value);
    if (typeof value === 'boolean') {
      constBools.set(id, value);
      scalarIds.add(id);
    } else if (typeof value === 'number') {
      scalarIds.add(id);
      knownBits.set(id, numberKnownBits(value));
    }
  };

  const argKey = (id: number): string => {
    if (constValues.has(id)) {
      const v = constValues.get(id);
      if (typeof v === 'number') return `c:n:${Object.is(v, -0) ? '-0' : String(v)}`;
      if (typeof v === 'boolean') return v ? 'c:b:1' : 'c:b:0';
    }
    return `v:${id}`;
  };

  const constNumberArm = (region: RegionIR): number | undefined => {
    const list = region.operations;
    if (list.length !== 2) return undefined;
    const first = list[0]!;
    const second = list[1]!;
    if (
      first.kind === 'constant' &&
      first.constant.kind === 'number' &&
      second.kind === 'yield' &&
      second.value === first.result
    ) {
      return first.constant.value;
    }
    return undefined;
  };

  const visitScoped = (
    regionOps: readonly OperationIR[],
    foldOps: boolean,
  ): readonly OperationIR[] => {
    const mark = exprUndo.length;
    const result = visitRegion(regionOps, foldOps);
    while (exprUndo.length > mark) exprTable.delete(exprUndo.pop()!);
    return result;
  };

  const restoreStates = (saved: readonly (readonly [string, number])[] | undefined): void => {
    stateValue.clear();
    if (saved !== undefined) {
      for (let i = 0; i < saved.length; i++) {
        const entry = saved[i]!;
        stateValue.set(entry[0], entry[1]);
      }
    }
  };

  const visitRegion = (
    regionOps: readonly OperationIR[],
    foldOps = true,
  ): readonly OperationIR[] => {
    let mutated = false;
    let out: OperationIR[] | undefined;
    const commitAt = (index: number, nextOp: OperationIR): void => {
      if (nextOp !== regionOps[index]!) {
        anyChanged = true;
        mutated = true;
        if (out === undefined) out = regionOps.slice();
        out[index] = nextOp;
      }
    };

    for (let index = 0; index < regionOps.length; index++) {
      let op = alias.size === 0 ? regionOps[index]! : rewriteDirectInputs(regionOps[index]!);
      if ('result' in op && (op.type.kind === 'number' || op.type.kind === 'bool')) {
        scalarIds.add(op.result);
      }

      switch (op.kind) {
        case 'constant':
          if (op.constant.kind === 'number' || op.constant.kind === 'bool') {
            recordConstant(op.result, op.constant.value);
          } else if (op.constant.kind === 'string' || op.constant.kind === 'enum') {
            constValues.set(
              op.result,
              op.constant.kind === 'string' ? op.constant.value : op.constant.member,
            );
          }
          break;
        case 'read':
          if (op.resource === 'state') {
            const known = stateValue.get(op.name);
            if (known !== undefined) {
              alias.set(op.result, known);
              forwardedReads.add(op);
              anyChanged = true;
            }
          } else {
            stateValue.clear();
          }
          break;
        case 'write':
          stateValue.set(op.name, op.value);
          break;
        case 'load8':
          knownBits.set(op.result, { mayOne: 0xff, mustOne: 0, isInt32: true });
          break;
        case 'load16le':
        case 'load16be':
          knownBits.set(op.result, { mayOne: 0xffff, mustOne: 0, isInt32: true });
          break;
        case 'load32le':
        case 'load32be':
          break;
        case 'unary': {
          if (!foldOps) break;
          const folded = fold(op, constValues);
          if (folded !== undefined) {
            if (typeof folded.value === 'number') {
              op = makeNumberConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
            if (typeof folded.value === 'boolean') {
              op = makeBoolConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
          }
          if (op.operator === 'bitNot') {
            const a = knownBits.get(op.value) ?? UNKNOWN_BITS;
            knownBits.set(op.result, {
              mayOne: ~a.mustOne >>> 0,
              mustOne: ~a.mayOne >>> 0,
              isInt32: true,
            });
          }
          const key = `u:${op.operator}:${argKey(op.value)}`;
          const prev = exprTable.get(key);
          if (prev !== undefined) {
            alias.set(op.result, prev);
            anyChanged = true;
          } else {
            exprTable.set(key, op.result);
            exprUndo.push(key);
          }
          break;
        }
        case 'binary': {
          if (!foldOps) break;
          const folded = fold(op, constValues);
          if (folded !== undefined) {
            if (typeof folded.value === 'number') {
              op = makeNumberConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
            if (typeof folded.value === 'boolean') {
              op = makeBoolConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
          }
          if (op.operator === 'bitAnd') {
            const leftConst = constValues.get(op.left);
            const rightConst = constValues.get(op.right);
            const maskVal =
              typeof rightConst === 'number' && Number.isFinite(rightConst)
                ? rightConst
                : typeof leftConst === 'number' && Number.isFinite(leftConst)
                  ? leftConst
                  : undefined;
            if (maskVal !== undefined) {
              const other = maskVal === rightConst ? op.left : op.right;
              const mask = (maskVal | 0) >>> 0;
              const stripped = stripMask(other, mask, 0);
              if (stripped?.kind === 'zero') {
                op = makeNumberConst(op.result, op, 0);
                recordConstant(op.result, 0);
                break;
              }
              if (stripped?.kind === 'id') {
                alias.set(op.result, stripped.id);
                anyChanged = true;
                break;
              }
              if (stripped?.kind === 'or') {
                op = {
                  ...op,
                  operator: 'bitOr',
                  left: stripped.left,
                  right: stripped.right,
                };
                bitOrDef.set(op.result, { left: stripped.left, right: stripped.right });
                const a = knownBits.get(stripped.left) ?? UNKNOWN_BITS;
                const b = knownBits.get(stripped.right) ?? UNKNOWN_BITS;
                knownBits.set(op.result, {
                  mayOne: (a.mayOne | b.mayOne) >>> 0,
                  mustOne: (a.mustOne | b.mustOne) >>> 0,
                  isInt32: true,
                });
                break;
              }
            }
          } else if (op.operator === 'bitOr') {
            const leftConst = constValues.get(op.left);
            const rightConst = constValues.get(op.right);
            const constVal =
              typeof rightConst === 'number' && Number.isFinite(rightConst)
                ? rightConst
                : typeof leftConst === 'number' && Number.isFinite(leftConst)
                  ? leftConst
                  : undefined;
            if (constVal !== undefined) {
              const other = constVal === rightConst ? op.left : op.right;
              const kb = knownBits.get(other) ?? UNKNOWN_BITS;
              const bits = (constVal | 0) >>> 0;
              if (kb.isInt32 && (bits & ~kb.mustOne) === 0) {
                alias.set(op.result, other);
                anyChanged = true;
                break;
              }
            }
          }
          const a = knownBits.get(op.left) ?? UNKNOWN_BITS;
          const b = knownBits.get(op.right) ?? UNKNOWN_BITS;
          if (op.operator === 'bitAnd' || op.operator === 'bitOr' || op.operator === 'bitXor') {
            const mayOne =
              op.operator === 'bitAnd'
                ? (a.mayOne & b.mayOne) >>> 0
                : op.operator === 'bitOr'
                  ? (a.mayOne | b.mayOne) >>> 0
                  : ((a.mayOne & ~b.mustOne) | (~a.mustOne & b.mayOne)) >>> 0;
            const mustOne =
              op.operator === 'bitAnd'
                ? (a.mustOne & b.mustOne) >>> 0
                : op.operator === 'bitOr'
                  ? (a.mustOne | b.mustOne) >>> 0
                  : ((a.mustOne & ~b.mayOne) | (~a.mayOne & b.mustOne)) >>> 0;
            if (mayOne === mustOne) {
              const val = mayOne | 0;
              op = makeNumberConst(op.result, op, val);
              recordConstant(op.result, val);
              break;
            }
            knownBits.set(op.result, { mayOne, mustOne, isInt32: true });
            if (op.operator === 'bitOr') {
              bitOrDef.set(op.result, { left: op.left, right: op.right });
            }
          } else if (op.operator === 'shiftLeft' || op.operator === 'shiftRightUnsigned') {
            const shiftVal = constValues.get(op.right);
            if (typeof shiftVal === 'number' && Number.isFinite(shiftVal)) {
              const s = shiftVal & 31;
              if (op.operator === 'shiftLeft') {
                const mayOne = (a.mayOne << s) >>> 0;
                const mustOne = (a.mustOne << s) >>> 0;
                if (mayOne === mustOne) {
                  const val = mayOne | 0;
                  op = makeNumberConst(op.result, op, val);
                  recordConstant(op.result, val);
                  break;
                }
                knownBits.set(op.result, { mayOne, mustOne, isInt32: true });
              } else {
                const mayOne = (a.mayOne >>> s) >>> 0;
                const mustOne = (a.mustOne >>> s) >>> 0;
                if (mayOne === mustOne) {
                  const val = mayOne >>> 0;
                  op = makeNumberConst(op.result, op, val);
                  recordConstant(op.result, val);
                  break;
                }
                knownBits.set(op.result, {
                  mayOne,
                  mustOne,
                  isInt32: s > 0 || (mayOne & 0x80000000) === 0,
                });
              }
            }
          }
          if (
            (op.type.kind === 'number' || op.type.kind === 'bool') &&
            ((op.operator !== 'equal' && op.operator !== 'notEqual') ||
              (scalarIds.has(op.left) && scalarIds.has(op.right)))
          ) {
            const key = `b:${op.operator}:${argKey(op.left)}:${argKey(op.right)}`;
            const prev = exprTable.get(key);
            if (prev !== undefined) {
              alias.set(op.result, prev);
              anyChanged = true;
            } else {
              exprTable.set(key, op.result);
              exprUndo.push(key);
            }
          }
          break;
        }
        case 'numeric': {
          if (!foldOps) break;
          const folded = fold(op, constValues);
          if (folded !== undefined) {
            if (typeof folded.value === 'number') {
              op = makeNumberConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
            if (typeof folded.value === 'boolean') {
              op = makeBoolConst(op.result, op, folded.value);
              recordConstant(op.result, folded.value);
              break;
            }
          }
          break;
        }
        case 'if': {
          if (op.no === undefined) {
            const yesOps = visitScoped(op.yes.operations, foldOps);
            if (yesOps !== op.yes.operations) {
              op = { ...op, yes: { ...op.yes, operations: yesOps } };
            }
          } else {
            const savedState = stateValue.size > 0 ? [...stateValue] : undefined;
            const yesOps = visitScoped(op.yes.operations, foldOps);
            restoreStates(savedState);
            const noOps = visitScoped(op.no.operations, foldOps);
            if (yesOps !== op.yes.operations || noOps !== op.no.operations) {
              op = {
                ...op,
                yes: yesOps === op.yes.operations ? op.yes : { ...op.yes, operations: yesOps },
                no: noOps === op.no.operations ? op.no : { ...op.no, operations: noOps },
              };
            }
          }
          stateValue.clear();
          break;
        }
        case 'match': {
          const savedState = stateValue.size > 0 ? [...stateValue] : undefined;
          let armsChanged = false;
          const arms = op.arms.map((arm, armIndex) => {
            if (armIndex > 0) restoreStates(savedState);
            const nextOps = visitScoped(arm.body.operations, foldOps);
            if (nextOps === arm.body.operations) return arm;
            armsChanged = true;
            return { ...arm, body: { ...arm.body, operations: nextOps } };
          });
          let otherwiseOps: readonly OperationIR[] | undefined;
          if (op.otherwise) {
            if (op.arms.length > 0) restoreStates(savedState);
            otherwiseOps = visitScoped(op.otherwise.operations, foldOps);
          }
          if (armsChanged || (op.otherwise && otherwiseOps !== op.otherwise.operations)) {
            op = {
              ...op,
              arms: armsChanged ? arms : op.arms,
              ...(op.otherwise
                ? {
                    otherwise:
                      otherwiseOps === op.otherwise.operations
                        ? op.otherwise
                        : { ...op.otherwise, operations: otherwiseOps! },
                  }
                : {}),
            };
          }
          stateValue.clear();
          break;
        }
        case 'while': {
          stateValue.clear();
          const testOps = visitRegion(op.test.body.operations, false);
          stateValue.clear();
          const bodyOps = visitScoped(op.body.operations, foldOps);
          if (testOps !== op.test.body.operations || bodyOps !== op.body.operations) {
            op = {
              ...op,
              test:
                testOps === op.test.body.operations
                  ? op.test
                  : { ...op.test, body: { ...op.test.body, operations: testOps } },
              body: bodyOps === op.body.operations ? op.body : { ...op.body, operations: bodyOps },
            };
          }
          stateValue.clear();
          break;
        }
        case 'loop': {
          stateValue.clear();
          const bodyOps = visitScoped(op.body.operations, foldOps);
          if (bodyOps !== op.body.operations) {
            op = { ...op, body: { ...op.body, operations: bodyOps } };
          }
          stateValue.clear();
          break;
        }
        case 'and':
        case 'or': {
          const rightEffects = regionHasStateOrLocalOrEffect(op.right.body);
          const savedState = !rightEffects && stateValue.size > 0 ? [...stateValue] : undefined;
          const rightOps = visitRegion(op.right.body.operations, false);
          if (rightOps !== op.right.body.operations) {
            op = {
              ...op,
              right: { ...op.right, body: { ...op.right.body, operations: rightOps } },
            };
          }
          if (rightEffects) stateValue.clear();
          else restoreStates(savedState);
          break;
        }
        case 'select': {
          const yesConst = constNumberArm(op.yes.body);
          const noConst = constNumberArm(op.no.body);
          const condBool = constBools.get(op.condition);
          if (yesConst !== undefined && noConst !== undefined) {
            if (condBool === true) {
              knownBits.set(op.result, numberKnownBits(yesConst));
            } else if (condBool === false) {
              knownBits.set(op.result, numberKnownBits(noConst));
            } else {
              const yk = numberKnownBits(yesConst);
              const nk = numberKnownBits(noConst);
              knownBits.set(op.result, {
                mayOne: (yk.mayOne | nk.mayOne) >>> 0,
                mustOne: (yk.mustOne & nk.mustOne) >>> 0,
                isInt32: yk.isInt32 && nk.isInt32,
              });
            }
            break;
          }
          const savedState = stateValue.size > 0 ? [...stateValue] : undefined;
          const yesOps = visitRegion(op.yes.body.operations, false);
          restoreStates(savedState);
          const noOps = visitRegion(op.no.body.operations, false);
          if (yesOps !== op.yes.body.operations || noOps !== op.no.body.operations) {
            op = {
              ...op,
              yes:
                yesOps === op.yes.body.operations
                  ? op.yes
                  : { ...op.yes, body: { ...op.yes.body, operations: yesOps } },
              no:
                noOps === op.no.body.operations
                  ? op.no
                  : { ...op.no, body: { ...op.no.body, operations: noOps } },
            };
          }
          const yesLast = op.yes.body.operations.at(-1);
          const noLast = op.no.body.operations.at(-1);
          if (condBool === true && yesLast?.kind === 'yield') {
            const kb = knownBits.get(yesLast.value);
            if (kb !== undefined) knownBits.set(op.result, kb);
          } else if (condBool === false && noLast?.kind === 'yield') {
            const kb = knownBits.get(noLast.value);
            if (kb !== undefined) knownBits.set(op.result, kb);
          } else if (yesLast?.kind === 'yield' && noLast?.kind === 'yield') {
            const yk = knownBits.get(yesLast.value) ?? UNKNOWN_BITS;
            const nk = knownBits.get(noLast.value) ?? UNKNOWN_BITS;
            knownBits.set(op.result, {
              mayOne: (yk.mayOne | nk.mayOne) >>> 0,
              mustOne: (yk.mustOne & nk.mustOne) >>> 0,
              isInt32: yk.isInt32 && nk.isInt32,
            });
          }
          if (
            regionHasStateOrLocalOrEffect(op.yes.body) ||
            regionHasStateOrLocalOrEffect(op.no.body)
          ) {
            stateValue.clear();
          } else {
            restoreStates(savedState);
          }
          break;
        }
        case 'assert': {
          if (op.message !== undefined) {
            const msgOps = visitRegion(op.message.body.operations, false);
            if (msgOps !== op.message.body.operations) {
              op = {
                ...op,
                message: { ...op.message, body: { ...op.message.body, operations: msgOps } },
              };
            }
          }
          stateValue.clear();
          break;
        }
        case 'localRead':
        case 'local':
        case 'localWrite':
        case 'field':
        case 'optional':
        case 'isNone':
        case 'nonNull':
        case 'length':
        case 'index':
        case 'bytes':
        case 'refEqual':
        case 'record':
        case 'memoryLength':
        case 'combineIntents':
        case 'parameter':
        case 'reactionValue':
        case 'reactionCapture':
        case 'now':
        case 'resistor':
        case 'yield':
          break;
        default:
          stateValue.clear();
          break;
      }
      commitAt(index, op);
    }
    return mutated ? out! : regionOps;
  };

  const operations = visitRegion(ops, true);
  return {
    operations: anyChanged && operations !== ops ? operations : ops,
    forwardedReads,
    constBools,
  };
}

function mapIdsIfChanged(
  ids: readonly number[],
  resolve: (id: number) => number,
): readonly number[] {
  let out: number[] | undefined;
  for (let i = 0; i < ids.length; i++) {
    const prev = ids[i]!;
    const next = resolve(prev);
    if (next !== prev) {
      if (out === undefined) out = ids.slice();
      out[i] = next;
    }
  }
  return out ?? ids;
}
