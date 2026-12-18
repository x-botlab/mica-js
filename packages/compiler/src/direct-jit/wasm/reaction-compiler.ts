import type {
  MatchPatternIR,
  OperationIR,
  RegionIR,
  ValueRegionIR,
  ValueTypeIR,
} from '@mica-js/device-model';
import {
  BRIDGE_ERR_INVALID_INT,
  BRIDGE_ERR_RANGE_OOB,
  BRIDGE_HDR_ANY_DIRTY,
  BRIDGE_HDR_BAILOUT,
  BRIDGE_HDR_ERROR_CODE,
  BRIDGE_HDR_FUSED_DISPATCHES_DELTA,
  BRIDGE_HDR_FUSED_SKIPS_DELTA,
  BRIDGE_HDR_MCU_PIN_COUNT,
  BRIDGE_HDR_NEED_PUBLISH,
  BRIDGE_HDR_STAGED_HANDLE,
  BRIDGE_HDR_STAGED_NEXT_LEVEL,
  BRIDGE_HDR_STAGED_OLD_PREV,
  BRIDGE_HDR_STAGED_PIN_IDX,
  BRIDGE_HDR_STAGED_SLOT,
  BRIDGE_HDR_SWITCHED_SOLVES_DELTA,
  BRIDGE_HDR_VERSION_EPOCH_DELTA,
  BRIDGE_MAX_TARGET_MEMORY_BYTES,
  BRIDGE_MAX_TOTAL_MEMORY_BYTES,
  BRIDGE_MEM_META_STRIDE,
  BRIDGE_PIN_STRIDE,
  BRIDGE_PIN_TABLE_OFFSET,
  type CompiledWasmBoardBridge,
  type CompiledWasmBridgeTargetLayout,
  PIN_DIRTY_INTENT_BIT,
  PIN_DIRTY_REACT_PREV_BIT,
  PIN_DIRTY_SAMPLE_BIT,
  PIN_META_HAS_FORBID_CURR_BIT,
  PIN_META_HAS_REQ_CURR_BIT,
  PIN_META_HAS_REQ_PREV_BIT,
  PIN_META_REACT_ENABLED_BIT,
  PIN_META_REACT_PIN_IN_NET_BIT,
  PIN_OFF_CUR_HANDLE,
  PIN_OFF_CUR_LEVEL0,
  PIN_OFF_CUR_LEVEL1,
  PIN_OFF_CUR_SLOT,
  PIN_OFF_DIRTY,
  PIN_OFF_ENABLED,
  PIN_OFF_GUARD_ADDR,
  PIN_OFF_GUARD_UNBLOCK,
  PIN_OFF_HANDLE0,
  PIN_OFF_HANDLE1,
  PIN_OFF_IS_FUSED,
  PIN_OFF_META,
  PIN_OFF_REACT_FN_IDX,
  PIN_OFF_REACT_PREV,
  PIN_OFF_VER_DELTA0,
  PIN_OFF_VER_DELTA1,
  type WasmBoardBridgeSpec,
  type WasmBridgePinSource,
  type WasmBridgeReactionSpec,
  type WasmBridgeTargetSpec,
} from './bridge-layout.js';
import {
  BLOCK_VOID,
  ByteWriter,
  OP_BLOCK,
  OP_BR,
  OP_BR_IF,
  OP_CALL,
  OP_ELSE,
  OP_END,
  OP_F64_ABS,
  OP_F64_ADD,
  OP_F64_CEIL,
  OP_F64_CONVERT_I32_S,
  OP_F64_CONVERT_I32_U,
  OP_F64_DIV,
  OP_F64_EQ,
  OP_F64_FLOOR,
  OP_F64_GE,
  OP_F64_GT,
  OP_F64_LE,
  OP_F64_LT,
  OP_F64_MAX,
  OP_F64_MIN,
  OP_F64_MUL,
  OP_F64_NE,
  OP_F64_NEG,
  OP_F64_SQRT,
  OP_F64_SUB,
  OP_F64_TRUNC,
  OP_FC_PREFIX,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_EQ,
  OP_I32_EQZ,
  OP_I32_GE_S,
  OP_I32_GE_U,
  OP_I32_GT_S,
  OP_I32_GT_U,
  OP_I32_LE_S,
  OP_I32_LE_U,
  OP_I32_LOAD16_U,
  OP_I32_LOAD8_U,
  OP_I32_LT_S,
  OP_I32_LT_U,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_SHL,
  OP_I32_SHR_S,
  OP_I32_SHR_U,
  OP_I32_STORE16,
  OP_I32_STORE8,
  OP_I32_TRUNC_F64_S,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_TRUNC_SAT_F64_S,
  OP_I64_TRUNC_SAT_F64_U,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_RETURN,
  OP_SELECT,
  VAL_F64,
  VAL_I32,
  type ValType,
  WasmModuleBuilder,
} from './encode.js';
import { getWasmHostApi } from './layout.js';

const SAFE_INT_LIMIT = 9_007_199_254_740_991;
const TWO_POW_52 = 4_503_599_627_370_496;

const SUSPENSION_OPS = new Set([
  'elapse',
  'elapseDynamic',
  'wait',
  'waitUntil',
  'redirect',
  'debugTrap',
  'stop',
  'tryRedirect',
]);

const SUPPORTED_UNARY_OPS = new Set(['positive', 'negate', 'not', 'bitNot']);
const SUPPORTED_BINARY_OPS = new Set([
  'add',
  'subtract',
  'multiply',
  'divide',
  'equal',
  'notEqual',
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'bitAnd',
  'bitOr',
  'bitXor',
  'shiftLeft',
  'shiftRight',
  'shiftRightUnsigned',
]);
const SUPPORTED_NUMERIC_OPS = new Set(['abs', 'floor', 'ceil', 'trunc', 'sqrt', 'min', 'max']);

type PrimitiveKind = 'f64' | 'bool' | 'enum';
type ReactionValKind = PrimitiveKind | 'i32_s' | 'i32_u';
interface RecordValKind {
  readonly kind: 'record';
  readonly fields: ReadonlyMap<string, ReactValKind>;
}
type ReactValKind = PrimitiveKind | 'sample' | RecordValKind;

function isRecordValKind(k: ReactValKind | undefined): k is RecordValKind {
  return typeof k === 'object' && k !== null && k.kind === 'record';
}

function sameReactValKind(a: ReactValKind | undefined, b: ReactValKind | undefined): boolean {
  if (a === b) return true;
  if (!isRecordValKind(a) || !isRecordValKind(b)) return false;
  if (a.fields.size !== b.fields.size) return false;
  for (const [k, av] of a.fields) {
    if (!b.fields.has(k) || !sameReactValKind(av, b.fields.get(k))) return false;
  }
  return true;
}

function isStorableValKind(k: ReactValKind | undefined): boolean {
  if (k === undefined || k === 'sample') return false;
  if (!isRecordValKind(k)) return true;
  for (const fv of k.fields.values()) {
    if (!isStorableValKind(fv)) return false;
  }
  return true;
}

interface ReactionValBinding {
  readonly localIndex: number;
  readonly kind: ReactionValKind | 'record';
  readonly constF64?: number;
  readonly constI32?: number;
  readonly recordFields?: ReadonlyMap<string, ReactionValBinding>;
}

interface VarBinding {
  readonly localIndex: number;
  readonly kind: PrimitiveKind | 'record';
  readonly recordFields?: ReadonlyMap<string, VarBinding>;
}

interface ResolvedBodyInfo {
  readonly region: RegionIR;
  readonly paramKinds: readonly PrimitiveKind[];
  readonly returnKind: PrimitiveKind | undefined;
  readonly mutates: boolean;
}

interface AnalyzedReaction {
  readonly specIdx: number;
  readonly spec: WasmBridgeReactionSpec;
  readonly root: ResolvedBodyInfo;
  readonly callees: ReadonlyMap<string, ResolvedBodyInfo>;
  readonly calleeOrder: readonly string[];
  readonly usedMemories: ReadonlySet<number>;
  readonly bailoutRegions: ReadonlySet<RegionIR>;
}

