import type {
  BinaryOperator,
  LoadKind,
  MemoryRefIR,
  NumericBuiltin,
  RegionIR,
  StoreKind,
  UnaryOperator,
} from '@mica-js/device-model';
import type { WasmBlockStateKind } from './abi.js';

export interface WasmBasicBlockStep {
  readonly pc: number;
  readonly body: RegionIR;
  readonly delayPs?: number;
  readonly cycles?: number;
}

export interface WasmBasicBlockInput {
  readonly entryPc: number;
  readonly fallthroughPc: number;
  readonly pcState: string;
  readonly cyclePsState?: string;
  readonly steps: readonly WasmBasicBlockStep[];
  readonly statePrefix?: string;
  readonly memoryPrefix?: string;
  readonly stateKinds?: ReadonlyMap<string, WasmBlockStateKind>;
  readonly constants?: ReadonlyMap<string, number | boolean>;
  readonly memoryNamesByIndex?: readonly string[];
  readonly trapCallNames?: ReadonlyMap<string, number>;
}

export type WasmBbOp =
  | { readonly id: number; readonly kind: 'constNum'; readonly value: number }
  | { readonly id: number; readonly kind: 'constBool'; readonly value: boolean }
  | { readonly id: number; readonly kind: 'readState'; readonly state: string }
  | {
      readonly id: number;
      readonly kind: 'writeState';
      readonly state: string;
      readonly value: number;
    }
  | { readonly id: number; readonly kind: 'now' }
  | {
      readonly id: number;
      readonly kind: 'unary';
      readonly operator: UnaryOperator;
      readonly value: number;
    }
  | {
      readonly id: number;
      readonly kind: 'binary';
      readonly operator: BinaryOperator;
      readonly left: number;
      readonly right: number;
    }
  | {
      readonly id: number;
      readonly kind: 'numeric';
      readonly builtin: NumericBuiltin;
      readonly args: readonly number[];
    }
  | {
      readonly id: number;
      readonly kind: 'select';
      readonly condition: number;
      readonly yes: number;
      readonly no: number;
    }
  | { readonly id: number; readonly kind: 'memoryLength'; readonly memory: string }
  | {
      readonly id: number;
      readonly kind: LoadKind;
      readonly memory: string;
      readonly offset: number;
    }
  | {
      readonly id: number;
      readonly kind: StoreKind;
      readonly memory: string;
      readonly offset: number;
      readonly value: number;
    }
  | { readonly id: number; readonly kind: 'elapse'; readonly duration: number }
  | {
      readonly id: number;
      readonly kind: 'redirect';
      readonly target: number;
      readonly delay: number;
    }
  | {
      readonly id: number;
      readonly kind: 'if';
      readonly condition: number;
      readonly yes: readonly WasmBbOp[];
      readonly no: readonly WasmBbOp[];
    }
  | { readonly id: number; readonly kind: 'trap'; readonly exitReason: number }
  | {
      readonly id: number;
      readonly kind: 'localGet';
      readonly slot: number;
      readonly valType: 'number' | 'bool';
    }
  | {
      readonly id: number;
      readonly kind: 'localSet';
      readonly slot: number;
      readonly value: number;
      readonly valType: 'number' | 'bool';
    }
  | { readonly id: number; readonly kind: 'stop' };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WasmBbOpInput = DistributiveOmit<WasmBbOp, 'id'>;

export type WasmBlockExitTarget =
  | { readonly kind: 'constant'; readonly targetPc: number }
  | {
      readonly kind: 'conditional';
      readonly condition: number;
      readonly truePc: number;
      readonly falsePc: number;
    }
  | { readonly kind: 'dynamic'; readonly targetOpId: number };

export interface DeferredStateWrite {
  readonly state: string;
  readonly valueOpId: number;
}

export interface OptimizedWasmBasicBlock {
  readonly entryPc: number;
  readonly fallthroughPc: number;
  readonly pcState: string;
  readonly cyclePsState: string | undefined;
  readonly stepCount: number;
  readonly blockCycles: number;
  readonly staticElapsedPs: bigint | null;
  readonly selfPc: number | null;
  readonly ops: readonly WasmBbOp[];
  readonly hotOps: readonly WasmBbOp[];
  readonly deferredOps: readonly WasmBbOp[];
  readonly deferredWrites: readonly DeferredStateWrite[];
  readonly exitTarget: WasmBlockExitTarget;
  readonly nextId: number;
  readonly localSlotTypes: ReadonlyMap<number, 'number' | 'bool'>;
  readonly hasMemoryOps: boolean;
  readonly usedStates: ReadonlySet<string>;
  readonly stats: {
    readonly rawOpCount: number;
    readonly hotOpCount: number;
    readonly eliminatedFlagOps: number;
    readonly deferredWriteCount: number;
  };
}

export type WasmBlockOptimizeResult =
  | { readonly ok: true; readonly block: OptimizedWasmBasicBlock }
  | { readonly ok: false; readonly reason: string };

interface KnownBits {
  /** 32-bit mask of bits guaranteed to be 0. */
  readonly zero: number;
  /** 32-bit mask of bits guaranteed to be 1. */
  readonly one: number;
}

const UNKNOWN_BITS: KnownBits = { zero: 0, one: 0 };

function knownBitsFromConst(n: number): KnownBits {
  const u = n >>> 0;
  return { zero: ~u >>> 0, one: u };
}

function isTrappingOp(op: WasmBbOp): boolean {
  switch (op.kind) {
    case 'load8':
    case 'load16le':
    case 'load16be':
    case 'load32le':
    case 'load32be':
    case 'loadF32le':
    case 'loadF64le':
    case 'store8':
    case 'store16le':
    case 'store16be':
    case 'store32le':
    case 'store32be':
    case 'storeF32le':
    case 'storeF64le':
    case 'stop':
    case 'if':
    case 'trap':
      return true;
    default:
      return false;
  }
}

function isPureValueOp(op: WasmBbOp): boolean {
  switch (op.kind) {
    case 'constNum':
    case 'constBool':
    case 'readState':
    case 'now':
    case 'unary':
    case 'binary':
    case 'numeric':
    case 'select':
    case 'memoryLength':
      return true;
    default:
      return false;
  }
}

function opInputs(op: WasmBbOp): readonly number[] {
  switch (op.kind) {
    case 'constNum':
    case 'constBool':
    case 'readState':
    case 'now':
    case 'memoryLength':
    case 'localGet':
    case 'localSet':
    case 'trap':
    case 'stop':
      return [];
    case 'unary':
      return [op.value];
    case 'binary':
      return [op.left, op.right];
    case 'numeric':
      return op.args;
    case 'select':
      return [op.condition, op.yes, op.no];
    case 'writeState':
      return [op.value];
    case 'load8':
    case 'load16le':
    case 'load16be':
    case 'load32le':
    case 'load32be':
    case 'loadF32le':
    case 'loadF64le':
      return [op.offset];
    case 'store8':
    case 'store16le':
    case 'store16be':
    case 'store32le':
    case 'store32be':
    case 'storeF32le':
    case 'storeF64le':
      return [op.offset, op.value];
    case 'elapse':
      return [op.duration];
    case 'redirect':
      return [op.target, op.delay];
    case 'if':
      return [op.condition];
  }
}

function opInputsWithLocals(op: WasmBbOp): readonly number[] {
  if (op.kind === 'localSet') return [op.value];
  return opInputs(op);
}

