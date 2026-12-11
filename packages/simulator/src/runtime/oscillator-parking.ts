import type { DeclarationIR, RegionIR } from '@mica-js/device-model';
import type { ElectricalPin, ResistorBranch } from '../electrical';
import { MAX_TIME } from './execution';
import type { Instance } from './instance';
import type { Jit, Process, ResourceSlot } from './state';

interface TimeAssertBound {
  readonly maxTime: number;
  readonly constOffset: number;
  readonly usesPeriod: boolean;
  readonly stateName?: string;
}

interface OscillatorDescriptor {
  readonly outputPins: readonly ElectricalPin[];
  readonly outputSlots: readonly number[];
  readonly writtenStateNames: readonly string[];
  readonly writtenStateSlots: readonly ResourceSlot[];
  readonly readExternalStateSlots: readonly ResourceSlot[];
  readonly readExternalPinSlots: readonly ResourceSlot[];
  readonly allExternalSlots: readonly ResourceSlot[];
  readonly usesNow: boolean;
  readonly timeAssertBounds: readonly TimeAssertBound[];
}

const SLOPE_INV = 0;
const SLOPE_AFF = 1;
const SLOPE_UNSAFE = 2;
type TimeSlope = typeof SLOPE_INV | typeof SLOPE_AFF | typeof SLOPE_UNSAFE;

const ADDITIVE_OPS = new Set(['add', 'subtract']);
const COMPARE_OPS = new Set([
  'equal',
  'notEqual',
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
]);

function combineAdditiveSlope(left: TimeSlope, right: TimeSlope, isSub: boolean): TimeSlope {
  if (left === SLOPE_UNSAFE || right === SLOPE_UNSAFE) return SLOPE_UNSAFE;
  if (!isSub) {
    if (left === SLOPE_INV) return right;
    if (right === SLOPE_INV) return left;
    return SLOPE_UNSAFE;
  }
  if (right === SLOPE_INV) return left;
  if (left === SLOPE_AFF && right === SLOPE_AFF) return SLOPE_INV;
  return SLOPE_UNSAFE;
}

function combineCompareSlope(left: TimeSlope, right: TimeSlope): TimeSlope {
  if ((left === SLOPE_INV && right === SLOPE_INV) || (left === SLOPE_AFF && right === SLOPE_AFF)) {
    return SLOPE_INV;
  }
  return SLOPE_UNSAFE;
}

function joinSlope(left: TimeSlope | undefined, right: TimeSlope): TimeSlope {
  if (left === undefined) return right;
  if (left === SLOPE_UNSAFE || right === SLOPE_UNSAFE) return SLOPE_UNSAFE;
  if (left === right) return left;
  return SLOPE_AFF;
}

type AffBound =
  | { readonly kind: 'const'; readonly offset: number }
  | { readonly kind: 'period'; readonly constOffset: number }
  | { readonly kind: 'state'; readonly stateName: string; readonly constOffset: number };

function toAssertBound(bound: AffBound, maxTime: number): TimeAssertBound {
  if (bound.kind === 'state') {
    return {
      maxTime,
      constOffset: bound.constOffset,
      usesPeriod: false,
      stateName: bound.stateName,
    };
  }
  return {
    maxTime,
    constOffset: bound.kind === 'const' ? bound.offset : bound.constOffset,
    usesPeriod: bound.kind === 'period',
  };
}

function joinAffBound(
  left: AffBound | undefined,
  right: AffBound | undefined,
): AffBound | undefined {
  if (left === undefined || right === undefined) return undefined;
  if (left.kind === 'state' || right.kind === 'state') {
    if (left.kind === 'state' && right.kind === 'state' && left.stateName === right.stateName) {
      return {
        kind: 'state',
        stateName: left.stateName,
        constOffset: Math.max(left.constOffset, right.constOffset),
      };
    }
    return undefined;
  }
  if (left.kind === 'period' || right.kind === 'period') {
    const lo = left.kind === 'const' ? left.offset : left.constOffset;
    const ro = right.kind === 'const' ? right.offset : right.constOffset;
    return { kind: 'period', constOffset: Math.max(lo, ro) };
  }
  return { kind: 'const', offset: Math.max(left.offset, right.offset) };
}

function collectWaitDurationInfo(
  instance: Instance,
  rootBody: RegionIR,
  writtenStates: ReadonlySet<string>,
): {
  readonly waitDurationKeys: ReadonlySet<string>;
  readonly waitTargetKeys: ReadonlySet<string>;
  readonly waitDurationIdsByBody: ReadonlyMap<RegionIR, ReadonlySet<number>>;
  readonly waitTargetIdsByBody: ReadonlyMap<RegionIR, ReadonlySet<number>>;
} {
  const waitDurationKeys = new Set<string>();
  const waitTargetKeys = new Set<string>();
  const waitDurationIdsByBody = new Map<RegionIR, Set<number>>();
  const waitTargetIdsByBody = new Map<RegionIR, Set<number>>();
  const visiting = new Set<string>();

  const scanBody = (body: RegionIR, inLoop = false): string | undefined => {
    const keys = new Map<number, string>();
    const nowIds = new Set<number>();
    const subtractLhs = new Map<number, string>();
    const subtractLhsId = new Map<number, number>();
    const locals = new Map<number, string>();
    let durationIds = waitDurationIdsByBody.get(body);
    let targetIds = waitTargetIdsByBody.get(body);
    let outKey: string | undefined;

    const visit = (region: RegionIR, insideLoop: boolean): void => {
      for (const op of region.operations) {
        switch (op.kind) {
          case 'constant': {
            const c = op.constant;
            if (c.kind === 'number' || c.kind === 'bool' || c.kind === 'string') {
              keys.set(op.result, `c:${c.kind}:${String(c.value)}`);
            } else if (c.kind === 'none') {
              keys.set(op.result, 'c:none');
            } else if (c.kind === 'enum') {
              keys.set(op.result, `c:enum:${c.name}:${c.member}`);
            }
            break;
          }
          case 'now':
            nowIds.add(op.result);
            keys.set(op.result, 'now');
            break;
          case 'read':
            if (op.resource !== 'state' || !writtenStates.has(op.name)) {
              keys.set(op.result, `r:${op.resource}:${op.name}`);
            }
            break;
          case 'readSample':
            if (op.pin.kind === 'pin') keys.set(op.result, `s:${op.pin.name}`);
            break;
          case 'local': {
            const k = keys.get(op.initial);
            if (!insideLoop && k !== undefined) locals.set(op.local, k);
            else locals.delete(op.local);
            break;
          }
          case 'localRead': {
            const k = locals.get(op.local);
            if (k !== undefined) keys.set(op.result, k);
            break;
          }
          case 'localWrite':
            locals.delete(op.local);
            break;
          case 'unary': {
            const k = keys.get(op.value);
            if (k !== undefined) keys.set(op.result, `u:${op.operator}(${k})`);
            break;
          }
          case 'binary': {
            const lk = keys.get(op.left);
            const rk = keys.get(op.right);
            if (lk !== undefined && rk !== undefined) {
              keys.set(op.result, `b:${op.operator}(${lk},${rk})`);
              if (op.operator === 'subtract' && rk === 'now') subtractLhs.set(op.result, lk);
            }
            if (op.operator === 'subtract' && nowIds.has(op.right)) {
              subtractLhsId.set(op.result, op.left);
            }
            break;
          }
          case 'field': {
            const k = keys.get(op.value);
            if (k !== undefined) keys.set(op.result, `f(${k},${op.field})`);
            break;
          }
          case 'select': {
            const ck = keys.get(op.condition);
            const yk = scanBody(op.yes.body, insideLoop);
            const nk = scanBody(op.no.body, insideLoop);
            if (ck !== undefined && yk !== undefined && nk !== undefined) {
              keys.set(op.result, `sel(${ck},${yk},${nk})`);
            }
            break;
          }
          case 'wait': {
            if (durationIds === undefined) {
              durationIds = new Set();
              waitDurationIdsByBody.set(body, durationIds);
            }
            durationIds.add(op.duration);
            const dk = keys.get(op.duration);
            if (dk !== undefined) waitDurationKeys.add(dk);
            const lhsId = subtractLhsId.get(op.duration);
            if (lhsId !== undefined) {
              if (targetIds === undefined) {
                targetIds = new Set();
                waitTargetIdsByBody.set(body, targetIds);
              }
              targetIds.add(lhsId);
            }
            const lhsKey = subtractLhs.get(op.duration);
            if (lhsKey !== undefined) waitTargetKeys.add(lhsKey);
            break;
          }
          case 'yield':
            outKey = keys.get(op.value);
            break;
          case 'if':
            visit(op.yes, insideLoop);
            if (op.no !== undefined) visit(op.no, insideLoop);
            break;
          case 'match':
            for (const arm of op.arms) visit(arm.body, insideLoop);
            if (op.otherwise !== undefined) visit(op.otherwise, insideLoop);
            break;
          case 'while':
            visit(op.test.body, true);
            visit(op.body, true);
            break;
          case 'loop':
            visit(op.body, true);
            break;
          case 'call':
          case 'callValue': {
            if (visiting.has(op.name)) break;
            const fn = instance.declarations.get(op.name);
            if (fn?.kind !== 'function') break;
            visiting.add(op.name);
            scanBody(fn.body, insideLoop);
            visiting.delete(op.name);
            break;
          }
          default:
            break;
        }
      }
    };

    visit(body, inLoop);
    return outKey;
  };

  scanBody(rootBody);
  return { waitDurationKeys, waitTargetKeys, waitDurationIdsByBody, waitTargetIdsByBody };
}