function containsSuspension(region: RegionIR): boolean {
  for (const op of region.operations) {
    if (SUSPENSION_OPS.has(op.kind)) return true;
    switch (op.kind) {
      case 'if':
        if (containsSuspension(op.yes) || (op.no !== undefined && containsSuspension(op.no))) {
          return true;
        }
        break;
      case 'select':
        if (containsSuspension(op.yes.body) || containsSuspension(op.no.body)) return true;
        break;
      case 'and':
      case 'or':
        if (containsSuspension(op.right.body)) return true;
        break;
      case 'match':
        for (const arm of op.arms) {
          if (containsSuspension(arm.body)) return true;
        }
        if (op.otherwise !== undefined && containsSuspension(op.otherwise)) return true;
        break;
      case 'while':
        if (containsSuspension(op.test.body) || containsSuspension(op.body)) return true;
        break;
      case 'loop':
        if (containsSuspension(op.body)) return true;
        break;
      case 'assert':
        if (op.message !== undefined && containsSuspension(op.message.body)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

function regionMayMutate(
  region: RegionIR,
  functions: WasmBridgeTargetSpec['functions'],
  visited: Set<string>,
): boolean {
  for (const op of region.operations) {
    switch (op.kind) {
      case 'write':
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
      case 'storeF32le':
      case 'storeF64le':
      case 'writeIntent':
      case 'send':
      case 'notify':
        return true;
      case 'call':
      case 'callValue': {
        if (visited.has(op.name)) continue;
        const decl = functions.get(op.name);
        if (decl === undefined) return true;
        visited.add(op.name);
        const mut = regionMayMutate(decl.body, functions, visited);
        visited.delete(op.name);
        if (mut) return true;
        break;
      }
      case 'if':
        if (
          regionMayMutate(op.yes, functions, visited) ||
          (op.no !== undefined && regionMayMutate(op.no, functions, visited))
        ) {
          return true;
        }
        break;
      case 'select':
        if (
          regionMayMutate(op.yes.body, functions, visited) ||
          regionMayMutate(op.no.body, functions, visited)
        ) {
          return true;
        }
        break;
      case 'and':
      case 'or':
        if (regionMayMutate(op.right.body, functions, visited)) return true;
        break;
      case 'match':
        for (const arm of op.arms) {
          if (regionMayMutate(arm.body, functions, visited)) return true;
        }
        if (op.otherwise !== undefined && regionMayMutate(op.otherwise, functions, visited)) {
          return true;
        }
        break;
      case 'while':
        if (
          regionMayMutate(op.test.body, functions, visited) ||
          regionMayMutate(op.body, functions, visited)
        ) {
          return true;
        }
        break;
      case 'loop':
        if (regionMayMutate(op.body, functions, visited)) return true;
        break;
      case 'assert':
        if (op.message !== undefined && regionMayMutate(op.message.body, functions, visited)) {
          return true;
        }
        break;
      default:
        break;
    }
  }
  return false;
}

function align8(n: number): number {
  return (n + 7) & ~7;
}

function wasmTypeForKind(kind: PrimitiveKind): ValType {
  return kind === 'f64' ? VAL_F64 : VAL_I32;
}

function isNumericKind(kind: ReactionValKind | 'record'): boolean {
  return kind === 'f64' || kind === 'i32_s' || kind === 'i32_u';
}

function wasmTypeForReactionKind(kind: ReactionValKind): ValType {
  return kind === 'f64' ? VAL_F64 : VAL_I32;
}

function isSignedI32Const(v: number): boolean {
  return (v | 0) === v && !Object.is(v, -0);
}

function isUnsignedI32Const(v: number): boolean {
  return v >>> 0 === v && !Object.is(v, -0);
}

function classifyValueType(t: ValueTypeIR | undefined): ReactValKind | undefined {
  if (!t) return undefined;
  if (t.kind === 'number') return 'f64';
  if (t.kind === 'bool') return 'bool';
  if (t.kind === 'enum') return 'enum';
  if (t.kind === 'sample') return 'sample';
  return undefined;
}

class EnumRegistry {
  private readonly map = new Map<string, number>([
    ['low', 0],
    ['high', 1],
    ['unknown', 2],
  ]);

  codeFor(member: string): number {
    let code = this.map.get(member);
    if (code === undefined) {
      code = this.map.size;
      this.map.set(member, code);
    }
    return code;
  }
}

function analyzeReaction(
  specIdx: number,
  spec: WasmBridgeReactionSpec,
  target: WasmBridgeTargetSpec,
  enumRegistry: EnumRegistry,
): AnalyzedReaction | undefined {
  const stateMap = new Map(target.stateNames.map((n, i) => [n, i]));
  const memoryMap = new Map(target.memoryNames.map((n, i) => [n, i]));
  const usedMemories = new Set<number>();
  const callees = new Map<string, ResolvedBodyInfo>();
  const calleeOrder: string[] = [];
  const visiting = new Set<string>();
  const bailoutRegions = new Set<RegionIR>();

  interface VisitOutcome {
    readonly yieldedKind: ReactValKind | undefined;
    readonly mutated: boolean;
    readonly alwaysBails: boolean;
  }

  const analyzeBody = (
    region: RegionIR,
    isRoot: boolean,
    captures?: readonly ValueRegionIR[],
  ): ResolvedBodyInfo | undefined => {
    let valueKinds = new Map<number, ReactValKind>();
    let samplePins = new Map<number, string>();
    let localKinds = new Map<number, ReactValKind>();
    const captureKinds: ReactValKind[] = [];
    const paramKinds: PrimitiveKind[] = [];
    let returnKind: PrimitiveKind | undefined;
    let sawReturn = false;

    let isolatedReturnKind: ReactValKind | undefined;
    let inIsolatedValue = false;

    const analyzeIsolatedValueRegion = (vr: ValueRegionIR): VisitOutcome | undefined => {
      const savedValues = valueKinds;
      const savedSamples = samplePins;
      const savedLocals = localKinds;
      const savedIsoRet = isolatedReturnKind;
      const savedInIso = inIsolatedValue;
      valueKinds = new Map();
      samplePins = new Map();
      localKinds = new Map();
      isolatedReturnKind = undefined;
      inIsolatedValue = true;
      try {
        // Straight-line pure expression ending in `returnValue` or `yield`
        const ops = vr.body.operations;
        if (ops.length === 0) return undefined;
        const tail = ops[ops.length - 1]!;
        if (tail.kind !== 'returnValue' && tail.kind !== 'yield') return undefined;
        // Reject early returnValue inside nested control flow for inline folding
        for (let i = 0; i < ops.length - 1; i++) {
          if (ops[i]!.kind === 'returnValue' || ops[i]!.kind === 'return') return undefined;
        }
        const out = visit(vr.body, true, false, false);
        if (out === undefined) return undefined;
        const yk = out.yieldedKind ?? isolatedReturnKind;
        return { yieldedKind: yk, mutated: out.mutated, alwaysBails: out.alwaysBails };
      } finally {
        valueKinds = savedValues;
        samplePins = savedSamples;
        localKinds = savedLocals;
        isolatedReturnKind = savedIsoRet;
        inIsolatedValue = savedInIso;
      }
    };

    const classifyConstant = (
      c: Extract<OperationIR, { kind: 'constant' }>['constant'] | number | boolean,
    ): ReactValKind | undefined => {
      if (typeof c === 'number') return 'f64';
      if (typeof c === 'boolean') return 'bool';
      if (c.kind === 'number') return 'f64';
      if (c.kind === 'bool') return 'bool';
      if (c.kind === 'enum') {
        enumRegistry.codeFor(c.member);
        return 'enum';
      }
      if (c.kind === 'record') {
        const fields = new Map<string, ReactValKind>();
        for (const f of c.fields) {
          const fk = classifyConstant(
            f.value as Extract<OperationIR, { kind: 'constant' }>['constant'] | number | boolean,
          );
          if (fk === undefined) return undefined;
          fields.set(f.name, fk);
        }
        return { kind: 'record', fields };
      }
      return undefined;
    };

    const rollbackBranch = (savedMems: ReadonlySet<number>, savedCalleeLen: number): void => {
      usedMemories.clear();
      for (const m of savedMems) usedMemories.add(m);
      while (calleeOrder.length > savedCalleeLen) {
        const removed = calleeOrder.pop()!;
        callees.delete(removed);
      }
    };

    const visit = (
      body: RegionIR,
      isValueRegion: boolean,
      outerMutated: boolean,
      allowRootOps = isRoot,
    ): VisitOutcome | undefined => {
      let yieldedKind: ReactValKind | undefined;
      let mutated = outerMutated;
      let alwaysBails = false;
      for (const op of body.operations) {
        if (SUSPENSION_OPS.has(op.kind)) return undefined;
        switch (op.kind) {
          case 'constant': {
            const ck = classifyConstant(op.constant);
            if (ck === undefined) return undefined;
            valueKinds.set(op.result, ck);
            break;
          }
          case 'parameter': {
            const k = classifyValueType(op.type);
            if (
              k === undefined ||
              k === 'sample' ||
              isRecordValKind(k) ||
              op.index < 0 ||
              allowRootOps
            ) {
              return undefined;
            }
            while (paramKinds.length <= op.index) paramKinds.push('f64');
            paramKinds[op.index] = k;
            valueKinds.set(op.result, k);
            break;
          }
          case 'reactionValue': {
            if (!allowRootOps || op.type.kind !== 'enum') return undefined;
            valueKinds.set(op.result, 'enum');
            break;
          }
          case 'reactionCapture': {
            if (!allowRootOps) return undefined;
            const ck = captureKinds[op.index];
            if (ck === undefined) return undefined;
            valueKinds.set(op.result, ck);
            if (ck === 'sample') samplePins.set(op.result, '\0capture');
            break;
          }
          case 'now':
            valueKinds.set(op.result, 'f64');
            break;
          case 'readSample': {
            if (op.pin.kind !== 'pin') return undefined;
            if (!spec.pinSources.has(op.pin.name)) return undefined;
            samplePins.set(op.result, op.pin.name);
            valueKinds.set(op.result, 'sample');
            break;
          }
          case 'record': {
            const fields = new Map<string, ReactValKind>();
            for (const f of op.fields) {
              const fk = valueKinds.get(f.value);
              if (fk === undefined) return undefined;
              fields.set(f.name, fk);
            }
            valueKinds.set(op.result, { kind: 'record', fields });
            break;
          }
          case 'field': {
            const srcKind = valueKinds.get(op.value);
            if (srcKind === 'sample') {
              if (op.field !== 'level' || !samplePins.has(op.value)) return undefined;
              valueKinds.set(op.result, 'enum');
            } else if (isRecordValKind(srcKind)) {
              const fk = srcKind.fields.get(op.field);
              if (fk === undefined) return undefined;
              valueKinds.set(op.result, fk);
              if (fk === 'sample') samplePins.set(op.result, '\0record');
            } else {
              return undefined;
            }
            break;
          }
          case 'read': {
            if (op.resource === 'state') {
              const sIdx = stateMap.get(op.name);
              if (sIdx === undefined) return undefined;
              const sk = target.stateKinds[sIdx]!;
              valueKinds.set(op.result, sk === 'bool' ? 'bool' : 'f64');
            } else if (op.resource === 'const' || op.resource === 'property') {
              const cv = target.constValues.get(op.name);
              if (cv === undefined) return undefined;
              valueKinds.set(op.result, typeof cv === 'boolean' ? 'bool' : 'f64');
            } else if (op.resource === 'derived') {
              const decl = target.derived?.get(op.name);
              if (decl === undefined) return undefined;
              const key = `\0derived:${op.name}`;
              if (visiting.has(key)) return undefined;
              if (decl.type.kind === 'record' || decl.type.kind === 'sample') {
                // Pure record/sample derived: inline-fold directly without Wasm function call!
                visiting.add(key);
                const dRes = analyzeIsolatedValueRegion(decl.value);
                visiting.delete(key);
                if (dRes === undefined || dRes.mutated || dRes.yieldedKind === undefined) {
                  return undefined;
                }
                valueKinds.set(op.result, dRes.yieldedKind);
                if (dRes.yieldedKind === 'sample') samplePins.set(op.result, '\0derived');
              } else {
                let dInfo = callees.get(key);
                if (dInfo === undefined) {
                  visiting.add(key);
                  dInfo = analyzeBody(decl.value.body, false);
                  visiting.delete(key);
                  if (
                    dInfo === undefined ||
                    dInfo.mutates ||
                    dInfo.paramKinds.length !== 0 ||
                    dInfo.returnKind === undefined
                  ) {
                    return undefined;
                  }
                  callees.set(key, dInfo);
                  calleeOrder.push(key);
                }
                valueKinds.set(op.result, dInfo.returnKind!);
              }
            } else {
              return undefined;
            }
            break;
          }
          case 'write': {
            const sIdx = stateMap.get(op.name);
            if (sIdx === undefined) return undefined;
            const vk = valueKinds.get(op.value);
            if (vk === undefined || vk === 'sample' || vk === 'enum' || isRecordValKind(vk)) {
              return undefined;
            }
            const sk = target.stateKinds[sIdx]!;
            if ((sk === 'bool') !== (vk === 'bool')) return undefined;
            mutated = true;
            break;
          }
          case 'load8':
          case 'load16le':
          case 'load16be':
          case 'load32le':
          case 'load32be': {
            if (op.memory.kind !== 'memory') return undefined;
            const mIdx = memoryMap.get(op.memory.name);
            if (mIdx === undefined) return undefined;
            if (target.memoryLengths[mIdx]! > BRIDGE_MAX_TARGET_MEMORY_BYTES) return undefined;
            if (valueKinds.get(op.offset) !== 'f64') return undefined;
            usedMemories.add(mIdx);
            valueKinds.set(op.result, 'f64');
            break;
          }
          case 'store8':
          case 'store16le':
          case 'store16be':
          case 'store32le':
          case 'store32be': {
            if (op.memory.kind !== 'memory') return undefined;
            const mIdx = memoryMap.get(op.memory.name);
            if (mIdx === undefined) return undefined;
            if (target.memoryLengths[mIdx]! > BRIDGE_MAX_TARGET_MEMORY_BYTES) return undefined;
            if (valueKinds.get(op.offset) !== 'f64' || valueKinds.get(op.value) !== 'f64') {
              return undefined;
            }
            usedMemories.add(mIdx);
            mutated = true;
            break;
          }
          case 'unary': {
            if (!SUPPORTED_UNARY_OPS.has(op.operator)) return undefined;
            const vk = valueKinds.get(op.value);
            if (op.operator === 'not') {
              if (vk !== 'bool') return undefined;
              valueKinds.set(op.result, 'bool');
            } else {
              if (vk !== 'f64') return undefined;
              valueKinds.set(op.result, 'f64');
            }
            break;
          }
          case 'binary': {
            if (!SUPPORTED_BINARY_OPS.has(op.operator)) return undefined;
            const lk = valueKinds.get(op.left);
            const rk = valueKinds.get(op.right);
            if (lk === undefined || rk === undefined || lk === 'sample' || rk === 'sample') {
              return undefined;
            }
            if (op.operator === 'equal' || op.operator === 'notEqual') {
              if (!sameReactValKind(lk, rk) || !isStorableValKind(lk)) return undefined;
              valueKinds.set(op.result, 'bool');
            } else if (
              op.operator === 'lessThan' ||
              op.operator === 'lessThanOrEqual' ||
              op.operator === 'greaterThan' ||
              op.operator === 'greaterThanOrEqual'
            ) {
              if (lk !== 'f64' || rk !== 'f64') return undefined;
              valueKinds.set(op.result, 'bool');
            } else {
              if (lk !== 'f64' || rk !== 'f64') return undefined;
              valueKinds.set(op.result, 'f64');
            }
            break;
          }
          case 'numeric': {
            if (!SUPPORTED_NUMERIC_OPS.has(op.builtin)) return undefined;
            for (const argId of op.args) {
              if (valueKinds.get(argId) !== 'f64') return undefined;
            }
            valueKinds.set(op.result, 'f64');
            break;
          }
          case 'local': {
            const initKind = valueKinds.get(op.initial);
            if (!isStorableValKind(initKind)) return undefined;
            if (op.type.kind !== 'record') {
              const lk = classifyValueType(op.type);
              if (lk === undefined || lk === 'sample' || lk !== initKind) return undefined;
            } else if (!isRecordValKind(initKind)) {
              return undefined;
            }
            localKinds.set(op.local, initKind!);
            break;
          }
          case 'localRead': {
            const lk = localKinds.get(op.local);
            if (lk === undefined) return undefined;
            valueKinds.set(op.result, lk);
            break;
          }
          case 'localWrite': {
            const lk = localKinds.get(op.local);
            if (lk === undefined || !sameReactValKind(valueKinds.get(op.value), lk))
              return undefined;
            break;
          }
          case 'if': {
            if (valueKinds.get(op.condition) !== 'bool') return undefined;
            const preMutated = mutated;
            const preMems = new Set(usedMemories);
            const preCalleeLen = calleeOrder.length;
            const yesRes = visit(op.yes, false, preMutated, allowRootOps);
            let yesBails: boolean;
            let yesMutated = false;
            if (yesRes === undefined) {
              if (allowRootOps && !preMutated && !containsSuspension(op.yes)) {
                rollbackBranch(preMems, preCalleeLen);
                bailoutRegions.add(op.yes);
                yesBails = true;
              } else {
                return undefined;
              }
            } else {
              yesBails = yesRes.alwaysBails;
              yesMutated = yesRes.mutated;
            }

            let noBails = false;
            let noMutated = false;
            if (op.no !== undefined) {
              const preMemsNo = new Set(usedMemories);
              const preCalleeLenNo = calleeOrder.length;
              const noRes = visit(op.no, false, preMutated, allowRootOps);
              if (noRes === undefined) {
                if (allowRootOps && !preMutated && !containsSuspension(op.no)) {
                  rollbackBranch(preMemsNo, preCalleeLenNo);
                  bailoutRegions.add(op.no);
                  noBails = true;
                } else {
                  return undefined;
                }
              } else {
                noBails = noRes.alwaysBails;
                noMutated = noRes.mutated;
              }
            }
            mutated = preMutated || yesMutated || noMutated;
            if (op.no !== undefined && yesBails && noBails) {
              alwaysBails = true;
            }
            break;
          }
          case 'select': {
            if (valueKinds.get(op.condition) !== 'bool') return undefined;
            const yRes = visit(op.yes.body, true, mutated, allowRootOps);
            const nRes = visit(op.no.body, true, mutated, allowRootOps);
            if (yRes === undefined || nRes === undefined) return undefined;
            if (op.type.kind === 'record') {
              if (
                !isRecordValKind(yRes.yieldedKind) ||
                !sameReactValKind(yRes.yieldedKind, nRes.yieldedKind) ||
                !isStorableValKind(yRes.yieldedKind)
              ) {
                return undefined;
              }
              if (yRes.mutated || nRes.mutated) mutated = true;
              valueKinds.set(op.result, yRes.yieldedKind);
            } else {
              const outKind = classifyValueType(op.type);
              if (
                outKind === undefined ||
                outKind === 'sample' ||
                yRes.yieldedKind !== outKind ||
                nRes.yieldedKind !== outKind
              ) {
                return undefined;
              }
              if (yRes.mutated || nRes.mutated) mutated = true;
              valueKinds.set(op.result, outKind);
            }
            break;
          }
          case 'and':
          case 'or': {
            if (valueKinds.get(op.left) !== 'bool') return undefined;
            const rRes = visit(op.right.body, true, mutated, allowRootOps);
            if (rRes === undefined || rRes.yieldedKind !== 'bool') return undefined;
            if (rRes.mutated) mutated = true;
            valueKinds.set(op.result, 'bool');
            break;
          }
          case 'match': {
            const mk = valueKinds.get(op.value);
            if (mk === undefined || mk === 'sample' || isRecordValKind(mk)) return undefined;
            const preMutated = mutated;
            let anyArmMutated = false;
            let allArmsBail = op.otherwise !== undefined;
            for (const arm of op.arms) {
              const pat = arm.pattern;
              if (pat.kind === 'number' && mk !== 'f64') return undefined;
              if (pat.kind === 'bool' && mk !== 'bool') return undefined;
              if (pat.kind === 'enum') {
                if (mk !== 'enum') return undefined;
                enumRegistry.codeFor(pat.member);
              }
              if (pat.kind !== 'number' && pat.kind !== 'bool' && pat.kind !== 'enum') {
                return undefined;
              }
              const preMems = new Set(usedMemories);
              const preCalleeLen = calleeOrder.length;
              const armRes = visit(arm.body, false, preMutated, allowRootOps);
              if (armRes === undefined) {
                if (allowRootOps && !preMutated && !containsSuspension(arm.body)) {
                  rollbackBranch(preMems, preCalleeLen);
                  bailoutRegions.add(arm.body);
                } else {
                  return undefined;
                }
              } else {
                if (armRes.mutated) anyArmMutated = true;
                if (!armRes.alwaysBails) allArmsBail = false;
              }
            }
            let otherwiseMutated = false;
            if (op.otherwise !== undefined) {
              const preMems = new Set(usedMemories);
              const preCalleeLen = calleeOrder.length;
              const othRes = visit(op.otherwise, false, preMutated, allowRootOps);
              if (othRes === undefined) {
                if (allowRootOps && !preMutated && !containsSuspension(op.otherwise)) {
                  rollbackBranch(preMems, preCalleeLen);
                  bailoutRegions.add(op.otherwise);
                } else {
                  return undefined;
                }
              } else {
                otherwiseMutated = othRes.mutated;
                if (!othRes.alwaysBails) allArmsBail = false;
              }
            }
            mutated = preMutated || anyArmMutated || otherwiseMutated;
            if (op.otherwise !== undefined && allArmsBail) {
              alwaysBails = true;
            }
            break;
          }
          case 'while': {
            if (
              regionMayMutate(op.test.body, target.functions, new Set()) ||
              regionMayMutate(op.body, target.functions, new Set())
            ) {
              mutated = true;
            }
            const tRes = visit(op.test.body, true, mutated, allowRootOps);
            if (tRes === undefined || tRes.yieldedKind !== 'bool') return undefined;
            const bRes = visit(op.body, false, mutated || tRes.mutated, allowRootOps);
            if (bRes === undefined) return undefined;
            if (tRes.mutated || bRes.mutated) mutated = true;
            break;
          }
          case 'loop': {
            if (regionMayMutate(op.body, target.functions, new Set())) {
              mutated = true;
            }
            const bRes = visit(op.body, false, mutated, allowRootOps);
            if (bRes === undefined) return undefined;
            if (bRes.mutated) mutated = true;
            break;
          }
          case 'break':
          case 'continue':
            break;
          case 'call':
          case 'callValue': {
            if (visiting.has(op.name)) return undefined;
            let calleeInfo = callees.get(op.name);
            if (calleeInfo === undefined) {
              const decl = target.functions.get(op.name);
              if (decl === undefined) return undefined;
              visiting.add(op.name);
              calleeInfo = analyzeBody(decl.body, false);
              visiting.delete(op.name);
              if (calleeInfo === undefined) return undefined;
              callees.set(op.name, calleeInfo);
              calleeOrder.push(op.name);
            }
            if (op.args.length !== calleeInfo.paramKinds.length) return undefined;
            for (let i = 0; i < op.args.length; i++) {
              const arg = op.args[i]!;
              if (arg.kind !== 'value') return undefined;
              if (valueKinds.get(arg.value) !== calleeInfo.paramKinds[i]) return undefined;
            }
            if (calleeInfo.mutates) mutated = true;
            if (op.kind === 'callValue') {
              if (calleeInfo.returnKind === undefined) return undefined;
              valueKinds.set(op.result, calleeInfo.returnKind);
            }
            break;
          }
          case 'return': {
            if (sawReturn && returnKind !== undefined) return undefined;
            sawReturn = true;
            break;
          }
          case 'returnValue': {
            const rk = valueKinds.get(op.value);
            if (rk === undefined) return undefined;
            if (inIsolatedValue) {
              if (isolatedReturnKind !== undefined && !sameReactValKind(isolatedReturnKind, rk)) {
                return undefined;
              }
              isolatedReturnKind = rk;
              break;
            }
            if (rk === 'sample' || isRecordValKind(rk)) return undefined;
            if (sawReturn && returnKind !== rk) return undefined;
            returnKind = rk;
            sawReturn = true;
            break;
          }
          case 'yield': {
            if (!isValueRegion) return undefined;
            const yk = valueKinds.get(op.value);
            if (yk === undefined) return undefined;
            yieldedKind = yk;
            break;
          }
          default:
            return undefined;
        }
      }
      return { yieldedKind, mutated, alwaysBails };
    };

    if (isRoot && captures !== undefined && captures.length > 0) {
      for (const cap of captures) {
        const capRes = analyzeIsolatedValueRegion(cap);
        if (capRes === undefined || capRes.mutated || capRes.yieldedKind === undefined) {
          return undefined;
        }
        captureKinds.push(capRes.yieldedKind);
      }
    }

    const res = visit(region, false, false, isRoot);
    if (res === undefined || (isRoot && res.alwaysBails)) return undefined;
    return { region, paramKinds, returnKind, mutates: res.mutated };
  };

  const root = analyzeBody(spec.body, true, spec.captures);
  if (root === undefined || root.returnKind !== undefined) return undefined;
  return { specIdx, spec, root, callees, calleeOrder, usedMemories, bailoutRegions };
}

function emitToInt32SlowHelper(builder: WasmModuleBuilder): number {
  const code = new ByteWriter(96);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_F64_ABS);
  code.f64Const(1.9342813113834067e25);
  code.u8(OP_F64_LT);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.f64Const(2.3283064365386963e-10);
  code.u8(OP_F64_MUL);
  code.u8(OP_F64_FLOOR);
  code.f64Const(4294967296);
  code.u8(OP_F64_MUL);
  code.u8(OP_F64_SUB);
  code.u8(OP_FC_PREFIX);
  code.u32(OP_I64_TRUNC_SAT_F64_U);
  code.u8(OP_I32_WRAP_I64);
  code.u8(OP_RETURN);
  code.u8(OP_END);
  code.i32Const(0);
  return builder.addFunction([VAL_F64], [VAL_I32], [], code);
}

function emitToInt32Helper(builder: WasmModuleBuilder, slowHelper: number): number {
  const code = new ByteWriter(64);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_F64_ABS);
  code.f64Const(TWO_POW_52);
  code.u8(OP_F64_LT);
  code.u8(OP_IF);
  code.u8(VAL_I32);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_FC_PREFIX);
  code.u32(OP_I64_TRUNC_SAT_F64_S);
  code.u8(OP_I32_WRAP_I64);
  code.u8(OP_ELSE);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_CALL);
  code.u32(slowHelper);
  code.u8(OP_END);
  return builder.addFunction([VAL_F64], [VAL_I32], [], code);
}

