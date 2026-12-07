import type { DirectJitBinding, DirectJitPinSample } from '../types.js';
import type { OperationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import { type CallEffects, type DirectFunctionIR, comparisons, predicates } from './helpers.js';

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
      if (skipped.length > 0) merged.push(...skipped);
      if (combinedYes === undefined) combinedYes = [...op.yes.operations];
      combinedYes.push(...next.yes.operations);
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
            overwrittenStates?.delete(op.name);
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
        addUsed(op.offset);
        return;
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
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
      case 'select':
        markValueRegion(op.no);
        markValueRegion(op.yes);
        addUsed(op.condition);
        return;
      default:
        return;
    }
  };

  for (let i = ops.length - 1; i >= 0; i--) {
    markOp(ops[i]!, false);
  }
  return flat ?? overflow!;
}