function verifyTimeAffine(
  instance: Instance,
  rootBody: RegionIR,
  writtenStates: ReadonlySet<string>,
): readonly TimeAssertBound[] | undefined {
  const { waitDurationKeys, waitTargetKeys, waitDurationIdsByBody, waitTargetIdsByBody } =
    collectWaitDurationInfo(instance, rootBody, writtenStates);
  const stateSlope = new Map<string, TimeSlope>();
  let stateChanged = true;
  let collectedBounds: TimeAssertBound[] = [];

  const analyzeBody = (
    body: RegionIR,
    argSlopes: readonly TimeSlope[],
    visiting: Set<string>,
  ):
    | {
        readonly slope: TimeSlope;
        readonly constNum: number | undefined;
        readonly nonNegUpper: number | undefined;
        readonly exprKey: string | undefined;
        readonly affBound: AffBound | undefined;
      }
    | undefined => {
    const localSlope = new Map<number, TimeSlope>();
    const valueSlope = new Map<number, TimeSlope>();
    const valueConst = new Map<number, number>();
    const localConst = new Map<number, number>();
    const valueNonNegUpper = new Map<number, number>();
    const localNonNegUpper = new Map<number, number>();
    const valueExprKey = new Map<number, string>();
    const localExprKey = new Map<number, string>();
    const valueAffBound = new Map<number, AffBound>();
    const localAffBound = new Map<number, AffBound>();
    const valueAssertGuard = new Map<number, readonly TimeAssertBound[]>();
    const bodyWaitDurationIds = waitDurationIdsByBody.get(body);
    const bodyWaitTargetIds = waitTargetIdsByBody.get(body);

    let localChanged = false;
    let bodyOutSlope: TimeSlope | undefined;
    let bodyOutConst: number | undefined;
    let bodyOutNonNegUpper: number | undefined;
    let bodyOutExprKey: string | undefined;
    let bodyOutAffBound: AffBound | undefined;
    let bodyOutGuard: readonly TimeAssertBound[] | undefined;
    let allowGuardYield = false;
    let sawOutValue = false;

    const slopeOf = (id: number): TimeSlope => valueSlope.get(id) ?? SLOPE_INV;
    const upperOf = (id: number): number | undefined => {
      const c = valueConst.get(id);
      if (c !== undefined) return c >= 0 ? c : undefined;
      return valueNonNegUpper.get(id);
    };

    const visit = (region: RegionIR): boolean => {
      for (const op of region.operations) {
        switch (op.kind) {
          case 'constant': {
            valueSlope.set(op.result, SLOPE_INV);
            const c = op.constant;
            if (c.kind === 'number' && Number.isFinite(c.value)) {
              valueConst.set(op.result, c.value);
              if (c.value >= 0) valueNonNegUpper.set(op.result, c.value);
            }
            if (c.kind === 'number' || c.kind === 'bool' || c.kind === 'string') {
              valueExprKey.set(op.result, `c:${c.kind}:${String(c.value)}`);
            } else if (c.kind === 'none') {
              valueExprKey.set(op.result, 'c:none');
            } else if (c.kind === 'enum') {
              valueExprKey.set(op.result, `c:enum:${c.name}:${c.member}`);
            }
            break;
          }
          case 'bytes':
          case 'record':
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'readSample':
            valueSlope.set(op.result, SLOPE_INV);
            if (op.pin.kind === 'pin') valueExprKey.set(op.result, `s:${op.pin.name}`);
            break;
          case 'now':
            valueSlope.set(op.result, SLOPE_AFF);
            valueExprKey.set(op.result, 'now');
            valueAffBound.set(op.result, { kind: 'const', offset: 0 });
            break;
          case 'parameter':
            valueSlope.set(op.result, argSlopes[op.index] ?? SLOPE_INV);
            break;
          case 'read': {
            if (op.resource === 'state') {
              const s = writtenStates.has(op.name)
                ? (stateSlope.get(op.name) ?? SLOPE_INV)
                : SLOPE_INV;
              valueSlope.set(op.result, s);
              if (s === SLOPE_AFF) {
                valueAffBound.set(op.result, {
                  kind: 'state',
                  stateName: op.name,
                  constOffset: 0,
                });
              }
              if (!writtenStates.has(op.name)) {
                valueExprKey.set(op.result, `r:state:${op.name}`);
              }
            } else if (op.resource === 'derived') {
              const key = `\0derived:${op.name}`;
              if (visiting.has(key)) return false;
              const decl = instance.declarations.get(op.name);
              if (decl?.kind !== 'derived') return false;
              visiting.add(key);
              const out = analyzeBody(decl.value.body, [], visiting);
              visiting.delete(key);
              if (out === undefined || out.slope === SLOPE_UNSAFE) return false;
              valueSlope.set(op.result, out.slope);
              if (out.constNum !== undefined) valueConst.set(op.result, out.constNum);
              if (out.nonNegUpper !== undefined) valueNonNegUpper.set(op.result, out.nonNegUpper);
              if (out.affBound !== undefined) valueAffBound.set(op.result, out.affBound);
              valueExprKey.set(op.result, `r:derived:${op.name}`);
            } else {
              valueSlope.set(op.result, SLOPE_INV);
              const raw =
                op.resource === 'const'
                  ? instance.constants.get(op.name)
                  : op.resource === 'property'
                    ? instance.props.get(op.name)
                    : undefined;
              if (typeof raw === 'number' && Number.isFinite(raw)) {
                valueConst.set(op.result, raw);
                if (raw >= 0) valueNonNegUpper.set(op.result, raw);
              }
              valueExprKey.set(op.result, `r:${op.resource}:${op.name}`);
            }
            break;
          }
          case 'write': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) return false;
            if (s === SLOPE_AFF && stateSlope.get(op.name) !== SLOPE_AFF) {
              stateSlope.set(op.name, SLOPE_AFF);
              stateChanged = true;
            }
            break;
          }
          case 'local': {
            const s = slopeOf(op.initial);
            if (s === SLOPE_UNSAFE) return false;
            localSlope.set(op.local, s);
            const c = valueConst.get(op.initial);
            if (c !== undefined) localConst.set(op.local, c);
            else localConst.delete(op.local);
            const u = upperOf(op.initial);
            if (u !== undefined) localNonNegUpper.set(op.local, u);
            else localNonNegUpper.delete(op.local);
            const ek = valueExprKey.get(op.initial);
            if (ek !== undefined) localExprKey.set(op.local, ek);
            else localExprKey.delete(op.local);
            const ab = valueAffBound.get(op.initial);
            if (s === SLOPE_AFF && ab !== undefined) localAffBound.set(op.local, ab);
            else localAffBound.delete(op.local);
            break;
          }
          case 'localRead': {
            const s = localSlope.get(op.local) ?? SLOPE_INV;
            valueSlope.set(op.result, s);
            const c = localConst.get(op.local);
            if (c !== undefined) valueConst.set(op.result, c);
            const u = localNonNegUpper.get(op.local);
            if (u !== undefined) valueNonNegUpper.set(op.result, u);
            const ek = localExprKey.get(op.local);
            if (ek !== undefined) valueExprKey.set(op.result, ek);
            const ab = localAffBound.get(op.local);
            if (s === SLOPE_AFF && ab !== undefined) valueAffBound.set(op.result, ab);
            break;
          }
          case 'localWrite': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) return false;
            if (s === SLOPE_AFF && localSlope.get(op.local) !== SLOPE_AFF) {
              localSlope.set(op.local, SLOPE_AFF);
              localChanged = true;
            }
            const c = valueConst.get(op.value);
            if (c === undefined || localConst.get(op.local) !== c) {
              localConst.delete(op.local);
            }
            localNonNegUpper.delete(op.local);
            localExprKey.delete(op.local);
            const prevAb = localAffBound.get(op.local);
            const nextAb = valueAffBound.get(op.value);
            if (prevAb !== undefined && nextAb !== undefined && s === SLOPE_AFF) {
              const joined = joinAffBound(prevAb, nextAb);
              if (joined === undefined) localAffBound.delete(op.local);
              else localAffBound.set(op.local, joined);
            } else {
              localAffBound.delete(op.local);
            }
            break;
          }
          case 'field': {
            valueSlope.set(op.result, slopeOf(op.value) === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            const ek = valueExprKey.get(op.value);
            if (ek !== undefined) valueExprKey.set(op.result, `f(${ek},${op.field})`);
            break;
          }
          case 'optional':
          case 'nonNull':
            valueSlope.set(op.result, slopeOf(op.value) === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            break;
          case 'index':
            valueSlope.set(
              op.result,
              slopeOf(op.value) === SLOPE_INV && slopeOf(op.index) === SLOPE_INV
                ? SLOPE_INV
                : SLOPE_UNSAFE,
            );
            break;
          case 'refEqual':
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'length':
          case 'isNone':
            valueSlope.set(op.result, slopeOf(op.value) === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
            break;
          case 'unary': {
            const vs = slopeOf(op.value);
            if (op.operator === 'positive') {
              valueSlope.set(op.result, vs);
              const c = valueConst.get(op.value);
              if (c !== undefined) valueConst.set(op.result, c);
              const u = valueNonNegUpper.get(op.value);
              if (u !== undefined) valueNonNegUpper.set(op.result, u);
              const ab = valueAffBound.get(op.value);
              if (vs === SLOPE_AFF && ab !== undefined) valueAffBound.set(op.result, ab);
            } else {
              valueSlope.set(op.result, vs === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE);
              if (op.operator === 'negate' && vs === SLOPE_INV) {
                const c = valueConst.get(op.value);
                if (c !== undefined) {
                  const neg = -c;
                  valueConst.set(op.result, neg);
                  if (neg >= 0) valueNonNegUpper.set(op.result, neg);
                }
              }
            }
            const ek = valueExprKey.get(op.value);
            if (ek !== undefined) valueExprKey.set(op.result, `u:${op.operator}(${ek})`);
            break;
          }
          case 'binary': {
            const ls = slopeOf(op.left);
            const rs = slopeOf(op.right);
            const lk = valueExprKey.get(op.left);
            const rk = valueExprKey.get(op.right);
            const ek =
              lk !== undefined && rk !== undefined ? `b:${op.operator}(${lk},${rk})` : undefined;
            if (ek !== undefined) valueExprKey.set(op.result, ek);

            if (ADDITIVE_OPS.has(op.operator)) {
              const isSub = op.operator === 'subtract';
              const resSlope = combineAdditiveSlope(ls, rs, isSub);
              valueSlope.set(op.result, resSlope);
              if (resSlope === SLOPE_INV) {
                const lc = valueConst.get(op.left);
                const rc = valueConst.get(op.right);
                if (lc !== undefined && rc !== undefined) {
                  const v = isSub ? lc - rc : lc + rc;
                  if (Number.isFinite(v)) {
                    valueConst.set(op.result, v);
                    if (v >= 0) valueNonNegUpper.set(op.result, v);
                  }
                } else if (!isSub) {
                  const lu = upperOf(op.left);
                  const ru = upperOf(op.right);
                  if (lu !== undefined && ru !== undefined && Number.isFinite(lu + ru)) {
                    valueNonNegUpper.set(op.result, lu + ru);
                  }
                }
              } else if (resSlope === SLOPE_AFF) {
                const lb = valueAffBound.get(op.left);
                const rb = valueAffBound.get(op.right);
                const inWaitTargets =
                  (ek !== undefined && waitTargetKeys.has(ek)) ||
                  (bodyWaitTargetIds?.has(op.result) ?? false);
                if (!isSub) {
                  const affIsLeft = ls === SLOPE_AFF;
                  const ab = affIsLeft ? lb : rb;
                  const invId = affIsLeft ? op.right : op.left;
                  const invKey = affIsLeft ? rk : lk;
                  const invUpper = upperOf(invId);
                  const isWaitDuration =
                    (invKey !== undefined && waitDurationKeys.has(invKey)) ||
                    (bodyWaitDurationIds?.has(invId) ?? false);
                  if (ab !== undefined) {
                    if (invUpper !== undefined && Number.isFinite(invUpper)) {
                      valueAffBound.set(
                        op.result,
                        ab.kind === 'const'
                          ? { kind: 'const', offset: ab.offset + invUpper }
                          : ab.kind === 'period'
                            ? { kind: 'period', constOffset: ab.constOffset + invUpper }
                            : {
                                kind: 'state',
                                stateName: ab.stateName,
                                constOffset: ab.constOffset + invUpper,
                              },
                      );
                    } else if (ab.kind === 'const' && (inWaitTargets || isWaitDuration)) {
                      valueAffBound.set(op.result, {
                        kind: 'period',
                        constOffset: ab.offset,
                      });
                    }
                  } else if (inWaitTargets) {
                    valueAffBound.set(op.result, { kind: 'period', constOffset: 0 });
                  }
                } else if (ls === SLOPE_AFF && rs === SLOPE_INV && lb !== undefined) {
                  const rc = valueConst.get(op.right);
                  if (rc !== undefined && rc >= 0) {
                    if (lb.kind === 'const') {
                      valueAffBound.set(op.result, {
                        kind: 'const',
                        offset: Math.max(0, lb.offset - rc),
                      });
                    } else {
                      valueAffBound.set(op.result, lb);
                    }
                  }
                }
              }
            } else if (COMPARE_OPS.has(op.operator)) {
              const resSlope = combineCompareSlope(ls, rs);
              valueSlope.set(op.result, resSlope);
              if (resSlope === SLOPE_UNSAFE) {
                const lc = valueConst.get(op.left);
                const rc = valueConst.get(op.right);
                const lb = ls === SLOPE_AFF ? valueAffBound.get(op.left) : undefined;
                const rb = rs === SLOPE_AFF ? valueAffBound.get(op.right) : undefined;
                const upperBoundFor = (c: number, strict: boolean): number =>
                  strict ? (Number.isInteger(c) ? c - 1 : Math.floor(c)) : c;
                if (
                  (op.operator === 'lessThanOrEqual' || op.operator === 'lessThan') &&
                  ls === SLOPE_AFF &&
                  rs === SLOPE_INV &&
                  lb !== undefined &&
                  rc !== undefined
                ) {
                  const bound = upperBoundFor(rc, op.operator === 'lessThan');
                  if (Number.isFinite(bound)) {
                    valueAssertGuard.set(op.result, [toAssertBound(lb, bound)]);
                  }
                } else if (
                  (op.operator === 'greaterThanOrEqual' || op.operator === 'greaterThan') &&
                  ls === SLOPE_INV &&
                  rs === SLOPE_AFF &&
                  rb !== undefined &&
                  lc !== undefined
                ) {
                  const bound = upperBoundFor(lc, op.operator === 'greaterThan');
                  if (Number.isFinite(bound)) {
                    valueAssertGuard.set(op.result, [toAssertBound(rb, bound)]);
                  }
                }
              }
            } else {
              const resSlope = ls === SLOPE_INV && rs === SLOPE_INV ? SLOPE_INV : SLOPE_UNSAFE;
              valueSlope.set(op.result, resSlope);
              if (resSlope === SLOPE_INV) {
                const lc = valueConst.get(op.left);
                const rc = valueConst.get(op.right);
                if (lc !== undefined && rc !== undefined) {
                  let v: number | undefined;
                  if (op.operator === 'multiply') v = lc * rc;
                  else if (op.operator === 'divide' && rc !== 0) v = lc / rc;
                  else if (op.operator === 'remainder' && rc !== 0) v = lc % rc;
                  if (v !== undefined && Number.isFinite(v)) {
                    valueConst.set(op.result, v);
                    if (v >= 0) valueNonNegUpper.set(op.result, v);
                  }
                } else if (op.operator === 'multiply') {
                  const lu = upperOf(op.left);
                  const ru = upperOf(op.right);
                  if (lu !== undefined && ru !== undefined && Number.isFinite(lu * ru)) {
                    valueNonNegUpper.set(op.result, lu * ru);
                  }
                }
              }
            }
            break;
          }
          case 'numeric': {
            if (op.builtin === 'min' || op.builtin === 'max') {
              let unified: TimeSlope | undefined;
              for (const argId of op.args) {
                const s = slopeOf(argId);
                if (s === SLOPE_UNSAFE || (unified !== undefined && unified !== s)) {
                  unified = SLOPE_UNSAFE;
                  break;
                }
                unified = s;
              }
              valueSlope.set(op.result, unified ?? SLOPE_INV);
              if ((unified ?? SLOPE_INV) === SLOPE_INV && op.args.length > 0) {
                const upperVals = op.args.map(upperOf);
                if (upperVals.every((v): v is number => v !== undefined)) {
                  valueNonNegUpper.set(
                    op.result,
                    op.builtin === 'max' ? Math.max(...upperVals) : Math.min(...upperVals),
                  );
                }
              }
            } else {
              const allInv = op.args.every((argId) => slopeOf(argId) === SLOPE_INV);
              valueSlope.set(op.result, allInv ? SLOPE_INV : SLOPE_UNSAFE);
              if (
                !allInv &&
                (op.builtin === 'isSafeInteger' ||
                  op.builtin === 'isFinite' ||
                  op.builtin === 'isInteger') &&
                op.args.length === 1
              ) {
                const argId = op.args[0]!;
                const ab = slopeOf(argId) === SLOPE_AFF ? valueAffBound.get(argId) : undefined;
                if (ab !== undefined) {
                  valueAssertGuard.set(op.result, [toAssertBound(ab, Number.MAX_SAFE_INTEGER)]);
                }
              }
            }
            break;
          }
          case 'resistor':
            if (slopeOf(op.resistance) !== SLOPE_INV) return false;
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'combineIntents':
            if (op.values.some((id) => slopeOf(id) !== SLOPE_INV)) return false;
            valueSlope.set(op.result, SLOPE_INV);
            break;
          case 'writeIntent':
            if (slopeOf(op.value) !== SLOPE_INV) return false;
            break;
          case 'wait':
            if (slopeOf(op.duration) !== SLOPE_INV) return false;
            break;
          case 'assert': {
            const cs = slopeOf(op.condition);
            if (cs !== SLOPE_INV) {
              const guards = valueAssertGuard.get(op.condition);
              if (guards === undefined) return false;
              collectedBounds.push(...guards);
            }
            if (op.message !== undefined && !visit(op.message.body)) return false;
            break;
          }
          case 'if':
            if (slopeOf(op.condition) !== SLOPE_INV) return false;
            if (!visit(op.yes) || (op.no !== undefined && !visit(op.no))) return false;
            break;
          case 'match':
            if (slopeOf(op.value) !== SLOPE_INV) return false;
            if (
              op.arms.some((arm) => !visit(arm.body)) ||
              (op.otherwise !== undefined && !visit(op.otherwise))
            ) {
              return false;
            }
            break;
          case 'select': {
            if (slopeOf(op.condition) !== SLOPE_INV) return false;
            const prevOut = bodyOutSlope;
            const prevConst = bodyOutConst;
            const prevUpper = bodyOutNonNegUpper;
            const prevExprKey = bodyOutExprKey;
            const prevAffBound = bodyOutAffBound;
            const prevAllowGuard = allowGuardYield;
            const prevOutGuard = bodyOutGuard;
            const prevSawOut = sawOutValue;

            allowGuardYield = false;
            bodyOutSlope = undefined;
            bodyOutConst = undefined;
            bodyOutNonNegUpper = undefined;
            bodyOutExprKey = undefined;
            bodyOutAffBound = undefined;
            bodyOutGuard = undefined;
            sawOutValue = false;
            if (!visit(op.yes.body)) return false;
            const ys = bodyOutSlope ?? SLOPE_INV;
            const yu = bodyOutNonNegUpper;
            const yk = bodyOutExprKey;
            const yab = bodyOutAffBound;

            bodyOutSlope = undefined;
            bodyOutConst = undefined;
            bodyOutNonNegUpper = undefined;
            bodyOutExprKey = undefined;
            bodyOutAffBound = undefined;
            bodyOutGuard = undefined;
            sawOutValue = false;
            if (!visit(op.no.body)) return false;
            const ns = bodyOutSlope ?? SLOPE_INV;
            const nu = bodyOutNonNegUpper;
            const nk = bodyOutExprKey;
            const nab = bodyOutAffBound;

            allowGuardYield = prevAllowGuard;
            bodyOutSlope = prevOut;
            bodyOutConst = prevConst;
            bodyOutNonNegUpper = prevUpper;
            bodyOutExprKey = prevExprKey;
            bodyOutAffBound = prevAffBound;
            bodyOutGuard = prevOutGuard;
            sawOutValue = prevSawOut;

            const joined = joinSlope(ys, ns);
            valueSlope.set(op.result, joined);
            if (joined === SLOPE_INV && yu !== undefined && nu !== undefined) {
              valueNonNegUpper.set(op.result, Math.max(yu, nu));
            } else if (joined === SLOPE_AFF) {
              const joinedAb = joinAffBound(yab, nab);
              if (joinedAb !== undefined) valueAffBound.set(op.result, joinedAb);
            }
            const ck = valueExprKey.get(op.condition);
            if (ck !== undefined && yk !== undefined && nk !== undefined) {
              valueExprKey.set(op.result, `sel(${ck},${yk},${nk})`);
            }
            break;
          }
          case 'and':
          case 'or': {
            const ls = slopeOf(op.left);
            const lg = op.kind === 'and' ? valueAssertGuard.get(op.left) : undefined;
            if (ls !== SLOPE_INV && lg === undefined) return false;
            const prevOut = bodyOutSlope;
            const prevConst = bodyOutConst;
            const prevUpper = bodyOutNonNegUpper;
            const prevExprKey = bodyOutExprKey;
            const prevAffBound = bodyOutAffBound;
            const prevAllowGuard = allowGuardYield;
            const prevOutGuard = bodyOutGuard;
            const prevSawOut = sawOutValue;

            allowGuardYield = op.kind === 'and';
            bodyOutSlope = undefined;
            bodyOutConst = undefined;
            bodyOutNonNegUpper = undefined;
            bodyOutExprKey = undefined;
            bodyOutAffBound = undefined;
            bodyOutGuard = undefined;
            sawOutValue = false;
            const ok = visit(op.right.body);
            const rs = bodyOutSlope ?? SLOPE_INV;
            const rg = bodyOutGuard;

            allowGuardYield = prevAllowGuard;
            bodyOutSlope = prevOut;
            bodyOutConst = prevConst;
            bodyOutNonNegUpper = prevUpper;
            bodyOutExprKey = prevExprKey;
            bodyOutAffBound = prevAffBound;
            bodyOutGuard = prevOutGuard;
            sawOutValue = prevSawOut;

            if (!ok) return false;
            if (ls === SLOPE_INV && rs === SLOPE_INV) {
              valueSlope.set(op.result, SLOPE_INV);
            } else if (op.kind === 'and' && rg !== undefined) {
              valueSlope.set(op.result, SLOPE_UNSAFE);
              valueAssertGuard.set(op.result, [...(lg ?? []), ...rg]);
            } else if (op.kind === 'and' && lg !== undefined && rs === SLOPE_INV) {
              valueSlope.set(op.result, SLOPE_UNSAFE);
              valueAssertGuard.set(op.result, lg);
            } else {
              valueSlope.set(op.result, SLOPE_UNSAFE);
            }
            break;
          }
          case 'while': {
            const prevOut = bodyOutSlope;
            const prevConst = bodyOutConst;
            const prevUpper = bodyOutNonNegUpper;
            const prevExprKey = bodyOutExprKey;
            const prevAffBound = bodyOutAffBound;
            const prevAllowGuard = allowGuardYield;
            const prevOutGuard = bodyOutGuard;
            const prevSawOut = sawOutValue;
            for (let iter = 0; iter < 16; iter++) {
              localChanged = false;
              allowGuardYield = false;
              bodyOutSlope = undefined;
              bodyOutConst = undefined;
              bodyOutNonNegUpper = undefined;
              bodyOutExprKey = undefined;
              bodyOutAffBound = undefined;
              bodyOutGuard = undefined;
              sawOutValue = false;
              if (!visit(op.test.body)) return false;
              if ((bodyOutSlope ?? SLOPE_INV) !== SLOPE_INV) return false;
              allowGuardYield = prevAllowGuard;
              bodyOutSlope = prevOut;
              bodyOutConst = prevConst;
              bodyOutNonNegUpper = prevUpper;
              bodyOutExprKey = prevExprKey;
              bodyOutAffBound = prevAffBound;
              bodyOutGuard = prevOutGuard;
              sawOutValue = prevSawOut;
              if (!visit(op.body)) return false;
              if (!localChanged) break;
            }
            if (localChanged) return false;
            allowGuardYield = prevAllowGuard;
            bodyOutSlope = prevOut;
            bodyOutConst = prevConst;
            bodyOutNonNegUpper = prevUpper;
            bodyOutExprKey = prevExprKey;
            bodyOutAffBound = prevAffBound;
            bodyOutGuard = prevOutGuard;
            sawOutValue = prevSawOut;
            break;
          }
          case 'loop': {
            for (let iter = 0; iter < 16; iter++) {
              localChanged = false;
              if (!visit(op.body)) return false;
              if (!localChanged) break;
            }
            if (localChanged) return false;
            break;
          }
          case 'return':
          case 'break':
          case 'continue':
            break;
          case 'returnValue':
          case 'yield': {
            const s = slopeOf(op.value);
            if (s === SLOPE_UNSAFE) {
              if (op.kind === 'yield' && allowGuardYield) {
                const g = valueAssertGuard.get(op.value);
                if (g !== undefined) {
                  bodyOutSlope = SLOPE_UNSAFE;
                  bodyOutGuard = g;
                  break;
                }
              }
              return false;
            }
            bodyOutSlope = joinSlope(bodyOutSlope, s);
            const c = valueConst.get(op.value);
            const u = upperOf(op.value);
            const ek = valueExprKey.get(op.value);
            const ab = s === SLOPE_AFF ? valueAffBound.get(op.value) : undefined;
            if (!sawOutValue) {
              sawOutValue = true;
              bodyOutConst = c;
              bodyOutNonNegUpper = u;
              bodyOutExprKey = ek;
              bodyOutAffBound = ab;
            } else {
              if (c === undefined || bodyOutConst !== c) bodyOutConst = undefined;
              bodyOutNonNegUpper =
                bodyOutNonNegUpper !== undefined && u !== undefined
                  ? Math.max(bodyOutNonNegUpper, u)
                  : undefined;
              if (ek === undefined || bodyOutExprKey !== ek) bodyOutExprKey = undefined;
              bodyOutAffBound = joinAffBound(bodyOutAffBound, ab);
            }
            break;
          }
          case 'call':
          case 'callValue': {
            if (visiting.has(op.name)) return false;
            const fn = instance.declarations.get(op.name);
            if (fn?.kind !== 'function') return false;
            const nextArgs: TimeSlope[] = [];
            for (const arg of op.args) {
              if (arg.kind !== 'value') return false;
              const s = slopeOf(arg.value);
              if (s === SLOPE_UNSAFE) return false;
              nextArgs.push(s);
            }
            visiting.add(op.name);
            const ret = analyzeBody(fn.body, nextArgs, visiting);
            visiting.delete(op.name);
            if (ret === undefined || ret.slope === SLOPE_UNSAFE) return false;
            if (op.kind === 'callValue') {
              valueSlope.set(op.result, ret.slope);
              if (ret.constNum !== undefined) valueConst.set(op.result, ret.constNum);
              if (ret.nonNegUpper !== undefined) valueNonNegUpper.set(op.result, ret.nonNegUpper);
              if (ret.affBound !== undefined) valueAffBound.set(op.result, ret.affBound);
            }
            break;
          }
          default:
            return false;
        }
      }
      return true;
    };

    if (!visit(body)) return undefined;
    return {
      slope: bodyOutSlope ?? SLOPE_INV,
      constNum: bodyOutConst,
      nonNegUpper: bodyOutNonNegUpper,
      exprKey: bodyOutExprKey,
      affBound: bodyOutAffBound,
    };
  };

  const maxPasses = writtenStates.size + 4;
  for (let pass = 0; pass < maxPasses && stateChanged; pass++) {
    stateChanged = false;
    collectedBounds = [];
    const out = analyzeBody(rootBody, [], new Set());
    if (out === undefined) return undefined;
  }
  if (stateChanged) return undefined;
  return collectedBounds;
}