class BbLoweringContext {
  nextId = 1;
  nextLocalSlot = 1;
  rawOpCount = 0;
  readonly opsById = new Map<number, WasmBbOp>();
  readonly knownBits = new Map<number, KnownBits>();
  readonly localSlotTypes = new Map<number, 'number' | 'bool'>();

  private readonly stateEnv = new Map<string, number>();
  private readonly statePrefix: string;
  private readonly memoryPrefix: string;
  private readonly constants: ReadonlyMap<string, number | boolean>;
  private readonly memoryNamesByIndex: readonly string[];
  private readonly trapCallNames: ReadonlyMap<string, number>;

  constructor(
    constants: ReadonlyMap<string, number | boolean>,
    memoryNamesByIndex: readonly string[],
    statePrefix = '',
    memoryPrefix = '',
    trapCallNames: ReadonlyMap<string, number> = new Map(),
  ) {
    this.constants = constants;
    this.memoryNamesByIndex = memoryNamesByIndex;
    this.statePrefix = statePrefix;
    this.memoryPrefix = memoryPrefix;
    this.trapCallNames = trapCallNames;
  }

  prefixState(name: string): string {
    return this.statePrefix ? `${this.statePrefix}${name}` : name;
  }

  private resolveMemoryName(ref: MemoryRefIR): string | undefined {
    const raw = ref.kind === 'memory' ? ref.name : this.memoryNamesByIndex[ref.index];
    if (raw === undefined) return undefined;
    return this.memoryPrefix ? `${this.memoryPrefix}${raw}` : raw;
  }

  private computeKnownBits(op: WasmBbOp): KnownBits {
    switch (op.kind) {
      case 'constNum':
        return Number.isFinite(op.value) ? knownBitsFromConst(op.value | 0) : UNKNOWN_BITS;
      case 'constBool':
        return op.value ? { zero: 0xfffffffe, one: 1 } : { zero: 0xffffffff, one: 0 };
      case 'load8':
        return { zero: 0xffffff00, one: 0 };
      case 'load16le':
      case 'load16be':
        return { zero: 0xffff0000, one: 0 };
      case 'select': {
        const y = this.knownBits.get(op.yes) ?? UNKNOWN_BITS;
        const n = this.knownBits.get(op.no) ?? UNKNOWN_BITS;
        return { zero: (y.zero & n.zero) >>> 0, one: (y.one & n.one) >>> 0 };
      }
      case 'unary':
        if (op.operator === 'not') {
          return { zero: 0xfffffffe, one: 0 };
        }
        if (op.operator === 'bitNot') {
          const v = this.knownBits.get(op.value) ?? UNKNOWN_BITS;
          return { zero: v.one, one: v.zero };
        }
        return UNKNOWN_BITS;
      case 'binary': {
        const l = this.knownBits.get(op.left) ?? UNKNOWN_BITS;
        const r = this.knownBits.get(op.right) ?? UNKNOWN_BITS;
        switch (op.operator) {
          case 'bitAnd':
            return { zero: (l.zero | r.zero) >>> 0, one: (l.one & r.one) >>> 0 };
          case 'bitOr':
            return { zero: (l.zero & r.zero) >>> 0, one: (l.one | r.one) >>> 0 };
          case 'bitXor':
            return {
              zero: ((l.zero & r.zero) | (l.one & r.one)) >>> 0,
              one: ((l.zero & r.one) | (l.one & r.zero)) >>> 0,
            };
          case 'shiftLeft': {
            const rc = this.asConstNum(op.right);
            if (rc === undefined) return UNKNOWN_BITS;
            const sh = rc & 31;
            const loZero = sh === 0 ? 0 : ((1 << sh) - 1) >>> 0;
            return {
              zero: (((l.zero << sh) >>> 0) | loZero) >>> 0,
              one: (l.one << sh) >>> 0,
            };
          }
          case 'shiftRightUnsigned': {
            const rc = this.asConstNum(op.right);
            if (rc === undefined) return UNKNOWN_BITS;
            const sh = rc & 31;
            const hiZero = sh === 0 ? 0 : ~((1 << (32 - sh)) - 1) >>> 0;
            return {
              zero: ((l.zero >>> sh) | hiZero) >>> 0,
              one: l.one >>> sh,
            };
          }
          case 'equal':
          case 'notEqual':
          case 'lessThan':
          case 'lessThanOrEqual':
          case 'greaterThan':
          case 'greaterThanOrEqual':
            return { zero: 0xfffffffe, one: 0 };
          default:
            return UNKNOWN_BITS;
        }
      }
      default:
        return UNKNOWN_BITS;
    }
  }

  setStateValue(name: string, id: number): void {
    this.stateEnv.set(name, id);
  }

  emit(opWithoutId: WasmBbOpInput, out: WasmBbOp[]): number {
    const id = this.nextId++;
    const op = { ...opWithoutId, id } as WasmBbOp;
    this.opsById.set(id, op);
    this.knownBits.set(id, this.computeKnownBits(op));
    out.push(op);
    return id;
  }

  asConstNum(id: number): number | undefined {
    const op = this.opsById.get(id);
    return op?.kind === 'constNum' ? op.value : undefined;
  }

  asConstBool(id: number): boolean | undefined {
    const op = this.opsById.get(id);
    return op?.kind === 'constBool' ? op.value : undefined;
  }

  /** Recursively restricts `exprId` to bits in unsigned 32-bit `demandMask` using known-bits. */
  simplifyMasked(exprId: number, demandMask: number, out: WasmBbOp[]): number {
    const mask = demandMask >>> 0;
    if (mask === 0) {
      return this.emit({ kind: 'constNum', value: 0 }, out);
    }
    const kb = this.knownBits.get(exprId) ?? UNKNOWN_BITS;
    if ((kb.zero & mask) === mask) {
      return this.emit({ kind: 'constNum', value: 0 }, out);
    }
    if ((kb.one & mask) === mask) {
      return this.emit({ kind: 'constNum', value: mask }, out);
    }
    const op = this.opsById.get(exprId);
    if (!op) return exprId;

    if (op.kind === 'binary') {
      if (op.operator === 'bitOr') {
        const lk = this.knownBits.get(op.left) ?? UNKNOWN_BITS;
        const rk = this.knownBits.get(op.right) ?? UNKNOWN_BITS;
        if ((lk.zero & mask) === mask) {
          return this.simplifyMasked(op.right, mask, out);
        }
        if ((rk.zero & mask) === mask) {
          return this.simplifyMasked(op.left, mask, out);
        }
      } else if (op.operator === 'bitAnd') {
        const rc = this.asConstNum(op.right);
        if (rc !== undefined) {
          return this.simplifyMasked(op.left, (mask & rc) >>> 0, out);
        }
        const lc = this.asConstNum(op.left);
        if (lc !== undefined) {
          return this.simplifyMasked(op.right, (mask & lc) >>> 0, out);
        }
      } else if (op.operator === 'bitXor') {
        const lk = this.knownBits.get(op.left) ?? UNKNOWN_BITS;
        const rk = this.knownBits.get(op.right) ?? UNKNOWN_BITS;
        if ((lk.zero & mask) === mask) {
          return this.simplifyMasked(op.right, mask, out);
        }
        if ((rk.zero & mask) === mask) {
          return this.simplifyMasked(op.left, mask, out);
        }
      }
    } else if (op.kind === 'select') {
      const yk = this.knownBits.get(op.yes) ?? UNKNOWN_BITS;
      const nk = this.knownBits.get(op.no) ?? UNKNOWN_BITS;
      if ((yk.zero & mask) === mask && (nk.zero & mask) === mask) {
        return this.emit({ kind: 'constNum', value: 0 }, out);
      }
      if ((yk.zero & mask) === mask && (nk.one & mask) === mask) {
        if (mask === 1) return op.no;
      }
      // Inside a select whose constant arms already reside strictly inside mask, omit redundant bitAnd.
      const yc = this.asConstNum(op.yes);
      const nc = this.asConstNum(op.no);
      if (yc !== undefined && nc !== undefined) {
        const ym = (yc & mask) >>> 0;
        const nm = (nc & mask) >>> 0;
        if (ym === yc >>> 0 && nm === nc >>> 0) {
          return exprId;
        }
        const yId = this.emit({ kind: 'constNum', value: ym }, out);
        const nId = this.emit({ kind: 'constNum', value: nm }, out);
        return this.emit({ kind: 'select', condition: op.condition, yes: yId, no: nId }, out);
      }
    }

    if (mask === 0xffffffff && (kb.zero !== 0 || kb.one !== 0)) {
      return exprId;
    }
    const maskId = this.emit({ kind: 'constNum', value: mask }, out);
    return this.emit({ kind: 'binary', operator: 'bitAnd', left: exprId, right: maskId }, out);
  }