type ControlKind = 'block' | 'loop' | 'if';

class ReactionWasmEmitter {
  readonly code = new ByteWriter(1024);
  readonly localTypes: ValType[] = [];
  private readonly controlStack: ControlKind[] = [];
  private valueLocals = new Map<number, ReactionValBinding>();
  private vars = new Map<number, VarBinding>();
  private readonly captureBindings: ReactionValBinding[] = [];
  private readonly lTmpI32: number;
  private readonly lTmpI32B: number;
  private readonly lTmpF64: number;
  private readonly stateMap: ReadonlyMap<string, number>;
  private readonly memoryMap: ReadonlyMap<string, number>;

  constructor(
    private readonly returnKind: PrimitiveKind | undefined,
    private readonly paramOffset: number,
    private readonly timeParamLocal: number,
    private readonly targetSpec: WasmBridgeTargetSpec,
    private readonly targetLayout: CompiledWasmBridgeTargetLayout,
    private readonly pinSources: ReadonlyMap<string, WasmBridgePinSource>,
    private readonly extLevelsOffset: number,
    private readonly enumRegistry: EnumRegistry,
    private readonly calleeIndices: ReadonlyMap<string, number>,
    private readonly calleeInfos: ReadonlyMap<string, ResolvedBodyInfo>,
    private readonly toInt32Fn: number,
    private readonly bailoutRegions: ReadonlySet<RegionIR>,
  ) {
    this.lTmpI32 = this.allocLocal(VAL_I32);
    this.lTmpI32B = this.allocLocal(VAL_I32);
    this.lTmpF64 = this.allocLocal(VAL_F64);
    this.stateMap = new Map(targetSpec.stateNames.map((n, i) => [n, i]));
    this.memoryMap = new Map(targetSpec.memoryNames.map((n, i) => [n, i]));
  }

  private allocLocal(type: ValType): number {
    const idx = this.paramOffset + this.localTypes.length;
    this.localTypes.push(type);
    return idx;
  }