export function analyzeOscillatorProcess(
  instance: Instance,
  process: Process,
  electricalSlotOf: (pin: ElectricalPin) => number,
): OscillatorDescriptor | undefined {
  const decl = process.declaration;
  if ((decl.kind !== 'start' && decl.kind !== 'on') || !process.resumable || process.batch) {
    return;
  }
  const pins = new Set<ElectricalPin>();
  const readPinNames = new Set<string>();
  const written = new Set<string>();
  const read = new Set<string>();
  const visited = new Set<string>();
  const visitedDerived = new Set<string>();
  let usesNow = false;

  function scan(region: RegionIR): boolean {
    for (const op of region.operations) {
      switch (op.kind) {
        case 'constant':
        case 'parameter':
        case 'local':
        case 'localRead':
        case 'localWrite':
        case 'field':
        case 'index':
        case 'unary':
        case 'binary':
        case 'numeric':
        case 'length':
        case 'isNone':
        case 'optional':
        case 'nonNull':
        case 'record':
        case 'bytes':
        case 'refEqual':
        case 'combineIntents':
        case 'return':
        case 'returnValue':
        case 'break':
        case 'continue':
        case 'yield':
        case 'wait':
          break;
        case 'now':
          usesNow = true;
          break;
        case 'assert':
          if (op.message && !scan(op.message.body)) return false;
          break;
        case 'readSample':
          if (op.pin.kind !== 'pin') return false;
          readPinNames.add(op.pin.name);
          break;
        case 'read':
          if (op.resource === 'state') {
            read.add(op.name);
          } else if (op.resource === 'derived') {
            if (visitedDerived.has(op.name)) break;
            visitedDerived.add(op.name);
            const d: DeclarationIR | undefined = instance.declarations.get(op.name);
            if (d?.kind !== 'derived' || !scan(d.value.body)) return false;
          } else if (op.resource !== 'const' && op.resource !== 'property') {
            return false;
          }
          break;
        case 'write':
          written.add(op.name);
          break;
        case 'writeIntent':
          if (op.pin.kind !== 'pin') return false;
          pins.add(instance.pin(op.pin.name));
          break;
        case 'resistor':
          if (op.to.kind !== 'pin') return false;
          break;
        case 'call':
        case 'callValue': {
          if (visited.has(op.name)) break;
          visited.add(op.name);
          const fn = instance.declarations.get(op.name);
          if (fn?.kind !== 'function' || !scan(fn.body)) return false;
          break;
        }
        case 'if':
          if (!scan(op.yes) || (op.no && !scan(op.no))) return false;
          break;
        case 'match':
          if (op.arms.some((arm) => !scan(arm.body)) || (op.otherwise && !scan(op.otherwise)))
            return false;
          break;
        case 'while':
          if (!scan(op.test.body) || !scan(op.body)) return false;
          break;
        case 'loop':
          if (!scan(op.body)) return false;
          break;
        case 'and':
        case 'or':
          if (!scan(op.right.body)) return false;
          break;
        case 'select':
          if (!scan(op.yes.body) || !scan(op.no.body)) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  }

  if (decl.kind === 'on') {
    const root = decl.sourcePath[0];
    const sourceDecl = root !== undefined ? instance.declarations.get(root) : undefined;
    if (sourceDecl?.kind === 'state') {
      read.add(sourceDecl.name);
    } else if (sourceDecl?.kind === 'pin') {
      readPinNames.add(sourceDecl.name);
    } else if (sourceDecl?.kind === 'derived') {
      visitedDerived.add(sourceDecl.name);
      if (!scan(sourceDecl.value.body)) return;
    } else {
      return;
    }
  }

  if (!scan(decl.body) || pins.size === 0) return;

  const readPins: ElectricalPin[] = [];
  for (const name of readPinNames) {
    const pin = instance.pin(name);
    if (pins.has(pin)) return;
    readPins.push(pin);
  }

  let timeAssertBounds: readonly TimeAssertBound[] = [];
  if (usesNow) {
    const bounds = verifyTimeAffine(instance, decl.body, written);
    if (bounds === undefined) return;
    timeAssertBounds = bounds;
  }

  const outputPins = [...pins];
  const writtenStateNames = [...written];
  const writtenStateSlots = writtenStateNames.map((name) => instance.stateResources.get(name)!);
  const readExternalStateSlots = [...read]
    .filter((name) => !written.has(name))
    .map((name) => instance.stateResources.get(name)!);
  const readExternalPinSlots = readPins.map((pin) => instance.sampleResources.get(pin.name)!);
  const allExternalSlots = [
    ...new Set<ResourceSlot>([...readExternalStateSlots, ...readExternalPinSlots]),
  ];
  return {
    outputPins,
    outputSlots: outputPins.map(electricalSlotOf),
    writtenStateNames,
    writtenStateSlots,
    readExternalStateSlots,
    readExternalPinSlots,
    allExternalSlots,
    usesNow,
    timeAssertBounds,
  };
}

interface SuspendedPhase {
  readonly at: number;
  readonly resumePc: number;
  readonly frameSlots: readonly unknown[];
  readonly ownStateValues: readonly unknown[];
  readonly ownStateVersions: readonly number[];
  readonly pinIntents: readonly (readonly ResistorBranch[])[];
  readonly duration: number;
  readonly externalVersions: readonly number[];
}

interface PhaseSnapshot extends SuspendedPhase {
  readonly affected: readonly number[];
}

interface ParkedCycle {
  readonly phases: readonly PhaseSnapshot[];
  readonly period: number;
  /** The first phase is already active, through (but excluding) nextWakeAt. */
  readonly nextWakeAt: number;
  readonly pinSlots: ReadonlySet<number>;
  readonly resources: ReadonlySet<ResourceSlot>;
  readonly affineOwnStates?: readonly (readonly boolean[])[];
  readonly affineFrameSlots?: readonly (readonly boolean[])[];
}

interface OscillatorTracker {
  readonly process: Process;
  readonly descriptor: OscillatorDescriptor;
  readonly history: PhaseSnapshot[];
  cycle?: ParkedCycle;
}

interface ParkingBoard {
  readonly time: number;
  readonly executionEnd: number;
  readonly jits: readonly Jit[];
  readonly pinsBySlot: readonly ElectricalPin[];
  readonly sampleSlotsBySlot: readonly ResourceSlot[];
  readonly events: { push(at: number, process: Process): void };
  electricalSlot(pin: ElectricalPin): number;
  affectedOscillatorSlots(slot: number): readonly number[] | undefined;
  canDeferAffected(slots: readonly number[]): boolean;
  markOscillatorPin(slot: number): void;
  invalidate(slot: ResourceSlot): void;
}

const HISTORY_LENGTH = 4;
const HISTORY_LENGTH_AFFINE = 10;

function equal<T>(a: readonly T[], b: readonly T[], compare = Object.is): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!compare(a[i]!, b[i]!)) return false;
  return true;
}