  emitBinaryFolded(operator: BinaryOperator, left: number, right: number, out: WasmBbOp[]): number {
    const lc = this.asConstNum(left);
    const rc = this.asConstNum(right);
    const lbc = this.asConstBool(left);
    const rbc = this.asConstBool(right);

    if (lc !== undefined && rc !== undefined) {
      const folded = evalConstBinaryNum(operator, lc, rc);
      if (typeof folded === 'boolean') return this.emit({ kind: 'constBool', value: folded }, out);
      if (typeof folded === 'number') return this.emit({ kind: 'constNum', value: folded }, out);
    }
    if (lbc !== undefined && rbc !== undefined) {
      if (operator === 'equal') return this.emit({ kind: 'constBool', value: lbc === rbc }, out);
      if (operator === 'notEqual') return this.emit({ kind: 'constBool', value: lbc !== rbc }, out);
    }

    if (operator === 'bitAnd') {
      if (rc !== undefined) return this.simplifyMasked(left, rc >>> 0, out);
      if (lc !== undefined) return this.simplifyMasked(right, lc >>> 0, out);
    }
    if (operator === 'bitOr') {
      if (rc === 0) return left;
      if (lc === 0) return right;
    }
    if (operator === 'add' || operator === 'subtract') {
      if (rc === 0) return left;
    }
    if (operator === 'shiftRightUnsigned' && rc === 0) {
      const leftOp = this.opsById.get(left);
      if (
        leftOp !== undefined &&
        ((leftOp.kind === 'binary' && leftOp.operator === 'shiftRightUnsigned') ||
          leftOp.kind === 'load8' ||
          leftOp.kind === 'load16le' ||
          leftOp.kind === 'load16be' ||
          leftOp.kind === 'load32le' ||
          leftOp.kind === 'load32be')
      ) {
        return left;
      }
    }
    if (operator === 'equal' || operator === 'notEqual') {
      // Simplify (select(cond, A, B) == K) or (select(cond, A, B) != K) when A,B,K are known constants
      const leftOp = this.opsById.get(left);
      if (leftOp?.kind === 'select' && rc !== undefined) {
        const yv = this.asConstNum(leftOp.yes);
        const nv = this.asConstNum(leftOp.no);
        if (yv !== undefined && nv !== undefined) {
          const yMatch = operator === 'equal' ? yv === rc : yv !== rc;
          const nMatch = operator === 'equal' ? nv === rc : nv !== rc;
          if (yMatch && nMatch) return this.emit({ kind: 'constBool', value: true }, out);
          if (!yMatch && !nMatch) return this.emit({ kind: 'constBool', value: false }, out);
          if (yMatch && !nMatch) return leftOp.condition;
          if (!yMatch && nMatch) return this.emitUnaryFolded('not', leftOp.condition, out);
        }
      }
      if (rbc !== undefined) {
        if ((operator === 'equal' && rbc === true) || (operator === 'notEqual' && rbc === false)) {
          return left;
        }
        return this.emitUnaryFolded('not', left, out);
      }
    }

    return this.emit({ kind: 'binary', operator, left, right }, out);
  }

  emitUnaryFolded(operator: UnaryOperator, value: number, out: WasmBbOp[]): number {
    const nc = this.asConstNum(value);
    if (nc !== undefined) {
      if (operator === 'positive') return this.emit({ kind: 'constNum', value: +nc }, out);
      if (operator === 'negate') return this.emit({ kind: 'constNum', value: -nc }, out);
      if (operator === 'bitNot') return this.emit({ kind: 'constNum', value: ~nc }, out);
    }
    const bc = this.asConstBool(value);
    if (bc !== undefined && operator === 'not') {
      return this.emit({ kind: 'constBool', value: !bc }, out);
    }
    if (operator === 'not') {
      const inner = this.opsById.get(value);
      if (inner?.kind === 'unary' && inner.operator === 'not') {
        return inner.value;
      }
      if (inner?.kind === 'binary') {
        if (inner.operator === 'equal') {
          return this.emitBinaryFolded('notEqual', inner.left, inner.right, out);
        }
        if (inner.operator === 'notEqual') {
          return this.emitBinaryFolded('equal', inner.left, inner.right, out);
        }
      }
    }
    return this.emit({ kind: 'unary', operator, value }, out);
  }

