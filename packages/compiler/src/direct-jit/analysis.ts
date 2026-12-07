import type { DirectJitBinding, DirectJitPinSample } from '../types.js';
import type { OperationIR, RegionIR } from '@mica-js/device-model';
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