function sameIntent(a: readonly ResistorBranch[], b: readonly ResistorBranch[]): boolean {
  return (
    a === b ||
    equal(a, b, (left, right) => left.to === right.to && left.resistance === right.resistance)
  );
}

function samePhase(a: PhaseSnapshot, b: PhaseSnapshot): boolean {
  return (
    a.resumePc === b.resumePc &&
    a.duration === b.duration &&
    equal(a.frameSlots, b.frameSlots) &&
    equal(a.ownStateValues, b.ownStateValues) &&
    equal(a.pinIntents, b.pinIntents, sameIntent) &&
    equal(a.affected, b.affected)
  );
}

function samePhaseStructure(a: PhaseSnapshot, b: PhaseSnapshot): boolean {
  return (
    a.resumePc === b.resumePc &&
    a.duration === b.duration &&
    a.frameSlots.length === b.frameSlots.length &&
    a.ownStateValues.length === b.ownStateValues.length &&
    equal(a.pinIntents, b.pinIntents, sameIntent) &&
    equal(a.affected, b.affected)
  );
}

function classifyAffineSeries(
  a: readonly unknown[],
  b: readonly unknown[],
  c: readonly unknown[] | undefined,
  period: number,
): boolean[] | undefined {
  const mask = new Array<boolean>(a.length);
  for (let i = 0; i < a.length; i++) {
    const v0 = a[i];
    const v1 = b[i];
    const v2 = c?.[i];
    if (Object.is(v0, v1) && (c === undefined || Object.is(v1, v2))) {
      mask[i] = false;
      continue;
    }
    if (
      typeof v0 === 'number' &&
      typeof v1 === 'number' &&
      Number.isSafeInteger(v0) &&
      Number.isSafeInteger(v1) &&
      v1 - v0 === period &&
      (c === undefined ||
        (typeof v2 === 'number' && Number.isSafeInteger(v2) && v2 - v1 === period))
    ) {
      mask[i] = true;
      continue;
    }
    return undefined;
  }
  return mask;
}