  lowerRegion(
    region: RegionIR,
    out: WasmBbOp[],
    localEnv: Map<number, number>,
    allowStateForwarding: boolean,
    parentResMap: ReadonlyMap<number, number> = new Map(),
    mutatedLocals: ReadonlySet<number> = new Set(),
    localSlotMap: Map<number, number> = new Map(),
  ): { ok: true; exitValue?: number } | { ok: false; reason: string } {
    const resMap = new Map<number, number>(parentResMap);
    const mapRes = (id: number): number => resMap.get(id) ?? id;

    for (const op of region.operations) {
      this.rawOpCount++;
      switch (op.kind) {
        case 'constant': {
          if (op.constant.kind === 'number') {
            resMap.set(op.result, this.emit({ kind: 'constNum', value: op.constant.value }, out));
          } else if (op.constant.kind === 'bool') {
            resMap.set(op.result, this.emit({ kind: 'constBool', value: op.constant.value }, out));
          } else {
            return { ok: false, reason: `Unsupported constant kind: ${op.constant.kind}` };
          }
          break;
        }
        case 'read': {
          if (op.resource === 'const' || op.resource === 'property') {
            const c = this.constants.get(op.name);
            if (typeof c === 'number') {
              resMap.set(op.result, this.emit({ kind: 'constNum', value: c }, out));
              break;
            }
            if (typeof c === 'boolean') {
              resMap.set(op.result, this.emit({ kind: 'constBool', value: c }, out));
              break;
            }
            return { ok: false, reason: `Missing compile-time ${op.resource}: ${op.name}` };
          }
          if (op.resource !== 'state') {
            return { ok: false, reason: `Unsupported read resource: ${op.resource}` };
          }
          const stateName = this.prefixState(op.name);
          if (allowStateForwarding) {
            const forwarded = this.stateEnv.get(stateName);
            if (forwarded !== undefined) {
              resMap.set(op.result, forwarded);
              break;
            }
          }
          const readId = this.emit({ kind: 'readState', state: stateName }, out);
          if (allowStateForwarding) {
            this.stateEnv.set(stateName, readId);
          }
          resMap.set(op.result, readId);
          break;
        }
        case 'write': {
          const val = mapRes(op.value);
          const stateName = this.prefixState(op.name);
          if (allowStateForwarding) {
            this.stateEnv.set(stateName, val);
          }
          this.emit({ kind: 'writeState', state: stateName, value: val }, out);
          break;
        }
        case 'local': {
          const initId = mapRes(op.initial);
          if (mutatedLocals.has(op.local)) {
            const valType = op.type.kind === 'bool' ? 'bool' : 'number';
            const slot = this.nextLocalSlot++;
            localSlotMap.set(op.local, slot);
            this.localSlotTypes.set(slot, valType);
            this.emit({ kind: 'localSet', slot, value: initId, valType }, out);
          } else {
            localEnv.set(op.local, initId);
          }
          break;
        }
        case 'localRead': {
          const slot = localSlotMap.get(op.local);
          if (slot !== undefined) {
            const valType = this.localSlotTypes.get(slot) ?? 'number';
            resMap.set(op.result, this.emit({ kind: 'localGet', slot, valType }, out));
            break;
          }
          const v = localEnv.get(op.local);
          if (v === undefined) {
            return { ok: false, reason: `Read of uninitialized local ${op.local}` };
          }
          resMap.set(op.result, v);
          break;
        }
        case 'localWrite': {
          const valId = mapRes(op.value);
          const slot = localSlotMap.get(op.local);
          if (slot !== undefined) {
            const valType = this.localSlotTypes.get(slot) ?? 'number';
            this.emit({ kind: 'localSet', slot, value: valId, valType }, out);
          } else {
            localEnv.set(op.local, valId);
          }
          break;
        }
        case 'now': {
          resMap.set(op.result, this.emit({ kind: 'now' }, out));
          break;
        }
        case 'unary': {
          resMap.set(op.result, this.emitUnaryFolded(op.operator, mapRes(op.value), out));
          break;
        }
        case 'binary': {
          if (op.operator === 'power' || op.operator === 'concat') {
            return { ok: false, reason: `Unsupported binary operator: ${op.operator}` };
          }
          resMap.set(
            op.result,
            this.emitBinaryFolded(op.operator, mapRes(op.left), mapRes(op.right), out),
          );
          break;
        }
        case 'numeric': {
          resMap.set(
            op.result,
            this.emit(
              {
                kind: 'numeric',
                builtin: op.builtin,
                args: op.args.map(mapRes),
              },
              out,
            ),
          );
          break;
        }
        case 'and': {
          const l = mapRes(op.left);
          const lb = this.asConstBool(l);
          if (lb === false) {
            resMap.set(op.result, l);
            break;
          }
          const sub = this.lowerRegion(
            op.right.body,
            out,
            new Map(localEnv),
            allowStateForwarding,
            resMap,
            mutatedLocals,
            new Map(localSlotMap),
          );
          if (!sub.ok) return sub;
          if (sub.exitValue === undefined) {
            return { ok: false, reason: 'and right region missing yield' };
          }
          if (lb === true) {
            resMap.set(op.result, sub.exitValue);
          } else {
            const fId = this.emit({ kind: 'constBool', value: false }, out);
            resMap.set(
              op.result,
              this.emit({ kind: 'select', condition: l, yes: sub.exitValue, no: fId }, out),
            );
          }
          break;
        }
        case 'or': {
          const l = mapRes(op.left);
          const lb = this.asConstBool(l);
          if (lb === true) {
            resMap.set(op.result, l);
            break;
          }
          const sub = this.lowerRegion(
            op.right.body,
            out,
            new Map(localEnv),
            allowStateForwarding,
            resMap,
            mutatedLocals,
            new Map(localSlotMap),
          );
          if (!sub.ok) return sub;
          if (sub.exitValue === undefined) {
            return { ok: false, reason: 'or right region missing yield' };
          }
          if (lb === false) {
            resMap.set(op.result, sub.exitValue);
          } else {
            const tId = this.emit({ kind: 'constBool', value: true }, out);
            resMap.set(
              op.result,
              this.emit({ kind: 'select', condition: l, yes: tId, no: sub.exitValue }, out),
            );
          }
          break;
        }
        case 'select': {
          const cond = mapRes(op.condition);
          const cb = this.asConstBool(cond);
          if (cb === true) {
            const sub = this.lowerRegion(
              op.yes.body,
              out,
              new Map(localEnv),
              allowStateForwarding,
              resMap,
              mutatedLocals,
              new Map(localSlotMap),
            );
            if (!sub.ok) return sub;
            if (sub.exitValue === undefined)
              return { ok: false, reason: 'select yes missing yield' };
            resMap.set(op.result, sub.exitValue);
            break;
          }
          if (cb === false) {
            const sub = this.lowerRegion(
              op.no.body,
              out,
              new Map(localEnv),
              allowStateForwarding,
              resMap,
              mutatedLocals,
              new Map(localSlotMap),
            );
            if (!sub.ok) return sub;
            if (sub.exitValue === undefined)
              return { ok: false, reason: 'select no missing yield' };
            resMap.set(op.result, sub.exitValue);
            break;
          }
          // Only inline pure-expression select arms so side effects never execute speculatively.
          const yesOps: WasmBbOp[] = [];
          const noOps: WasmBbOp[] = [];
          const yesSavedEnv = new Map(this.stateEnv);
          const yesRes = this.lowerRegion(
            op.yes.body,
            yesOps,
            new Map(localEnv),
            allowStateForwarding,
            resMap,
            mutatedLocals,
            new Map(localSlotMap),
          );
          const yesWrites = yesOps.some((x) => !isPureValueOp(x));
          const noEnvSnapshot = new Map(yesSavedEnv);
          this.stateEnv.clear();
          for (const [k, v] of noEnvSnapshot) this.stateEnv.set(k, v);
          const noRes = this.lowerRegion(
            op.no.body,
            noOps,
            new Map(localEnv),
            allowStateForwarding,
            resMap,
            mutatedLocals,
            new Map(localSlotMap),
          );
          const noWrites = noOps.some((x) => !isPureValueOp(x));
          if (!yesRes.ok) return yesRes;
          if (!noRes.ok) return noRes;
          if (yesRes.exitValue === undefined || noRes.exitValue === undefined) {
            return { ok: false, reason: 'select branch missing yield' };
          }
          if (yesWrites || noWrites) {
            return { ok: false, reason: 'Impure select branch not supported in wasm-bb' };
          }
          for (const subOp of yesOps) out.push(subOp);
          for (const subOp of noOps) out.push(subOp);
          if (yesRes.exitValue === noRes.exitValue) {
            resMap.set(op.result, yesRes.exitValue);
          } else {
            resMap.set(
              op.result,
              this.emit(
                { kind: 'select', condition: cond, yes: yesRes.exitValue, no: noRes.exitValue },
                out,
              ),
            );
          }
          break;
        }
        case 'memoryLength': {
          const memory = this.resolveMemoryName(op.memory);
          if (!memory) return { ok: false, reason: 'Unresolved memory ref in memoryLength' };
          resMap.set(op.result, this.emit({ kind: 'memoryLength', memory }, out));
          break;
        }
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be':
        case 'loadF32le':
        case 'loadF64le': {
          const memory = this.resolveMemoryName(op.memory);
          if (!memory) return { ok: false, reason: `Unresolved memory ref in ${op.kind}` };
          resMap.set(
            op.result,
            this.emit({ kind: op.kind, memory, offset: mapRes(op.offset) }, out),
          );
          break;
        }
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be':
        case 'storeF32le':
        case 'storeF64le': {
          const memory = this.resolveMemoryName(op.memory);
          if (!memory) return { ok: false, reason: `Unresolved memory ref in ${op.kind}` };
          this.emit(
            { kind: op.kind, memory, offset: mapRes(op.offset), value: mapRes(op.value) },
            out,
          );
          break;
        }
        case 'elapse': {
          this.emit({ kind: 'elapse', duration: mapRes(op.duration) }, out);
          break;
        }
        case 'redirect': {
          this.emit({ kind: 'redirect', target: mapRes(op.target), delay: mapRes(op.delay) }, out);
          break;
        }
        case 'stop': {
          this.emit({ kind: 'stop' }, out);
          break;
        }
        case 'yield':
        case 'returnValue': {
          return { ok: true, exitValue: mapRes(op.value) };
        }
        case 'return': {
          return { ok: true };
        }
        case 'call':
        case 'callValue': {
          const exitReason = this.trapCallNames.get(op.name);
          if (exitReason === undefined) {
            return { ok: false, reason: `Unsupported ${op.kind} in wasm-bb: ${op.name}` };
          }
          this.emit({ kind: 'trap', exitReason }, out);
          if (op.kind === 'callValue') {
            resMap.set(op.result, this.emit({ kind: 'constNum', value: 0 }, out));
          }
          break;
        }
        case 'if': {
          const cond = mapRes(op.condition);
          const cb = this.asConstBool(cond);
          if (cb === true) {
            const y = this.lowerRegion(
              op.yes,
              out,
              new Map(localEnv),
              allowStateForwarding,
              resMap,
              mutatedLocals,
              new Map(localSlotMap),
            );
            if (!y.ok) return y;
            break;
          }
          if (cb === false) {
            if (op.no) {
              const n = this.lowerRegion(
                op.no,
                out,
                new Map(localEnv),
                allowStateForwarding,
                resMap,
                mutatedLocals,
                new Map(localSlotMap),
              );
              if (!n.ok) return n;
            }
            break;
          }
          // After a dynamic `if`, state forwarding across paths must be invalidated unless unified.
          this.stateEnv.clear();
          const yesOps: WasmBbOp[] = [];
          const noOps: WasmBbOp[] = [];
          const y = this.lowerRegion(
            op.yes,
            yesOps,
            new Map(localEnv),
            false,
            resMap,
            mutatedLocals,
            new Map(localSlotMap),
          );
          if (!y.ok) return y;
          if (op.no) {
            const n = this.lowerRegion(
              op.no,
              noOps,
              new Map(localEnv),
              false,
              resMap,
              mutatedLocals,
              new Map(localSlotMap),
            );
            if (!n.ok) return n;
          }
          this.stateEnv.clear();
          this.emit({ kind: 'if', condition: cond, yes: yesOps, no: noOps }, out);
          break;
        }
        default:
          return { ok: false, reason: `Unsupported OperationIR kind in wasm-bb: ${op.kind}` };
      }
    }
    return { ok: true };
  }
}