  private pushControl(kind: ControlKind, resultType = BLOCK_VOID): void {
    this.code.u8(kind === 'block' ? OP_BLOCK : kind === 'loop' ? OP_LOOP : OP_IF);
    this.code.u8(resultType);
    this.controlStack.push(kind);
  }

  private emitElse(): void {
    this.code.u8(OP_ELSE);
  }

  private popControl(): void {
    this.code.u8(OP_END);
    this.controlStack.pop();
  }

  private emitDefaultReturn(): void {
    if (this.returnKind === 'f64') {
      this.code.f64Const(0);
    } else if (this.returnKind !== undefined) {
      this.code.i32Const(0);
    }
    this.code.u8(OP_RETURN);
  }

  private emitGetBinding(entry: ReactionValBinding): void {
    if (entry.constF64 !== undefined) {
      this.code.f64Const(entry.constF64);
      return;
    }
    if (entry.constI32 !== undefined) {
      this.code.i32Const(entry.constI32);
      return;
    }
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(entry.localIndex);
    if (entry.kind === 'i32_s') {
      this.code.u8(OP_F64_CONVERT_I32_S);
    } else if (entry.kind === 'i32_u') {
      this.code.u8(OP_F64_CONVERT_I32_U);
    }
  }

  private emitGet(id: number): void {
    this.emitGetBinding(this.valueLocals.get(id)!);
  }

  private makeConstBinding(
    c: Extract<OperationIR, { kind: 'constant' }>['constant'] | number | boolean,
  ): ReactionValBinding {
    if (typeof c === 'number') {
      return { localIndex: -1, kind: 'f64', constF64: c };
    }
    if (typeof c === 'boolean') {
      return { localIndex: -1, kind: 'bool', constI32: c ? 1 : 0 };
    }
    if (c.kind === 'number') {
      return { localIndex: -1, kind: 'f64', constF64: c.value };
    }
    if (c.kind === 'bool') {
      return { localIndex: -1, kind: 'bool', constI32: c.value ? 1 : 0 };
    }
    if (c.kind === 'enum') {
      return {
        localIndex: -1,
        kind: 'enum',
        constI32: this.enumRegistry.codeFor(c.member),
      };
    }
    if (c.kind === 'record') {
      const fields = new Map<string, ReactionValBinding>();
      for (const f of c.fields) {
        fields.set(
          f.name,
          this.makeConstBinding(
            f.value as Extract<OperationIR, { kind: 'constant' }>['constant'] | number | boolean,
          ),
        );
      }
      return { localIndex: -1, kind: 'record', recordFields: fields };
    }
    throw new TypeError(`Unsupported constant kind in Wasm reaction: ${c.kind}`);
  }

  private allocVarFromBinding(binding: ReactionValBinding): VarBinding {
    if (binding.kind === 'record' && binding.recordFields !== undefined) {
      const fields = new Map<string, VarBinding>();
      for (const [k, v] of binding.recordFields) {
        fields.set(k, this.allocVarFromBinding(v));
      }
      return { localIndex: -1, kind: 'record', recordFields: fields };
    }
    const primKind: PrimitiveKind = isNumericKind(binding.kind)
      ? 'f64'
      : (binding.kind as PrimitiveKind);
    return { localIndex: this.allocLocal(wasmTypeForKind(primKind)), kind: primKind };
  }

  private emitAssignBindingToVar(src: ReactionValBinding, dst: VarBinding): void {
    if (dst.kind === 'record' && dst.recordFields !== undefined) {
      const srcFields = src.recordFields!;
      for (const [k, dv] of dst.recordFields) {
        this.emitAssignBindingToVar(srcFields.get(k)!, dv);
      }
      return;
    }
    this.emitGetBinding(src);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(dst.localIndex);
  }

  private readVarAsBinding(v: VarBinding): ReactionValBinding {
    if (v.kind === 'record' && v.recordFields !== undefined) {
      const fields = new Map<string, ReactionValBinding>();
      for (const [k, fv] of v.recordFields) {
        fields.set(k, this.readVarAsBinding(fv));
      }
      return { localIndex: -1, kind: 'record', recordFields: fields };
    }
    const snapLocal = this.allocLocal(wasmTypeForKind(v.kind as PrimitiveKind));
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(v.localIndex);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(snapLocal);
    return { localIndex: snapLocal, kind: v.kind as PrimitiveKind };
  }

  private varAsDirectBinding(v: VarBinding): ReactionValBinding {
    if (v.kind === 'record' && v.recordFields !== undefined) {
      const fields = new Map<string, ReactionValBinding>();
      for (const [k, fv] of v.recordFields) {
        fields.set(k, this.varAsDirectBinding(fv));
      }
      return { localIndex: -1, kind: 'record', recordFields: fields };
    }
    return { localIndex: v.localIndex, kind: v.kind as PrimitiveKind };
  }

  private emitRecordEqual(a: ReactionValBinding, b: ReactionValBinding): void {
    if (a.kind === 'record' && a.recordFields !== undefined) {
      let count = 0;
      for (const [k, av] of a.recordFields) {
        this.emitRecordEqual(av, b.recordFields!.get(k)!);
        if (count > 0) this.code.u8(OP_I32_AND);
        count++;
      }
      if (count === 0) this.code.i32Const(1);
      return;
    }
    this.emitGetBinding(a);
    this.emitGetBinding(b);
    this.code.u8(isNumericKind(a.kind) ? OP_F64_EQ : OP_I32_EQ);
  }

  private emitIsolatedValueRegion(vr: ValueRegionIR): ReactionValBinding {
    const savedValues = this.valueLocals;
    const savedVars = this.vars;
    this.valueLocals = new Map();
    this.vars = new Map();
    try {
      const yId = this.emitValueRegion(vr);
      return this.valueLocals.get(yId)!;
    } finally {
      this.valueLocals = savedValues;
      this.vars = savedVars;
    }
  }

  emitCapture(index: number, vr: ValueRegionIR): void {
    this.captureBindings[index] = this.emitIsolatedValueRegion(vr);
  }

  private emitAsInt32(id: number): void {
    const entry = this.valueLocals.get(id)!;
    if (entry.constI32 !== undefined) {
      this.code.i32Const(entry.constI32);
      return;
    }
    if (entry.constF64 !== undefined) {
      this.code.i32Const(entry.constF64 | 0);
      return;
    }
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(entry.localIndex);
    if (entry.kind !== 'i32_s' && entry.kind !== 'i32_u') {
      this.code.u8(OP_CALL);
      this.code.u32(this.toInt32Fn);
    }
  }

  private isSignedI32Compat(entry: ReactionValBinding): boolean {
    return (
      entry.kind === 'i32_s' || (entry.constF64 !== undefined && isSignedI32Const(entry.constF64))
    );
  }

  private isUnsignedI32Compat(entry: ReactionValBinding): boolean {
    return (
      entry.kind === 'i32_u' || (entry.constF64 !== undefined && isUnsignedI32Const(entry.constF64))
    );
  }

  private emitStoreValue(id: number, kind: ReactionValKind): void {
    const localIndex = this.allocLocal(wasmTypeForReactionKind(kind));
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(localIndex);
    this.valueLocals.set(id, { localIndex, kind });
  }