interface AffineMatch {
  readonly phases: readonly PhaseSnapshot[];
  readonly period: number;
  readonly affineOwnStates: readonly (readonly boolean[])[];
  readonly affineFrameSlots: readonly (readonly boolean[])[];
}

function tryMatchAffineCycle(
  history: readonly PhaseSnapshot[],
  current: PhaseSnapshot,
): AffineMatch | undefined {
  const repeat = history.findLastIndex((old) => samePhaseStructure(old, current));
  if (repeat === -1) return undefined;
  const cycleLen = history.length - repeat;
  const prevStart = repeat - cycleLen;
  if (prevStart < 0) return undefined;

  const cycle1 = history.slice(prevStart, repeat);
  const cycle2 = history.slice(repeat);
  const period = cycle2.reduce((sum, p) => sum + p.duration, 0);
  if (!(period > 0) || cycle1.reduce((sum, p) => sum + p.duration, 0) !== period) {
    return undefined;
  }
  if (current.at - cycle2[0]!.at !== period || cycle2[0]!.at - cycle1[0]!.at !== period) {
    return undefined;
  }

  const affineOwnStates: boolean[][] = [];
  const affineFrameSlots: boolean[][] = [];
  for (let k = 0; k < cycleLen; k++) {
    const p1 = cycle1[k]!;
    const p2 = cycle2[k]!;
    const p3 = k === 0 ? current : undefined;
    if (!samePhaseStructure(p1, p2) || !equal(p1.externalVersions, p2.externalVersions)) {
      return undefined;
    }
    if (p2.at - p1.at !== period) return undefined;
    const stateMask = classifyAffineSeries(
      p1.ownStateValues,
      p2.ownStateValues,
      p3?.ownStateValues,
      period,
    );
    const frameMask = classifyAffineSeries(p1.frameSlots, p2.frameSlots, p3?.frameSlots, period);
    if (stateMask === undefined || frameMask === undefined) return undefined;
    affineOwnStates.push(stateMask);
    affineFrameSlots.push(frameMask);
  }
  return { phases: cycle2, period, affineOwnStates, affineFrameSlots };
}