function evalConstBinaryNum(
  operator: BinaryOperator,
  a: number,
  b: number,
): number | boolean | undefined {
  switch (operator) {
    case 'add':
      return a + b;
    case 'subtract':
      return a - b;
    case 'multiply':
      return a * b;
    case 'divide':
      return a / b;
    case 'remainder':
      return a % b;
    case 'lessThan':
      return a < b;
    case 'lessThanOrEqual':
      return a <= b;
    case 'greaterThan':
      return a > b;
    case 'greaterThanOrEqual':
      return a >= b;
    case 'equal':
      return a === b;
    case 'notEqual':
      return a !== b;
    case 'bitAnd':
      return a & b;
    case 'bitOr':
      return a | b;
    case 'bitXor':
      return a ^ b;
    case 'shiftLeft':
      return a << b;
    case 'shiftRight':
      return a >> b;
    case 'shiftRightUnsigned':
      return a >>> b;
    default:
      return undefined;
  }
}

interface BitwiseWritePattern {
  readonly baseStateReadOpId: number | undefined;
  readonly keepMask: number;
  readonly writeMask: number;
}

function exprDependsOnStateRead(
  rootId: number,
  stateName: string,
  opsById: ReadonlyMap<number, WasmBbOp>,
): boolean {
  const visited = new Set<number>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    const op = opsById.get(id);
    if (!op) continue;
    if (op.kind === 'readState' && op.state === stateName) return true;
    for (const inp of opInputs(op)) {
      if (!visited.has(inp)) {
        visited.add(inp);
        stack.push(inp);
      }
    }
  }
  return false;
}

/**
 * Matches either a pure overwrite (no dependence on `readState(S)`) OR an associative
 * `bitOr(..., bitAnd(readState(S), keepMask), ...)` bitfield update so self-edge sinking
 * can prove overwritten bits are killed every iteration while kept bits remain invariant.
 */
function analyzeSelfKilledWrite(
  stateName: string,
  valueOpId: number,
  opsById: ReadonlyMap<number, WasmBbOp>,
  knownBits: ReadonlyMap<number, KnownBits>,
  asConstNum: (id: number) => number | undefined,
): BitwiseWritePattern | null {
  if (!exprDependsOnStateRead(valueOpId, stateName, opsById)) {
    return {
      baseStateReadOpId: undefined,
      keepMask: 0,
      writeMask: 0xffffffff,
    };
  }

  const rootOp = opsById.get(valueOpId);
  if (!rootOp || rootOp.kind !== 'binary' || rootOp.operator !== 'bitOr') {
    return null;
  }

  const terms: number[] = [];
  const flattenOr = (id: number): void => {
    const o = opsById.get(id);
    if (o?.kind === 'binary' && o.operator === 'bitOr') {
      flattenOr(o.left);
      flattenOr(o.right);
    } else {
      terms.push(id);
    }
  };
  flattenOr(valueOpId);

  let matchedIdx = -1;
  let stateOpId: number | undefined;
  let keepMask: number | undefined;

  for (let idx = 0; idx < terms.length; idx++) {
    const keepOp = opsById.get(terms[idx]!);
    if (!keepOp || keepOp.kind !== 'binary' || keepOp.operator !== 'bitAnd') continue;
    const rc = asConstNum(keepOp.right);
    const lc = asConstNum(keepOp.left);
    let candStateId: number | undefined;
    let candMask: number | undefined;
    if (rc !== undefined) {
      const sOp = opsById.get(keepOp.left);
      if (sOp?.kind === 'readState' && sOp.state === stateName) {
        candStateId = sOp.id;
        candMask = rc >>> 0;
      }
    } else if (lc !== undefined) {
      const sOp = opsById.get(keepOp.right);
      if (sOp?.kind === 'readState' && sOp.state === stateName) {
        candStateId = sOp.id;
        candMask = lc >>> 0;
      }
    }
    if (candStateId !== undefined && candMask !== undefined) {
      if (matchedIdx !== -1) return null;
      matchedIdx = idx;
      stateOpId = candStateId;
      keepMask = candMask;
    }
  }

  if (matchedIdx === -1 || stateOpId === undefined || keepMask === undefined) return null;

  for (let idx = 0; idx < terms.length; idx++) {
    if (idx === matchedIdx) continue;
    const termId = terms[idx]!;
    if (exprDependsOnStateRead(termId, stateName, opsById)) return null;
    const updateKb = knownBits.get(termId) ?? UNKNOWN_BITS;
    if (((updateKb.zero | updateKb.one) & keepMask) !== keepMask) return null;
  }

  return {
    baseStateReadOpId: stateOpId,
    keepMask,
    writeMask: ~keepMask >>> 0,
  };
}