  private emitValidateOffsetAndVal(
    offId: number,
    valId: number | undefined,
    memLen: number,
    size: number,
  ): { readonly lOff: number; readonly valReadyI32: boolean } {
    const lOff = this.allocLocal(VAL_I32);
    const offEntry = this.valueLocals.get(offId)!;
    const offIsI32 =
      offEntry.kind === 'i32_s' ||
      offEntry.kind === 'i32_u' ||
      (offEntry.constF64 !== undefined && isSignedI32Const(offEntry.constF64));

    if (offIsI32) {
      if (memLen < size) {
        this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
        this.code.i32Const(BRIDGE_ERR_RANGE_OOB);
        this.code.i32Store(0, 2);
        this.emitDefaultReturn();
      } else {
        this.emitAsInt32(offId);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(lOff);
        this.code.i32Const(memLen - size);
        this.code.u8(OP_I32_GT_U);
        this.pushControl('if');
        this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
        this.code.i32Const(BRIDGE_ERR_RANGE_OOB);
        this.code.i32Store(0, 2);
        this.emitDefaultReturn();
        this.popControl();
      }
    } else {
      this.emitGet(offId);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_F64_TRUNC);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_F64_EQ);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_F64_ABS);
      this.code.f64Const(SAFE_INT_LIMIT);
      this.code.u8(OP_F64_LE);
      this.code.u8(OP_I32_AND);
      this.code.u8(OP_I32_EQZ);
      this.pushControl('if');
      this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
      this.code.i32Const(BRIDGE_ERR_INVALID_INT);
      this.code.i32Store(0, 2);
      this.emitDefaultReturn();
      this.popControl();

      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.f64Const(0);
      this.code.u8(OP_F64_LT);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.f64Const(memLen - size);
      this.code.u8(OP_F64_GT);
      this.code.u8(OP_I32_OR);
      this.pushControl('if');
      this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
      this.code.i32Const(BRIDGE_ERR_RANGE_OOB);
      this.code.i32Store(0, 2);
      this.emitDefaultReturn();
      this.popControl();

      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_I32_TRUNC_F64_S);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(lOff);
    }

    let valReadyI32 = false;
    if (valId !== undefined) {
      const valEntry = this.valueLocals.get(valId)!;
      if (
        valEntry.kind === 'i32_s' ||
        valEntry.kind === 'i32_u' ||
        (valEntry.constF64 !== undefined && Number.isSafeInteger(valEntry.constF64))
      ) {
        this.emitAsInt32(valId);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lTmpI32B);
        valReadyI32 = true;
      } else {
        this.emitGet(valId);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_TRUNC);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_EQ);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_ABS);
        this.code.f64Const(SAFE_INT_LIMIT);
        this.code.u8(OP_F64_LE);
        this.code.u8(OP_I32_AND);
        this.code.u8(OP_I32_EQZ);
        this.pushControl('if');
        this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
        this.code.i32Const(BRIDGE_ERR_INVALID_INT);
        this.code.i32Store(0, 2);
        this.emitDefaultReturn();
        this.popControl();
      }
    }
    return { lOff, valReadyI32 };
  }

  emitRegion(region: RegionIR): void {
    if (this.bailoutRegions.has(region)) {
      this.code.i32Const(BRIDGE_HDR_BAILOUT);
      this.code.i32Const(1);
      this.code.i32Store(0, 2);
      this.emitDefaultReturn();
      return;
    }
    for (const op of region.operations) {
      this.emitOperation(op);
    }
  }

  private emitValueRegion(vr: ValueRegionIR): number {
    const ops = vr.body.operations;
    for (let i = 0; i < ops.length - 1; i++) {
      this.emitOperation(ops[i]!);
    }
    const tail = ops[ops.length - 1]!;
    if (tail.kind !== 'yield' && tail.kind !== 'returnValue') {
      throw new TypeError('Expected yield or returnValue');
    }
    return tail.value;
  }

  private tryPureYieldId(vr: ValueRegionIR): number | undefined {
    const ops = vr.body.operations;
    if (ops.length === 1 && ops[0]!.kind === 'yield') {
      const yId = ops[0]!.value;
      return this.valueLocals.has(yId) ? yId : undefined;
    }
    if (ops.length === 2 && ops[0]!.kind === 'constant' && ops[1]!.kind === 'yield') {
      const cOp = ops[0]!;
      if (ops[1]!.value !== cOp.result) return undefined;
      const c = cOp.constant;
      if (c.kind === 'number') {
        this.valueLocals.set(cOp.result, { localIndex: -1, kind: 'f64', constF64: c.value });
        return cOp.result;
      }
      if (c.kind === 'bool') {
        this.valueLocals.set(cOp.result, {
          localIndex: -1,
          kind: 'bool',
          constI32: c.value ? 1 : 0,
        });
        return cOp.result;
      }
      if (c.kind === 'enum') {
        this.valueLocals.set(cOp.result, {
          localIndex: -1,
          kind: 'enum',
          constI32: this.enumRegistry.codeFor(c.member),
        });
        return cOp.result;
      }
    }
    return undefined;
  }

  private emitOperation(op: OperationIR): void {
    switch (op.kind) {
      case 'constant': {
        this.valueLocals.set(op.result, this.makeConstBinding(op.constant));
        return;
      }
      case 'parameter': {
        const kind = classifyValueType(op.type) as PrimitiveKind;
        this.valueLocals.set(op.result, { localIndex: op.index, kind });
        return;
      }
      case 'reactionValue': {
        const localIndex = op.binding === 'previous' ? 0 : 1;
        this.valueLocals.set(op.result, { localIndex, kind: 'enum' });
        return;
      }
      case 'reactionCapture': {
        this.valueLocals.set(op.result, this.captureBindings[op.index]!);
        return;
      }
      case 'now': {
        this.valueLocals.set(op.result, { localIndex: this.timeParamLocal, kind: 'f64' });
        return;
      }
      case 'readSample': {
        const pinName = op.pin.kind === 'pin' ? op.pin.name : '';
        const src = this.pinSources.get(pinName)!;
        if (src.kind === 'const') {
          this.code.i32Const(src.levelCode);
        } else if (src.kind === 'mcuPin') {
          const offset =
            BRIDGE_PIN_TABLE_OFFSET +
            src.mcuPinIdx * BRIDGE_PIN_STRIDE +
            (src.side === 0 ? PIN_OFF_CUR_LEVEL0 : PIN_OFF_CUR_LEVEL1);
          this.code.i32Const(offset);
          this.code.i32Load(0, 2);
        } else {
          this.code.i32Const(this.extLevelsOffset + src.extIdx * 4);
          this.code.i32Load(0, 2);
        }
        this.emitStoreValue(op.result, 'enum');
        return;
      }
      case 'record': {
        const fields = new Map<string, ReactionValBinding>();
        for (const f of op.fields) {
          fields.set(f.name, this.valueLocals.get(f.value)!);
        }
        this.valueLocals.set(op.result, { localIndex: -1, kind: 'record', recordFields: fields });
        return;
      }
      case 'field': {
        const src = this.valueLocals.get(op.value)!;
        if (src.kind === 'record' && src.recordFields !== undefined) {
          this.valueLocals.set(op.result, src.recordFields.get(op.field)!);
        } else {
          this.valueLocals.set(op.result, src);
        }
        return;
      }
      case 'read': {
        if (op.resource === 'state') {
          const sIdx = this.stateMap.get(op.name)!;
          const kind = this.targetLayout.stateKinds[sIdx] === 'bool' ? 'bool' : 'f64';
          const addr = this.targetLayout.statesOffset + sIdx * 8;
          this.code.i32Const(addr);
          this.code.f64Load(0, 3);
          if (kind === 'bool') {
            this.code.f64Const(0);
            this.code.u8(OP_F64_NE);
          }
          this.emitStoreValue(op.result, kind);
        } else if (op.resource === 'derived') {
          const key = `\0derived:${op.name}`;
          const calleeIdx = this.calleeIndices.get(key);
          if (calleeIdx !== undefined) {
            const calleeInfo = this.calleeInfos.get(key)!;
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.timeParamLocal);
            this.code.u8(OP_CALL);
            this.code.u32(calleeIdx);
            this.emitStoreValue(op.result, calleeInfo.returnKind!);
            this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
            this.code.i32Load(0, 2);
            this.pushControl('if');
            this.emitDefaultReturn();
            this.popControl();
          } else {
            // Pure derived record/sample folded inline with isolated ResultId/LocalId scope
            const decl = this.targetSpec.derived!.get(op.name)!;
            this.valueLocals.set(op.result, this.emitIsolatedValueRegion(decl.value));
          }
        } else {
          const cv = this.targetSpec.constValues.get(op.name)!;
          if (typeof cv === 'boolean') {
            this.valueLocals.set(op.result, {
              localIndex: -1,
              kind: 'bool',
              constI32: cv ? 1 : 0,
            });
          } else {
            this.valueLocals.set(op.result, { localIndex: -1, kind: 'f64', constF64: cv });
          }
        }
        return;
      }
      case 'write': {
        const sIdx = this.stateMap.get(op.name)!;
        const kind = this.targetLayout.stateKinds[sIdx] === 'bool' ? 'bool' : 'f64';
        const addr = this.targetLayout.statesOffset + sIdx * 8;
        this.code.i32Const(addr);
        this.emitGet(op.value);
        if (kind === 'bool') {
          this.code.u8(OP_F64_CONVERT_I32_S);
        }
        this.code.f64Store(0, 3);

        const wordAddr = this.targetLayout.stateDirtyOffset + (sIdx >>> 5) * 4;
        const bitMask = 1 << (sIdx & 31);
        this.code.i32Const(wordAddr);
        this.code.i32Const(wordAddr);
        this.code.i32Load(0, 2);
        this.code.i32Const(bitMask);
        this.code.u8(OP_I32_OR);
        this.code.i32Store(0, 2);

        const verAddr = this.targetLayout.stateVerDeltaOffset + sIdx * 4;
        this.code.i32Const(verAddr);
        this.code.i32Const(verAddr);
        this.code.i32Load(0, 2);
        this.code.i32Const(1);
        this.code.u8(OP_I32_ADD);
        this.code.i32Store(0, 2);

        this.code.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
        this.code.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
        this.code.i32Load(0, 2);
        this.code.i32Const(1);
        this.code.u8(OP_I32_ADD);
        this.code.i32Store(0, 2);

        const blockedAddr = this.targetLayout.stateBlockedOffset + (sIdx >>> 5) * 4;
        this.code.i32Const(BRIDGE_HDR_NEED_PUBLISH);
        this.code.i32Const(BRIDGE_HDR_NEED_PUBLISH);
        this.code.i32Load(0, 2);
        this.code.i32Const(blockedAddr);
        this.code.i32Load(0, 2);
        this.code.i32Const(bitMask);
        this.code.u8(OP_I32_AND);
        this.code.u8(OP_I32_OR);
        this.code.i32Store(0, 2);

        this.code.i32Const(BRIDGE_HDR_ANY_DIRTY);
        this.code.i32Const(1);
        this.code.i32Store(0, 2);
        return;
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be': {
        const mIdx = this.memoryMap.get(op.memory.kind === 'memory' ? op.memory.name : '')!;
        const len = this.targetLayout.memoryLengths[mIdx]!;
        const dataOffset = this.targetLayout.memDataOffsets[mIdx]!;
        const size = op.kind === 'load8' ? 1 : op.kind.startsWith('load16') ? 2 : 4;
        const { lOff } = this.emitValidateOffsetAndVal(op.offset, undefined, len, size);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(lOff);
        this.code.i32Const(dataOffset);
        this.code.u8(OP_I32_ADD);
        if (op.kind === 'load8') {
          this.code.u8(OP_I32_LOAD8_U);
          this.code.memArg(0, 0);
        } else if (op.kind === 'load16le') {
          this.code.u8(OP_I32_LOAD16_U);
          this.code.memArg(0, 0);
        } else if (op.kind === 'load16be') {
          this.code.u8(OP_I32_LOAD16_U);
          this.code.memArg(0, 0);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHL);
          this.code.i32Const(0xff00);
          this.code.u8(OP_I32_AND);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHR_U);
          this.code.u8(OP_I32_OR);
        } else if (op.kind === 'load32le') {
          this.code.i32Load(0, 0);
        } else {
          this.code.i32Load(0, 0);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(24);
          this.code.u8(OP_I32_SHL);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(0xff00);
          this.code.u8(OP_I32_AND);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHL);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHR_U);
          this.code.i32Const(0xff00);
          this.code.u8(OP_I32_AND);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(24);
          this.code.u8(OP_I32_SHR_U);
          this.code.u8(OP_I32_OR);
        }
        this.emitStoreValue(op.result, 'i32_u');
        return;
      }
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be': {
        const mIdx = this.memoryMap.get(op.memory.kind === 'memory' ? op.memory.name : '')!;
        const len = this.targetLayout.memoryLengths[mIdx]!;
        const dataOffset = this.targetLayout.memDataOffsets[mIdx]!;
        const size = op.kind === 'store8' ? 1 : op.kind.startsWith('store16') ? 2 : 4;
        const { lOff, valReadyI32 } = this.emitValidateOffsetAndVal(op.offset, op.value, len, size);

        if (!valReadyI32) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpF64);
          this.code.u8(OP_CALL);
          this.code.u32(this.toInt32Fn);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lTmpI32B);
        }

        this.code.u8(OP_LOCAL_GET);
        this.code.u32(lOff);
        this.code.i32Const(dataOffset);
        this.code.u8(OP_I32_ADD);
        if (op.kind === 'store8') {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.u8(OP_I32_STORE8);
          this.code.memArg(0, 0);
        } else if (op.kind === 'store16le') {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.u8(OP_I32_STORE16);
          this.code.memArg(0, 0);
        } else if (op.kind === 'store16be') {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHL);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHR_U);
          this.code.i32Const(0xff);
          this.code.u8(OP_I32_AND);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_I32_STORE16);
          this.code.memArg(0, 0);
        } else if (op.kind === 'store32le') {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Store(0, 0);
        } else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(24);
          this.code.u8(OP_I32_SHL);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(0xff00);
          this.code.u8(OP_I32_AND);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHL);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(8);
          this.code.u8(OP_I32_SHR_U);
          this.code.i32Const(0xff00);
          this.code.u8(OP_I32_AND);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(24);
          this.code.u8(OP_I32_SHR_U);
          this.code.u8(OP_I32_OR);
          this.code.i32Store(0, 0);
        }

        const metaAddr = this.targetLayout.memMetaOffset + mIdx * BRIDGE_MEM_META_STRIDE;
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(lOff);
        this.code.i32Const(metaAddr);
        this.code.i32Load(0, 2);
        this.code.u8(OP_I32_LT_S);
        this.pushControl('if');
        this.code.i32Const(metaAddr);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(lOff);
        this.code.i32Store(0, 2);
        this.popControl();

        this.code.u8(OP_LOCAL_GET);
        this.code.u32(lOff);
        this.code.i32Const(size);
        this.code.u8(OP_I32_ADD);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpI32);
        this.code.i32Const(metaAddr + 4);
        this.code.i32Load(0, 2);
        this.code.u8(OP_I32_GT_S);
        this.pushControl('if');
        this.code.i32Const(metaAddr + 4);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.i32Store(0, 2);
        this.popControl();

        this.code.i32Const(metaAddr + 8);
        this.code.i32Const(metaAddr + 8);
        this.code.i32Load(0, 2);
        this.code.i32Const(1);
        this.code.u8(OP_I32_ADD);
        this.code.i32Store(0, 2);

        this.code.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
        this.code.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
        this.code.i32Load(0, 2);
        this.code.i32Const(1);
        this.code.u8(OP_I32_ADD);
        this.code.i32Store(0, 2);

        const memBlockedAddr = this.targetLayout.memBlockedOffset + (mIdx >>> 5) * 4;
        this.code.i32Const(BRIDGE_HDR_NEED_PUBLISH);
        this.code.i32Const(BRIDGE_HDR_NEED_PUBLISH);
        this.code.i32Load(0, 2);
        this.code.i32Const(memBlockedAddr);
        this.code.i32Load(0, 2);
        this.code.i32Const(1 << (mIdx & 31));
        this.code.u8(OP_I32_AND);
        this.code.u8(OP_I32_OR);
        this.code.i32Store(0, 2);

        this.code.i32Const(BRIDGE_HDR_ANY_DIRTY);
        this.code.i32Const(1);
        this.code.i32Store(0, 2);
        return;
      }
      case 'unary': {
        if (op.operator === 'not') {
          this.emitGet(op.value);
          this.code.u8(OP_I32_EQZ);
          this.emitStoreValue(op.result, 'bool');
        } else if (op.operator === 'positive') {
          this.emitGet(op.value);
          this.emitStoreValue(op.result, 'f64');
        } else if (op.operator === 'negate') {
          this.emitGet(op.value);
          this.code.u8(OP_F64_NEG);
          this.emitStoreValue(op.result, 'f64');
        } else {
          this.emitAsInt32(op.value);
          this.code.i32Const(-1);
          this.code.u8(OP_I32_XOR);
          this.emitStoreValue(op.result, 'i32_s');
        }
        return;
      }
      case 'binary': {
        const le = this.valueLocals.get(op.left)!;
        const re = this.valueLocals.get(op.right)!;
        const operator = op.operator;
        if (
          operator === 'add' ||
          operator === 'subtract' ||
          operator === 'multiply' ||
          operator === 'divide'
        ) {
          this.emitGet(op.left);
          this.emitGet(op.right);
          this.code.u8(
            operator === 'add'
              ? OP_F64_ADD
              : operator === 'subtract'
                ? OP_F64_SUB
                : operator === 'multiply'
                  ? OP_F64_MUL
                  : OP_F64_DIV,
          );
          this.emitStoreValue(op.result, 'f64');
        } else if (
          operator === 'bitAnd' ||
          operator === 'bitOr' ||
          operator === 'bitXor' ||
          operator === 'shiftLeft' ||
          operator === 'shiftRight' ||
          operator === 'shiftRightUnsigned'
        ) {
          this.emitAsInt32(op.left);
          this.emitAsInt32(op.right);
          if (operator === 'shiftRightUnsigned') {
            this.code.u8(OP_I32_SHR_U);
            this.emitStoreValue(op.result, 'i32_u');
          } else {
            this.code.u8(
              operator === 'bitAnd'
                ? OP_I32_AND
                : operator === 'bitOr'
                  ? OP_I32_OR
                  : operator === 'bitXor'
                    ? OP_I32_XOR
                    : operator === 'shiftLeft'
                      ? OP_I32_SHL
                      : OP_I32_SHR_S,
            );
            this.emitStoreValue(op.result, 'i32_s');
          }
        } else if (isNumericKind(le.kind) && isNumericKind(re.kind)) {
          if (this.isSignedI32Compat(le) && this.isSignedI32Compat(re)) {
            this.emitAsInt32(op.left);
            this.emitAsInt32(op.right);
            this.code.u8(
              operator === 'equal'
                ? OP_I32_EQ
                : operator === 'notEqual'
                  ? OP_I32_NE
                  : operator === 'lessThan'
                    ? OP_I32_LT_S
                    : operator === 'lessThanOrEqual'
                      ? OP_I32_LE_S
                      : operator === 'greaterThan'
                        ? OP_I32_GT_S
                        : OP_I32_GE_S,
            );
          } else if (this.isUnsignedI32Compat(le) && this.isUnsignedI32Compat(re)) {
            this.emitAsInt32(op.left);
            this.emitAsInt32(op.right);
            this.code.u8(
              operator === 'equal'
                ? OP_I32_EQ
                : operator === 'notEqual'
                  ? OP_I32_NE
                  : operator === 'lessThan'
                    ? OP_I32_LT_U
                    : operator === 'lessThanOrEqual'
                      ? OP_I32_LE_U
                      : operator === 'greaterThan'
                        ? OP_I32_GT_U
                        : OP_I32_GE_U,
            );
          } else {
            this.emitGet(op.left);
            this.emitGet(op.right);
            this.code.u8(
              operator === 'equal'
                ? OP_F64_EQ
                : operator === 'notEqual'
                  ? OP_F64_NE
                  : operator === 'lessThan'
                    ? OP_F64_LT
                    : operator === 'lessThanOrEqual'
                      ? OP_F64_LE
                      : operator === 'greaterThan'
                        ? OP_F64_GT
                        : OP_F64_GE,
            );
          }
          this.emitStoreValue(op.result, 'bool');
        } else if (le.kind === 'record' && re.kind === 'record') {
          this.emitRecordEqual(le, re);
          if (operator === 'notEqual') this.code.u8(OP_I32_EQZ);
          this.emitStoreValue(op.result, 'bool');
        } else {
          this.emitGet(op.left);
          this.emitGet(op.right);
          this.code.u8(operator === 'equal' ? OP_I32_EQ : OP_I32_NE);
          this.emitStoreValue(op.result, 'bool');
        }
        return;
      }
      case 'numeric': {
        if (op.builtin === 'min' || op.builtin === 'max') {
          this.emitGet(op.args[0]!);
          this.emitGet(op.args[1]!);
          this.code.u8(op.builtin === 'min' ? OP_F64_MIN : OP_F64_MAX);
        } else {
          this.emitGet(op.args[0]!);
          this.code.u8(
            op.builtin === 'abs'
              ? OP_F64_ABS
              : op.builtin === 'floor'
                ? OP_F64_FLOOR
                : op.builtin === 'ceil'
                  ? OP_F64_CEIL
                  : op.builtin === 'trunc'
                    ? OP_F64_TRUNC
                    : OP_F64_SQRT,
          );
        }
        this.emitStoreValue(op.result, 'f64');
        return;
      }
      case 'local': {
        const init = this.valueLocals.get(op.initial)!;
        const v = this.allocVarFromBinding(init);
        this.emitAssignBindingToVar(init, v);
        this.vars.set(op.local, v);
        return;
      }
      case 'localRead': {
        const info = this.vars.get(op.local)!;
        this.valueLocals.set(op.result, this.readVarAsBinding(info));
        return;
      }
      case 'localWrite': {
        const info = this.vars.get(op.local)!;
        this.emitAssignBindingToVar(this.valueLocals.get(op.value)!, info);
        return;
      }
      case 'if': {
        this.emitGet(op.condition);
        this.pushControl('if');
        this.emitRegion(op.yes);
        if (op.no !== undefined) {
          this.emitElse();
          this.emitRegion(op.no);
        }
        this.popControl();
        return;
      }
      case 'select': {
        if (op.type.kind === 'record') {
          this.emitGet(op.condition);
          this.pushControl('if');
          const yId = this.emitValueRegion(op.yes);
          const yBinding = this.valueLocals.get(yId)!;
          const dstVar = this.allocVarFromBinding(yBinding);
          this.emitAssignBindingToVar(yBinding, dstVar);
          this.emitElse();
          const nId = this.emitValueRegion(op.no);
          this.emitAssignBindingToVar(this.valueLocals.get(nId)!, dstVar);
          this.popControl();
          this.valueLocals.set(op.result, this.varAsDirectBinding(dstVar));
          return;
        }
        const outKind = classifyValueType(op.type) as PrimitiveKind;
        const pureY = this.tryPureYieldId(op.yes);
        const pureN = this.tryPureYieldId(op.no);
        if (pureY !== undefined && pureN !== undefined) {
          const ye = this.valueLocals.get(pureY)!;
          const ne = this.valueLocals.get(pureN)!;
          if (outKind === 'f64' && this.isSignedI32Compat(ye) && this.isSignedI32Compat(ne)) {
            this.emitAsInt32(pureY);
            this.emitAsInt32(pureN);
            this.emitGet(op.condition);
            this.code.u8(OP_SELECT);
            this.emitStoreValue(op.result, 'i32_s');
          } else if (
            outKind === 'f64' &&
            this.isUnsignedI32Compat(ye) &&
            this.isUnsignedI32Compat(ne)
          ) {
            this.emitAsInt32(pureY);
            this.emitAsInt32(pureN);
            this.emitGet(op.condition);
            this.code.u8(OP_SELECT);
            this.emitStoreValue(op.result, 'i32_u');
          } else {
            this.emitGet(pureY);
            this.emitGet(pureN);
            this.emitGet(op.condition);
            this.code.u8(OP_SELECT);
            this.emitStoreValue(op.result, outKind);
          }
          return;
        }
        const resLocal = this.allocLocal(wasmTypeForKind(outKind));
        this.emitGet(op.condition);
        this.pushControl('if');
        const yId = this.emitValueRegion(op.yes);
        this.emitGet(yId);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(resLocal);
        this.emitElse();
        const nId = this.emitValueRegion(op.no);
        this.emitGet(nId);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(resLocal);
        this.popControl();
        this.valueLocals.set(op.result, { localIndex: resLocal, kind: outKind });
        return;
      }
      case 'and':
      case 'or': {
        const resLocal = this.allocLocal(VAL_I32);
        this.emitGet(op.left);
        this.pushControl('if');
        if (op.kind === 'and') {
          const rId = this.emitValueRegion(op.right);
          this.emitGet(rId);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(resLocal);
          this.emitElse();
          this.code.i32Const(0);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(resLocal);
        } else {
          this.code.i32Const(1);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(resLocal);
          this.emitElse();
          const rId = this.emitValueRegion(op.right);
          this.emitGet(rId);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(resLocal);
        }
        this.popControl();
        this.valueLocals.set(op.result, { localIndex: resLocal, kind: 'bool' });
        return;
      }
      case 'match': {
        let depth = 0;
        for (const arm of op.arms) {
          this.emitGet(op.value);
          const pat = arm.pattern as Extract<MatchPatternIR, { kind: 'number' | 'bool' | 'enum' }>;
          if (pat.kind === 'number') {
            this.code.f64Const(pat.value);
            this.code.u8(OP_F64_EQ);
          } else if (pat.kind === 'bool') {
            this.code.i32Const(pat.value ? 1 : 0);
            this.code.u8(OP_I32_EQ);
          } else {
            this.code.i32Const(this.enumRegistry.codeFor(pat.member));
            this.code.u8(OP_I32_EQ);
          }
          this.pushControl('if');
          depth++;
          this.emitRegion(arm.body);
          this.emitElse();
        }
        if (op.otherwise !== undefined) {
          this.emitRegion(op.otherwise);
        }
        while (depth-- > 0) this.popControl();
        return;
      }
      case 'while': {
        this.pushControl('block');
        this.pushControl('loop');
        const condId = this.emitValueRegion(op.test);
        this.emitGet(condId);
        this.code.u8(OP_I32_EQZ);
        this.code.u8(OP_BR_IF);
        this.code.u32(1);
        this.emitRegion(op.body);
        this.code.u8(OP_BR);
        this.code.u32(0);
        this.popControl();
        this.popControl();
        return;
      }
      case 'loop': {
        this.pushControl('block');
        this.pushControl('loop');
        this.emitRegion(op.body);
        this.code.u8(OP_BR);
        this.code.u32(0);
        this.popControl();
        this.popControl();
        return;
      }
      case 'break':
      case 'continue': {
        for (let i = this.controlStack.length - 1; i >= 0; i--) {
          if (this.controlStack[i] === 'loop') {
            const targetIdx = op.kind === 'continue' ? i : i - 1;
            this.code.u8(OP_BR);
            this.code.u32(this.controlStack.length - 1 - targetIdx);
            return;
          }
        }
        throw new TypeError(`${op.kind} outside loop`);
      }
      case 'call':
      case 'callValue': {
        const calleeIdx = this.calleeIndices.get(op.name)!;
        const calleeInfo = this.calleeInfos.get(op.name)!;
        for (const arg of op.args) {
          if (arg.kind !== 'value') throw new TypeError('Invalid call arg');
          this.emitGet(arg.value);
        }
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.timeParamLocal);
        this.code.u8(OP_CALL);
        this.code.u32(calleeIdx);
        if (op.kind === 'callValue') {
          this.emitStoreValue(op.result, calleeInfo.returnKind!);
        }
        this.code.i32Const(BRIDGE_HDR_ERROR_CODE);
        this.code.i32Load(0, 2);
        this.pushControl('if');
        this.emitDefaultReturn();
        this.popControl();
        return;
      }
      case 'return': {
        this.emitDefaultReturn();
        return;
      }
      case 'returnValue': {
        this.emitGet(op.value);
        this.code.u8(OP_RETURN);
        return;
      }
      case 'yield':
        return;
      default:
        throw new TypeError(`Unsupported Wasm reaction op: ${op.kind}`);
    }
  }
}