export class OscillatorParking {
  private readonly trackers = new WeakMap<Process, OscillatorTracker>();
  private readonly parked = new Set<OscillatorTracker>();
  private readonly parkedPins = new Set<ElectricalPin>();
  private readonly byResource = new Map<ResourceSlot, OscillatorTracker>();
  parks = 0;
  wakes = 0;

  constructor(
    private readonly board: ParkingBoard,
    readonly parkedPinMask: Uint32Array,
  ) {}

  get parkedCount(): number {
    return this.parked.size;
  }

  register(process: Process, descriptor: OscillatorDescriptor): void {
    this.trackers.set(process, { process, descriptor, history: [] });
    for (const slot of [...descriptor.writtenStateSlots, ...descriptor.allExternalSlots]) {
      slot.oscillatorState = true;
    }
  }

  tracks(process: Process): boolean {
    return this.trackers.has(process);
  }

  resetHistory(process: Process): void {
    const tracker = this.trackers.get(process);
    if (tracker !== undefined) tracker.history.length = 0;
  }

  wakeForProcess(process: Process, now: number): boolean {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return false;
    tracker.history.length = 0;
    if (tracker.cycle === undefined) return false;
    this.wake(tracker, now);
    return true;
  }

  private suspensionIsCurrent(descriptor: OscillatorDescriptor, phase: SuspendedPhase): boolean {
    return (
      descriptor.writtenStateSlots.every((slot, i) => slot.version === phase.ownStateVersions[i]) &&
      descriptor.allExternalSlots.every((slot, i) => slot.version === phase.externalVersions[i]) &&
      descriptor.outputPins.every((pin, i) => sameIntent(pin.intent, phase.pinIntents[i]!))
    );
  }