function collectUsedOpIds(
  ops: readonly WasmBbOp[],
  rootOpIds: readonly number[],
  opsById: ReadonlyMap<number, WasmBbOp>,
): Set<number> {
  const used = new Set<number>();
  const stack: number[] = [];
  const markId = (id: number): void => {
    if (!used.has(id)) {
      used.add(id);
      stack.push(id);
    }
  };
  const walkList = (list: readonly WasmBbOp[]): void => {
    for (const op of list) {
      if (!isPureValueOp(op)) {
        used.add(op.id);
        for (const input of opInputsWithLocals(op)) markId(input);
        if (op.kind === 'if') {
          walkList(op.yes);
          walkList(op.no);
        }
      }
    }
  };

  for (const r of rootOpIds) markId(r);
  walkList(ops);

  while (stack.length > 0) {
    const id = stack.pop()!;
    const op = opsById.get(id);
    if (!op) continue;
    for (const input of opInputsWithLocals(op)) markId(input);
  }
  return used;
}

function findMutatedLocals(region: RegionIR): Set<number> {
  const mutated = new Set<number>();
  const scan = (reg: RegionIR, inBranch: boolean): void => {
    for (const op of reg.operations) {
      if (op.kind === 'localWrite' && inBranch) {
        mutated.add(op.local);
      } else if (op.kind === 'if') {
        scan(op.yes, true);
        if (op.no) scan(op.no, true);
      } else if (op.kind === 'select') {
        scan(op.yes.body, true);
        scan(op.no.body, true);
      } else if (op.kind === 'and' || op.kind === 'or') {
        scan(op.right.body, true);
      }
    }
  };
  scan(region, false);
  return mutated;
}