function emitReactionOrHelper(
  builder: WasmModuleBuilder,
  info: ResolvedBodyInfo,
  isRoot: boolean,
  targetSpec: WasmBridgeTargetSpec,
  targetLayout: CompiledWasmBridgeTargetLayout,
  pinSources: ReadonlyMap<string, WasmBridgePinSource>,
  extLevelsOffset: number,
  enumRegistry: EnumRegistry,
  calleeIndices: ReadonlyMap<string, number>,
  calleeInfos: ReadonlyMap<string, ResolvedBodyInfo>,
  toInt32Fn: number,
  bailoutRegions: ReadonlySet<RegionIR>,
  captures?: readonly ValueRegionIR[],
): number {
  const params: ValType[] = isRoot
    ? [VAL_I32, VAL_I32, VAL_F64]
    : [...info.paramKinds.map(wasmTypeForKind), VAL_F64];
  const results: ValType[] =
    !isRoot && info.returnKind !== undefined ? [wasmTypeForKind(info.returnKind)] : [];
  const timeParamLocal = isRoot ? 2 : info.paramKinds.length;
  const emitter = new ReactionWasmEmitter(
    isRoot ? undefined : info.returnKind,
    params.length,
    timeParamLocal,
    targetSpec,
    targetLayout,
    pinSources,
    extLevelsOffset,
    enumRegistry,
    calleeIndices,
    calleeInfos,
    toInt32Fn,
    bailoutRegions,
  );
  if (isRoot && captures !== undefined) {
    for (let c = 0; c < captures.length; c++) {
      emitter.emitCapture(c, captures[c]!);
    }
  }
  emitter.emitRegion(info.region);
  if (results.length > 0) {
    if (results[0] === VAL_F64) emitter.code.f64Const(0);
    else emitter.code.i32Const(0);
  }
  return builder.addFunction(params, results, emitter.localTypes, emitter.code);
}