  /** Discard a partial proof if another writer touched the suspension before it resumed. */
  beforeResume(process: Process): void {
    const tracker = this.trackers.get(process);
    const previous = tracker?.history.at(-1);
    if (
      tracker !== undefined &&
      previous !== undefined &&
      !this.suspensionIsCurrent(tracker.descriptor, previous)
    )
      tracker.history.length = 0;
  }

  capturePhase(process: Process, duration: number): SuspendedPhase | undefined {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return;
    if (duration <= 0) {
      tracker.history.length = 0;
      return;
    }
    const { descriptor } = tracker;
    const frame = process.frame!;
    return {
      at: this.board.time,
      resumePc: frame.pc,
      frameSlots: frame.slots.slice(),
      ownStateValues: descriptor.writtenStateNames.map((name) => process.instance.states.get(name)),
      ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
      pinIntents: descriptor.outputPins.map((pin) => pin.intent),
      duration,
      externalVersions: descriptor.allExternalSlots.map((slot) => slot.version),
    };
  }

  /** Admit the suspension only after publication has confirmed its electrical footprint. */
  recordPhase(process: Process, suspended: SuspendedPhase, due: number): boolean {
    const tracker = this.trackers.get(process);
    if (tracker === undefined) return false;
    const { descriptor, history } = tracker;
    if (process.pending || !this.suspensionIsCurrent(descriptor, suspended)) {
      history.length = 0;
      return false;
    }
    const affected = new Set<number>();
    for (const slot of descriptor.outputSlots) {
      const slots = this.board.affectedOscillatorSlots(slot);
      if (slots === undefined) {
        history.length = 0;
        return false;
      }
      affected.add(slot);
      for (const output of slots) affected.add(output);
    }
    const affectedSlots = [...affected];
    if (
      !this.board.canDeferAffected(affectedSlots) ||
      descriptor.writtenStateSlots.some(
        (slot) => slot.subscribers.size !== 0 || (slot.waiters?.size ?? 0) !== 0,
      ) ||
      this.board.jits.some(
        (jit) =>
          jit.readsUnknownSample ||
          affectedSlots.some((slot) => jit.readElectricalSlotSet?.has(slot)) ||
          // Compiled instructions can access their instance's numeric state bank directly.
          (jit.active &&
            !jit.stopped &&
            jit.instance === process.instance &&
            (descriptor.writtenStateSlots.length !== 0 ||
              descriptor.readExternalStateSlots.length !== 0)),
      )
    ) {
      history.length = 0;
      return false;
    }
    const phase: PhaseSnapshot = {
      ...suspended,
      affected: affectedSlots,
    };
    const previous = history.at(-1);
    if (
      previous &&
      (!equal(previous.externalVersions, phase.externalVersions) ||
        !equal(previous.affected, phase.affected))
    )
      history.length = 0;

    if (descriptor.usesNow) {
      const affine = tryMatchAffineCycle(history, phase);
      if (
        affine !== undefined &&
        this.tryPark(tracker, affine.phases, due, affine.affineOwnStates, affine.affineFrameSlots)
      ) {
        return true;
      }
      if (history.length === HISTORY_LENGTH_AFFINE) history.shift();
      history.push(phase);
      return false;
    }

    const repeat = history.findLastIndex((old) => samePhase(old, phase));
    if (repeat !== -1 && this.tryPark(tracker, history.slice(repeat), due)) return true;
    if (history.length === HISTORY_LENGTH) history.shift();
    history.push(phase);
    return false;
  }