function containsPcMutation(list: readonly WasmBbOp[], pcState: string): boolean {
  for (const op of list) {
    if (op.kind === 'redirect') return true;
    if (op.kind === 'writeState' && op.state === pcState) return true;
    if (
      op.kind === 'if' &&
      (containsPcMutation(op.yes, pcState) || containsPcMutation(op.no, pcState))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes trailing `redirect` or `if (cond) { write pc / redirect / elapse } else { ... }`
 * (including before trailing `elapse` ops emitted by Cortex-M branch instructions) into linear ops + exitTarget.
 */
function normalizeTerminalControlFlow(
  ops: WasmBbOp[],
  ctx: BbLoweringContext,
  pcState: string,
  fallthroughPc: number,
): WasmBlockExitTarget {
  // Locate last non-pure, non-elapse control op at the tail
  let ctrlIdx = ops.length - 1;
  while (ctrlIdx >= 0) {
    const candidate = ops[ctrlIdx]!;
    if (isPureValueOp(candidate) || candidate.kind === 'elapse') {
      ctrlIdx--;
    } else {
      break;
    }
  }
  const tailCtrl = ctrlIdx >= 0 ? ops[ctrlIdx] : undefined;

  // Check trailing redirect
  if (tailCtrl?.kind === 'redirect') {
    const replacement: WasmBbOp = { id: tailCtrl.id, kind: 'elapse', duration: tailCtrl.delay };
    ops[ctrlIdx] = replacement;
    ctx.opsById.set(tailCtrl.id, replacement);
    const tc = ctx.asConstNum(tailCtrl.target);
    return tc !== undefined
      ? { kind: 'constant', targetPc: tc >>> 0 }
      : { kind: 'dynamic', targetOpId: tailCtrl.target };
  }

  // Check if tailCtrl is an `if` that sets pc / redirects with no other side effects
  if (tailCtrl?.kind === 'if') {
    const extractBranch = (
      branchOps: readonly WasmBbOp[],
    ): { ok: boolean; targetOpId?: number; delayOpId?: number } => {
      let targetOpId: number | undefined;
      let delayOpId: number | undefined;
      for (const bop of branchOps) {
        if (isPureValueOp(bop)) continue;
        if (bop.kind === 'writeState' && bop.state === pcState) {
          targetOpId = bop.value;
        } else if (bop.kind === 'elapse') {
          delayOpId = bop.duration;
        } else if (bop.kind === 'redirect') {
          targetOpId = bop.target;
          delayOpId = bop.delay;
        } else {
          return { ok: false };
        }
      }
      return {
        ok: true,
        ...(targetOpId !== undefined ? { targetOpId } : {}),
        ...(delayOpId !== undefined ? { delayOpId } : {}),
      };
    };

    const yInfo = extractBranch(tailCtrl.yes);
    const nInfo = extractBranch(tailCtrl.no);
    if (
      yInfo.ok &&
      nInfo.ok &&
      (yInfo.targetOpId !== undefined || nInfo.targetOpId !== undefined)
    ) {
      // Check if an unconditional preceding writeState(pcState, val) sets the default target
      let prevPcWriteIdx = -1;
      for (let i = ctrlIdx - 1; i >= 0; i--) {
        const earlier = ops[i]!;
        if (isTrappingOp(earlier)) break;
        if (earlier.kind === 'writeState' && earlier.state === pcState) {
          prevPcWriteIdx = i;
          break;
        }
      }
      const hasEarlierNestedPcMut =
        (yInfo.targetOpId === undefined || nInfo.targetOpId === undefined) &&
        prevPcWriteIdx === -1 &&
        ops
          .slice(0, ctrlIdx)
          .some((earlier) => earlier.kind === 'if' && containsPcMutation([earlier], pcState));
      if (!hasEarlierNestedPcMut) {
        const prevPcValueId =
          prevPcWriteIdx >= 0
            ? (ops[prevPcWriteIdx] as Extract<WasmBbOp, { kind: 'writeState' }>).value
            : undefined;
        if (prevPcWriteIdx >= 0) {
          ops.splice(prevPcWriteIdx, 1);
          ctrlIdx--;
        }

        const pureTail: WasmBbOp[] = [];
        for (const bop of tailCtrl.yes) if (isPureValueOp(bop)) pureTail.push(bop);
        for (const bop of tailCtrl.no) if (isPureValueOp(bop)) pureTail.push(bop);
        const emittedTail: WasmBbOp[] = [];
        const fallbackId =
          prevPcValueId ?? ctx.emit({ kind: 'constNum', value: fallthroughPc }, emittedTail);
        const yTarget = yInfo.targetOpId ?? fallbackId;
        const nTarget = nInfo.targetOpId ?? fallbackId;
        if (yInfo.delayOpId !== undefined || nInfo.delayOpId !== undefined) {
          const yDur = yInfo.delayOpId ?? ctx.emit({ kind: 'constNum', value: 0 }, emittedTail);
          const nDur = nInfo.delayOpId ?? ctx.emit({ kind: 'constNum', value: 0 }, emittedTail);
          const durId =
            yDur === nDur
              ? yDur
              : ctx.emit(
                  { kind: 'select', condition: tailCtrl.condition, yes: yDur, no: nDur },
                  emittedTail,
                );
          ctx.emit({ kind: 'elapse', duration: durId }, emittedTail);
        }
        const yt = ctx.asConstNum(yTarget);
        const nt = ctx.asConstNum(nTarget);
        let exitRes: WasmBlockExitTarget;
        if (yt !== undefined && nt !== undefined) {
          exitRes =
            yt >>> 0 === nt >>> 0
              ? { kind: 'constant', targetPc: yt >>> 0 }
              : {
                  kind: 'conditional',
                  condition: tailCtrl.condition,
                  truePc: yt >>> 0,
                  falsePc: nt >>> 0,
                };
        } else {
          const pcSel = ctx.emit(
            {
              kind: 'select',
              condition: tailCtrl.condition,
              yes: yTarget,
              no: nTarget,
            },
            emittedTail,
          );
          exitRes = { kind: 'dynamic', targetOpId: pcSel };
        }
        ops.splice(ctrlIdx, 1, ...pureTail, ...emittedTail);
        return exitRes;
      }
    }
  }

  // Otherwise inspect the last write to pcState
  let lastPcWriteIdx = -1;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    if (op.kind === 'writeState' && op.state === pcState) {
      lastPcWriteIdx = i;
      break;
    }
  }

  let firstNestedPcMutIdx = -1;
  for (let i = lastPcWriteIdx + 1; i < ops.length; i++) {
    const op = ops[i]!;
    if (
      op.kind === 'if' &&
      (containsPcMutation(op.yes, pcState) || containsPcMutation(op.no, pcState))
    ) {
      firstNestedPcMutIdx = i;
      break;
    }
  }

  if (firstNestedPcMutIdx !== -1) {
    if (lastPcWriteIdx === -1) {
      const initOps: WasmBbOp[] = [];
      const fallId = ctx.emit({ kind: 'constNum', value: fallthroughPc >>> 0 }, initOps);
      ctx.emit({ kind: 'writeState', state: pcState, value: fallId }, initOps);
      ops.splice(firstNestedPcMutIdx, 0, ...initOps);
    }
    const finalPcId = ctx.emit({ kind: 'readState', state: pcState }, ops);
    return { kind: 'dynamic', targetOpId: finalPcId };
  }

  if (lastPcWriteIdx === -1) {
    return { kind: 'constant', targetPc: fallthroughPc >>> 0 };
  }

  const pcWrite = ops[lastPcWriteIdx] as Extract<WasmBbOp, { kind: 'writeState' }>;
  // Remove redundant final pcState write; block epilogue writes CORE_PC/exitTarget cleanly.
  ops.splice(lastPcWriteIdx, 1);

  const pcOp = ctx.opsById.get(pcWrite.value);
  const constTarget = ctx.asConstNum(pcWrite.value);
  if (constTarget !== undefined) {
    return { kind: 'constant', targetPc: constTarget >>> 0 };
  }
  if (pcOp?.kind === 'select') {
    const yt = ctx.asConstNum(pcOp.yes);
    const nt = ctx.asConstNum(pcOp.no);
    if (yt !== undefined && nt !== undefined) {
      return yt >>> 0 === nt >>> 0
        ? { kind: 'constant', targetPc: yt >>> 0 }
        : { kind: 'conditional', condition: pcOp.condition, truePc: yt >>> 0, falsePc: nt >>> 0 };
    }
  }
  return { kind: 'dynamic', targetOpId: pcWrite.value };
}

/**
 * Optimizes a basic block of mica IR steps using 3 passes:
 * 1) Intra-block value forwarding + known-bits / demanded-bits algebraic simplification
 * 2) Intra-block dead store elimination + self-edge lazy flag sinking
 * 3) Backward DCE separating hot body ops from cold-exit deferred ops
 */
export function optimizeWasmBasicBlock(input: WasmBasicBlockInput): WasmBlockOptimizeResult {
  if (input.steps.length === 0) {
    return { ok: false, reason: 'Empty basic block' };
  }

  const constants = input.constants ?? new Map<string, number | boolean>();
  const memoryNamesByIndex = input.memoryNamesByIndex ?? [];
  const ctx = new BbLoweringContext(
    constants,
    memoryNamesByIndex,
    input.statePrefix ?? '',
    input.memoryPrefix ?? '',
    input.trapCallNames,
  );
  const effectivePcState = ctx.prefixState(input.pcState);
  const effectiveCyclePsState =
    input.cyclePsState !== undefined ? ctx.prefixState(input.cyclePsState) : undefined;
  const ops: WasmBbOp[] = [];
  let blockCycles = 0;

  for (const step of input.steps) {
    blockCycles += step.cycles ?? 1;
    // Keep sequential PC synced before lowering each step in case step reads pcState.
    const pcConstId = ctx.emit({ kind: 'constNum', value: step.pc >>> 0 }, ops);
    ctx.setStateValue(effectivePcState, pcConstId);

    const mutatedLocals = findMutatedLocals(step.body);
    const stepRes = ctx.lowerRegion(
      step.body,
      ops,
      new Map<number, number>(),
      true,
      new Map<number, number>(),
      mutatedLocals,
      new Map<number, number>(),
    );
    if (!stepRes.ok) return stepRes;
    if (step.delayPs !== undefined && step.delayPs > 0) {
      const hasStepElapse = step.body.operations.some(
        (o) => o.kind === 'elapse' || o.kind === 'redirect',
      );
      if (!hasStepElapse) {
        const dId = ctx.emit({ kind: 'constNum', value: step.delayPs }, ops);
        ctx.emit({ kind: 'elapse', duration: dId }, ops);
      }
    }
  }

  // Pass 2a: Eliminate intermediate overwritten writes to pcState / scalar states inside the block.
  const exitTarget = normalizeTerminalControlFlow(ops, ctx, effectivePcState, input.fallthroughPc);

  const lastWriteIdxByState = new Map<string, number>();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op.kind === 'writeState') {
      lastWriteIdxByState.set(op.state, i);
    }
  }

  // Eliminate intra-block dead `writeState` where a later write to the same state unconditionally follows
  // without any intervening reads or trapping ops.
  const deadWriteIndices = new Set<number>();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op.kind !== 'writeState') continue;
    let overwritten = false;
    for (let j = i + 1; j < ops.length; j++) {
      const later = ops[j]!;
      if (isTrappingOp(later)) break;
      if (later.kind === 'readState' && later.state === op.state) break;
      if (later.kind === 'writeState' && later.state === op.state) {
        overwritten = true;
        break;
      }
    }
    if (overwritten) deadWriteIndices.add(i);
  }
  const filteredOps =
    deadWriteIndices.size > 0 ? ops.filter((_, idx) => !deadWriteIndices.has(idx)) : ops;

  // Determine whether this block can jump back to itself (entryPc).
  let selfPc: number | null = null;
  if (exitTarget.kind === 'constant' && exitTarget.targetPc === input.entryPc >>> 0) {
    selfPc = input.entryPc >>> 0;
  } else if (
    exitTarget.kind === 'conditional' &&
    (exitTarget.truePc === input.entryPc >>> 0 || exitTarget.falsePc === input.entryPc >>> 0)
  ) {
    selfPc = input.entryPc >>> 0;
  }

  // Pass 2b: Self-edge lazy flag sinking for candidate writes that have no trapping op afterwards.
  const deferredWriteIndices = new Set<number>();
  const deferredWrites: DeferredStateWrite[] = [];

  if (selfPc !== null) {
    const exitRoots: number[] =
      exitTarget.kind === 'conditional'
        ? [exitTarget.condition]
        : exitTarget.kind === 'dynamic'
          ? [exitTarget.targetOpId]
          : [];

    // Find the last potentially trapping op index; never sink a write before a trap.
    let lastTrapIdx = -1;
    for (let i = 0; i < filteredOps.length; i++) {
      if (isTrappingOp(filteredOps[i]!)) lastTrapIdx = i;
    }

    // Track all reads in ops *except* reads feeding a sinking pattern itself.
    for (let i = filteredOps.length - 1; i > lastTrapIdx; i--) {
      const op = filteredOps[i]!;
      if (op.kind !== 'writeState') continue;
      if (op.state === effectivePcState) continue;

      // Only sink the final write to a given state when no intervening side effects read it.
      const pattern = analyzeSelfKilledWrite(op.state, op.value, ctx.opsById, ctx.knownBits, (id) =>
        ctx.asConstNum(id),
      );
      if (!pattern) continue;

      // Collect non-deferred roots assuming this write IS sunk.
      const remainingHotOps = filteredOps.filter(
        (cand, idx) => idx !== i && !deferredWriteIndices.has(idx),
      );
      const hotRoots = [...exitRoots];
      for (const hop of remainingHotOps) {
        if (!isPureValueOp(hop)) {
          for (const inp of opInputsWithLocals(hop)) hotRoots.push(inp);
        }
      }
      const hotNeeded = collectUsedOpIds(remainingHotOps, hotRoots, ctx.opsById);

      // Verify `readState(op.state)` is NOT needed by anything in `hotNeeded`.
      let hotReadsState = false;
      for (const hop of remainingHotOps) {
        if (hop.kind === 'readState' && hop.state === op.state && hotNeeded.has(hop.id)) {
          hotReadsState = true;
          break;
        }
      }
      if (!hotReadsState) {
        deferredWriteIndices.add(i);
        deferredWrites.push({ state: op.state, valueOpId: op.value });
      }
    }
  }
  deferredWrites.reverse();

  // Pass 3: Backward DCE separating hotOps vs deferredOps.
  const hotSideOps = filteredOps.filter((_, idx) => !deferredWriteIndices.has(idx));
  const hotRoots: number[] =
    exitTarget.kind === 'conditional'
      ? [exitTarget.condition]
      : exitTarget.kind === 'dynamic'
        ? [exitTarget.targetOpId]
        : [];
  for (const hop of hotSideOps) {
    if (!isPureValueOp(hop)) {
      for (const inp of opInputsWithLocals(hop)) hotRoots.push(inp);
    }
  }
  const hotUsedIds = collectUsedOpIds(hotSideOps, hotRoots, ctx.opsById);

  // If deferredWrites compute expressions reading a state mutated inside hotOps (e.g. `r0_pre`
  // or `apsr`), pin those reads in hotOps so the pre-write value is captured before mutation.
  const hotWrittenStates = new Set<string>();
  const scanWrittenStates = (list: readonly WasmBbOp[]): void => {
    for (const op of list) {
      if (op.kind === 'writeState') hotWrittenStates.add(op.state);
      else if (op.kind === 'if') {
        scanWrittenStates(op.yes);
        scanWrittenStates(op.no);
      }
    }
  };
  scanWrittenStates(hotSideOps);

  const computeDeferredNeeded = (): Set<number> => {
    const needed = new Set<number>(deferredWrites.map((w) => w.valueOpId));
    const stack = [...needed];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (hotUsedIds.has(id)) continue;
      const op = ctx.opsById.get(id);
      if (!op) continue;
      for (const inp of opInputsWithLocals(op)) {
        if (!needed.has(inp)) {
          needed.add(inp);
          stack.push(inp);
        }
      }
    }
    return needed;
  };

  let deferredNeededIds = computeDeferredNeeded();
  let pinnedAny = false;
  for (const op of filteredOps) {
    if (
      op.kind === 'readState' &&
      !hotUsedIds.has(op.id) &&
      deferredNeededIds.has(op.id) &&
      hotWrittenStates.has(op.state)
    ) {
      hotUsedIds.add(op.id);
      pinnedAny = true;
    }
  }
  if (pinnedAny) {
    deferredNeededIds = computeDeferredNeeded();
  }

  const hotOps: WasmBbOp[] = [];
  for (const op of hotSideOps) {
    if (isPureValueOp(op) && !hotUsedIds.has(op.id)) continue;
    hotOps.push(op);
  }

  const deferredOps: WasmBbOp[] = [];
  for (const op of filteredOps) {
    if (isPureValueOp(op) && !hotUsedIds.has(op.id) && deferredNeededIds.has(op.id)) {
      deferredOps.push(op);
    }
  }

  const usedStates = new Set<string>([effectivePcState]);
  let hasMemoryOps = false;
  const recordStatesAndMem = (list: readonly WasmBbOp[]): void => {
    for (const op of list) {
      if (op.kind === 'readState' || op.kind === 'writeState') {
        usedStates.add(op.state);
      } else if (op.kind === 'if') {
        recordStatesAndMem(op.yes);
        recordStatesAndMem(op.no);
      } else if (isTrappingOp(op)) {
        hasMemoryOps = true;
      }
    }
  };
  recordStatesAndMem(hotOps);
  recordStatesAndMem(deferredOps);
  for (const w of deferredWrites) usedStates.add(w.state);

  const hotOpCount = hotOps.length;
  const eliminatedFlagOps =
    deferredOps.length + Math.max(0, ctx.rawOpCount - (hotOps.length + deferredOps.length));

  let staticElapsedPs: bigint | null = 0n;
  for (const op of hotOps) {
    if (op.kind === 'elapse') {
      const dur = ctx.asConstNum(op.duration);
      if (dur === undefined || !Number.isSafeInteger(dur) || dur < 0) {
        staticElapsedPs = null;
        break;
      }
      staticElapsedPs += BigInt(dur);
    } else if (op.kind === 'if') {
      const hasNestedElapse = (list: readonly WasmBbOp[]): boolean =>
        list.some(
          (x) =>
            x.kind === 'elapse' ||
            x.kind === 'redirect' ||
            (x.kind === 'if' && (hasNestedElapse(x.yes) || hasNestedElapse(x.no))),
        );
      if (hasNestedElapse(op.yes) || hasNestedElapse(op.no)) {
        staticElapsedPs = null;
        break;
      }
    }
  }

  return {
    ok: true,
    block: {
      entryPc: input.entryPc >>> 0,
      fallthroughPc: input.fallthroughPc >>> 0,
      pcState: effectivePcState,
      cyclePsState: effectiveCyclePsState,
      stepCount: input.steps.length,
      blockCycles,
      staticElapsedPs,
      selfPc,
      ops: filteredOps,
      hotOps,
      deferredOps,
      deferredWrites,
      exitTarget,
      nextId: ctx.nextId,
      localSlotTypes: ctx.localSlotTypes,
      hasMemoryOps,
      usedStates,
      stats: {
        rawOpCount: ctx.rawOpCount,
        hotOpCount,
        eliminatedFlagOps,
        deferredWriteCount: deferredWrites.length,
      },
    },
  };
}