function emitWritePinWasm(builder: WasmModuleBuilder): number {
  // params: 0=pinIdx (i32), 1=handle (i32), 2=singleWrite (i32) -> i32 (0=settled, 1=staged, 2=fallback)
  const w = new ByteWriter(512);
  const lBase = 3;
  const lNewSlot = 4;
  const lOldSlot = 5;
  const lMeta = 6;
  const lNextL0 = 7;
  const lNextL1 = 8;
  const lSlotChanged = 9;
  const lB0 = 10;
  const lB1 = 11;
  const lReactPrev = 12;
  const lNextLevel = 13;
  const lChanged = 14;
  const lMatched = 15;
  const lGuardAddr = 16;
  const lGuardUnblock = 17;

  // if (pinIdx >=u mcuPinCount || handle < 0) return 2;
  w.u8(OP_LOCAL_GET);
  w.u32(0);
  w.i32Const(BRIDGE_HDR_MCU_PIN_COUNT);
  w.i32Load(0, 2);
  w.u8(OP_I32_GE_U);
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // lBase = 64 + (pinIdx << 6)
  w.u8(OP_LOCAL_GET);
  w.u32(0);
  w.i32Const(6);
  w.u8(OP_I32_SHL);
  w.i32Const(BRIDGE_PIN_TABLE_OFFSET);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(lBase);

  // if (i32.load(lBase + PIN_OFF_ENABLED) === 0) return 2;
  w.i32Load(PIN_OFF_ENABLED, 2);
  w.u8(OP_I32_EQZ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // if (i32.load(lBase + PIN_OFF_CUR_HANDLE) === handle) return 0;
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_CUR_HANDLE, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(0);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Resolve handle -> slot (0 or 1, else 2)
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_HANDLE0, 2);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(0);
  w.u8(OP_LOCAL_SET);
  w.u32(lNewSlot);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_HANDLE1, 2);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(1);
  w.u8(OP_LOCAL_SET);
  w.u32(lNewSlot);
  w.u8(OP_ELSE);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);
  w.u8(OP_END);

  // oldSlot = curSlot; if (oldSlot < 0) return 2;
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_CUR_SLOT, 2);
  w.u8(OP_LOCAL_TEE);
  w.u32(lOldSlot);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // meta = i32.load(lBase + PIN_OFF_META)
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_META, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lMeta);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.u8(OP_I32_EQZ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // slot 0: bits 0..1 and 2..3
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL0);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(2);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL1);
  w.u8(OP_ELSE);
  // slot 1: bits 4..5 and 6..7
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(4);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL0);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(6);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL1);
  w.u8(OP_END);

  // slotChanged = oldSlot !== newSlot
  w.u8(OP_LOCAL_GET);
  w.u32(lOldSlot);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.u8(OP_I32_NE);
  w.u8(OP_LOCAL_TEE);
  w.u32(lSlotChanged);
  // b0 = slotChanged & ((meta >>> 8) & 1)
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(8);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lB0);
  // b1 = slotChanged & ((meta >>> 9) & 1)
  w.u8(OP_LOCAL_GET);
  w.u32(lSlotChanged);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(9);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lB1);

  // if (isFused === 0)
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_IS_FUSED, 2);
  w.u8(OP_I32_EQZ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_GUARD_ADDR, 2);
  w.u8(OP_LOCAL_TEE);
  w.u32(lGuardAddr);
  w.i32Const(0);
  w.u8(OP_I32_GT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_GUARD_UNBLOCK, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lGuardUnblock);
  w.u8(OP_LOCAL_GET);
  w.u32(lGuardAddr);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lGuardUnblock);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);
  w.u8(OP_LOCAL_GET);
  w.u32(lGuardUnblock);
  w.i32Const(4);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_I32_EQ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);
  w.u8(OP_END);
  emitCommitSwitchedInWrite(
    w,
    lBase,
    1,
    lNewSlot,
    lNextL0,
    lNextL1,
    lB0,
    lB1,
    PIN_DIRTY_INTENT_BIT | PIN_DIRTY_SAMPLE_BIT,
  );
  w.i32Const(0);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Fused net: require singleWrite !== 0, no staged net, known reactPrev
  w.u8(OP_LOCAL_GET);
  w.u32(2);
  w.u8(OP_I32_EQZ);
  w.i32Const(BRIDGE_HDR_STAGED_PIN_IDX);
  w.i32Load(0, 2);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_I32_OR);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_REACT_PREV, 2);
  w.u8(OP_LOCAL_TEE);
  w.u32(lReactPrev);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // nextLevel = (meta & REACT_PIN_IN_NET) === 0 ? lNextL0 : lNextL1
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(PIN_META_REACT_PIN_IN_NET_BIT);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL0);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextLevel);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL1);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextLevel);
  w.u8(OP_END);

  // lChanged = (lReactPrev !== lNextLevel)
  w.u8(OP_LOCAL_GET);
  w.u32(lReactPrev);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.u8(OP_I32_NE);
  w.u8(OP_LOCAL_TEE);
  w.u32(lChanged);

  // Evaluate edgeGuard match in lMatched
  // (!hasReqPrev || reactPrev === reqPrev)
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(PIN_META_HAS_REQ_PREV_BIT);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_LOCAL_GET);
  w.u32(lReactPrev);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(13);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);
  w.u8(OP_I32_OR);
  w.u8(OP_I32_AND);

  // (!hasReqCurr || nextLevel === reqCurr)
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(PIN_META_HAS_REQ_CURR_BIT);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(16);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);
  w.u8(OP_I32_OR);
  w.u8(OP_I32_AND);

  // (!hasForbidCurr || nextLevel !== forbidCurr)
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(PIN_META_HAS_FORBID_CURR_BIT);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(19);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_NE);
  w.u8(OP_I32_OR);
  w.u8(OP_I32_AND);

  w.u8(OP_LOCAL_TEE);
  w.u32(lMatched);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // Check reactEnabled && reactFnIdx >= 0
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(PIN_META_REACT_ENABLED_BIT);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQZ);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_REACT_FN_IDX, 2);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_I32_OR);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Stage fused net without resolving samples yet (pin intent is immediately updated).
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.i32Store(PIN_OFF_CUR_HANDLE, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_DIRTY, 2);
  w.i32Const(PIN_DIRTY_INTENT_BIT);
  w.u8(OP_I32_OR);
  w.i32Store(PIN_OFF_DIRTY, 2);

  w.i32Const(BRIDGE_HDR_ANY_DIRTY);
  w.i32Const(1);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_PIN_IDX);
  w.u8(OP_LOCAL_GET);
  w.u32(0);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_HANDLE);
  w.u8(OP_LOCAL_GET);
  w.u32(1);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_SLOT);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_NEXT_LEVEL);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_OLD_PREV);
  w.u8(OP_LOCAL_GET);
  w.u32(lReactPrev);
  w.i32Store(0, 2);

  w.i32Const(1);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Else (edge skip / unchanged)
  emitCommitSwitchedInWrite(
    w,
    lBase,
    1,
    lNewSlot,
    lNextL0,
    lNextL1,
    lB0,
    lB1,
    PIN_DIRTY_INTENT_BIT | PIN_DIRTY_SAMPLE_BIT,
  );
  w.u8(OP_LOCAL_GET);
  w.u32(lChanged);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.i32Store(PIN_OFF_REACT_PREV, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_DIRTY, 2);
  w.i32Const(PIN_DIRTY_REACT_PREV_BIT);
  w.u8(OP_I32_OR);
  w.i32Store(PIN_OFF_DIRTY, 2);

  w.i32Const(BRIDGE_HDR_FUSED_DISPATCHES_DELTA);
  w.i32Const(BRIDGE_HDR_FUSED_DISPATCHES_DELTA);
  w.i32Load(0, 2);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_FUSED_SKIPS_DELTA);
  w.i32Const(BRIDGE_HDR_FUSED_SKIPS_DELTA);
  w.i32Load(0, 2);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);
  w.u8(OP_END);

  w.i32Const(0);
  w.u8(OP_RETURN);

  return builder.addFunction(
    [VAL_I32, VAL_I32, VAL_I32],
    [VAL_I32],
    Array.from({ length: 15 }, () => VAL_I32),
    w,
  );
}

function emitCommitSwitchedInWrite(
  w: ByteWriter,
  lBase: number,
  lHandle: number,
  lNewSlot: number,
  lNextL0: number,
  lNextL1: number,
  lB0: number,
  lB1: number,
  dirtyBits: number,
): void {
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lHandle);
  w.i32Store(PIN_OFF_CUR_HANDLE, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.i32Store(PIN_OFF_CUR_SLOT, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL0);
  w.i32Store(PIN_OFF_CUR_LEVEL0, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL1);
  w.i32Store(PIN_OFF_CUR_LEVEL1, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_DIRTY, 2);
  w.i32Const(dirtyBits);
  w.u8(OP_I32_OR);
  w.i32Store(PIN_OFF_DIRTY, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_VER_DELTA0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB0);
  w.u8(OP_I32_ADD);
  w.i32Store(PIN_OFF_VER_DELTA0, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_VER_DELTA1, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB1);
  w.u8(OP_I32_ADD);
  w.i32Store(PIN_OFF_VER_DELTA1, 2);

  w.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
  w.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB0);
  w.u8(OP_LOCAL_GET);
  w.u32(lB1);
  w.u8(OP_I32_OR);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_SWITCHED_SOLVES_DELTA);
  w.i32Const(BRIDGE_HDR_SWITCHED_SOLVES_DELTA);
  w.i32Load(0, 2);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_ANY_DIRTY);
  w.i32Const(1);
  w.i32Store(0, 2);
}