  private tryPark(
    tracker: OscillatorTracker,
    phases: readonly PhaseSnapshot[],
    due: number,
    affineOwnStates?: readonly (readonly boolean[])[],
    affineFrameSlots?: readonly (readonly boolean[])[],
  ): boolean {
    const { descriptor } = tracker;
    const period = phases.reduce((sum, phase) => sum + phase.duration, 0);
    // Let the ordinary scheduler report the first out-of-range suspension near MAX_TIME.
    if (
      !(period > 0) ||
      this.board.executionEnd > MAX_TIME - period ||
      due > this.board.executionEnd
    ) {
      return false;
    }
    for (const bound of descriptor.timeAssertBounds) {
      if (bound.stateName !== undefined) {
        const stateIndex = descriptor.writtenStateNames.indexOf(bound.stateName);
        if (stateIndex < 0) return false;
        for (let i = 0; i < phases.length; i++) {
          const phase = phases[i]!;
          const maxShift = Math.max(0, this.board.executionEnd - phase.at) + period;
          const v = phase.ownStateValues[stateIndex];
          if (
            typeof v !== 'number' ||
            !Number.isSafeInteger(v + maxShift + bound.constOffset) ||
            v + maxShift + bound.constOffset > bound.maxTime
          ) {
            return false;
          }
        }
      } else {
        const margin = bound.constOffset + (bound.usesPeriod ? period : 0);
        if (
          !Number.isFinite(margin) ||
          margin < 0 ||
          this.board.executionEnd > bound.maxTime - margin ||
          !Number.isSafeInteger(this.board.executionEnd + margin)
        ) {
          return false;
        }
      }
    }
    if (affineOwnStates !== undefined && affineFrameSlots !== undefined) {
      for (let i = 0; i < phases.length; i++) {
        const phase = phases[i]!;
        const maxShift = Math.max(0, this.board.executionEnd - phase.at) + period;
        const sMask = affineOwnStates[i]!;
        for (let s = 0; s < sMask.length; s++) {
          if (!sMask[s]) continue;
          const v = phase.ownStateValues[s] as number;
          if (!Number.isSafeInteger(v + maxShift)) return false;
        }
        const fMask = affineFrameSlots[i]!;
        for (let f = 0; f < fMask.length; f++) {
          if (!fMask[f]) continue;
          const v = phase.frameSlots[f] as number;
          if (!Number.isSafeInteger(v + maxShift)) return false;
        }
      }
    }
    const pinSlots = new Set(phases.flatMap((phase) => phase.affected));
    if (!this.board.canDeferAffected([...pinSlots])) return false;
    const resources = new Set([
      ...descriptor.writtenStateSlots,
      ...descriptor.allExternalSlots,
      ...[...pinSlots].map((slot) => this.board.sampleSlotsBySlot[slot]!),
    ]);
    // Keep each parked resource under one owner, including dependencies of the cycle.
    for (const slot of resources) if (this.byResource.has(slot)) return false;
    for (const slot of resources) this.byResource.set(slot, tracker);
    for (const slot of pinSlots) {
      this.parkedPinMask[slot] = 1;
      this.parkedPins.add(this.board.pinsBySlot[slot]!);
    }
    tracker.cycle = {
      phases,
      period,
      nextWakeAt: due,
      pinSlots,
      resources,
      ...(affineOwnStates !== undefined && affineFrameSlots !== undefined
        ? { affineOwnStates, affineFrameSlots }
        : {}),
    };
    this.parked.add(tracker);
    this.parks++;
    return true;
  }

  wakeForResource(slot: ResourceSlot, now: number): boolean {
    const tracker = this.byResource.get(slot);
    if (tracker === undefined) return false;
    this.wake(tracker, now);
    return true;
  }

  wakeForPin(slot: number, now: number): boolean {
    return (
      this.parkedPinMask[slot] === 1 &&
      this.wakeForResource(this.board.sampleSlotsBySlot[slot]!, now)
    );
  }

  touchPinIntent(
    slot: number,
    previous: readonly ResistorBranch[],
    next: readonly ResistorBranch[],
    now: number,
  ): boolean {
    if (this.parked.size === 0) return false;
    let woke = false;
    if (this.parkedPinMask[slot] !== 0 && this.wakeForPin(slot, now)) {
      woke = true;
      if (this.parked.size === 0) return true;
    }
    // A resistor can be owned by the other end of an edge. Include both endpoints
    // when it is added, moved, or removed.
    for (let i = 0; i < previous.length; i++) {
      const target = previous[i]!.to;
      if (!this.parkedPins.has(target)) continue;
      if (this.wakeForPin(this.board.electricalSlot(target), now)) {
        woke = true;
        if (this.parked.size === 0) return true;
      }
    }
    for (let i = 0; i < next.length; i++) {
      const target = next[i]!.to;
      if (!this.parkedPins.has(target)) continue;
      if (this.wakeForPin(this.board.electricalSlot(target), now)) {
        woke = true;
        if (this.parked.size === 0) return true;
      }
    }
    return woke;
  }

  wakeForBatch(instance: Instance, writes: ReadonlySet<ResourceSlot>, now: number): boolean {
    let woke = false;
    for (const slot of writes) if (this.wakeForResource(slot, now)) woke = true;
    // A bound batch can also load phase-owned state without calling Instance.read.
    for (const tracker of [...this.parked]) {
      if (tracker.process.instance !== instance || !tracker.descriptor.writtenStateSlots.length)
        continue;
      this.wake(tracker, now);
      woke = true;
    }
    return woke;
  }

  wakeAll(now: number): boolean {
    if (this.parked.size === 0) return false;
    for (const tracker of [...this.parked]) this.wake(tracker, now);
    return true;
  }

  private wake(tracker: OscillatorTracker, now: number): void {
    const { cycle, descriptor, process } = tracker;
    const { nextWakeAt, phases, period, pinSlots, resources, affineOwnStates, affineFrameSlots } =
      cycle!;
    // Unregister before publishing anything so the catch-up cannot wake itself.
    this.parked.delete(tracker);
    delete tracker.cycle;
    for (const slot of pinSlots) {
      this.parkedPinMask[slot] = 0;
      this.parkedPins.delete(this.board.pinsBySlot[slot]!);
    }
    for (const slot of resources) this.byResource.delete(slot);
    this.wakes++;

    let due = nextWakeAt;
    let index = 0;
    if (now >= nextWakeAt) {
      const elapsed = now - nextWakeAt;
      const fullCycles = Math.floor(elapsed / period);
      let remainder = elapsed - fullCycles * period;
      let phaseOffset = 0;
      index = 1 % phases.length;
      while (remainder >= phases[index]!.duration) {
        const dur = phases[index]!.duration;
        remainder -= dur;
        phaseOffset += dur;
        index = (index + 1) % phases.length;
      }
      const phase = phases[index]!;
      const phaseStart = nextWakeAt + fullCycles * period + phaseOffset;
      due = phaseStart + phase.duration;
      const shift = phaseStart - phase.at;
      const frameMask = affineFrameSlots?.[index];
      const stateMask = affineOwnStates?.[index];
      const frame = process.frame!;
      frame.pc = phase.resumePc;
      frame.duration = phase.duration;
      frame.slots.length = phase.frameSlots.length;
      for (let i = 0; i < phase.frameSlots.length; i++) {
        const raw = phase.frameSlots[i];
        frame.slots[i] = frameMask?.[i] ? (raw as number) + shift : raw;
      }
      const { states } = process.instance;
      for (let i = 0; i < descriptor.writtenStateNames.length; i++) {
        const name = descriptor.writtenStateNames[i]!;
        const raw = phase.ownStateValues[i];
        const value = stateMask?.[i] ? (raw as number) + shift : raw;
        if (Object.is(states.get(name), value)) continue;
        states.set(name, value);
        this.board.invalidate(descriptor.writtenStateSlots[i]!);
      }
      for (let i = 0; i < descriptor.outputPins.length; i++) {
        const pin = descriptor.outputPins[i]!;
        const intent = phase.pinIntents[i]!;
        if (sameIntent(pin.intent, intent)) continue;
        pin.intent = intent;
        this.board.markOscillatorPin(descriptor.outputSlots[i]!);
      }
    }
    if (descriptor.usesNow) {
      tracker.history.length = 0;
    } else {
      // Keep one contiguous cycle of evidence, ending at the restored phase. A later touch
      // of an input, state, or output will invalidate it before the next real resume.
      tracker.history.length = 0;
      for (let i = 1; i < phases.length; i++)
        tracker.history.push(phases[(index + i) % phases.length]!);
      tracker.history.push({
        ...phases[index]!,
        ownStateVersions: descriptor.writtenStateSlots.map((slot) => slot.version),
      });
    }
    this.board.events.push(due, process);
  }
}