function emitSettleFusedWasm(
  builder: WasmModuleBuilder,
  compiledReactFnIds: readonly number[],
): number {
  // param 0 = time (f64) -> i32 (0=ok, 1=fallback, -1=error)
  const w = new ByteWriter(512);
  const lPinIdx = 1;
  const lNewSlot = 2;
  const lNextLevel = 3;
  const lOldPrev = 4;
  const lBase = 5;
  const lOldSlot = 6;
  const lMeta = 7;
  const lNextL0 = 8;
  const lNextL1 = 9;
  const lSlotChanged = 10;
  const lB0 = 11;
  const lB1 = 12;
  const lFnIdx = 13;
  const lOldL0 = 14;
  const lOldL1 = 15;

  // pinIdx = stagedPinIdx; if (pinIdx < 0) return 1;
  w.i32Const(BRIDGE_HDR_STAGED_PIN_IDX);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_TEE);
  w.u32(lPinIdx);
  w.i32Const(0);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(1);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Clear error code, needPublish & bailout flags; staged remains intact until reaction commits
  w.i32Const(BRIDGE_HDR_ERROR_CODE);
  w.i32Const(0);
  w.i32Store(0, 2);
  w.i32Const(BRIDGE_HDR_NEED_PUBLISH);
  w.i32Const(0);
  w.i32Store(0, 2);
  w.i32Const(BRIDGE_HDR_BAILOUT);
  w.i32Const(0);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_STAGED_SLOT);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lNewSlot);

  w.i32Const(BRIDGE_HDR_STAGED_NEXT_LEVEL);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextLevel);

  w.i32Const(BRIDGE_HDR_STAGED_OLD_PREV);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lOldPrev);

  w.u8(OP_LOCAL_GET);
  w.u32(lPinIdx);
  w.i32Const(6);
  w.u8(OP_I32_SHL);
  w.i32Const(BRIDGE_PIN_TABLE_OFFSET);
  w.u8(OP_I32_ADD);
  w.u8(OP_LOCAL_TEE);
  w.u32(lBase);

  w.i32Load(PIN_OFF_CUR_SLOT, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lOldSlot);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_META, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lMeta);

  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.u8(OP_I32_EQZ);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL0);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(2);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL1);
  w.u8(OP_ELSE);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(4);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL0);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(6);
  w.u8(OP_I32_SHR_U);
  w.i32Const(3);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lNextL1);
  w.u8(OP_END);

  w.u8(OP_LOCAL_GET);
  w.u32(lOldSlot);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.u8(OP_I32_NE);
  w.u8(OP_LOCAL_TEE);
  w.u32(lSlotChanged);

  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(8);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lB0);

  w.u8(OP_LOCAL_GET);
  w.u32(lSlotChanged);
  w.u8(OP_LOCAL_GET);
  w.u32(lMeta);
  w.i32Const(9);
  w.u8(OP_I32_SHR_U);
  w.u8(OP_I32_AND);
  w.u8(OP_LOCAL_SET);
  w.u32(lB1);

  // Save current levels and temporarily expose next levels while running reaction
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_CUR_LEVEL0, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lOldL0);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_CUR_LEVEL1, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lOldL1);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL0);
  w.i32Store(PIN_OFF_CUR_LEVEL0, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextL1);
  w.i32Store(PIN_OFF_CUR_LEVEL1, 2);

  // Dispatch to compiled reaction
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_REACT_FN_IDX, 2);
  w.u8(OP_LOCAL_SET);
  w.u32(lFnIdx);

  if (compiledReactFnIds.length > 0) {
    let depth = 0;
    for (let i = 0; i < compiledReactFnIds.length; i++) {
      w.u8(OP_LOCAL_GET);
      w.u32(lFnIdx);
      w.i32Const(i);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      depth++;
      w.u8(OP_LOCAL_GET);
      w.u32(lOldPrev);
      w.u8(OP_LOCAL_GET);
      w.u32(lNextLevel);
      w.u8(OP_LOCAL_GET);
      w.u32(0);
      w.u8(OP_CALL);
      w.u32(compiledReactFnIds[i]!);
      w.u8(OP_ELSE);
    }
    while (depth-- > 0) w.u8(OP_END);
  }

  // If reaction bailed out cleanly, restore old levels and preserve staged pin for JS fallback
  w.i32Const(BRIDGE_HDR_BAILOUT);
  w.i32Load(0, 2);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(BRIDGE_HDR_BAILOUT);
  w.i32Const(0);
  w.i32Store(0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lOldL0);
  w.i32Store(PIN_OFF_CUR_LEVEL0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lOldL1);
  w.i32Store(PIN_OFF_CUR_LEVEL1, 2);
  w.i32Const(1);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  // Commit staged settle: clear staged pin, commit slot, reactPrev, dirty & counters
  w.i32Const(BRIDGE_HDR_STAGED_PIN_IDX);
  w.i32Const(-1);
  w.i32Store(0, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNewSlot);
  w.i32Store(PIN_OFF_CUR_SLOT, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lNextLevel);
  w.i32Store(PIN_OFF_REACT_PREV, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_DIRTY, 2);
  w.i32Const(PIN_DIRTY_INTENT_BIT | PIN_DIRTY_SAMPLE_BIT | PIN_DIRTY_REACT_PREV_BIT);
  w.u8(OP_I32_OR);
  w.i32Store(PIN_OFF_DIRTY, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_VER_DELTA0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB0);
  w.u8(OP_I32_ADD);
  w.i32Store(PIN_OFF_VER_DELTA0, 2);

  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.u8(OP_LOCAL_GET);
  w.u32(lBase);
  w.i32Load(PIN_OFF_VER_DELTA1, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB1);
  w.u8(OP_I32_ADD);
  w.i32Store(PIN_OFF_VER_DELTA1, 2);

  w.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
  w.i32Const(BRIDGE_HDR_VERSION_EPOCH_DELTA);
  w.i32Load(0, 2);
  w.u8(OP_LOCAL_GET);
  w.u32(lB0);
  w.u8(OP_LOCAL_GET);
  w.u32(lB1);
  w.u8(OP_I32_OR);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_SWITCHED_SOLVES_DELTA);
  w.i32Const(BRIDGE_HDR_SWITCHED_SOLVES_DELTA);
  w.i32Load(0, 2);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_FUSED_DISPATCHES_DELTA);
  w.i32Const(BRIDGE_HDR_FUSED_DISPATCHES_DELTA);
  w.i32Load(0, 2);
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_ANY_DIRTY);
  w.i32Const(1);
  w.i32Store(0, 2);

  w.i32Const(BRIDGE_HDR_ERROR_CODE);
  w.i32Load(0, 2);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(-1);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  w.i32Const(BRIDGE_HDR_NEED_PUBLISH);
  w.i32Load(0, 2);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(2);
  w.u8(OP_RETURN);
  w.u8(OP_END);

  w.i32Const(0);
  return builder.addFunction(
    [VAL_F64],
    [VAL_I32],
    Array.from({ length: 15 }, () => VAL_I32),
    w,
  );
}

/**
 * Compile board-level switched-net handling and pure-numeric fused synchronous reactions
 * into one self-contained Wasm module and shared linear-memory layout.
 */
export function compileWasmBoardBridge(
  spec: WasmBoardBridgeSpec,
): CompiledWasmBoardBridge | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined || spec.mcuPinCount < 0 || spec.extPinCount < 0) return undefined;

  const enumRegistry = new EnumRegistry();
  const analyzed: (AnalyzedReaction | undefined)[] = spec.reactions.map(() => undefined);
  const usedMemoriesByTarget = spec.targets.map(() => new Set<number>());
  const targetAdmitted = new Array<boolean>(spec.targets.length).fill(false);

  for (let i = 0; i < spec.reactions.length; i++) {
    const r = spec.reactions[i]!;
    if (r.targetIdx < 0 || r.targetIdx >= spec.targets.length) continue;
    const res = analyzeReaction(i, r, spec.targets[r.targetIdx]!, enumRegistry);
    if (res !== undefined) {
      analyzed[i] = res;
    }
  }

  // Allocate header + pin table + extPinLevels
  let cursor = BRIDGE_PIN_TABLE_OFFSET + spec.mcuPinCount * BRIDGE_PIN_STRIDE;
  const extLevelsOffset = cursor;
  cursor = align8(cursor + spec.extPinCount * 4);

  // Determine per-target layout within memory budget
  const targetUsedMems = spec.targets.map(() => new Set<number>());
  for (let i = 0; i < analyzed.length; i++) {
    const a = analyzed[i];
    if (a === undefined) continue;
    targetUsedMems[a.spec.targetIdx]!.add(-1); // mark target active
    for (const mIdx of a.usedMemories) {
      targetUsedMems[a.spec.targetIdx]!.add(mIdx);
    }
  }

  // Tentatively allocate active targets; if total exceeds budget, decline reactions for tail targets
  const targetLayouts: CompiledWasmBridgeTargetLayout[] = [];
  for (let t = 0; t < spec.targets.length; t++) {
    const ts = spec.targets[t]!;
    const active = targetUsedMems[t]!.size > 0;
    if (!active) {
      targetLayouts.push({
        admitted: false,
        statesOffset: 0,
        stateCount: ts.stateNames.length,
        stateKinds: ts.stateKinds,
        stateDirtyOffset: 0,
        stateDirtyWords: 0,
        stateBlockedOffset: 0,
        stateVerDeltaOffset: 0,
        memMetaOffset: 0,
        memBlockedOffset: 0,
        memoryCount: ts.memoryNames.length,
        memDataOffsets: ts.memoryLengths.map(() => -1),
        memoryLengths: ts.memoryLengths,
      });
      continue;
    }

    const startCursor = cursor;
    const stateCount = ts.stateNames.length;
    const statesOffset = align8(cursor);
    cursor = statesOffset + stateCount * 8;
    const stateDirtyWords = Math.max(1, Math.ceil(stateCount / 32));
    const stateDirtyOffset = cursor;
    cursor += stateDirtyWords * 4;
    const stateBlockedOffset = cursor;
    cursor += stateDirtyWords * 4;
    const stateVerDeltaOffset = cursor;
    cursor += stateCount * 4;
    const memMetaOffset = align8(cursor);
    const memoryCount = ts.memoryNames.length;
    cursor = memMetaOffset + memoryCount * BRIDGE_MEM_META_STRIDE;
    const memBlockedWords = Math.max(1, Math.ceil(memoryCount / 32));
    const memBlockedOffset = cursor;
    cursor = align8(cursor + memBlockedWords * 4);

    const memDataOffsets = new Array<number>(memoryCount).fill(-1);
    for (let m = 0; m < memoryCount; m++) {
      if (!targetUsedMems[t]!.has(m)) continue;
      memDataOffsets[m] = align8(cursor);
      cursor = align8(memDataOffsets[m]! + ts.memoryLengths[m]!);
    }

    if (cursor > BRIDGE_MAX_TOTAL_MEMORY_BYTES) {
      cursor = startCursor;
      targetLayouts.push({
        admitted: false,
        statesOffset: 0,
        stateCount,
        stateKinds: ts.stateKinds,
        stateDirtyOffset: 0,
        stateDirtyWords: 0,
        stateBlockedOffset: 0,
        stateVerDeltaOffset: 0,
        memMetaOffset: 0,
        memBlockedOffset: 0,
        memoryCount,
        memDataOffsets: ts.memoryLengths.map(() => -1),
        memoryLengths: ts.memoryLengths,
      });
      for (let i = 0; i < analyzed.length; i++) {
        if (analyzed[i]?.spec.targetIdx === t) analyzed[i] = undefined;
      }
      continue;
    }

    targetAdmitted[t] = true;
    usedMemoriesByTarget[t] = targetUsedMems[t]!;
    targetLayouts.push({
      admitted: true,
      statesOffset,
      stateCount,
      stateKinds: ts.stateKinds,
      stateDirtyOffset,
      stateDirtyWords,
      stateBlockedOffset,
      stateVerDeltaOffset,
      memMetaOffset,
      memBlockedOffset,
      memoryCount,
      memDataOffsets,
      memoryLengths: ts.memoryLengths,
    });
  }

  const totalBytes = align8(cursor);
  const minPages = Math.max(1, Math.ceil(totalBytes / 65536));

  const builder = new WasmModuleBuilder();
  builder.setMemoryPages(minPages);
  builder.exportMemory('memory');

  const toInt32Slow = emitToInt32SlowHelper(builder);
  const toInt32 = emitToInt32Helper(builder, toInt32Slow);

  const compiledReactionIndices = new Array<number>(spec.reactions.length).fill(-1);
  const compiledReactFnIds: number[] = [];

  const emptyBailouts = new Set<RegionIR>();
  for (let i = 0; i < analyzed.length; i++) {
    const a = analyzed[i];
    if (a === undefined) continue;
    const tIdx = a.spec.targetIdx;
    if (!targetAdmitted[tIdx]) continue;
    const targetSpec = spec.targets[tIdx]!;
    const targetLayout = targetLayouts[tIdx]!;

    const calleeIndices = new Map<string, number>();
    for (const cName of a.calleeOrder) {
      const cInfo = a.callees.get(cName)!;
      const fnIdx = emitReactionOrHelper(
        builder,
        cInfo,
        false,
        targetSpec,
        targetLayout,
        a.spec.pinSources,
        extLevelsOffset,
        enumRegistry,
        calleeIndices,
        a.callees,
        toInt32,
        emptyBailouts,
      );
      calleeIndices.set(cName, fnIdx);
    }

    const rootFnIdx = emitReactionOrHelper(
      builder,
      a.root,
      true,
      targetSpec,
      targetLayout,
      a.spec.pinSources,
      extLevelsOffset,
      enumRegistry,
      calleeIndices,
      a.callees,
      toInt32,
      a.bailoutRegions,
      a.spec.captures,
    );
    compiledReactionIndices[i] = compiledReactFnIds.length;
    compiledReactFnIds.push(rootFnIdx);
  }

  const writePinFn = emitWritePinWasm(builder);
  const settleFusedFn = emitSettleFusedWasm(builder, compiledReactFnIds);
  builder.exportFunction('writePinWasm', writePinFn);
  builder.exportFunction('settleFusedWasm', settleFusedFn);

  const binary = builder.finish();
  let module: ReturnType<WasmModuleBuilder['finish']> extends never
    ? never
    : CompiledWasmBoardBridge['module'];
  try {
    module = new wasmApi.Module(binary);
  } catch {
    return undefined;
  }

  return {
    module,
    extLevelsOffset,
    targets: targetLayouts,
    compiledReactionIndices,
    totalBytes,
    minPages,
    wasmBytes: binary.byteLength,
  };
}
