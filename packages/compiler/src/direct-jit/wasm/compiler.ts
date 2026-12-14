import type { MatchPatternIR, OperationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import { type Primitive, fold } from '../../analysis.js';
import type { DirectJitBinding, DirectJitDelay, DirectJitPinSample } from '../../types.js';
import { isPureEliminableOp, isValueUsed } from '../analysis.js';
import { type DirectFunctionIR, MAX_TIME, validIndex } from '../helpers.js';
import type { Instruction, ResolveFunction, WasmEntrySource } from '../instruction.js';
import { PIN_LEVEL_HIGH, PIN_LEVEL_LOW, PIN_LEVEL_UNKNOWN } from './bridge-layout.js';
import {
  BLOCK_VOID,
  ByteWriter,
  OP_BLOCK,
  OP_BR,
  OP_BR_IF,
  OP_BR_TABLE,
  OP_CALL,
  OP_DROP,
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
  OP_I32_LT_S,
  OP_I32_LT_U,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_SHL,
  OP_I32_SHR_S,
  OP_I32_SHR_U,
  OP_I32_SUB,
  OP_I32_TRUNC_SAT_F64_S,
  OP_I32_TRUNC_SAT_F64_U,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_NE,
  OP_I64_REINTERPRET_F64,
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
import {
  FLAG_CUSTOM_WRITE_INTENT,
  FLAG_FUSED_PENDING,
  FLAG_HAS_WASM_BRIDGE,
  FLAG_MIRRORS_VALID,
  FLAG_PUBLISH_PENDING,
  FLAG_STOP_AFTER,
  HEADER_DUE_OFFSET,
  HEADER_FLAGS_OFFSET,
  HEADER_LAST_SHARD_OFFSET,
  HEADER_MEM_ANY_DIRTY_OFFSET,
  HEADER_RET_PC_OFFSET,
  HEADER_STATUS_OFFSET,
  HEADER_TIME_OFFSET,
  SHARD_FLAG_HAS_TRACE,
  STATE_BASE_OFFSET,
  STATE_KIND_BITS32,
  STATE_KIND_BOOL,
  STATE_KIND_I32,
  STATE_KIND_NUMBER,
  STATE_KIND_U32,
  STATE_TAG_BOOL,
  STATE_TAG_NUMBER,
  STATUS_DEADLINE,
  STATUS_ERROR,
  STATUS_FALLBACK,
  STATUS_INVALIDATED,
  STATUS_PC,
  STATUS_RELOAD_FALLBACK,
  STATUS_STOPPED,
  WASM_TRACE_MASK_WORDS,
  type StateValueKind,
  type WasmHelperMeta,
  type WasmModuleHandle,
  type WasmResistorEntry,
  type WasmSessionMemoryLayout,
  type WasmShardPlan,
  computeWasmSessionLayout,
  getWasmHostApi,
} from './layout.js';

export interface CompiledWasmShardArtifact {
  readonly module: WasmModuleHandle;
  readonly plan: WasmShardPlan;
}

export interface CompiledNativeWasmHelper {
  readonly name: string;
  readonly module: WasmModuleHandle;
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
  readonly directCallees: readonly string[];
  readonly usesTime: boolean;
  readonly wasmBytes: number;
}

const nativeHelperEligibilityCache = new WeakMap<DirectJitBinding, Map<string, boolean>>();

const REFERENCE_RESULTS = new Set(['bytes', 'record', 'sample', 'intent', 'optional']);
const SAFE_INT_LIMIT = 9_007_199_254_740_991;
const TWO_POW_52 = 4_503_599_627_370_496;
const CODE_STORE_KINDS = ['store8', 'store16le', 'store16be', 'store32le', 'store32be'] as const;

type ValRep = 'f64' | 'i32_s' | 'i32_u' | 'bool' | 'intent';

interface ValueBinding {
  readonly rep: ValRep;
  readonly localIndex: number;
  readonly constNum?: number;
  readonly constBool?: boolean;
  readonly emptyIntent?: boolean;
  readonly constResistorSlot?: number;
}

interface FoldContext {
  readonly binding: DirectJitBinding;
  readonly constants: Map<number, Primitive>;
  readonly constBools: ReadonlyMap<number, boolean>;
  readonly foldedNulls: Set<number>;
  readonly constantSamples: Map<number, DirectJitPinSample>;
  readonly sampleDerived: Set<number>;
  readonly dynamicSamplePins: Map<number, number>;
  readonly dynamicPinLevels: Map<number, number>;
}

function createFoldContext(binding: DirectJitBinding, source: WasmEntrySource): FoldContext {
  return {
    binding,
    constants: new Map(source.constants),
    constBools: source.constBools,
    foldedNulls: new Set(),
    constantSamples: new Map(),
    sampleDerived: new Set(),
    dynamicSamplePins: new Map(),
    dynamicPinLevels: new Map(),
  };
}

function logicLevelEnumCode(value: unknown): number | undefined {
  if (value === 'low') return PIN_LEVEL_LOW;
  if (value === 'high') return PIN_LEVEL_HIGH;
  if (value === 'unknown') return PIN_LEVEL_UNKNOWN;
  return undefined;
}

function isDynamicLevelComparison(
  op: Extract<OperationIR, { kind: 'binary' }>,
  foldCtx: FoldContext,
): boolean {
  if (op.operator !== 'equal' && op.operator !== 'notEqual') return false;
  if (!foldCtx.dynamicPinLevels.has(op.left) && !foldCtx.dynamicPinLevels.has(op.right)) {
    return false;
  }
  const ok = (id: number): boolean =>
    foldCtx.dynamicPinLevels.has(id) || logicLevelEnumCode(foldCtx.constants.get(id)) !== undefined;
  return ok(op.left) && ok(op.right);
}

function foldStaticOp(ctx: FoldContext, op: OperationIR): boolean {
  if (!('result' in op)) return false;
  switch (op.kind) {
    case 'constant': {
      const c = op.constant;
      if (c.kind === 'number' || c.kind === 'bool' || c.kind === 'string') {
        ctx.constants.set(op.result, c.value);
        return true;
      }
      if (c.kind === 'enum') {
        ctx.constants.set(op.result, c.member);
        return true;
      }
      return false;
    }
    case 'refEqual':
      if (op.left.kind === 'parameter' || op.right.kind === 'parameter') return false;
      ctx.constants.set(op.result, op.left.name === op.right.name);
      return true;
    case 'readSample': {
      if (op.pin.kind !== 'pin') return false;
      const sample = ctx.binding.constantPinSamples?.get(op.pin.name);
      if (sample === undefined) {
        const pinIdx = ctx.binding.pins?.get(op.pin.name);
        if (validIndex(pinIdx)) ctx.dynamicSamplePins.set(op.result, pinIdx);
        return false;
      }
      ctx.constantSamples.set(op.result, sample);
      return true;
    }
    case 'field': {
      const sample = ctx.constantSamples.get(op.value);
      if (sample === undefined) {
        if (op.field === 'level' && ctx.dynamicSamplePins.has(op.value)) {
          ctx.dynamicPinLevels.set(op.result, ctx.dynamicSamplePins.get(op.value)!);
        }
        return false;
      }
      ctx.sampleDerived.add(op.result);
      if (op.field === 'voltage') {
        if (sample.voltage === null) {
          ctx.foldedNulls.add(op.result);
          ctx.constants.set(op.result, null);
        } else {
          ctx.constants.set(op.result, sample.voltage);
        }
        return true;
      }
      if (op.field === 'level') {
        ctx.constants.set(op.result, sample.level);
        return true;
      }
      if (op.field === 'status') {
        ctx.constants.set(op.result, sample.status);
        return true;
      }
      return false;
    }
    case 'isNone': {
      if (!ctx.sampleDerived.has(op.value)) return false;
      ctx.sampleDerived.add(op.result);
      if (ctx.foldedNulls.has(op.value)) {
        ctx.constants.set(op.result, true);
        return true;
      }
      const val = ctx.constants.get(op.value);
      if (val !== undefined) {
        ctx.constants.set(op.result, false);
        return true;
      }
      return false;
    }
    case 'nonNull': {
      if (!ctx.sampleDerived.has(op.value) || ctx.foldedNulls.has(op.value)) return false;
      const val = ctx.constants.get(op.value);
      if (val === undefined || val === null) return false;
      ctx.sampleDerived.add(op.result);
      ctx.constants.set(op.result, val);
      return true;
    }
    case 'optional': {
      if (!ctx.sampleDerived.has(op.value)) return false;
      ctx.sampleDerived.add(op.result);
      if (ctx.foldedNulls.has(op.value)) {
        ctx.foldedNulls.add(op.result);
        ctx.constants.set(op.result, null);
        return true;
      }
      const val = ctx.constants.get(op.value);
      if (val !== undefined) {
        ctx.constants.set(op.result, val);
        return true;
      }
      return false;
    }
    case 'unary':
    case 'binary':
    case 'numeric': {
      const existing = ctx.constants.get(op.result);
      if (existing !== undefined) return true;
      const folded = fold(op, ctx.constants);
      if (folded !== undefined) {
        ctx.constants.set(op.result, folded.value);
        return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function foldedBool(ctx: FoldContext, id: number): boolean | undefined {
  const c = ctx.constants.get(id);
  if (typeof c === 'boolean') return c;
  return ctx.constBools.get(id);
}

function tracksEntryBlockedState(binding: DirectJitBinding, name: string): boolean {
  return binding.trackEntryBlockedStates === true && binding.entryBlockedStates?.has(name) === true;
}

function tracksCodeWrite(binding: DirectJitBinding, name: string): boolean {
  return binding.trackCodeWrites === true && binding.codeMemories?.has(name) === true;
}

interface NativeCalleeImport {
  readonly importIdx: number;
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
}

interface NativeHelperConfig {
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
  readonly valueKinds: ReadonlyMap<number, StateValueKind>;
  readonly usesTime: boolean;
  readonly useSourceLiveness?: boolean;
}

interface NativeHelperAnalysis {
  readonly fn: DirectFunctionIR;
  readonly fold: FoldContext;
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
  readonly valueKinds: ReadonlyMap<number, StateValueKind>;
  readonly directCallees: readonly string[];
  readonly usesTime: boolean;
  readonly ssaUseIds: Int32Array;
  readonly ssaUseVals: Int32Array;
  readonly ssaMaxId: number;
  readonly ssaNonInt32Uses: ReadonlySet<number>;
}

function countRegionOps(region: RegionIR, source: WasmEntrySource): number {
  let count = 0;
  for (const op of region.operations) {
    if (source.deadOps.has(op)) continue;
    if ('result' in op && !isValueUsed(source.usedValues, op.result) && isPureEliminableOp(op)) {
      continue;
    }
    count++;
    if (op.kind === 'if') {
      count += countRegionOps(op.yes, source);
      if (op.no !== undefined) count += countRegionOps(op.no, source);
    } else if (op.kind === 'match') {
      for (const arm of op.arms) count += countRegionOps(arm.body, source);
      if (op.otherwise !== undefined) count += countRegionOps(op.otherwise, source);
    } else if (op.kind === 'select') {
      count += countRegionOps(op.yes.body, source) + countRegionOps(op.no.body, source);
    } else if (op.kind === 'and' || op.kind === 'or') {
      count += countRegionOps(op.right.body, source);
    } else if (op.kind === 'while') {
      count += countRegionOps(op.test.body, source) + countRegionOps(op.body, source);
    }
  }
  return count;
}

function hasOutlineableChildElse(
  region: RegionIR,
  source: WasmEntrySource,
  foldCtx: FoldContext,
): boolean {
  const live: OperationIR[] = [];
  for (const op of region.operations) {
    if (source.deadOps.has(op)) continue;
    if ('result' in op && !isValueUsed(source.usedValues, op.result) && isPureEliminableOp(op)) {
      continue;
    }
    live.push(op);
    if (live.length > 12) return false;
  }
  if (live.length === 0) return false;
  const last = live[live.length - 1]!;
  if (last.kind !== 'if' || last.no === undefined) return false;
  if (foldedBool(foldCtx, last.condition) !== undefined) return false;
  for (let i = 0; i < live.length - 1; i++) {
    const k = live[i]!.kind;
    if (k === 'if' || k === 'match' || k === 'while') return false;
  }
  const innerYesOps = countRegionOps(last.yes, source);
  const innerNoOps = countRegionOps(last.no, source);
  return innerYesOps > 0 && innerYesOps <= 24 && innerNoOps >= 32 && innerNoOps >= innerYesOps * 2;
}

function readBindingConstant(
  binding: DirectJitBinding,
  name: string,
): number | boolean | string | undefined {
  const value = binding.constants?.get(name);
  if (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  return undefined;
}

function analyzeNativeHelper(
  fnName: string,
  binding: DirectJitBinding,
  visiting: Set<string>,
  cycleFlag: { hit: boolean },
  memo: Map<string, NativeHelperAnalysis | undefined> = new Map(),
): NativeHelperAnalysis | undefined {
  if (memo.has(fnName)) return memo.get(fnName);
  const fn = binding.functions?.get(fnName);
  if (fn === undefined) return undefined;

  const paramKinds: StateValueKind[] = [];
  for (const p of fn.params) {
    if (p.type.kind === 'number') paramKinds.push(STATE_KIND_NUMBER);
    else if (p.type.kind === 'bool') paramKinds.push(STATE_KIND_BOOL);
    else return undefined;
  }
  let returnKind: StateValueKind | undefined;
  if (fn.returns !== undefined) {
    if (fn.returns.kind === 'number') returnKind = STATE_KIND_NUMBER;
    else if (fn.returns.kind === 'bool') returnKind = STATE_KIND_BOOL;
    else return undefined;
  }

  const foldCtx: FoldContext = {
    binding,
    constants: new Map(),
    constBools: new Map(),
    foldedNulls: new Set(),
    constantSamples: new Map(),
    sampleDerived: new Set(),
    dynamicSamplePins: new Map(),
    dynamicPinLevels: new Map(),
  };
  const localKinds = new Map<number, StateValueKind>();
  const valueKinds = new Map<number, StateValueKind>();
  const directCallees = new Set<string>();
  const ssaUseMap = new Map<number, number>();
  const ssaNonInt32Set = new Set<number>();
  let ssaMaxId = 0;
  let usesTime = false;

  const bumpSsaInt32 = (id: number): void => {
    ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
    if (id > ssaMaxId) ssaMaxId = id;
  };
  const bumpSsa = (id: number): void => {
    ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
    ssaNonInt32Set.add(id);
    if (id > ssaMaxId) ssaMaxId = id;
  };

  const isNonNumericFolded = (id: number): boolean =>
    foldCtx.foldedNulls.has(id) ||
    typeof foldCtx.constants.get(id) === 'string' ||
    foldCtx.dynamicSamplePins.has(id) ||
    foldCtx.dynamicPinLevels.has(id);

  const walkRegion = (region: RegionIR, allowYield: boolean): boolean => {
    for (const op of region.operations) {
      foldStaticOp(foldCtx, op);
      if ('result' in op) {
        if (op.result > ssaMaxId) ssaMaxId = op.result;
        valueKinds.set(op.result, op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER);
      }
      switch (op.kind) {
        case 'parameter':
          if (op.index < 0 || op.index >= paramKinds.length) return false;
          break;
        case 'constant':
          if (
            op.constant.kind !== 'number' &&
            op.constant.kind !== 'bool' &&
            op.constant.kind !== 'string' &&
            op.constant.kind !== 'enum'
          ) {
            return false;
          }
          break;
        case 'refEqual':
          if (op.left.kind === 'parameter' || op.right.kind === 'parameter') return false;
          break;
        case 'readSample':
          if (
            op.pin.kind !== 'pin' ||
            (!foldCtx.constantSamples.has(op.result) && !foldCtx.dynamicSamplePins.has(op.result))
          ) {
            return false;
          }
          break;
        case 'field':
          if (foldCtx.dynamicPinLevels.has(op.result)) {
            bumpSsaInt32(op.value);
            break;
          }
          if (!foldCtx.constants.has(op.result) && !foldCtx.foldedNulls.has(op.result)) {
            return false;
          }
          break;
        case 'isNone':
        case 'nonNull':
        case 'optional':
          if (!foldCtx.constants.has(op.result) && !foldCtx.foldedNulls.has(op.result)) {
            return false;
          }
          break;
        case 'now':
          usesTime = true;
          break;
        case 'read':
          if (op.resource === 'const') {
            const cv = readBindingConstant(binding, op.name);
            if (cv === undefined) return false;
            foldCtx.constants.set(op.result, cv);
          } else if (op.resource === 'state') {
            if (
              !validIndex(binding.states.get(op.name)) ||
              (op.type.kind !== 'number' && op.type.kind !== 'bool')
            ) {
              return false;
            }
          } else {
            return false;
          }
          break;
        case 'write':
          if (
            !validIndex(binding.states.get(op.name)) ||
            (binding.entryBlockedStates?.has(op.name) &&
              !tracksEntryBlockedState(binding, op.name)) ||
            isNonNumericFolded(op.value)
          ) {
            return false;
          }
          bumpSsa(op.value);
          break;
        case 'unary':
          if (foldCtx.constants.has(op.result) || foldCtx.constBools.has(op.result)) break;
          if (
            !isSupportedUnary(op.operator) ||
            isNonNumericFolded(op.value) ||
            (op.type.kind !== 'number' && op.type.kind !== 'bool')
          ) {
            return false;
          }
          if (op.operator === 'bitNot') bumpSsaInt32(op.value);
          else bumpSsa(op.value);
          break;
        case 'binary':
          if (foldCtx.constants.has(op.result) || foldCtx.constBools.has(op.result)) break;
          if (isDynamicLevelComparison(op, foldCtx)) {
            if (foldCtx.dynamicPinLevels.has(op.left)) bumpSsaInt32(op.left);
            if (foldCtx.dynamicPinLevels.has(op.right)) bumpSsaInt32(op.right);
            break;
          }
          if (
            !isSupportedBinary(op.operator) ||
            isNonNumericFolded(op.left) ||
            isNonNumericFolded(op.right) ||
            (op.type.kind !== 'number' && op.type.kind !== 'bool')
          ) {
            return false;
          }
          if (
            op.operator === 'bitAnd' ||
            op.operator === 'bitOr' ||
            op.operator === 'bitXor' ||
            op.operator === 'shiftLeft' ||
            op.operator === 'shiftRight' ||
            op.operator === 'shiftRightUnsigned'
          ) {
            bumpSsaInt32(op.left);
            bumpSsaInt32(op.right);
          } else {
            bumpSsa(op.left);
            bumpSsa(op.right);
          }
          break;
        case 'numeric':
          if (foldCtx.constants.has(op.result) || foldCtx.constBools.has(op.result)) break;
          if (!isSupportedNumeric(op.builtin) || op.args.some(isNonNumericFolded)) return false;
          for (const a of op.args) bumpSsa(a);
          break;
        case 'local':
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          localKinds.set(op.local, op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER);
          bumpSsa(op.initial);
          break;
        case 'localRead':
          if (!localKinds.has(op.local)) return false;
          break;
        case 'localWrite':
          if (!localKinds.has(op.local) || isNonNumericFolded(op.value)) return false;
          bumpSsa(op.value);
          break;
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be':
          if (op.memory.kind !== 'memory' || !validIndex(binding.memories.get(op.memory.name))) {
            return false;
          }
          bumpSsa(op.offset);
          break;
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be':
          if (
            op.memory.kind !== 'memory' ||
            !validIndex(binding.memories.get(op.memory.name)) ||
            (binding.entryBlockedMemories?.has(op.memory.name) &&
              !tracksCodeWrite(binding, op.memory.name)) ||
            isNonNumericFolded(op.value)
          ) {
            return false;
          }
          if (tracksCodeWrite(binding, op.memory.name)) usesTime = true;
          bumpSsa(op.offset);
          bumpSsa(op.value);
          break;
        case 'if': {
          const cond = foldedBool(foldCtx, op.condition);
          if (cond !== undefined) {
            const live = cond ? op.yes : op.no;
            if (live && !walkRegion(live, allowYield)) return false;
          } else {
            bumpSsa(op.condition);
            if (!walkRegion(op.yes, allowYield)) return false;
            if (op.no && !walkRegion(op.no, allowYield)) return false;
          }
          break;
        }
        case 'select': {
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          const cond = foldedBool(foldCtx, op.condition);
          if (cond !== undefined) {
            const live = cond ? op.yes.body : op.no.body;
            const last = live.operations[live.operations.length - 1];
            if (last?.kind !== 'yield') return false;
            if (!walkRegion(live, true)) return false;
          } else {
            bumpSsa(op.condition);
            const yLast = op.yes.body.operations[op.yes.body.operations.length - 1];
            const nLast = op.no.body.operations[op.no.body.operations.length - 1];
            if (yLast?.kind !== 'yield' || nLast?.kind !== 'yield') return false;
            if (!walkRegion(op.yes.body, true) || !walkRegion(op.no.body, true)) return false;
          }
          break;
        }
        case 'and':
        case 'or': {
          bumpSsa(op.left);
          const last = op.right.body.operations[op.right.body.operations.length - 1];
          if (last?.kind !== 'yield') return false;
          if (!walkRegion(op.right.body, true)) return false;
          break;
        }
        case 'match': {
          const isDynamicLevel = foldCtx.dynamicPinLevels.has(op.value);
          if (isDynamicLevel) bumpSsaInt32(op.value);
          else bumpSsa(op.value);
          if (!op.arms.length && !op.otherwise) return false;
          if ('result' in op) return false;
          for (const arm of op.arms) {
            if ('result' in arm.body) return false;
            if (isDynamicLevel) {
              if (
                arm.pattern.kind !== 'enum' ||
                logicLevelEnumCode(arm.pattern.member) === undefined
              ) {
                return false;
              }
            } else if (arm.pattern.kind !== 'number' && arm.pattern.kind !== 'bool') {
              return false;
            }
            if (!walkRegion(arm.body, allowYield)) return false;
          }
          if (op.otherwise && !walkRegion(op.otherwise, allowYield)) return false;
          break;
        }
        case 'while': {
          const last = op.test.body.operations[op.test.body.operations.length - 1];
          if (last?.kind !== 'yield') return false;
          if (!walkRegion(op.test.body, true)) return false;
          if (!walkRegion(op.body, allowYield)) return false;
          break;
        }
        case 'call':
        case 'callValue': {
          if (op.args.some((arg) => arg.kind !== 'value')) return false;
          for (const arg of op.args) {
            if (arg.kind === 'value') bumpSsa(arg.value);
          }
          const callee = binding.functions?.get(op.name);
          if (callee === undefined || op.args.length !== callee.params.length) return false;
          if (
            op.kind === 'callValue' &&
            callee.returns?.kind !== 'number' &&
            callee.returns?.kind !== 'bool'
          ) {
            return false;
          }
          if (visiting.has(op.name)) {
            cycleFlag.hit = true;
            return false;
          }
          const subCycle = { hit: false };
          visiting.add(op.name);
          const calleeAnalysis = analyzeNativeHelper(op.name, binding, visiting, subCycle, memo);
          visiting.delete(op.name);
          if (subCycle.hit) cycleFlag.hit = true;
          if (calleeAnalysis === undefined) return false;
          if (calleeAnalysis.usesTime) usesTime = true;
          directCallees.add(op.name);
          break;
        }
        case 'return':
          if (fn.returns !== undefined) return false;
          break;
        case 'returnValue':
          if (fn.returns === undefined || isNonNumericFolded(op.value)) return false;
          bumpSsa(op.value);
          break;
        case 'yield':
          if (!allowYield) return false;
          bumpSsa(op.value);
          break;
        default:
          return false;
      }
    }
    return true;
  };

  if (!walkRegion(fn.body, false)) {
    if (!cycleFlag.hit) memo.set(fnName, undefined);
    return undefined;
  }

  const ssaUseIds = new Int32Array(ssaUseMap.size);
  const ssaUseVals = new Int32Array(ssaUseMap.size);
  let ssaWriteIdx = 0;
  for (const [id, count] of ssaUseMap) {
    ssaUseIds[ssaWriteIdx] = id;
    ssaUseVals[ssaWriteIdx] = count;
    ssaWriteIdx++;
  }

  const analysis: NativeHelperAnalysis = {
    fn,
    fold: foldCtx,
    paramKinds,
    returnKind,
    valueKinds,
    directCallees: [...directCallees].sort(),
    usesTime,
    ssaUseIds,
    ssaUseVals,
    ssaMaxId,
    ssaNonInt32Uses: ssaNonInt32Set,
  };
  if (!cycleFlag.hit) memo.set(fnName, analysis);
  return analysis;
}

function isNativeWasmHelperEligibleInternal(
  binding: DirectJitBinding,
  fnName: string,
  visiting: Set<string>,
  cycleFlag: { hit: boolean },
): boolean {
  let cache = nativeHelperEligibilityCache.get(binding);
  const cached = cache?.get(fnName);
  if (cached !== undefined) return cached;
  visiting.add(fnName);
  const subCycle = { hit: false };
  const analysis = analyzeNativeHelper(fnName, binding, visiting, subCycle);
  visiting.delete(fnName);
  if (subCycle.hit) {
    cycleFlag.hit = true;
    return false;
  }
  const ok = analysis !== undefined;
  if (cache === undefined) {
    cache = new Map();
    nativeHelperEligibilityCache.set(binding, cache);
  }
  cache.set(fnName, ok);
  return ok;
}

/** Check whether a compiled helper function can run natively in Wasm without JS callHelper bridges. */
export function isNativeWasmHelperEligible(binding: DirectJitBinding, fnName: string): boolean {
  return isNativeWasmHelperEligibleInternal(binding, fnName, new Set(), { hit: false });
}

interface ShardCollector {
  readonly binding: DirectJitBinding;
  readonly stateSlots: number[];
  readonly stateLocalMap: Map<number, number>;
  readonly stateKinds: StateValueKind[];
  readonly readLocalSet: Set<number>;
  readonly writtenStateIndices: Set<number>;
  readonly pinIndices: number[];
  readonly pinLocalMap: Map<number, number>;
  readonly hostPinNames: string[];
  readonly hostPinMap: Map<string, number>;
  readonly resistorMap: Map<number, number>;
  readonly resistors: WasmResistorEntry[];
  readonly helperMap: Map<string, number>;
  readonly helpers: WasmHelperMeta[];
  readonly helperRawList: {
    readonly name: string;
    readonly compiled: NonNullable<ReturnType<ResolveFunction>>;
    readonly paramKinds: readonly StateValueKind[];
    readonly returnKind: StateValueKind | undefined;
    readonly touchedSlots: readonly number[];
    readonly writtenMemIndices: readonly number[];
  }[];
  readonly messageMap: Map<string, number>;
  readonly messages: string[];
}

function ensureStateLocal(
  collector: ShardCollector,
  slot: number,
  kind: StateValueKind,
  isRead: boolean,
  isWrite: boolean,
): number {
  let local = collector.stateLocalMap.get(slot);
  if (local === undefined) {
    local = collector.stateSlots.length;
    collector.stateSlots.push(slot);
    collector.stateKinds.push(kind);
    collector.stateLocalMap.set(slot, local);
  } else if (collector.stateKinds[local] !== kind) {
    throw new TypeError('State kind conflict');
  }
  if (isRead) collector.readLocalSet.add(local);
  if (isWrite) collector.writtenStateIndices.add(slot);
  return local;
}

interface GuardedCallMatch {
  readonly preamble: readonly OperationIR[];
  readonly condId: number;
  readonly retId: number | undefined;
  readonly condOp: Extract<OperationIR, { kind: 'if' }>;
}

function matchGuardedCall(
  op: Extract<OperationIR, { kind: 'call' | 'callValue' }>,
  compiled: NonNullable<ReturnType<ResolveFunction>>,
  binding: DirectJitBinding,
): GuardedCallMatch | undefined {
  const fn = compiled.fn;
  if (fn === undefined) return undefined;
  const ops = fn.body.operations;
  if (ops.length < 2 || ops.length > 32) return undefined;
  const tail = ops[ops.length - 1]!;
  let retId: number | undefined;
  if (op.kind === 'callValue') {
    if (tail.kind !== 'returnValue') return undefined;
    retId = tail.value;
  } else if (tail.kind !== 'return') {
    return undefined;
  }
  const guardOp = ops[ops.length - 2]!;
  if (guardOp.kind !== 'if' || guardOp.no !== undefined || guardOp.yes.operations.length < 4) {
    return undefined;
  }
  const preamble = ops.slice(0, ops.length - 2);
  const defined = new Set<number>();

  const validateRegion = (vr: ValueRegionIR): boolean => {
    if (vr.type.kind !== 'number' && vr.type.kind !== 'bool') return false;
    const bodyOps = vr.body.operations;
    const last = bodyOps[bodyOps.length - 1];
    if (last?.kind !== 'yield') return false;
    for (let i = 0; i < bodyOps.length - 1; i++) {
      if (!validateOp(bodyOps[i]!, false)) return false;
    }
    return defined.has(last.value);
  };

  const validateOp = (item: OperationIR, allowParam: boolean): boolean => {
    switch (item.kind) {
      case 'parameter': {
        if (!allowParam) return false;
        const param = fn.params[item.index];
        const arg = op.args[item.index];
        if (
          !param ||
          (param.type.kind !== 'number' && param.type.kind !== 'bool') ||
          arg?.kind !== 'value'
        ) {
          return false;
        }
        defined.add(item.result);
        return true;
      }
      case 'constant':
        if (item.constant.kind !== 'number' && item.constant.kind !== 'bool') return false;
        defined.add(item.result);
        return true;
      case 'read':
        if (
          item.resource !== 'state' ||
          (item.type.kind !== 'number' && item.type.kind !== 'bool') ||
          !validIndex(binding.states.get(item.name))
        ) {
          return false;
        }
        defined.add(item.result);
        return true;
      case 'unary':
        if (
          (item.type.kind !== 'number' && item.type.kind !== 'bool') ||
          !isSupportedUnary(item.operator) ||
          !defined.has(item.value)
        ) {
          return false;
        }
        defined.add(item.result);
        return true;
      case 'binary':
        if (
          (item.type.kind !== 'number' && item.type.kind !== 'bool') ||
          !isSupportedBinary(item.operator) ||
          !defined.has(item.left) ||
          !defined.has(item.right)
        ) {
          return false;
        }
        defined.add(item.result);
        return true;
      case 'numeric':
        if (!isSupportedNumeric(item.builtin) || !item.args.every((id) => defined.has(id))) {
          return false;
        }
        defined.add(item.result);
        return true;
      case 'and':
      case 'or':
        if (!defined.has(item.left) || !validateRegion(item.right)) return false;
        defined.add(item.result);
        return true;
      case 'select':
        if (
          (item.type.kind !== 'number' && item.type.kind !== 'bool') ||
          !defined.has(item.condition) ||
          !validateRegion(item.yes) ||
          !validateRegion(item.no)
        ) {
          return false;
        }
        defined.add(item.result);
        return true;
      default:
        return false;
    }
  };

  for (const item of preamble) {
    if (!validateOp(item, true)) return undefined;
  }
  if (!defined.has(guardOp.condition)) return undefined;
  if (retId !== undefined && !defined.has(retId)) return undefined;
  return { preamble, condId: guardOp.condition, retId, condOp: guardOp };
}

function isSupportedUnary(op: string): boolean {
  return op === 'positive' || op === 'negate' || op === 'not' || op === 'bitNot';
}

function isSupportedBinary(op: string): boolean {
  return (
    op === 'add' ||
    op === 'subtract' ||
    op === 'multiply' ||
    op === 'divide' ||
    op === 'remainder' ||
    op === 'power' ||
    op === 'lessThan' ||
    op === 'lessThanOrEqual' ||
    op === 'greaterThan' ||
    op === 'greaterThanOrEqual' ||
    op === 'equal' ||
    op === 'notEqual' ||
    op === 'bitAnd' ||
    op === 'bitOr' ||
    op === 'bitXor' ||
    op === 'shiftLeft' ||
    op === 'shiftRight' ||
    op === 'shiftRightUnsigned'
  );
}

function isSupportedNumeric(builtin: string): boolean {
  return (
    builtin === 'isNaN' ||
    builtin === 'isFinite' ||
    builtin === 'isInteger' ||
    builtin === 'isSafeInteger' ||
    builtin === 'abs' ||
    builtin === 'floor' ||
    builtin === 'ceil' ||
    builtin === 'trunc' ||
    builtin === 'sqrt' ||
    builtin === 'round' ||
    builtin === 'min' ||
    builtin === 'max' ||
    builtin === 'pow'
  );
}

interface PromoExpr {
  readonly u32Deps: readonly number[] | null;
  readonly i32Deps: readonly number[] | null;
  readonly concreteU32: boolean;
  readonly concreteI32: boolean;
}

interface PromoWrite {
  readonly slot: number;
  readonly expr: PromoExpr;
}

interface PromoCompareCheck {
  readonly slot: number;
  readonly u32Deps: readonly number[] | null;
  readonly i32Deps: readonly number[] | null;
}

interface EntryPromoFacts {
  readonly writes: readonly PromoWrite[];
  readonly readByPureBitwise: readonly number[];
  readonly readByCompareOrBitwise: readonly number[];
  readonly readByNonPureBitwise: readonly number[];
  readonly compareChecks: readonly PromoCompareCheck[];
}

const EMPTY_NUMS: readonly number[] = [];
const PROMO_NONE: PromoExpr = {
  u32Deps: null,
  i32Deps: null,
  concreteU32: false,
  concreteI32: false,
};
const PROMO_CONCRETE_U32_ONLY: PromoExpr = {
  u32Deps: EMPTY_NUMS,
  i32Deps: null,
  concreteU32: true,
  concreteI32: false,
};
const PROMO_CONCRETE_I32_ONLY: PromoExpr = {
  u32Deps: null,
  i32Deps: EMPTY_NUMS,
  concreteU32: false,
  concreteI32: true,
};
const PROMO_BOTH: PromoExpr = {
  u32Deps: EMPTY_NUMS,
  i32Deps: EMPTY_NUMS,
  concreteU32: true,
  concreteI32: true,
};

function combineConstPromo(expr: PromoExpr, cU32: boolean, cI32: boolean): PromoExpr {
  if (!cU32 && !cI32) return expr;
  if (
    (cU32 || expr.u32Deps === EMPTY_NUMS) &&
    (cI32 || expr.i32Deps === EMPTY_NUMS) &&
    (cU32 || expr.concreteU32) &&
    (cI32 || expr.concreteI32)
  ) {
    return PROMO_BOTH;
  }
  return {
    u32Deps: cU32 ? EMPTY_NUMS : expr.u32Deps,
    i32Deps: cI32 ? EMPTY_NUMS : expr.i32Deps,
    concreteU32: expr.concreteU32 || cU32,
    concreteI32: expr.concreteI32 || cI32,
  };
}

function mergeDepNums(a: readonly number[], b: readonly number[]): readonly number[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length === 1 && b.length === 1 && a[0] === b[0]) return a;
  const out = a.slice();
  for (let i = 0; i < b.length; i++) {
    const v = b[i]!;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function joinPromo(a: PromoExpr, b: PromoExpr): PromoExpr {
  const u32Deps =
    a.u32Deps !== null && b.u32Deps !== null ? mergeDepNums(a.u32Deps, b.u32Deps) : null;
  const i32Deps =
    a.i32Deps !== null && b.i32Deps !== null ? mergeDepNums(a.i32Deps, b.i32Deps) : null;
  const concreteU32 = a.concreteU32 && b.concreteU32;
  const concreteI32 = a.concreteI32 && b.concreteI32;
  if (u32Deps === null && i32Deps === null && !concreteU32 && !concreteI32) return PROMO_NONE;
  return { u32Deps, i32Deps, concreteU32, concreteI32 };
}

interface PendingStateReq {
  readonly slot: number;
  readonly kind: StateValueKind;
  read: boolean;
  write: boolean;
}

interface PendingHelperReq {
  readonly name: string;
  readonly compiled: NonNullable<ReturnType<ResolveFunction>>;
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
  readonly touchedSlots: readonly number[];
  readonly writtenMemIndices: readonly number[];
}

interface CachedEntryAnalysis {
  readonly source: WasmEntrySource;
  readonly fold: FoldContext;
  readonly delay: DirectJitDelay | undefined;
  readonly delayPendingActiveSlot: number | undefined;
  readonly readsTime: boolean;
  readonly dynamicDuration: boolean;
  readonly writesDynamicPc: boolean;
  readonly hasStateReloadOp: boolean;
  readonly hasDuration: boolean;
  readonly stopSeen: boolean;
  readonly writtenStateSlots: ReadonlySet<number>;
  readonly helperWrittenSlots: ReadonlySet<number>;
  readonly writtenMemories: ReadonlySet<number>;
  readonly barrierStates: readonly [number, number][];
  readonly barrierMemories: readonly [number, number][];
  readonly pendingStates: readonly PendingStateReq[];
  readonly pendingPins: readonly number[];
  readonly pendingHostPins: readonly string[];
  readonly pendingResistors: readonly WasmResistorEntry[];
  readonly pendingHelpers: readonly PendingHelperReq[];
  readonly pendingMessages: readonly string[];
  readonly promo: EntryPromoFacts;
  readonly ssaUseIds: Int32Array;
  readonly ssaUseVals: Int32Array;
  readonly ssaMaxId: number;
  readonly ssaNonInt32Uses: ReadonlySet<number>;
}

interface EntryAnalysisSlot {
  readonly source: WasmEntrySource;
  readonly analysis: CachedEntryAnalysis | null;
}

const entryAnalysisCache = new WeakMap<DirectJitBinding, WeakMap<Instruction, EntryAnalysisSlot>>();
const EMPTY_NUM_SET: ReadonlySet<number> = new Set();

interface EntryMeta {
  readonly entry: Instruction;
  readonly source: WasmEntrySource;
  readonly fold: FoldContext;
  readonly delay: DirectJitDelay | undefined;
  readonly readsTime: boolean;
  readonly dynamicDuration: boolean;
  readonly writesDynamicPc: boolean;
  readonly hasPause: boolean;
  readonly resumeId: number;
  readonly hasStateReloadOp: boolean;
  readonly writtenStateSlots: ReadonlySet<number>;
  readonly helperWrittenSlots: ReadonlySet<number>;
  readonly writtenMemories: ReadonlySet<number>;
  readonly barrierStates: readonly [number, number][];
  readonly barrierMemories: readonly [number, number][];
  readonly promo: EntryPromoFacts;
  readonly ssaUseIds: Int32Array;
  readonly ssaUseVals: Int32Array;
  readonly ssaMaxId: number;
  readonly ssaNonInt32Uses: ReadonlySet<number>;
}

function analyzeEntryForBinding(
  entry: Instruction,
  source: WasmEntrySource,
  binding: DirectJitBinding,
  nameCallsHost: (fn: DirectFunctionIR, name: string) => boolean,
): CachedEntryAnalysis | null {
  const stateMap = new Map<number, PendingStateReq>();
  const addState = (slot: number, kind: StateValueKind, read: boolean, write: boolean): boolean => {
    const existing = stateMap.get(slot);
    if (existing !== undefined) {
      if (existing.kind !== kind) return false;
      if (read) existing.read = true;
      if (write) existing.write = true;
      return true;
    }
    stateMap.set(slot, { slot, kind, read, write });
    return true;
  };

  if (!addState(binding.pc.index, STATE_KIND_NUMBER, false, true)) return null;

  let delay: DirectJitDelay | undefined;
  if (
    source.delay !== undefined &&
    validIndex(source.delay.counter) &&
    validIndex(source.delay.cycles)
  ) {
    delay = source.delay;
    if (!addState(delay.counter, STATE_KIND_NUMBER, true, true)) return null;
    if (delay.pending !== undefined) {
      if (
        !validIndex(delay.pending.state) ||
        !validIndex(delay.pending.period) ||
        !validIndex(delay.pending.active)
      ) {
        return null;
      }
      if (!addState(delay.pending.state, STATE_KIND_NUMBER, true, true)) return null;
      if (!addState(delay.pending.period, STATE_KIND_NUMBER, true, false)) return null;
    }
  }

  const foldCtx = createFoldContext(binding, source);
  const localKinds = new Map<number, StateValueKind>();
  const refSet = new Set<number>();
  const valueKinds = new Map<number, StateValueKind>();
  const writtenMemories = new Set<number>();
  const writtenStateSlots = new Set<number>([binding.pc.index]);
  const helperWrittenSlots = new Set<number>();
  const pendingPins: number[] = [];
  const pendingPinSet = new Set<number>();
  const pendingHostPins: string[] = [];
  const pendingHostPinSet = new Set<string>();
  const pendingResistors: WasmResistorEntry[] = [];
  const pendingResistorSet = new Set<number>();
  const pendingHelpers: PendingHelperReq[] = [];
  const pendingHelperSet = new Set<string>();
  const pendingMessages: string[] = [];
  const pendingMessageSet = new Set<string>();

  const promoWrites: PromoWrite[] = [];
  const readByPureBitwiseSet = new Set<number>();
  const readByCompareOrBitwiseSet = new Set<number>();
  const readByNonPureBitwiseSet = new Set<number>();
  const compareChecks: PromoCompareCheck[] = [];
  const ssaReadSlot = new Map<number, number>();
  const ssaPromo = new Map<number, PromoExpr>();
  const ssaUseMap = new Map<number, number>();
  const ssaNonInt32Set = new Set<number>();
  let ssaMaxId = 0;
  let lastYieldPromo: PromoExpr = PROMO_NONE;

  const bumpSsaInt32 = (id: number): void => {
    ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
    if (id > ssaMaxId) ssaMaxId = id;
  };
  const bumpSsa = (id: number): void => {
    ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
    ssaNonInt32Set.add(id);
    if (id > ssaMaxId) ssaMaxId = id;
  };
  const markPureBitwise = (id: number): void => {
    const slot = ssaReadSlot.get(id);
    if (slot !== undefined) {
      readByPureBitwiseSet.add(slot);
      readByCompareOrBitwiseSet.add(slot);
    }
  };
  const markCompareBitwiseSlot = (slot: number): void => {
    readByCompareOrBitwiseSet.add(slot);
    readByNonPureBitwiseSet.add(slot);
  };
  const markNonPureBitwise = (id: number): void => {
    const slot = ssaReadSlot.get(id);
    if (slot !== undefined) readByNonPureBitwiseSet.add(slot);
  };
  const useBitwise = (id: number): void => {
    markPureBitwise(id);
    bumpSsaInt32(id);
  };
  const useGeneral = (id: number): void => {
    markNonPureBitwise(id);
    bumpSsa(id);
  };

  let readsTime = false;
  let dynamicDuration = false;
  let writesDynamicPc = false;
  let hasStateReloadOp = false;
  let hasDuration = false;
  let stopSeen = false;

  const checkRegion = (region: RegionIR, allowYield: boolean): boolean => {
    for (const op of region.operations) {
      if (source.deadOps.has(op)) continue;
      if ('result' in op && !isValueUsed(source.usedValues, op.result) && isPureEliminableOp(op)) {
        continue;
      }
      foldStaticOp(foldCtx, op);
      let cU32 = false;
      let cI32 = false;
      if ('result' in op) {
        if (op.result > ssaMaxId) ssaMaxId = op.result;
        const k = op.type.kind;
        if (REFERENCE_RESULTS.has(k)) refSet.add(op.result);
        else if (k === 'bool') valueKinds.set(op.result, STATE_KIND_BOOL);
        else if (k === 'number') valueKinds.set(op.result, STATE_KIND_NUMBER);
        const c = foldCtx.constants.get(op.result);
        if (c !== undefined) {
          cU32 = isU32Const(c);
          cI32 = isI32Const(c);
        }
      }

      switch (op.kind) {
        case 'constant': {
          const c = op.constant;
          if (
            c.kind !== 'number' &&
            c.kind !== 'bool' &&
            c.kind !== 'string' &&
            c.kind !== 'enum'
          ) {
            return false;
          }
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        }
        case 'unary':
          if (!isSupportedUnary(op.operator)) return false;
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          if (op.operator === 'bitNot') {
            ssaPromo.set(op.result, combineConstPromo(PROMO_CONCRETE_I32_ONLY, cU32, cI32));
            useBitwise(op.value);
          } else {
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            useGeneral(op.value);
          }
          break;
        case 'binary':
          if (isDynamicLevelComparison(op, foldCtx)) {
            if (foldCtx.dynamicPinLevels.has(op.left)) useBitwise(op.left);
            if (foldCtx.dynamicPinLevels.has(op.right)) useBitwise(op.right);
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            break;
          }
          if (!isSupportedBinary(op.operator)) return false;
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          if (
            (op.operator === 'equal' || op.operator === 'notEqual') &&
            (refSet.has(op.left) || refSet.has(op.right))
          ) {
            if (!foldCtx.constants.has(op.result)) return false;
          }
          if (op.operator === 'shiftRightUnsigned') {
            const rConst = foldCtx.constants.get(op.right);
            const alsoI32 =
              typeof rConst === 'number' && Number.isInteger(rConst) && ((rConst | 0) & 31) >= 1;
            ssaPromo.set(
              op.result,
              combineConstPromo(alsoI32 ? PROMO_BOTH : PROMO_CONCRETE_U32_ONLY, cU32, cI32),
            );
            useBitwise(op.left);
            useBitwise(op.right);
          } else if (op.operator === 'bitAnd') {
            const nonNeg =
              isNonNegI32Mask(foldCtx.constants.get(op.left)) ||
              isNonNegI32Mask(foldCtx.constants.get(op.right));
            ssaPromo.set(
              op.result,
              combineConstPromo(nonNeg ? PROMO_BOTH : PROMO_CONCRETE_I32_ONLY, cU32, cI32),
            );
            useBitwise(op.left);
            useBitwise(op.right);
          } else if (
            op.operator === 'bitOr' ||
            op.operator === 'bitXor' ||
            op.operator === 'shiftLeft' ||
            op.operator === 'shiftRight'
          ) {
            ssaPromo.set(op.result, combineConstPromo(PROMO_CONCRETE_I32_ONLY, cU32, cI32));
            useBitwise(op.left);
            useBitwise(op.right);
          } else if (
            op.operator === 'equal' ||
            op.operator === 'notEqual' ||
            op.operator === 'lessThan' ||
            op.operator === 'lessThanOrEqual' ||
            op.operator === 'greaterThan' ||
            op.operator === 'greaterThanOrEqual'
          ) {
            bumpSsa(op.left);
            bumpSsa(op.right);
            const checkSide = (slotId: number, otherId: number): void => {
              const slot = ssaReadSlot.get(slotId);
              if (slot === undefined) return;
              const oc = foldCtx.constants.get(otherId);
              const opPromo = ssaPromo.get(otherId) ?? PROMO_NONE;
              if (
                isU32Const(oc) ||
                isI32Const(oc) ||
                opPromo.u32Deps === EMPTY_NUMS ||
                opPromo.i32Deps === EMPTY_NUMS
              ) {
                markCompareBitwiseSlot(slot);
              } else if (opPromo.u32Deps === null && opPromo.i32Deps === null) {
                readByNonPureBitwiseSet.add(slot);
              } else {
                compareChecks.push({ slot, u32Deps: opPromo.u32Deps, i32Deps: opPromo.i32Deps });
              }
            };
            checkSide(op.left, op.right);
            checkSide(op.right, op.left);
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          } else {
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            useGeneral(op.left);
            useGeneral(op.right);
          }
          break;
        case 'numeric':
          if (!isSupportedNumeric(op.builtin)) return false;
          for (const a of op.args) useGeneral(a);
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'refEqual':
          if (op.left.kind === 'parameter' || op.right.kind === 'parameter') return false;
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'readSample':
          if (
            op.pin.kind !== 'pin' ||
            (!foldCtx.constantSamples.has(op.result) && !foldCtx.dynamicSamplePins.has(op.result))
          ) {
            return false;
          }
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'field':
          if (foldCtx.dynamicPinLevels.has(op.result)) {
            useBitwise(op.value);
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            break;
          }
          if (!foldCtx.constants.has(op.result) && !foldCtx.foldedNulls.has(op.result)) {
            return false;
          }
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'isNone':
        case 'nonNull':
        case 'optional':
          if (!foldCtx.constants.has(op.result) && !foldCtx.foldedNulls.has(op.result)) {
            return false;
          }
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'now':
          readsTime = true;
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'read': {
          if (op.resource !== 'state') return false;
          const idx = binding.states.get(op.name);
          if (!validIndex(idx)) return false;
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          const kind = op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER;
          if (!addState(idx, kind, true, false)) return false;
          ssaReadSlot.set(op.result, idx);
          if (kind === STATE_KIND_NUMBER) {
            ssaPromo.set(
              op.result,
              combineConstPromo(
                { u32Deps: [idx], i32Deps: [idx], concreteU32: false, concreteI32: false },
                cU32,
                cI32,
              ),
            );
          } else if (cU32 || cI32) {
            ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          }
          break;
        }
        case 'write': {
          const idx = binding.states.get(op.name);
          if (!validIndex(idx)) return false;
          if (
            binding.entryBlockedStates?.has(op.name) &&
            !tracksEntryBlockedState(binding, op.name)
          ) {
            return false;
          }
          if (op.name === binding.pc.name) writesDynamicPc = true;
          writtenStateSlots.add(idx);
          const vKind = valueKinds.get(op.value) ?? STATE_KIND_NUMBER;
          if (!addState(idx, vKind, false, true)) return false;
          bumpSsa(op.value);
          promoWrites.push({ slot: idx, expr: ssaPromo.get(op.value) ?? PROMO_NONE });
          break;
        }
        case 'local': {
          if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
          localKinds.set(op.local, op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER);
          useGeneral(op.initial);
          break;
        }
        case 'localRead':
          if (!localKinds.has(op.local)) return false;
          if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          break;
        case 'localWrite':
          if (!localKinds.has(op.local)) return false;
          useGeneral(op.value);
          break;
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be': {
          if (op.memory.kind !== 'memory') return false;
          const memName = op.memory.name;
          const idx = binding.memories.get(memName);
          if (!validIndex(idx)) return false;
          const size: 1 | 2 | 4 = op.kind === 'load8' ? 1 : op.kind.startsWith('load16') ? 2 : 4;
          ssaPromo.set(
            op.result,
            size <= 2 ? PROMO_BOTH : combineConstPromo(PROMO_CONCRETE_U32_ONLY, cU32, cI32),
          );
          useGeneral(op.offset);
          break;
        }
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be': {
          if (op.memory.kind !== 'memory') return false;
          const idx = binding.memories.get(op.memory.name);
          if (!validIndex(idx)) return false;
          if (
            binding.entryBlockedMemories?.has(op.memory.name) &&
            !tracksCodeWrite(binding, op.memory.name)
          ) {
            return false;
          }
          writtenMemories.add(idx);
          if (tracksCodeWrite(binding, op.memory.name)) {
            readsTime = true;
            hasStateReloadOp = true;
          }
          useGeneral(op.offset);
          useGeneral(op.value);
          break;
        }
        case 'resistor': {
          if (op.to.kind !== 'pin') return false;
          const site = source.resistorSites.get(op);
          if (site !== undefined) {
            if (!pendingResistorSet.has(site.slot)) {
              pendingResistorSet.add(site.slot);
              pendingResistors.push({
                slot: site.slot,
                pin: site.pin,
                resistance: site.resistance,
              });
            }
          } else {
            if (!pendingHostPinSet.has(op.to.name)) {
              pendingHostPinSet.add(op.to.name);
              pendingHostPins.push(op.to.name);
            }
            readsTime = true;
          }
          useGeneral(op.resistance);
          break;
        }
        case 'combineIntents':
          for (const v of op.values) useGeneral(v);
          break;
        case 'writeIntent': {
          if (op.pin.kind !== 'pin') return false;
          const pinIdx = binding.pins?.get(op.pin.name);
          if (validIndex(pinIdx)) {
            if (!pendingPinSet.has(pinIdx)) {
              pendingPinSet.add(pinIdx);
              pendingPins.push(pinIdx);
            }
          } else {
            if (!pendingHostPinSet.has(op.pin.name)) {
              pendingHostPinSet.add(op.pin.name);
              pendingHostPins.push(op.pin.name);
            }
            hasStateReloadOp = true;
          }
          readsTime = true;
          useGeneral(op.value);
          break;
        }
        case 'assert': {
          useGeneral(op.condition);
          const c = foldedBool(foldCtx, op.condition);
          if (c === true) break;
          readsTime = true;
          hasStateReloadOp = true;
          if (op.message !== undefined) {
            const msgOps = op.message.body.operations;
            const last = msgOps[msgOps.length - 1];
            if (
              msgOps.length !== 2 ||
              msgOps[0]?.kind !== 'constant' ||
              msgOps[0].constant.kind !== 'string' ||
              last?.kind !== 'yield'
            ) {
              return false;
            }
            const msg = msgOps[0].constant.value;
            if (!pendingMessageSet.has(msg)) {
              pendingMessageSet.add(msg);
              pendingMessages.push(msg);
            }
          }
          break;
        }
        case 'if': {
          useGeneral(op.condition);
          const cond = foldedBool(foldCtx, op.condition);
          if (cond !== undefined) {
            const live = cond ? op.yes : op.no;
            if (live && !checkRegion(live, allowYield)) return false;
          } else {
            if (!checkRegion(op.yes, allowYield)) return false;
            if (op.no && !checkRegion(op.no, allowYield)) return false;
          }
          break;
        }
        case 'select': {
          if (op.type.kind !== 'number' && op.type.kind !== 'bool' && op.type.kind !== 'intent') {
            return false;
          }
          useGeneral(op.condition);
          const cond = foldedBool(foldCtx, op.condition);
          const savedYield = lastYieldPromo;
          if (cond !== undefined) {
            const live = cond ? op.yes.body : op.no.body;
            lastYieldPromo = PROMO_NONE;
            if (!checkRegion(live, true)) {
              lastYieldPromo = savedYield;
              return false;
            }
            const taken = lastYieldPromo;
            lastYieldPromo = savedYield;
            if (op.type.kind === 'number') {
              ssaPromo.set(op.result, combineConstPromo(taken, cU32, cI32));
            } else if (cU32 || cI32) {
              ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            }
          } else {
            lastYieldPromo = PROMO_NONE;
            if (!checkRegion(op.yes.body, true)) {
              lastYieldPromo = savedYield;
              return false;
            }
            const yp = lastYieldPromo;
            lastYieldPromo = PROMO_NONE;
            if (!checkRegion(op.no.body, true)) {
              lastYieldPromo = savedYield;
              return false;
            }
            const np = lastYieldPromo;
            lastYieldPromo = savedYield;
            if (op.type.kind === 'number') {
              ssaPromo.set(op.result, combineConstPromo(joinPromo(yp, np), cU32, cI32));
            } else if (cU32 || cI32) {
              ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
            }
          }
          break;
        }
        case 'and':
        case 'or': {
          useGeneral(op.left);
          const last = op.right.body.operations[op.right.body.operations.length - 1];
          if (last?.kind !== 'yield') return false;
          if (!checkRegion(op.right.body, true)) return false;
          break;
        }
        case 'match': {
          const isDynamicLevel = foldCtx.dynamicPinLevels.has(op.value);
          if (isDynamicLevel) useBitwise(op.value);
          else useGeneral(op.value);
          if (!op.arms.length && !op.otherwise) return false;
          for (const arm of op.arms) {
            if ('result' in arm.body) return false;
            const pat = arm.pattern;
            if (isDynamicLevel) {
              if (pat.kind !== 'enum' || logicLevelEnumCode(pat.member) === undefined) {
                return false;
              }
            } else if (pat.kind !== 'number' && pat.kind !== 'bool') {
              return false;
            }
            if (!checkRegion(arm.body, allowYield)) return false;
          }
          if ('result' in op) return false;
          if (op.otherwise && !checkRegion(op.otherwise, allowYield)) return false;
          break;
        }
        case 'while': {
          const last = op.test.body.operations[op.test.body.operations.length - 1];
          if (last?.kind !== 'yield') return false;
          if (!checkRegion(op.test.body, true)) return false;
          if (!checkRegion(op.body, allowYield)) return false;
          break;
        }
        case 'call':
        case 'callValue': {
          for (const arg of op.args) {
            if (arg.kind === 'value') useGeneral(arg.value);
          }
          const compiled = source.resolvedFunctions.get(op.name);
          if (!compiled || compiled.fn === undefined) return false;
          if (op.args.some((arg) => arg.kind !== 'value')) return false;
          if (op.args.length > 4 && !isNativeWasmHelperEligible(binding, op.name)) return false;
          const fn = compiled.fn;
          const paramKinds: StateValueKind[] = [];
          for (const p of fn.params) {
            if (p.type.kind === 'number') paramKinds.push(STATE_KIND_NUMBER);
            else if (p.type.kind === 'bool') paramKinds.push(STATE_KIND_BOOL);
            else return false;
          }
          let returnKind: StateValueKind | undefined;
          if (fn.returns?.kind === 'number') returnKind = STATE_KIND_NUMBER;
          else if (fn.returns?.kind === 'bool') returnKind = STATE_KIND_BOOL;
          if (op.kind === 'callValue') {
            if (returnKind === undefined) return false;
            if (cU32 || cI32) ssaPromo.set(op.result, combineConstPromo(PROMO_NONE, cU32, cI32));
          }
          for (const name of compiled.body.writeStates) {
            if (binding.entryBlockedStates?.has(name) && !tracksEntryBlockedState(binding, name)) {
              return false;
            }
            const idx = binding.states.get(name);
            if (!validIndex(idx)) return false;
            writtenStateSlots.add(idx);
          }
          const writtenMemIndices: number[] = [];
          for (const name of compiled.body.writeMemories) {
            if (binding.entryBlockedMemories?.has(name) && !tracksCodeWrite(binding, name)) {
              return false;
            }
            const idx = binding.memories.get(name);
            if (!validIndex(idx)) return false;
            writtenMemories.add(idx);
            if (!writtenMemIndices.includes(idx)) writtenMemIndices.push(idx);
          }
          const touchedSlots: number[] = [];
          for (const name of compiled.body.readStates) {
            const idx = binding.states.get(name);
            if (!validIndex(idx)) return false;
            if (!touchedSlots.includes(idx)) touchedSlots.push(idx);
          }
          const callsHostFn = nameCallsHost(fn, op.name);
          if (callsHostFn) hasStateReloadOp = true;
          for (const name of compiled.body.writeStates) {
            const idx = binding.states.get(name);
            if (idx !== undefined) {
              helperWrittenSlots.add(idx);
              if (!touchedSlots.includes(idx)) touchedSlots.push(idx);
            }
          }
          if (callsHostFn || compiled.body.writeStates.has(binding.pc.name)) {
            writesDynamicPc = true;
          }
          const guarded = !callsHostFn ? matchGuardedCall(op, compiled, binding) : undefined;
          if (guarded !== undefined) {
            const scanGuardedRegion = (ops: readonly OperationIR[]): boolean => {
              for (const gop of ops) {
                if (gop.kind === 'read' && gop.resource === 'state') {
                  const idx = binding.states.get(gop.name)!;
                  const kind = gop.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER;
                  if (!addState(idx, kind, true, false)) return false;
                  helperWrittenSlots.add(idx);
                } else if (gop.kind === 'and' || gop.kind === 'or') {
                  if (!scanGuardedRegion(gop.right.body.operations)) return false;
                } else if (gop.kind === 'select') {
                  if (
                    !scanGuardedRegion(gop.yes.body.operations) ||
                    !scanGuardedRegion(gop.no.body.operations)
                  ) {
                    return false;
                  }
                }
              }
              return true;
            };
            if (!scanGuardedRegion(guarded.preamble)) return false;
          }
          if (!pendingHelperSet.has(op.name)) {
            pendingHelperSet.add(op.name);
            pendingHelpers.push({
              name: op.name,
              compiled,
              paramKinds,
              returnKind,
              touchedSlots,
              writtenMemIndices,
            });
          }
          break;
        }
        case 'elapse':
          hasDuration = true;
          if (!foldCtx.constants.has(op.duration)) dynamicDuration = true;
          useGeneral(op.duration);
          break;
        case 'redirect':
          hasDuration = true;
          writesDynamicPc = true;
          if (!foldCtx.constants.has(op.delay)) dynamicDuration = true;
          useGeneral(op.target);
          useGeneral(op.delay);
          break;
        case 'stop':
          stopSeen = true;
          break;
        case 'yield':
          if (!allowYield && region !== bodyRegion) return false;
          hasDuration = true;
          bumpSsa(op.value);
          lastYieldPromo = ssaPromo.get(op.value) ?? PROMO_NONE;
          break;
        default:
          return false;
      }
    }
    return true;
  };

  const bodyRegion: RegionIR = { operations: source.operations };
  if (!checkRegion(bodyRegion, false)) return null;
  if (!hasDuration && !stopSeen) return null;

  let delayPendingActiveSlot: number | undefined;
  if (delay !== undefined && delay.pending !== undefined) {
    const activeSlot = delay.pending.active;
    const activeReq = stateMap.get(activeSlot);
    if (activeReq !== undefined) {
      activeReq.read = true;
    } else {
      delayPendingActiveSlot = activeSlot;
    }
  }

  const computeBarrier = (
    written: ReadonlySet<number>,
    names: ReadonlySet<string> | undefined,
    slots: ReadonlyMap<string, number>,
    skip: (name: string) => boolean,
  ): [number, number][] => {
    if (!names?.size || !written.size) return [];
    const words = new Map<number, number>();
    for (const name of names) {
      if (skip(name)) continue;
      const idx = slots.get(name);
      if (validIndex(idx) && written.has(idx)) {
        const w = idx >>> 5;
        words.set(w, ((words.get(w) ?? 0) | (1 << (idx & 31))) >>> 0);
      }
    }
    return [...words].sort(([a], [b]) => a - b);
  };

  const ssaUseIds = new Int32Array(ssaUseMap.size);
  const ssaUseVals = new Int32Array(ssaUseMap.size);
  let ssaWriteIdx = 0;
  for (const [id, count] of ssaUseMap) {
    ssaUseIds[ssaWriteIdx] = id;
    ssaUseVals[ssaWriteIdx] = count;
    ssaWriteIdx++;
  }

  return {
    source,
    fold: foldCtx,
    delay,
    delayPendingActiveSlot,
    readsTime,
    dynamicDuration,
    writesDynamicPc,
    hasStateReloadOp,
    hasDuration,
    stopSeen,
    writtenStateSlots,
    helperWrittenSlots,
    writtenMemories,
    barrierStates: computeBarrier(
      writtenStateSlots,
      binding.entryBlockedStates,
      binding.states,
      (name) => tracksEntryBlockedState(binding, name),
    ),
    barrierMemories: computeBarrier(
      writtenMemories,
      binding.entryBlockedMemories,
      binding.memories,
      (name) => tracksCodeWrite(binding, name),
    ),
    pendingStates: [...stateMap.values()],
    pendingPins,
    pendingHostPins,
    pendingResistors,
    pendingHelpers,
    pendingMessages,
    promo: {
      writes: promoWrites,
      readByPureBitwise: [...readByPureBitwiseSet],
      readByCompareOrBitwise: [...readByCompareOrBitwiseSet],
      readByNonPureBitwise: [...readByNonPureBitwiseSet],
      compareChecks,
    },
    ssaUseIds,
    ssaUseVals,
    ssaMaxId,
    ssaNonInt32Uses: ssaNonInt32Set,
  };
}

function mergeCachedEntryIntoCollector(
  entry: Instruction,
  cached: CachedEntryAnalysis,
  collector: ShardCollector,
): EntryMeta | undefined {
  for (let i = 0; i < cached.pendingStates.length; i++) {
    const req = cached.pendingStates[i]!;
    const existingLocal = collector.stateLocalMap.get(req.slot);
    if (existingLocal !== undefined && collector.stateKinds[existingLocal] !== req.kind) {
      return undefined;
    }
  }
  for (let i = 0; i < cached.pendingStates.length; i++) {
    const req = cached.pendingStates[i]!;
    ensureStateLocal(collector, req.slot, req.kind, req.read, req.write);
  }
  if (cached.delayPendingActiveSlot !== undefined) {
    const activeSlot = cached.delayPendingActiveSlot;
    const existingLocal = collector.stateLocalMap.get(activeSlot);
    const activeKind =
      existingLocal !== undefined ? collector.stateKinds[existingLocal]! : STATE_KIND_NUMBER;
    ensureStateLocal(collector, activeSlot, activeKind, true, false);
  }

  for (let i = 0; i < cached.pendingPins.length; i++) {
    const pinIdx = cached.pendingPins[i]!;
    if (!collector.pinLocalMap.has(pinIdx)) {
      collector.pinLocalMap.set(pinIdx, collector.pinIndices.length);
      collector.pinIndices.push(pinIdx);
    }
  }
  for (let i = 0; i < cached.pendingHostPins.length; i++) {
    const pinName = cached.pendingHostPins[i]!;
    if (!collector.hostPinMap.has(pinName)) {
      collector.hostPinMap.set(pinName, collector.hostPinNames.length);
      collector.hostPinNames.push(pinName);
    }
  }
  for (let i = 0; i < cached.pendingResistors.length; i++) {
    const r = cached.pendingResistors[i]!;
    if (!collector.resistorMap.has(r.slot)) {
      collector.resistorMap.set(r.slot, collector.resistors.length);
      collector.resistors.push(r);
    }
  }
  for (let i = 0; i < cached.pendingHelpers.length; i++) {
    const h = cached.pendingHelpers[i]!;
    if (!collector.helperMap.has(h.name)) {
      const idx = collector.helpers.length;
      collector.helperMap.set(h.name, idx);
      collector.helperRawList.push(h);
      collector.helpers.push({
        run: h.compiled.run,
        paramKinds: h.paramKinds,
        returnKind: h.returnKind,
        callsHost: false,
        usesTime: h.compiled.body.readStates.size > 0,
        touchedLocalIndices: [],
        writtenLocalIndices: [],
        touchedStateSlots: h.touchedSlots,
        writtenMemIndices: h.writtenMemIndices,
      });
    }
  }
  for (let i = 0; i < cached.pendingMessages.length; i++) {
    const msg = cached.pendingMessages[i]!;
    if (!collector.messageMap.has(msg)) {
      collector.messageMap.set(msg, collector.messages.length);
      collector.messages.push(msg);
    }
  }

  return {
    entry,
    source: cached.source,
    fold: cached.fold,
    delay: cached.delay,
    readsTime: cached.readsTime,
    dynamicDuration: cached.dynamicDuration,
    writesDynamicPc: cached.writesDynamicPc,
    hasPause: entry.duration !== undefined && !entry.stop && !entry.isolated,
    resumeId: entry.resumeId,
    hasStateReloadOp: cached.hasStateReloadOp,
    writtenStateSlots: cached.writtenStateSlots,
    helperWrittenSlots: cached.helperWrittenSlots,
    writtenMemories: cached.writtenMemories,
    barrierStates: cached.barrierStates,
    barrierMemories: cached.barrierMemories,
    promo: cached.promo,
    ssaUseIds: cached.ssaUseIds,
    ssaUseVals: cached.ssaUseVals,
    ssaMaxId: cached.ssaMaxId,
    ssaNonInt32Uses: cached.ssaNonInt32Uses,
  };
}

function analyzeEntryForWasm(
  entry: Instruction,
  collector: ShardCollector,
  nameCallsHost: (fn: DirectFunctionIR, name: string) => boolean,
): EntryMeta | undefined {
  const source = entry.wasmSource;
  if (
    source === undefined ||
    entry.isolated ||
    entry.suffix.length > 0 ||
    source.requiresBatchFallback
  ) {
    return undefined;
  }

  const { binding } = collector;
  let perBinding = entryAnalysisCache.get(binding);
  if (perBinding === undefined) {
    perBinding = new WeakMap();
    entryAnalysisCache.set(binding, perBinding);
  }
  const existing = perBinding.get(entry);
  let cached: CachedEntryAnalysis | null;
  if (existing !== undefined && existing.source === source) {
    cached = existing.analysis;
  } else {
    cached = analyzeEntryForBinding(entry, source, binding, nameCallsHost);
    perBinding.set(entry, { source, analysis: cached });
  }
  if (cached === null) return undefined;
  return mergeCachedEntryIntoCollector(entry, cached, collector);
}

/** Compiler context for emitting the single Wasm `step` function across eligible entries. */
class WasmStepEmitter {
  readonly code = new ByteWriter(8192);
  readonly localTypes: ValType[] = [];
  // Params: 0 = pc (f64), 1 = deadline (f64)
  readonly paramCount: number;
  private readonly helperMode: boolean;
  private readonly useSourceLiveness: boolean;
  private readonly helperParamKinds: readonly StateValueKind[] | undefined;
  private readonly helperValueKinds: ReadonlyMap<number, StateValueKind> | undefined;
  private readonly helperReturnKind: StateValueKind | undefined;

  // Fixed scratch locals per function invocation
  readonly lTime: number;
  readonly lFlags: number;
  readonly lPc: number;
  readonly lDue: number;
  readonly lExitDur: number;
  readonly lResumeId: number;
  readonly lElapseDyn: number;
  readonly lCheckPcFlag: number;
  readonly lTmpI32: number;
  readonly lTmpI32B: number;
  readonly lTmpF64: number;
  readonly lTmpF64B: number;
  readonly lRounds: number;
  readonly lDispatchIdx: number;
  readonly lLastDynPc: number;
  readonly lLastDynIdx: number;
  readonly lExitStatus: number;
  readonly lEnterTracePc: number;
  readonly lTraceMask: number[] = [];
  readonly lState: number[] = [];
  readonly lDirty: number[] = [];
  readonly lPinCache: number[] = [];

  // Per-entry allocatable pools (recycled between shard entries and scopes)
  private readonly freeF64: number[] = [];
  private readonly freeI32: number[] = [];
  private readonly localLive: boolean[] = [];
  private localScopes: { f64: number[]; i32: number[] }[] = [];
  private ssaUseCountsArr = new Int32Array(256);
  private activeSsaMax = -1;
  private ssaNonInt32Uses: ReadonlySet<number> = EMPTY_NUM_SET;
  private trackingSsaUses = false;
  private readonly pcToOrderedIndex = new Map<number, number>();

  // Per-entry dirty/barrier tracking
  private readonly dirtyStates = new Set<number>();
  private readonly checkedBarrierStates = new Set<number>();
  private readonly pendingBarrierStates = new Map<number, number>();
  private readonly writtenDirtyWords: readonly number[];
  private valuesArr: (ValueBinding | undefined)[] = [];
  private readonly valuesOverflow = new Map<number, ValueBinding>();
  private valuesMap: Map<number, ValueBinding> | undefined = undefined;
  private activeValuesMax = -1;
  private readonly locals = new Map<number, { localIndex: number; kind: StateValueKind }>();
  private controlStack: ('block' | 'if' | 'loop')[] = [];
  private exitDepthTarget = -1;
  private elseDepth = 0;

  constructor(
    private readonly collector: ShardCollector,
    private readonly layout: WasmSessionMemoryLayout,
    private readonly readLocalIndices: readonly number[],
    private readonly writtenLocalIndices: readonly number[],
    private readonly imports: {
      readonly toInt32Slow: number;
      readonly writePinFastHelper: number;
      readonly checkPc: number;
      readonly checkDuration: number;
      readonly throwTimeRange: number;
      readonly checkBoolean: number;
      readonly mathRem: number;
      readonly mathPow: number;
      readonly mathRound: number;
      readonly mathMin: number;
      readonly mathMax: number;
      readonly readPinLevel: number;
      readonly memLoad: number;
      readonly memStore: number;
      readonly writeCode: number;
      readonly writePinFast: number;
      readonly writePinWasm: number;
      readonly writePin: number;
      readonly writeHostPin: number;
      readonly hostAssert: number;
      readonly settleFusedFast: number;
      readonly settleFusedWasm: number;
      readonly settleFusedFull: number;
      readonly finishCheckpoint: number;
      readonly pauseInline: number;
      readonly resistorDyn: number;
      readonly combineDynReset: number;
      readonly combineDynPush: number;
      readonly combineDynFinish: number;
      readonly callHelper: number;
    },
    entryCount = 0,
    private readonly nativeCalleeImports?: ReadonlyMap<string, NativeCalleeImport>,
    helperConfig?: NativeHelperConfig,
    private readonly builder?: WasmModuleBuilder,
  ) {
    const dirtyWordSet = new Set<number>();
    for (let i = 0; i < writtenLocalIndices.length; i++) {
      dirtyWordSet.add(collector.stateSlots[writtenLocalIndices[i]!]! >>> 5);
    }
    this.writtenDirtyWords = [...dirtyWordSet].sort((a, b) => a - b);
    this.helperMode = helperConfig !== undefined;
    this.useSourceLiveness = helperConfig?.useSourceLiveness === true;
    this.helperParamKinds = helperConfig?.paramKinds;
    this.helperValueKinds = helperConfig?.valueKinds;
    this.helperReturnKind = helperConfig?.returnKind;
    this.paramCount = helperConfig !== undefined ? helperConfig.paramKinds.length : 2;
    this.lTime = this.addFixedLocal(VAL_F64);
    this.lFlags = this.addFixedLocal(VAL_I32);
    this.lTmpI32 = this.addFixedLocal(VAL_I32);
    this.lTmpI32B = this.addFixedLocal(VAL_I32);
    this.lTmpF64 = this.addFixedLocal(VAL_F64);
    this.lTmpF64B = this.addFixedLocal(VAL_F64);
    this.lExitStatus = this.addFixedLocal(VAL_I32);
    if (helperConfig !== undefined) {
      this.lPc = -1;
      this.lDue = -1;
      this.lExitDur = -1;
      this.lResumeId = -1;
      this.lElapseDyn = -1;
      this.lCheckPcFlag = -1;
      this.lRounds = -1;
      this.lDispatchIdx = -1;
      this.lLastDynPc = -1;
      this.lLastDynIdx = -1;
      this.lEnterTracePc = -1;
    } else {
      this.lPc = this.addFixedLocal(VAL_F64);
      this.lDue = this.addFixedLocal(VAL_F64);
      this.lExitDur = this.addFixedLocal(VAL_F64);
      this.lResumeId = this.addFixedLocal(VAL_I32);
      this.lElapseDyn = this.addFixedLocal(VAL_I32);
      this.lCheckPcFlag = this.addFixedLocal(VAL_I32);
      this.lRounds = this.addFixedLocal(VAL_F64);
      this.lDispatchIdx = this.addFixedLocal(VAL_I32);
      this.lLastDynPc = this.addFixedLocal(VAL_F64);
      this.lLastDynIdx = this.addFixedLocal(VAL_I32);
      this.lEnterTracePc = this.addFixedLocal(VAL_F64);
      const maskWords = Math.max(
        1,
        Math.min(WASM_TRACE_MASK_WORDS, Math.ceil(Math.max(1, entryCount) / 32)),
      );
      for (let w = 0; w < maskWords; w++) {
        this.lTraceMask.push(this.addFixedLocal(VAL_I32));
      }
      for (let i = 0; i < collector.stateKinds.length; i++) {
        this.lState.push(
          this.addFixedLocal(collector.stateKinds[i] === STATE_KIND_NUMBER ? VAL_F64 : VAL_I32),
        );
      }
      for (let w = 0; w < layout.dirtyWords; w++) {
        this.lDirty.push(this.addFixedLocal(VAL_I32));
      }
      for (let p = 0; p < collector.pinIndices.length; p++) {
        this.lPinCache.push(this.addFixedLocal(VAL_I32));
      }
    }
  }

  private addFixedLocal(t: ValType): number {
    const idx = this.paramCount + this.localTypes.length;
    this.localTypes.push(t);
    return idx;
  }

  private allocLocal(t: ValType): number {
    const pool = t === VAL_F64 ? this.freeF64 : this.freeI32;
    const reused = pool.pop();
    const idx = reused !== undefined ? reused : this.addFixedLocal(t);
    this.localLive[idx] = true;
    const scope = this.localScopes[this.localScopes.length - 1];
    if (scope !== undefined) {
      if (t === VAL_F64) scope.f64.push(idx);
      else scope.i32.push(idx);
    }
    return idx;
  }

  private releaseLocal(idx: number, t: ValType): void {
    if (idx < 0 || !this.localLive[idx]) return;
    this.localLive[idx] = false;
    if (t === VAL_F64) this.freeF64.push(idx);
    else this.freeI32.push(idx);
  }

  private pushLocalScope(): void {
    this.localScopes.push({ f64: [], i32: [] });
  }

  private popLocalScope(): void {
    const scope = this.localScopes.pop();
    if (scope === undefined) return;
    for (let i = 0; i < scope.f64.length; i++) this.releaseLocal(scope.f64[i]!, VAL_F64);
    for (let i = 0; i < scope.i32.length; i++) this.releaseLocal(scope.i32[i]!, VAL_I32);
  }

  private getValue(id: number): ValueBinding | undefined {
    if (this.valuesMap !== undefined) return this.valuesMap.get(id);
    if (id >= 0 && id < 16384) return this.valuesArr[id];
    return this.valuesOverflow.get(id);
  }

  private setValue(id: number, binding: ValueBinding): void {
    if (this.valuesMap !== undefined) {
      this.valuesMap.set(id, binding);
      return;
    }
    if (id >= 0 && id < 16384) {
      this.valuesArr[id] = binding;
      if (id > this.activeValuesMax) this.activeValuesMax = id;
      return;
    }
    this.valuesOverflow.set(id, binding);
  }

  private clearValues(): void {
    for (let i = 0; i <= this.activeValuesMax; i++) {
      this.valuesArr[i] = undefined;
    }
    this.activeValuesMax = -1;
    if (this.valuesOverflow.size > 0) this.valuesOverflow.clear();
    this.valuesMap = undefined;
  }

  private resetEntryLocals(): void {
    while (this.localScopes.length > 0) this.popLocalScope();
    this.clearValues();
    this.locals.clear();
    if (this.activeSsaMax >= 0) {
      this.ssaUseCountsArr.fill(0, 0, Math.min(this.ssaUseCountsArr.length, this.activeSsaMax + 1));
      this.activeSsaMax = -1;
    }
    this.ssaNonInt32Uses = EMPTY_NUM_SET;
    this.trackingSsaUses = false;
  }

  private countEntrySsaUses(meta: EntryMeta): void {
    const needed = meta.ssaMaxId + 1;
    if (needed > this.ssaUseCountsArr.length) {
      let cap = this.ssaUseCountsArr.length;
      while (cap < needed) cap <<= 1;
      this.ssaUseCountsArr = new Int32Array(cap);
    } else if (this.activeSsaMax >= 0) {
      this.ssaUseCountsArr.fill(0, 0, Math.min(this.ssaUseCountsArr.length, this.activeSsaMax + 1));
    }
    const ids = meta.ssaUseIds;
    const vals = meta.ssaUseVals;
    const arr = this.ssaUseCountsArr;
    for (let i = 0; i < ids.length; i++) {
      arr[ids[i]!] = vals[i]!;
    }
    this.activeSsaMax = meta.ssaMaxId;
    this.ssaNonInt32Uses = meta.ssaNonInt32Uses;
  }

  private branchDepthToExit(): number {
    return this.controlStack.length - 1 - this.exitDepthTarget;
  }

  private pushControl(kind: 'block' | 'if' | 'loop', resultType: number = BLOCK_VOID): void {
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

  private getStateOffset(localIdx: number): number {
    return STATE_BASE_OFFSET + this.collector.stateSlots[localIdx]! * 8;
  }

  private emitLoadCheckedStates(
    indices: readonly number[],
    mode: 'entry' | 'mid' | 'subset',
  ): void {
    if (indices.length === 0) return;
    this.pushControl('block'); // $ok
    this.pushControl('block'); // $fail
    for (let i = 0; i < indices.length; i++) {
      const localIdx = indices[i]!;
      const slot = this.collector.stateSlots[localIdx]!;
      const kind = this.collector.stateKinds[localIdx]!;
      const tagOff = this.layout.stateTagsOffset + slot;
      const valOff = STATE_BASE_OFFSET + slot * 8;
      const expectedTag = kind === STATE_KIND_BOOL ? STATE_TAG_BOOL : STATE_TAG_NUMBER;

      this.code.i32Const(tagOff);
      this.code.i32Load8U(0, 0);
      this.code.i32Const(expectedTag);
      this.code.u8(OP_I32_NE);
      this.code.u8(OP_BR_IF);
      this.code.u32(0); // $fail

      if (kind === STATE_KIND_BOOL) {
        this.code.i32Const(valOff);
        this.code.f64Load(0, 3);
        this.code.f64Const(0);
        this.code.u8(OP_F64_NE);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
      } else if (kind === STATE_KIND_NUMBER) {
        this.code.i32Const(valOff);
        this.code.f64Load(0, 3);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
      } else if (kind === STATE_KIND_U32 || kind === STATE_KIND_I32) {
        this.code.i32Const(valOff);
        this.code.f64Load(0, 3);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_FC_PREFIX);
        this.code.u32(kind === STATE_KIND_U32 ? OP_I32_TRUNC_SAT_F64_U : OP_I32_TRUNC_SAT_F64_S);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpI32);
        this.code.u8(kind === STATE_KIND_U32 ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_NE);
        this.code.u8(OP_BR_IF);
        this.code.u32(0); // $fail

        // Reject -0.0 for U32/I32 promoted slots to preserve JS Object.is parity
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_I64_REINTERPRET_F64);
        this.code.i64ConstNegZeroBits();
        this.code.u8(OP_I64_NE);
        this.code.u8(OP_I32_EQZ);
        this.code.u8(OP_BR_IF);
        this.code.u32(0); // $fail

        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
      } else {
        // STATE_KIND_BITS32 accepts any signed or unsigned 32-bit integer (including -0 -> 0)
        this.code.i32Const(valOff);
        this.code.f64Load(0, 3);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_FC_PREFIX);
        this.code.u32(OP_I32_TRUNC_SAT_F64_S);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_F64_CONVERT_I32_S);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_EQ);
        this.pushControl('if');
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
        this.emitElse();
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_FC_PREFIX);
        this.code.u32(OP_I32_TRUNC_SAT_F64_U);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_F64_CONVERT_I32_U);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_NE);
        this.code.u8(OP_BR_IF);
        this.code.u32(1); // $fail (outside `if`)
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
        this.popControl();
      }
    }
    this.code.u8(OP_BR);
    this.code.u32(1); // $ok
    this.popControl(); // end $fail
    if (mode === 'subset') {
      this.emitExitViaFlush(STATUS_RELOAD_FALLBACK);
    } else {
      this.code.i32Const(HEADER_RET_PC_OFFSET);
      if (mode === 'entry') {
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(0); // param pc
      } else {
        this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
        this.code.f64Load(0, 3);
      }
      this.code.f64Store(0, 3);
      this.code.i32Const(HEADER_STATUS_OFFSET);
      this.code.i32Const(STATUS_RELOAD_FALLBACK);
      this.code.i32Store(0, 2);
      this.code.u8(OP_RETURN);
    }
    this.popControl(); // end $ok
  }

  private emitStoreStateLocal(localIdx: number): void {
    const slot = this.collector.stateSlots[localIdx]!;
    const kind = this.collector.stateKinds[localIdx]!;
    const w = slot >>> 5;
    const bit = 1 << (slot & 31);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDirty[w]!);
    this.code.i32Const(bit);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.code.i32Const(STATE_BASE_OFFSET + slot * 8);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lState[localIdx]!);
    if (kind === STATE_KIND_BOOL || kind === STATE_KIND_U32) {
      this.code.u8(OP_F64_CONVERT_I32_U);
    } else if (kind === STATE_KIND_I32 || kind === STATE_KIND_BITS32) {
      this.code.u8(OP_F64_CONVERT_I32_S);
    }
    this.code.f64Store(0, 3);
    this.code.i32Const(this.layout.stateTagsOffset + slot);
    this.code.i32Const(kind === STATE_KIND_BOOL ? STATE_TAG_BOOL : STATE_TAG_NUMBER);
    this.code.i32Store8(0, 0);
    this.popControl();
  }

  private emitFlushWrittenStates(): void {
    for (let i = 0; i < this.writtenLocalIndices.length; i++) {
      this.emitStoreStateLocal(this.writtenLocalIndices[i]!);
    }
  }

  private emitFlushDirtyWords(): void {
    for (let i = 0; i < this.writtenDirtyWords.length; i++) {
      const w = this.writtenDirtyWords[i]!;
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lDirty[w]!);
      this.pushControl('if');
      const dirtyOff = this.layout.dirtyBaseOffset + w * 4;
      this.code.i32Const(dirtyOff);
      this.code.i32Const(dirtyOff);
      this.code.i32Load(0, 2);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lDirty[w]!);
      this.code.u8(OP_I32_OR);
      this.code.i32Store(0, 2);
      this.popControl();
    }
  }

  private emitZeroDirtyWords(): void {
    for (let w = 0; w < this.layout.dirtyWords; w++) {
      this.code.i32Const(0);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lDirty[w]!);
    }
  }

  private emitZeroPinCache(): void {
    for (let p = 0; p < this.lPinCache.length; p++) {
      this.code.i32Const(0);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lPinCache[p]!);
    }
  }

  private emitMarkStateDirty(localIdx: number): void {
    const slot = this.collector.stateSlots[localIdx]!;
    const w = slot >>> 5;
    const bit = 1 << (slot & 31);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDirty[w]!);
    this.code.i32Const(bit);
    this.code.u8(OP_I32_OR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lDirty[w]!);
  }

  private emitFlushPendingBarriers(): void {
    if (this.pendingBarrierStates.size === 0) return;
    const entries = [...this.pendingBarrierStates].sort(([a], [b]) => a - b);
    this.pendingBarrierStates.clear();
    for (const [word, mask] of entries) {
      if (word >= this.layout.bsWords) continue;
      this.code.i32Const(this.layout.bsBaseOffset + word * 4);
      this.code.i32Load(0, 2);
      this.code.i32Const(mask);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lFlags);
      this.code.i32Const(FLAG_PUBLISH_PENDING);
      this.code.u8(OP_I32_OR);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lFlags);
      this.popControl();
    }
  }

  private emitFullSyncOut(): void {
    if (this.helperMode) {
      this.code.i32Const(HEADER_FLAGS_OFFSET);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lFlags);
      this.code.i32Store(0, 2);
      return;
    }
    this.code.i32Const(HEADER_TIME_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.f64Store(0, 3);

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);

    this.emitFlushDirtyWords();
    this.emitFlushWrittenStates();
  }

  private emitSubsetSyncOut(localIndices: readonly number[], syncTime: boolean): void {
    if (syncTime) {
      this.code.i32Const(HEADER_TIME_OFFSET);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTime);
      this.code.f64Store(0, 3);
    }

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);

    const maskByWord = new Map<number, number>();
    for (let i = 0; i < localIndices.length; i++) {
      const localIdx = localIndices[i]!;
      this.emitStoreStateLocal(localIdx);
      const slot = this.collector.stateSlots[localIdx]!;
      const w = slot >>> 5;
      maskByWord.set(w, (maskByWord.get(w) ?? 0) | (1 << (slot & 31)));
    }
    for (const [w, mask] of maskByWord) {
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lDirty[w]!);
      this.code.i32Const(mask);
      this.code.u8(OP_I32_AND);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpI32);
      this.pushControl('if');
      const dirtyOff = this.layout.dirtyBaseOffset + w * 4;
      this.code.i32Const(dirtyOff);
      this.code.i32Const(dirtyOff);
      this.code.i32Load(0, 2);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpI32);
      this.code.u8(OP_I32_OR);
      this.code.i32Store(0, 2);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lDirty[w]!);
      this.code.i32Const(~mask);
      this.code.u8(OP_I32_AND);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lDirty[w]!);
      this.popControl();
    }
  }

  private emitHeaderSyncIn(reloadTime: boolean): void {
    if (reloadTime) {
      this.code.i32Const(HEADER_TIME_OFFSET);
      this.code.f64Load(0, 3);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTime);
    }
    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
  }

  emitNativeHelper(fn: DirectFunctionIR, meta: EntryMeta, usesTime: boolean): void {
    this.resetEntryLocals();
    this.pushLocalScope();
    this.countEntrySsaUses(meta);
    this.trackingSsaUses = true;

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);

    if (usesTime) {
      this.code.i32Const(HEADER_TIME_OFFSET);
      this.code.f64Load(0, 3);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTime);
    }

    this.code.i32Const(STATUS_ERROR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitStatus);

    this.dirtyStates.clear();
    this.checkedBarrierStates.clear();
    this.pendingBarrierStates.clear();
    this.exitDepthTarget = -1;

    this.pushControl('block'); // $exit_err (controlStack[0])
    try {
      this.emitRegion(fn.body, meta);
    } finally {
      this.trackingSsaUses = false;
      this.popLocalScope();
    }

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);
    if (this.helperReturnKind !== undefined) {
      if (this.helperReturnKind === STATE_KIND_BOOL) this.code.i32Const(0);
      else this.code.f64Const(0);
    }
    this.code.u8(OP_RETURN);

    this.popControl(); // end $exit_err
    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitStatus);
    this.code.i32Store(0, 2);
    if (this.helperReturnKind !== undefined) {
      if (this.helperReturnKind === STATE_KIND_BOOL) this.code.i32Const(0);
      else this.code.f64Const(0);
    }
  }

  emitOutlinedBranch(
    region: RegionIR,
    meta: EntryMeta,
    freeVars: readonly { readonly id: number; readonly rep: 'bool' | 'f64' }[],
    constBindings: readonly (readonly [number, ValueBinding])[],
    usesTime: boolean,
  ): void {
    this.resetEntryLocals();
    this.pushLocalScope();
    this.countEntrySsaUses(meta);
    this.trackingSsaUses = true;

    for (let i = 0; i < freeVars.length; i++) {
      const fv = freeVars[i]!;
      this.setValue(fv.id, { rep: fv.rep, localIndex: i });
    }
    for (let i = 0; i < constBindings.length; i++) {
      const [id, b] = constBindings[i]!;
      this.setValue(id, b);
    }

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);

    if (usesTime) {
      this.code.i32Const(HEADER_TIME_OFFSET);
      this.code.f64Load(0, 3);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTime);
    }

    this.code.i32Const(STATUS_ERROR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitStatus);

    this.dirtyStates.clear();
    this.checkedBarrierStates.clear();
    this.pendingBarrierStates.clear();
    this.exitDepthTarget = -1;

    this.pushControl('block'); // $exit_err (controlStack[0])
    try {
      this.emitRegion(region, meta);
    } finally {
      this.trackingSsaUses = false;
      this.popLocalScope();
    }

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);
    this.code.u8(OP_RETURN);

    this.popControl(); // end $exit_err
    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitStatus);
    this.code.i32Store(0, 2);
  }

  private emitValueOnStack(id: number, foldCtx: FoldContext): ValueBinding {
    const bound = this.getValue(id);
    if (bound !== undefined) {
      if (bound.constNum !== undefined) {
        this.code.f64Const(bound.constNum);
      } else if (bound.constBool !== undefined) {
        this.code.i32Const(bound.constBool ? 1 : 0);
      } else if (bound.emptyIntent) {
        this.code.i32Const(0);
      } else if (bound.constResistorSlot !== undefined) {
        this.code.i32Const(bound.constResistorSlot + 1);
      } else {
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(bound.localIndex);
        if (
          this.trackingSsaUses &&
          bound.localIndex >= 0 &&
          bound.rep !== 'intent' &&
          id >= 0 &&
          id < this.ssaUseCountsArr.length
        ) {
          const rem = --this.ssaUseCountsArr[id]!;
          if (rem === 0) {
            this.releaseLocal(bound.localIndex, bound.rep === 'f64' ? VAL_F64 : VAL_I32);
          }
        }
      }
      return bound;
    }
    const folded = foldCtx.constants.get(id);
    if (typeof folded === 'number') {
      this.code.f64Const(folded);
      return { rep: 'f64', localIndex: -1, constNum: folded };
    }
    if (typeof folded === 'boolean') {
      this.code.i32Const(folded ? 1 : 0);
      return { rep: 'bool', localIndex: -1, constBool: folded };
    }
    const cb = foldCtx.constBools.get(id);
    if (cb !== undefined) {
      this.code.i32Const(cb ? 1 : 0);
      return { rep: 'bool', localIndex: -1, constBool: cb };
    }
    throw new TypeError(`Missing Wasm value ${id}`);
  }

  private emitCoerceTop(fromRep: ValRep, target: 'f64' | 'i32' | 'bool'): void {
    if (target === 'f64') {
      if (fromRep === 'i32_s') this.code.u8(OP_F64_CONVERT_I32_S);
      else if (fromRep === 'i32_u' || fromRep === 'bool') this.code.u8(OP_F64_CONVERT_I32_U);
      return;
    }
    if (target === 'i32') {
      if (fromRep === 'f64') {
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_ABS);
        this.code.f64Const(TWO_POW_52);
        this.code.u8(OP_F64_LT);
        this.code.u8(OP_IF);
        this.code.u8(VAL_I32);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_FC_PREFIX);
        this.code.u32(OP_I64_TRUNC_SAT_F64_S);
        this.code.u8(OP_I32_WRAP_I64);
        this.code.u8(OP_ELSE);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.toInt32Slow);
        this.code.u8(OP_END);
      }
      return;
    }
    // target === 'bool'
    if (fromRep === 'bool') return;
    if (fromRep === 'i32_s' || fromRep === 'i32_u') {
      this.code.i32Const(0);
      this.code.u8(OP_I32_NE);
      return;
    }
    if (fromRep === 'f64') {
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTmpF64);
      this.emitFullSyncOut();
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_CALL);
      this.code.u32(this.imports.checkBoolean);
    }
  }

  private bindComputed(id: number, rep: ValRep, keepConst = false): void {
    if (keepConst) {
      // unused
    }
    const valType: ValType = rep === 'f64' ? VAL_F64 : VAL_I32;
    const localIndex = this.allocLocal(valType);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(localIndex);
    this.setValue(id, { rep, localIndex });
  }

  private emitAsF64(id: number, foldCtx: FoldContext): void {
    const b = this.getValue(id);
    if (b === undefined) {
      const folded = foldCtx.constants.get(id);
      if (typeof folded === 'number') {
        this.code.f64Const(folded);
        return;
      }
      const cb = typeof folded === 'boolean' ? folded : foldCtx.constBools.get(id);
      if (cb !== undefined) {
        this.code.f64Const(cb ? 1 : 0);
        return;
      }
    }
    const emitted = this.emitValueOnStack(id, foldCtx);
    this.emitCoerceTop(emitted.rep, 'f64');
  }

  private emitAsInt32(id: number, foldCtx: FoldContext): void {
    const b = this.getValue(id);
    const num = b?.constNum ?? foldCtx.constants.get(id);
    if (typeof num === 'number') {
      this.code.i32Const(num | 0);
      return;
    }
    const bl = b?.constBool ?? foldCtx.constBools.get(id);
    if (typeof bl === 'boolean') {
      this.code.i32Const(bl ? 1 : 0);
      return;
    }
    const emitted = this.emitValueOnStack(id, foldCtx);
    this.emitCoerceTop(emitted.rep, 'i32');
  }

  private emitAsBool(id: number, foldCtx: FoldContext): void {
    const cb = foldedBool(foldCtx, id);
    if (cb !== undefined) {
      this.code.i32Const(cb ? 1 : 0);
      return;
    }
    const emitted = this.emitValueOnStack(id, foldCtx);
    this.emitCoerceTop(emitted.rep, 'bool');
  }

  private emitAsIntent(id: number, foldCtx: FoldContext): void {
    const emitted = this.emitValueOnStack(id, foldCtx);
    if (emitted.rep !== 'intent') throw new TypeError('Expected intent value');
  }

  private emitExitViaFlush(status: number): void {
    this.code.i32Const(status);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitStatus);
    this.code.u8(OP_BR);
    this.code.u32(this.controlStack.length - 1);
  }

  emitShard(entries: readonly EntryMeta[], orderedPcsSorted: readonly number[]): Uint8Array {
    void orderedPcsSorted;
    this.pcToOrderedIndex.clear();
    for (let i = 0; i < entries.length; i++) {
      this.pcToOrderedIndex.set(entries[i]!.entry.pcValue, i);
    }
    // Initialize shard-level lTime, lFlags, lPc and read states into Wasm locals
    this.code.i32Const(HEADER_TIME_OFFSET);
    this.code.f64Load(0, 3);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lTime);

    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);

    this.code.i32Const(STATUS_ERROR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitStatus);

    this.code.u8(OP_LOCAL_GET);
    this.code.u32(0); // param pc
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lPc);

    if (this.lEnterTracePc >= 0) {
      this.code.i32Const(HEADER_LAST_SHARD_OFFSET);
      this.code.i32Load(0, 2);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpI32);
      this.code.i32Const(this.layout.shardFlagsOffset);
      this.code.u8(OP_I32_ADD);
      this.code.i32Load8U(0, 0);
      this.code.i32Const(SHARD_FLAG_HAS_TRACE);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(0); // param pc
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lEnterTracePc);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpI32);
      this.code.i32Const(4);
      this.code.u8(OP_I32_SHL);
      this.code.i32Const(this.layout.traceMaskBaseOffset);
      this.code.u8(OP_I32_ADD);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTmpI32);
      for (let w = 0; w < this.lTraceMask.length; w++) {
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.i32Load(w * 4, 2);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lTraceMask[w]!);
      }
      this.popControl();
    }

    this.emitLoadCheckedStates(this.readLocalIndices, 'entry');

    this.code.i32Const(-1);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lDispatchIdx);

    const N = entries.length;
    this.code.f64Const(Number.NaN);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lLastDynPc);
    this.code.i32Const(N);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lLastDynIdx);

    // Outer shared flush-and-exit block + dispatch loop
    this.pushControl('block'); // $exit_flush (controlStack[0] -> br target = controlStack.length - 1)
    this.pushControl('loop'); // $loop (controlStack[1] -> br target = controlStack.length - 2)

    // Inside $loop: create [$elapse_slow, $bad_pc, $out_of_shard, $case_N-1, ..., $case_0] then br_table
    this.pushControl('block'); // $elapse_slow (controlStack[2] -> br target = controlStack.length - 3)
    this.pushControl('block'); // $bad_pc (controlStack[3] -> br target = controlStack.length - 4)
    this.pushControl('block'); // $out_of_shard (target index = N)
    for (let i = N - 1; i >= 0; i--) {
      this.pushControl('block'); // $case_i (target index = i)
    }

    // Binary search tree over sorted PCs -> $dispatchIdx in 0..N (skipped on static in-shard edges)
    const sorted = entries
      .map((meta, orderedIndex) => ({ pc: meta.entry.pcValue, orderedIndex }))
      .sort((a, b) => a.pc - b.pc);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDispatchIdx);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.pushControl('if');
    if (sorted.length > 2) {
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lPc);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lLastDynPc);
      this.code.u8(OP_F64_EQ);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lLastDynIdx);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lDispatchIdx);
      this.emitElse();
      this.emitPcDispatchSearch(sorted, 0, sorted.length - 1, N);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lPc);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lLastDynPc);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lDispatchIdx);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lLastDynIdx);
      this.popControl();
    } else {
      this.emitPcDispatchSearch(sorted, 0, sorted.length - 1, N);
    }
    this.popControl();

    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDispatchIdx);
    this.code.u8(OP_BR_TABLE);
    this.code.u32(N); // vec length
    for (let i = 0; i < N; i++) this.code.u32(i);
    this.code.u32(N); // default -> $out_of_shard

    for (let i = 0; i < N; i++) {
      this.popControl(); // ends $case_i block -> lands here when branched to i
      const meta = entries[i]!;
      const fallthroughPc = i + 1 < N ? entries[i + 1]!.entry.pcValue : undefined;
      this.emitEntryCase(meta, i, fallthroughPc, i === N - 1);
    }

    this.popControl(); // ends $out_of_shard
    this.emitExitViaFlush(STATUS_PC);

    this.popControl(); // ends $bad_pc (lTmpF64 holds non-finite PC)
    this.emitFullSyncOut();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpF64);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.checkPc);
    this.code.u8(OP_DROP);
    this.emitExitViaFlush(STATUS_PC);

    this.popControl(); // ends $elapse_slow
    this.emitSharedElapseSlow();

    this.popControl(); // ends $loop
    this.popControl(); // ends $exit_flush

    // Shared exit flush epilogue reached by $exit_flush
    this.emitFullSyncOut();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitStatus);
    this.code.i32Const(STATUS_RELOAD_FALLBACK);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.i32Const(HEADER_RET_PC_OFFSET);
    this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
    this.code.f64Load(0, 3);
    this.code.f64Store(0, 3);
    this.emitElse();
    this.code.i32Const(HEADER_RET_PC_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lPc);
    this.code.f64Store(0, 3);
    this.popControl();
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitStatus);
    this.code.i32Store(0, 2);
    this.code.u8(OP_RETURN);

    return new Uint8Array(0);
  }

  private emitPcDispatchSearch(
    sorted: readonly { readonly pc: number; readonly orderedIndex: number }[],
    lo: number,
    hi: number,
    missIdx: number,
  ): void {
    if (lo === hi) {
      const item = sorted[lo]!;
      this.code.i32Const(item.orderedIndex);
      this.code.i32Const(missIdx);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lPc);
      this.code.f64Const(item.pc);
      this.code.u8(OP_F64_EQ);
      this.code.u8(OP_SELECT);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lDispatchIdx);
      return;
    }
    const mid = (lo + hi) >>> 1;
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lPc);
    this.code.f64Const(sorted[mid]!.pc);
    this.code.u8(OP_F64_LE);
    this.pushControl('if');
    this.emitPcDispatchSearch(sorted, lo, mid, missIdx);
    this.emitElse();
    this.emitPcDispatchSearch(sorted, mid + 1, hi, missIdx);
    this.popControl();
  }

  private emitEntryCase(
    meta: EntryMeta,
    entryIndex: number,
    fallthroughPc: number | undefined,
    isLastCase: boolean,
  ): void {
    this.resetEntryLocals();
    this.pushLocalScope();
    this.countEntrySsaUses(meta);
    this.trackingSsaUses = true;
    try {
      this.emitEntryCaseBody(meta, entryIndex, fallthroughPc, isLastCase);
    } finally {
      this.trackingSsaUses = false;
      this.popLocalScope();
    }
  }

  private emitEntryCaseBody(
    meta: EntryMeta,
    entryIndex: number,
    fallthroughPc: number | undefined,
    isLastCase: boolean,
  ): void {
    this.dirtyStates.clear();
    this.checkedBarrierStates.clear();
    this.pendingBarrierStates.clear();
    this.exitDepthTarget = -1;
    this.elseDepth = 0;

    const { entry, source, fold: foldCtx } = meta;
    const { binding } = this.collector;
    const pcLocal = this.collector.stateLocalMap.get(binding.pc.index)!;

    const traceWord = entryIndex >>> 5;
    if (this.lEnterTracePc >= 0 && traceWord < this.lTraceMask.length) {
      const traceBit = 1 << (entryIndex & 31);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTraceMask[traceWord]!);
      this.code.i32Const(traceBit);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lEnterTracePc);
      this.code.f64Const(entry.pcValue);
      this.code.u8(OP_F64_NE);
      this.pushControl('if');
      this.code.f64Const(entry.pcValue);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lPc);
      this.emitExitViaFlush(STATUS_PC);
      this.popControl();

      this.code.f64Const(Number.NaN);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lEnterTracePc);
      this.popControl();
    }

    // 1. Entry barriers (BS/BM)
    for (const [word, mask] of meta.barrierStates) {
      if (word >= this.layout.bsWords) continue;
      this.code.i32Const(this.layout.bsBaseOffset + word * 4);
      this.code.i32Load(0, 2);
      this.code.i32Const(mask);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.emitExitViaFlush(STATUS_FALLBACK);
      this.popControl();
    }
    for (const [word, mask] of meta.barrierMemories) {
      if (word >= this.layout.bmWords) continue;
      this.code.i32Const(this.layout.bmBaseOffset + word * 4);
      this.code.i32Load(0, 2);
      this.code.i32Const(mask);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.emitExitViaFlush(STATUS_FALLBACK);
      this.popControl();
    }

    // 2. Delay-loop folding guard
    if (meta.delay !== undefined) {
      const d = meta.delay;
      const counterLocal = this.collector.stateLocalMap.get(d.counter)!;
      const counterState = this.lState[counterLocal]!;
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(counterState);
      this.code.f64Const(1);
      this.code.u8(OP_F64_GT);
      this.pushControl('if');
      // rounds = min(counter - 1, floor((deadline - shardTime) / cycles))
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(counterState);
      this.code.f64Const(1);
      this.code.u8(OP_F64_SUB);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(1); // deadline
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTime);
      this.code.u8(OP_F64_SUB);
      this.code.f64Const(d.cycles);
      this.code.u8(OP_F64_DIV);
      this.code.u8(OP_F64_FLOOR);
      // JS Math.min(a, NaN) -> NaN, Math.min(NaN, b) -> NaN (Wasm f64.min matches!)
      this.code.u8(0xa4); // f64.min
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lRounds);

      if (d.pending !== undefined) {
        const activeLocal = this.collector.stateLocalMap.get(d.pending.active)!;
        const periodLocal = this.collector.stateLocalMap.get(d.pending.period)!;
        const stateLocal = this.collector.stateLocalMap.get(d.pending.state)!;
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lState[activeLocal]!);
        if (this.collector.stateKinds[activeLocal] !== STATE_KIND_BOOL) {
          this.code.f64Const(0);
          this.code.u8(OP_F64_NE);
        }
        this.pushControl('if');
        // remaining = max(0, period - state)
        this.code.f64Const(0);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lState[periodLocal]!);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lState[stateLocal]!);
        this.code.u8(OP_F64_SUB);
        this.code.u8(0xa5); // f64.max
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.f64Const(0);
        this.code.u8(OP_F64_GT);
        this.pushControl('if', VAL_F64);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.f64Const(1);
        this.code.u8(OP_F64_SUB);
        this.code.f64Const(d.cycles);
        this.code.u8(OP_F64_DIV);
        this.code.u8(OP_F64_FLOOR);
        this.emitElse();
        this.code.f64Const(0);
        this.popControl();
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lRounds);
        this.code.u8(0xa4); // f64.min
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lRounds);
        this.popControl();
      }

      // if (rounds > 0)
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lRounds);
      this.code.f64Const(0);
      this.code.u8(OP_F64_GT);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTime);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lRounds);
      this.code.f64Const(d.cycles);
      this.code.u8(OP_F64_MUL);
      this.code.u8(OP_F64_ADD);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTime);
      this.code.f64Const(MAX_TIME);
      this.code.u8(OP_F64_GT);
      this.pushControl('if');
      this.emitFullSyncOut();
      this.code.u8(OP_CALL);
      this.code.u32(this.imports.throwTimeRange);
      this.popControl();

      this.code.u8(OP_LOCAL_GET);
      this.code.u32(counterState);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lRounds);
      this.code.u8(OP_F64_SUB);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(counterState);
      this.emitMarkStateDirty(counterLocal);

      if (d.pending !== undefined) {
        const stateLocal = this.collector.stateLocalMap.get(d.pending.state)!;
        const pState = this.lState[stateLocal]!;
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(pState);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lRounds);
        this.code.f64Const(d.cycles);
        this.code.u8(OP_F64_MUL);
        this.code.u8(OP_F64_ADD);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(pState);
        this.emitMarkStateDirty(stateLocal);
      }
      this.popControl();

      // if (shardTime >= deadline) { shardTime = deadline; return "deadline"; }
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTime);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(1); // deadline
      this.code.u8(OP_F64_GE);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(1);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lTime);
      this.emitExitViaFlush(STATUS_DEADLINE);
      this.popControl();
      this.popControl();
    }

    // 3. Implicit PC write
    this.code.f64Const(entry.nextPcValue);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lState[pcLocal]!);
    this.emitMarkStateDirty(pcLocal);
    this.dirtyStates.add(binding.pc.index);

    // 4. Emit body operations
    if (source.hasBranchRedirect) {
      const ops = source.operations;
      const tail = ops[ops.length - 1]!;
      this.exitDepthTarget = this.controlStack.length;
      this.pushControl('block'); // $exit_redirect
      for (let idx = 0; idx < ops.length; idx++) {
        const op = ops[idx]!;
        if (source.deadOps.has(op)) continue;
        if (op.kind === 'elapse') {
          this.emitFlushPendingBarriers();
          this.emitAsF64(op.duration, foldCtx);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lExitDur);
        } else {
          this.emitOperation(op, meta);
        }
      }
      this.emitFlushPendingBarriers();
      this.popControl(); // $exit_redirect
      this.exitDepthTarget = -1;

      const dynamic = tail.kind === 'elapse' ? !foldCtx.constants.has(tail.duration) : true;
      this.emitElapseBranchToSlow(meta, dynamic);
      return;
    }

    let terminated: 'elapse' | 'stop' | undefined;
    let dynamicDur = false;
    let zeroDur = false;
    let staticDur = 0;
    for (const op of source.operations) {
      if (source.deadOps.has(op)) continue;
      if (op.kind === 'elapse') {
        this.emitFlushPendingBarriers();
        const foldedDur = foldCtx.constants.get(op.duration);
        if (typeof foldedDur === 'number') {
          if (foldedDur === 0) {
            zeroDur = true;
          } else {
            staticDur = foldedDur;
          }
        } else {
          dynamicDur = true;
          this.emitAsF64(op.duration, foldCtx);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lExitDur);
        }
        terminated = 'elapse';
      } else if (op.kind === 'redirect') {
        this.emitFlushPendingBarriers();
        this.emitRedirectTargetAndPc(op.target, meta);
        const foldedDur = foldCtx.constants.get(op.delay);
        if (typeof foldedDur === 'number') {
          if (foldedDur === 0) {
            zeroDur = true;
          } else {
            staticDur = foldedDur;
          }
        } else {
          dynamicDur = true;
          this.emitAsF64(op.delay, foldCtx);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lExitDur);
        }
        terminated = 'elapse';
      } else if (op.kind === 'yield') {
        this.emitFlushPendingBarriers();
        zeroDur = true;
        terminated = 'elapse';
      } else if (op.kind === 'stop') {
        this.emitFlushPendingBarriers();
        terminated = 'stop';
        break;
      } else {
        this.emitOperation(op, meta);
      }
    }
    this.emitFlushPendingBarriers();

    if (terminated === 'stop') {
      this.emitExitViaFlush(STATUS_STOPPED);
      return;
    }

    if (!zeroDur) {
      if (dynamicDur) {
        this.emitElapseBranchToSlow(meta, true);
      } else {
        this.emitStaticElapseFastOrSlow(meta, staticDur, fallthroughPc, isLastCase);
      }
      return;
    } else {
      // Zero-duration checkpoint: stopAfterInstruction returns "invalidated" directly (no checkpoint).
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lFlags);
      this.code.i32Const(FLAG_STOP_AFTER);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.emitExitViaFlush(STATUS_INVALIDATED);
      this.popControl();

      this.emitTrySettleFusedWasm();

      // if (fusedPending && !settleFusedFull(shardTime)) flags |= FLAG_PUBLISH_PENDING
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lFlags);
      this.code.i32Const(FLAG_FUSED_PENDING);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.emitFullSyncOut();
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTime);
      this.code.u8(OP_CALL);
      this.code.u32(this.imports.settleFusedFull);
      this.code.i32Const(0);
      this.code.u8(OP_I32_LT_S);
      this.pushControl('if');
      this.code.i32Const(HEADER_RET_PC_OFFSET);
      this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
      this.code.f64Load(0, 3);
      this.code.f64Store(0, 3);
      this.code.i32Const(HEADER_STATUS_OFFSET);
      this.code.i32Const(STATUS_RELOAD_FALLBACK);
      this.code.i32Store(0, 2);
      this.code.u8(OP_RETURN);
      this.popControl();
      this.emitHeaderSyncIn(true);
      this.emitZeroDirtyWords();
      this.emitZeroPinCache();
      this.emitLoadCheckedStates(this.readLocalIndices, 'mid');
      this.popControl();

      // if (publishPending && finishCheckpoint(deadline, false) !== true) return "invalidated" / reload
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lFlags);
      this.code.i32Const(FLAG_PUBLISH_PENDING);
      this.code.u8(OP_I32_AND);
      this.pushControl('if');
      this.emitFullSyncOut();
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(1);
      this.code.i32Const(0);
      this.code.u8(OP_CALL);
      this.code.u32(this.imports.finishCheckpoint);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpI32);
      this.code.i32Const(0);
      this.code.u8(OP_I32_LE_S);
      this.pushControl('if');
      this.code.i32Const(HEADER_RET_PC_OFFSET);
      this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
      this.code.f64Load(0, 3);
      this.code.f64Store(0, 3);
      this.code.i32Const(HEADER_STATUS_OFFSET);
      this.code.i32Const(STATUS_RELOAD_FALLBACK);
      this.code.i32Const(STATUS_INVALIDATED);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpI32);
      this.code.i32Const(0);
      this.code.u8(OP_I32_LT_S);
      this.code.u8(OP_SELECT);
      this.code.i32Store(0, 2);
      this.code.u8(OP_RETURN);
      this.popControl();
      this.emitHeaderSyncIn(true);
      this.emitZeroDirtyWords();
      this.emitZeroPinCache();
      this.emitLoadCheckedStates(this.readLocalIndices, 'mid');
      this.popControl();
    }

    this.emitStepFinishNext(meta, fallthroughPc, isLastCase);
  }

  private emitRedirectTargetAndPc(targetId: number, meta: EntryMeta): void {
    const pcLocal = this.collector.stateLocalMap.get(this.collector.binding.pc.index)!;
    this.emitAsF64(targetId, meta.fold);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpF64);
    // Finite check: x - x == 0.0 checks finite without trapping NaN/Inf!
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpF64);
    this.code.u8(OP_F64_SUB);
    this.code.f64Const(0);
    this.code.u8(OP_F64_NE);
    this.code.u8(OP_BR_IF);
    this.code.u32(this.controlStack.length - 4); // $bad_pc

    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpF64);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lState[pcLocal]!);
    if (!this.dirtyStates.has(this.collector.binding.pc.index)) {
      this.emitMarkStateDirty(pcLocal);
      this.dirtyStates.add(this.collector.binding.pc.index);
    }
  }

  private emitElapseBranchToSlow(meta: EntryMeta, dynamic: boolean): void {
    this.code.i32Const(meta.resumeId);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lResumeId);
    this.code.i32Const(dynamic ? 1 : 0);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lElapseDyn);
    this.code.i32Const(meta.writesDynamicPc ? 1 : 0);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lCheckPcFlag);
    this.code.u8(OP_BR);
    this.code.u32(this.controlStack.length - 3); // $elapse_slow
  }

  private emitStaticElapseFastOrSlow(
    meta: EntryMeta,
    dur: number,
    fallthroughPc: number | undefined,
    isLastCase: boolean,
  ): void {
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.f64Const(dur);
    this.code.u8(OP_F64_ADD);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(1); // deadline
    this.code.u8(OP_F64_LT);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.f64Const(MAX_TIME);
    this.code.u8(OP_F64_LE);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_I32_EQZ);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lTime);
    this.emitStepFinishNext(meta, fallthroughPc, isLastCase);
    this.emitElse();
    this.code.f64Const(dur);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitDur);
    this.emitElapseBranchToSlow(meta, false);
    this.popControl();
  }

  /**
   * Try settling a pending fused net inside the Wasm bridge before falling back to JS.
   * Leaves `FLAG_FUSED_PENDING` set on return value `1` (bailout/fallback) so the caller's
   * `settleFusedFull` slow path executes losslessly.
   */
  private emitTrySettleFusedWasm(): void {
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING | FLAG_HAS_WASM_BRIDGE);
    this.code.u8(OP_I32_AND);
    this.code.i32Const(FLAG_FUSED_PENDING | FLAG_HAS_WASM_BRIDGE);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.settleFusedWasm);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(~FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(2);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(~FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.i32Const(FLAG_PUBLISH_PENDING);
    this.code.u8(OP_I32_OR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.code.u8(OP_BR_IF);
    this.code.u32(this.controlStack.length - 1);
    this.popControl();
    this.popControl();
    this.popControl();
  }

  private emitSharedElapseSlow(): void {
    const pcLocal = this.collector.stateLocalMap.get(this.collector.binding.pc.index)!;
    // 1. If lElapseDyn !== 0: !(trunc(d) == d && d >= 0 && d <= MAX_TIME) -> checkDuration(d)
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lElapseDyn);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.u8(OP_F64_TRUNC);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.u8(OP_F64_EQ);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.f64Const(0);
    this.code.u8(OP_F64_GE);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.f64Const(MAX_TIME);
    this.code.u8(OP_F64_LE);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_I32_EQZ);
    this.pushControl('if');
    this.emitFullSyncOut();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.checkDuration);
    this.code.u8(OP_DROP);
    this.popControl();
    this.popControl();

    // 2. due = shardTime + dur
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lExitDur);
    this.code.u8(OP_F64_ADD);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lDue);
    this.code.f64Const(MAX_TIME);
    this.code.u8(OP_F64_GT);
    this.pushControl('if');
    this.emitFullSyncOut();
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.throwTimeRange);
    this.popControl();

    // 3. Hot fused-settle path: if (((flags & (FLAG_PUBLISH | FLAG_FUSED)) === FLAG_FUSED) && due < deadline)
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.i32Const(FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_EQ);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(1); // deadline
    this.code.u8(OP_F64_LT);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_HAS_WASM_BRIDGE);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.settleFusedWasm);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(~FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(2);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(~FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.i32Const(FLAG_PUBLISH_PENDING);
    this.code.u8(OP_I32_OR);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.code.u8(OP_BR_IF);
    this.code.u32(this.controlStack.length - 1);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_STOP_AFTER);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.settleFusedFast);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.code.u8(OP_BR_IF);
    this.code.u32(this.controlStack.length - 1);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.popControl();
    this.popControl();
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_STOP_AFTER);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.settleFusedFast);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32B);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.code.u8(OP_BR_IF);
    this.code.u32(this.controlStack.length - 1);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32B);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lFlags);
    this.popControl();
    this.popControl();

    // 4. if ((flags & (FLAG_PUBLISH | FLAG_FUSED)) || due >= deadline) -> pauseInline; else time = due
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(1);
    this.code.u8(OP_F64_GE);
    this.code.u8(OP_I32_OR);
    this.pushControl('if');
    this.emitFullSyncOut();
    this.code.i32Const(HEADER_DUE_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.f64Store(0, 3);

    this.code.u8(OP_LOCAL_GET);
    this.code.u32(1); // deadline
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lResumeId);
    // positive: lElapseDyn ? (lDue > lTime) : 1
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_F64_GT);
    this.code.i32Const(1);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lElapseDyn);
    this.code.u8(OP_SELECT);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.pauseInline);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32);
    this.code.i32Const(0);
    this.code.u8(OP_I32_NE);
    this.pushControl('if');
    this.code.i32Const(HEADER_RET_PC_OFFSET);
    this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
    this.code.f64Load(0, 3);
    this.code.f64Store(0, 3);
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32);
    this.code.i32Store(0, 2);
    this.code.u8(OP_RETURN);
    this.popControl();
    this.emitHeaderSyncIn(true);
    this.emitZeroDirtyWords();
    this.emitZeroPinCache();
    this.emitLoadCheckedStates(this.readLocalIndices, 'mid');
    this.emitElse();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lDue);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lTime);
    this.popControl();

    // 5. If lElapseDyn !== 0: handle residual FLAG_FUSED_PENDING / FLAG_PUBLISH_PENDING
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lElapseDyn);
    this.pushControl('if');
    this.emitTrySettleFusedWasm();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_FUSED_PENDING);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.emitFullSyncOut();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTime);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.settleFusedFull);
    this.code.i32Const(0);
    this.code.u8(OP_I32_LT_S);
    this.pushControl('if');
    this.code.i32Const(HEADER_RET_PC_OFFSET);
    this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
    this.code.f64Load(0, 3);
    this.code.f64Store(0, 3);
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.i32Const(STATUS_RELOAD_FALLBACK);
    this.code.i32Store(0, 2);
    this.code.u8(OP_RETURN);
    this.popControl();
    this.emitHeaderSyncIn(true);
    this.emitZeroDirtyWords();
    this.emitZeroPinCache();
    this.emitLoadCheckedStates(this.readLocalIndices, 'mid');
    this.popControl();

    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Const(FLAG_PUBLISH_PENDING);
    this.code.u8(OP_I32_AND);
    this.pushControl('if');
    this.emitExitViaFlush(STATUS_INVALIDATED);
    this.popControl();
    this.popControl();

    // 6. Load lPc = lState[pcLocal] and check finite if lCheckPcFlag
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lState[pcLocal]!);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lPc);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lCheckPcFlag);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lPc);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lPc);
    this.code.u8(OP_F64_SUB);
    this.code.f64Const(0);
    this.code.u8(OP_F64_NE);
    this.pushControl('if');
    this.emitFullSyncOut();
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lPc);
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.checkPc);
    this.code.u8(OP_DROP);
    this.popControl();
    this.popControl();

    // 7. Reset dispatch cache and br $loop
    this.code.i32Const(-1);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lDispatchIdx);
    this.code.u8(OP_BR);
    this.code.u32(this.controlStack.length - 2);
  }

  private emitStepFinishNext(
    meta: EntryMeta,
    fallthroughPc: number | undefined,
    isLastCase: boolean,
  ): void {
    if (!meta.writesDynamicPc && !meta.hasStateReloadOp) {
      const staticNext = meta.entry.nextPcValue;
      if (fallthroughPc !== undefined && !isLastCase && staticNext === fallthroughPc) {
        return;
      }
      const targetIdx = this.pcToOrderedIndex.get(staticNext);
      this.code.f64Const(staticNext);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lPc);
      if (targetIdx === undefined) {
        this.emitExitViaFlush(STATUS_PC);
        return;
      }
      this.code.i32Const(targetIdx);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lDispatchIdx);
      this.code.u8(OP_BR);
      this.code.u32(this.controlStack.length - 2);
      return;
    }

    const pcLocal = this.collector.stateLocalMap.get(this.collector.binding.pc.index)!;
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lState[pcLocal]!);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lPc);

    if (meta.writesDynamicPc) {
      // Finite PC check: (pc - pc) != 0 -> branch to shared $bad_pc (with lTmpF64 = pc)
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpF64);
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lPc);
      this.code.u8(OP_F64_SUB);
      this.code.f64Const(0);
      this.code.u8(OP_F64_NE);
      this.code.u8(OP_BR_IF);
      this.code.u32(this.controlStack.length - 4); // $bad_pc
    } else {
      this.code.u8(OP_DROP);
    }

    this.code.i32Const(-1);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lDispatchIdx);
    if (fallthroughPc !== undefined && !isLastCase) {
      // If pc !== fallthroughPc, jump to $loop; otherwise fall directly into next case.
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lPc);
      this.code.f64Const(fallthroughPc);
      this.code.u8(OP_F64_NE);
      this.code.u8(OP_BR_IF);
      this.code.u32(this.controlStack.length - 2);
    } else {
      // Always jump to $loop
      this.code.u8(OP_BR);
      this.code.u32(this.controlStack.length - 2);
    }
  }

  private emitOperation(op: OperationIR, meta: EntryMeta): void {
    const { source, fold: foldCtx } = meta;
    if (!this.helperMode || this.useSourceLiveness) {
      if (source.deadOps.has(op)) return;
      if ('result' in op && !isValueUsed(source.usedValues, op.result) && isPureEliminableOp(op)) {
        return;
      }
    }

    if (
      op.kind !== 'read' &&
      op.kind !== 'write' &&
      op.kind !== 'constant' &&
      op.kind !== 'unary' &&
      op.kind !== 'binary' &&
      op.kind !== 'numeric' &&
      op.kind !== 'refEqual' &&
      op.kind !== 'now' &&
      op.kind !== 'local' &&
      op.kind !== 'localRead' &&
      op.kind !== 'localWrite' &&
      op.kind !== 'combineIntents' &&
      op.kind !== 'field' &&
      op.kind !== 'isNone' &&
      op.kind !== 'nonNull' &&
      op.kind !== 'optional'
    ) {
      this.emitFlushPendingBarriers();
    }

    // Check if statically folded first!
    if ('result' in op) {
      const folded = foldCtx.constants.get(op.result);
      if (typeof folded === 'number') {
        this.setValue(op.result, { rep: 'f64', localIndex: -1, constNum: folded });
        return;
      }
      if (typeof folded === 'boolean') {
        this.setValue(op.result, { rep: 'bool', localIndex: -1, constBool: folded });
        return;
      }
      const cb = foldCtx.constBools.get(op.result);
      if (cb !== undefined) {
        this.setValue(op.result, { rep: 'bool', localIndex: -1, constBool: cb });
        return;
      }
      if (
        op.kind === 'constant' &&
        (op.constant.kind === 'string' || op.constant.kind === 'enum')
      ) {
        return;
      }
      if (
        (op.kind === 'readSample' && !foldCtx.dynamicSamplePins.has(op.result)) ||
        (op.kind === 'field' && !foldCtx.dynamicPinLevels.has(op.result)) ||
        op.kind === 'isNone' ||
        op.kind === 'nonNull' ||
        op.kind === 'optional'
      ) {
        return;
      }
    }

    switch (op.kind) {
      case 'parameter': {
        if (!this.helperMode) throw new TypeError(`Unsupported Wasm op: ${op.kind}`);
        const pKind = this.helperParamKinds![op.index]!;
        this.setValue(op.result, {
          rep: pKind === STATE_KIND_BOOL ? 'bool' : 'f64',
          localIndex: op.index,
        });
        return;
      }
      case 'constant':
        // Number & bool already folded above
        return;
      case 'refEqual':
        this.setValue(op.result, {
          rep: 'bool',
          localIndex: -1,
          constBool:
            op.left.kind !== 'parameter' &&
            op.right.kind !== 'parameter' &&
            op.left.name === op.right.name,
        });
        return;
      case 'readSample': {
        const pinIdx = foldCtx.dynamicSamplePins.get(op.result);
        if (pinIdx === undefined) return;
        this.code.i32Const(pinIdx);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.readPinLevel);
        this.bindComputed(op.result, 'i32_u');
        return;
      }
      case 'field': {
        if (!foldCtx.dynamicPinLevels.has(op.result)) return;
        this.emitValueOnStack(op.value, foldCtx);
        this.bindComputed(op.result, 'i32_u');
        return;
      }
      case 'now':
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTime);
        this.bindComputed(op.result, 'f64');
        return;
      case 'read': {
        const slot = this.collector.binding.states.get(op.name)!;
        if (this.helperMode) {
          const isBool = op.type.kind === 'bool';
          const expectedTag = isBool ? STATE_TAG_BOOL : STATE_TAG_NUMBER;
          this.code.i32Const(this.layout.stateTagsOffset + slot);
          this.code.i32Load8U(0, 0);
          this.code.i32Const(expectedTag);
          this.code.u8(OP_I32_NE);
          this.pushControl('if');
          this.code.i32Const(STATUS_RELOAD_FALLBACK);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lExitStatus);
          this.code.u8(OP_BR);
          this.code.u32(this.controlStack.length - 1);
          this.popControl();

          this.code.i32Const(STATE_BASE_OFFSET + slot * 8);
          this.code.f64Load(0, 3);
          if (isBool) {
            this.code.f64Const(0);
            this.code.u8(OP_F64_NE);
            this.bindComputed(op.result, 'bool');
          } else {
            this.bindComputed(op.result, 'f64');
          }
          return;
        }
        const localIdx = this.collector.stateLocalMap.get(slot)!;
        const sk = this.collector.stateKinds[localIdx]!;
        const rep: ValRep =
          sk === STATE_KIND_BOOL
            ? 'bool'
            : sk === STATE_KIND_U32
              ? 'i32_u'
              : sk === STATE_KIND_I32 || sk === STATE_KIND_BITS32
                ? 'i32_s'
                : 'f64';
        if (!meta.writtenStateSlots.has(slot) && !meta.hasStateReloadOp) {
          this.setValue(op.result, { rep, localIndex: this.lState[localIdx]! });
          return;
        }
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lState[localIdx]!);
        this.bindComputed(op.result, rep);
        return;
      }
      case 'write': {
        const slot = this.collector.binding.states.get(op.name)!;
        if (this.helperMode) {
          const isBool = this.helperValueKinds?.get(op.value) === STATE_KIND_BOOL;
          this.code.i32Const(STATE_BASE_OFFSET + slot * 8);
          if (isBool) {
            this.emitAsBool(op.value, foldCtx);
            this.code.u8(OP_F64_CONVERT_I32_U);
          } else {
            this.emitAsF64(op.value, foldCtx);
          }
          this.code.f64Store(0, 3);
          this.code.i32Const(this.layout.stateTagsOffset + slot);
          this.code.i32Const(isBool ? STATE_TAG_BOOL : STATE_TAG_NUMBER);
          this.code.i32Store8(0, 0);
          if (!this.dirtyStates.has(slot)) {
            const w = slot >>> 5;
            const bit = 1 << (slot & 31);
            const dirtyOff = this.layout.dirtyBaseOffset + w * 4;
            this.code.i32Const(dirtyOff);
            this.code.i32Const(dirtyOff);
            this.code.i32Load(0, 2);
            this.code.i32Const(bit);
            this.code.u8(OP_I32_OR);
            this.code.i32Store(0, 2);
            this.dirtyStates.add(slot);
          }
          if (tracksEntryBlockedState(this.collector.binding, op.name)) {
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lFlags);
            this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_STOP_AFTER);
            this.code.u8(OP_I32_OR);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(this.lFlags);
          } else if (!this.checkedBarrierStates.has(slot)) {
            const word = slot >>> 5;
            if (word < this.layout.bsWords) {
              const mask = (1 << (slot & 31)) >>> 0;
              this.code.i32Const(this.layout.bsBaseOffset + word * 4);
              this.code.i32Load(0, 2);
              this.code.i32Const(mask);
              this.code.u8(OP_I32_AND);
              this.pushControl('if');
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.i32Const(FLAG_PUBLISH_PENDING);
              this.code.u8(OP_I32_OR);
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(this.lFlags);
              this.popControl();
            }
            this.checkedBarrierStates.add(slot);
          }
          return;
        }
        const localIdx = this.collector.stateLocalMap.get(slot)!;
        const kind = this.collector.stateKinds[localIdx]!;
        if (kind === STATE_KIND_BOOL) {
          this.emitAsBool(op.value, foldCtx);
        } else if (
          kind === STATE_KIND_U32 ||
          kind === STATE_KIND_I32 ||
          kind === STATE_KIND_BITS32
        ) {
          this.emitAsInt32(op.value, foldCtx);
        } else {
          this.emitAsF64(op.value, foldCtx);
        }
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lState[localIdx]!);
        if (!this.dirtyStates.has(slot)) {
          this.emitMarkStateDirty(localIdx);
          this.dirtyStates.add(slot);
        }
        if (tracksEntryBlockedState(this.collector.binding, op.name)) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lFlags);
          this.code.i32Const(FLAG_PUBLISH_PENDING | FLAG_STOP_AFTER);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lFlags);
        } else if (!this.checkedBarrierStates.has(slot)) {
          const word = slot >>> 5;
          const mask = (1 << (slot & 31)) >>> 0;
          this.pendingBarrierStates.set(
            word,
            ((this.pendingBarrierStates.get(word) ?? 0) | mask) >>> 0,
          );
          this.checkedBarrierStates.add(slot);
        }
        return;
      }
      case 'unary': {
        if (op.operator === 'not') {
          this.emitAsBool(op.value, foldCtx);
          this.code.u8(OP_I32_EQZ);
          this.bindComputed(op.result, 'bool');
        } else if (op.operator === 'bitNot') {
          this.emitAsInt32(op.value, foldCtx);
          this.code.i32Const(-1);
          this.code.u8(OP_I32_XOR);
          this.bindComputed(op.result, 'i32_s');
        } else if (op.operator === 'negate') {
          this.emitAsF64(op.value, foldCtx);
          this.code.u8(OP_F64_NEG);
          this.bindComputed(op.result, 'f64');
        } else if (op.operator === 'positive') {
          this.emitAsF64(op.value, foldCtx);
          this.bindComputed(op.result, 'f64');
        }
        return;
      }
      case 'binary': {
        this.emitBinaryOp(op.result, op.operator, op.left, op.right, foldCtx);
        return;
      }
      case 'numeric': {
        this.emitNumericOp(op.result, op.builtin, op.args, foldCtx);
        return;
      }
      case 'local': {
        const isBool = op.type.kind === 'bool';
        const wLocal = this.allocLocal(isBool ? VAL_I32 : VAL_F64);
        const kind = isBool ? STATE_KIND_BOOL : STATE_KIND_NUMBER;
        this.locals.set(op.local, { localIndex: wLocal, kind });
        if (isBool) this.emitAsBool(op.initial, foldCtx);
        else this.emitAsF64(op.initial, foldCtx);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(wLocal);
        return;
      }
      case 'localRead': {
        const info = this.locals.get(op.local)!;
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(info.localIndex);
        this.bindComputed(op.result, info.kind === STATE_KIND_BOOL ? 'bool' : 'f64');
        return;
      }
      case 'localWrite': {
        const info = this.locals.get(op.local)!;
        if (info.kind === STATE_KIND_BOOL) this.emitAsBool(op.value, foldCtx);
        else this.emitAsF64(op.value, foldCtx);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(info.localIndex);
        return;
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be': {
        const memName = op.memory.kind === 'memory' ? op.memory.name : '';
        const memIdx = this.collector.binding.memories.get(memName)!;
        const size: 1 | 2 | 4 = op.kind === 'load8' ? 1 : op.kind.startsWith('load16') ? 2 : 4;
        const little = op.kind.endsWith('le') ? 1 : 0;
        const dataOff = this.layout.memDataOffsets[memIdx] ?? -1;
        const memLen = this.layout.memLengths[memIdx] ?? 0;
        const emitMirrorLoad = (isConst: boolean, constOff: number, offI32Local: number): void => {
          if (isConst) this.code.i32Const(dataOff + constOff);
          else {
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(offI32Local);
          }
          const argOff = isConst ? 0 : dataOff;
          if (size === 1) this.code.i32Load8U(argOff, 0);
          else if (size === 2) this.code.i32Load16U(argOff, 0);
          else this.code.i32Load(argOff, 0);
        };
        const emitSlowMemLoadFromTop = (): void => {
          this.code.i32Const(size);
          this.code.i32Const(little);
          this.code.u8(OP_CALL);
          this.code.u32(this.imports.memLoad);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(this.lTmpF64);
          this.code.f64Const(0);
          this.code.u8(OP_F64_LT);
          this.code.u8(OP_BR_IF);
          this.code.u32(this.controlStack.length - 1);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpF64);
          this.code.u8(OP_FC_PREFIX);
          this.code.u32(OP_I64_TRUNC_SAT_F64_U);
          this.code.u8(OP_I32_WRAP_I64);
        };

        const foldedOff = this.constNumOf(op.offset, foldCtx);
        const offRep = this.repOf(op.offset, foldCtx);
        const mirrorEligible = (size === 1 || little === 1) && dataOff >= 0 && memLen >= size;
        if (mirrorEligible && foldedOff !== undefined) {
          if (Number.isSafeInteger(foldedOff) && foldedOff >= 0 && foldedOff <= memLen - size) {
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lFlags);
            this.code.i32Const(FLAG_MIRRORS_VALID);
            this.code.u8(OP_I32_AND);
            this.pushControl('if', VAL_I32);
            emitMirrorLoad(true, foldedOff, 0);
            this.emitElse();
            this.code.i32Const(memIdx);
            this.code.f64Const(foldedOff);
            emitSlowMemLoadFromTop();
            this.popControl();
            this.bindComputed(op.result, 'i32_u');
            return;
          }
        } else if (mirrorEligible && (offRep === 'i32_u' || offRep === 'i32_s')) {
          this.pushLocalScope();
          const offI32 = this.allocLocal(VAL_I32);
          this.emitValueOnStack(op.offset, foldCtx);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(offI32);

          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lFlags);
          this.code.i32Const(FLAG_MIRRORS_VALID);
          this.code.u8(OP_I32_AND);
          this.code.i32Const(0);
          this.code.u8(OP_I32_NE);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.i32Const(memLen - size);
          this.code.u8(OP_I32_LE_U);
          this.code.u8(OP_I32_AND);
          this.pushControl('if', VAL_I32);
          emitMirrorLoad(false, 0, offI32);
          this.emitElse();
          this.code.i32Const(memIdx);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.u8(offRep === 'i32_u' ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
          emitSlowMemLoadFromTop();
          this.popControl();
          this.popLocalScope();
          this.bindComputed(op.result, 'i32_u');
          return;
        } else if (mirrorEligible && offRep !== 'bool') {
          this.pushLocalScope();
          const offF64 = this.allocLocal(VAL_F64);
          const offI32 = this.allocLocal(VAL_I32);
          this.emitAsF64(op.offset, foldCtx);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(offF64);

          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lFlags);
          this.code.i32Const(FLAG_MIRRORS_VALID);
          this.code.u8(OP_I32_AND);
          this.code.i32Const(0);
          this.code.u8(OP_I32_NE);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offF64);
          this.code.u8(OP_FC_PREFIX);
          this.code.u32(OP_I32_TRUNC_SAT_F64_U);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(offI32);
          this.code.u8(OP_F64_CONVERT_I32_U);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offF64);
          this.code.u8(OP_F64_EQ);
          this.code.u8(OP_I32_AND);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.i32Const(memLen - size);
          this.code.u8(OP_I32_LE_U);
          this.code.u8(OP_I32_AND);
          this.pushControl('if', VAL_I32);
          emitMirrorLoad(false, 0, offI32);
          this.emitElse();
          this.code.i32Const(memIdx);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offF64);
          emitSlowMemLoadFromTop();
          this.popControl();
          this.popLocalScope();
          this.bindComputed(op.result, 'i32_u');
          return;
        }

        this.code.i32Const(memIdx);
        this.emitAsF64(op.offset, foldCtx);
        emitSlowMemLoadFromTop();
        this.bindComputed(op.result, 'i32_u');
        return;
      }
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be': {
        const memName = op.memory.kind === 'memory' ? op.memory.name : '';
        const memIdx = this.collector.binding.memories.get(memName)!;
        if (tracksCodeWrite(this.collector.binding, memName)) {
          this.emitFullSyncOut();
          const kindIdx = CODE_STORE_KINDS.indexOf(op.kind);
          this.code.i32Const(memIdx);
          this.code.i32Const(kindIdx);
          this.emitAsF64(op.offset, foldCtx);
          this.emitAsF64(op.value, foldCtx);
          this.code.u8(OP_CALL);
          this.code.u32(this.imports.writeCode);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(this.lTmpI32);
          this.code.i32Const(0);
          this.code.u8(OP_I32_LT_S);
          this.code.u8(OP_BR_IF);
          this.code.u32(this.controlStack.length - 1);
          this.emitHeaderSyncIn(!this.helperMode);
          if (this.helperMode) this.dirtyStates.clear();
          return;
        }
        const size: 1 | 2 | 4 = op.kind === 'store8' ? 1 : op.kind.startsWith('store16') ? 2 : 4;
        const little = op.kind.endsWith('le') ? 1 : 0;
        const dataOff = this.layout.memDataOffsets[memIdx] ?? -1;
        const memLen = this.layout.memLengths[memIdx] ?? 0;
        const foldedOff = this.constNumOf(op.offset, foldCtx);
        const foldedVal = this.constNumOf(op.value, foldCtx);
        const offRep = this.repOf(op.offset, foldCtx);
        const valRep = this.repOf(op.value, foldCtx);
        const offConstOk =
          foldedOff !== undefined &&
          Number.isSafeInteger(foldedOff) &&
          foldedOff >= 0 &&
          foldedOff <= memLen - size;
        const valConstOk =
          foldedVal !== undefined &&
          Number.isInteger(foldedVal) &&
          foldedVal >= -2147483648 &&
          foldedVal <= 4294967295;
        const mirrorEligible =
          (size === 1 || little === 1) &&
          dataOff >= 0 &&
          memLen >= size &&
          (foldedOff === undefined || offConstOk) &&
          (foldedVal === undefined || valConstOk) &&
          offRep !== 'bool' &&
          valRep !== 'bool';

        if (!mirrorEligible) {
          this.code.i32Const(memIdx);
          this.emitAsF64(op.offset, foldCtx);
          this.emitAsF64(op.value, foldCtx);
          this.code.i32Const(size);
          this.code.i32Const(little);
          this.code.u8(OP_CALL);
          this.code.u32(this.imports.memStore);
          this.code.u8(OP_LOCAL_TEE);
          this.code.u32(this.lTmpI32B);
          this.code.i32Const(0);
          this.code.u8(OP_I32_LT_S);
          this.code.u8(OP_BR_IF);
          this.code.u32(this.controlStack.length - 1);
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lTmpI32B);
          this.pushControl('if');
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lFlags);
          this.code.i32Const(FLAG_PUBLISH_PENDING);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lFlags);
          this.popControl();
          return;
        }

        this.pushLocalScope();
        let offF64 = -1;
        let offI32 = -1;
        if (foldedOff === undefined) {
          if (offRep === 'i32_u' || offRep === 'i32_s') {
            offI32 = this.allocLocal(VAL_I32);
            this.emitValueOnStack(op.offset, foldCtx);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(offI32);
          } else {
            offF64 = this.allocLocal(VAL_F64);
            offI32 = this.allocLocal(VAL_I32);
            this.emitAsF64(op.offset, foldCtx);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(offF64);
          }
        }

        let valF64 = -1;
        let valI32 = -1;
        let valOkLocal = -1;
        if (foldedVal === undefined) {
          if (valRep === 'i32_u' || valRep === 'i32_s') {
            valI32 = this.allocLocal(VAL_I32);
            this.emitValueOnStack(op.value, foldCtx);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(valI32);
          } else {
            valF64 = this.allocLocal(VAL_F64);
            valI32 = this.allocLocal(VAL_I32);
            valOkLocal = this.allocLocal(VAL_I32);
            this.emitAsF64(op.value, foldCtx);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(valF64);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(valF64);
            this.code.u8(OP_FC_PREFIX);
            this.code.u32(OP_I32_TRUNC_SAT_F64_S);
            this.code.u8(OP_LOCAL_TEE);
            this.code.u32(this.lTmpI32);
            this.code.u8(OP_F64_CONVERT_I32_S);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(valF64);
            this.code.u8(OP_F64_EQ);
            this.pushControl('if');
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lTmpI32);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(valI32);
            this.code.i32Const(1);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(valOkLocal);
            this.emitElse();
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(valF64);
            this.code.u8(OP_FC_PREFIX);
            this.code.u32(OP_I32_TRUNC_SAT_F64_U);
            this.code.u8(OP_LOCAL_TEE);
            this.code.u32(valI32);
            this.code.u8(OP_F64_CONVERT_I32_U);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(valF64);
            this.code.u8(OP_F64_EQ);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(valOkLocal);
            this.popControl();
          }
        }

        // Combined fast-path guard
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lFlags);
        this.code.i32Const(FLAG_MIRRORS_VALID);
        this.code.u8(OP_I32_AND);
        this.code.i32Const(0);
        this.code.u8(OP_I32_NE);
        if (foldedOff === undefined) {
          if (offF64 >= 0) {
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(offF64);
            this.code.u8(OP_FC_PREFIX);
            this.code.u32(OP_I32_TRUNC_SAT_F64_U);
            this.code.u8(OP_LOCAL_TEE);
            this.code.u32(offI32);
            this.code.u8(OP_F64_CONVERT_I32_U);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(offF64);
            this.code.u8(OP_F64_EQ);
            this.code.u8(OP_I32_AND);
          }
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.i32Const(memLen - size);
          this.code.u8(OP_I32_LE_U);
          this.code.u8(OP_I32_AND);
        }
        if (valOkLocal >= 0) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(valOkLocal);
          this.code.u8(OP_I32_AND);
        }

        this.pushControl('if');
        // Fast store directly into mirrored linear memory
        if (foldedOff !== undefined) this.code.i32Const(dataOff + foldedOff);
        else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
        }
        if (foldedVal !== undefined) this.code.i32Const(foldedVal | 0);
        else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(valI32);
        }
        const storeArgOff = foldedOff !== undefined ? 0 : dataOff;
        if (size === 1) this.code.i32Store8(storeArgOff, 0);
        else if (size === 2) this.code.i32Store16(storeArgOff, 0);
        else this.code.i32Store(storeArgOff, 0);

        // Update [dirtyMin, dirtyMax) range and dirty bitmask
        const metaOff = this.layout.memMetaBaseOffset + memIdx * 16;
        this.code.i32Const(metaOff);
        this.code.i32Load(0, 2);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lTmpI32);
        this.code.i32Const(metaOff);
        if (foldedOff !== undefined) this.code.i32Const(foldedOff);
        else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
        }
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        if (foldedOff !== undefined) this.code.i32Const(foldedOff);
        else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
        }
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_I32_LT_S);
        this.code.u8(OP_SELECT);
        this.code.i32Store(0, 2);

        this.code.i32Const(metaOff + 4);
        this.code.i32Load(0, 2);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lTmpI32);
        if (foldedOff !== undefined) this.code.i32Const(foldedOff + size);
        else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.i32Const(size);
          this.code.u8(OP_I32_ADD);
        }
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lTmpI32B);
        this.code.i32Const(metaOff + 4);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32B);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32B);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32);
        this.code.u8(OP_I32_GT_S);
        this.code.u8(OP_SELECT);
        this.code.i32Store(0, 2);

        const memDirtyWordOff = this.layout.memDirtyBaseOffset + (memIdx >>> 5) * 4;
        this.code.i32Const(memDirtyWordOff);
        this.code.i32Const(memDirtyWordOff);
        this.code.i32Load(0, 2);
        this.code.i32Const(1 << (memIdx & 31));
        this.code.u8(OP_I32_OR);
        this.code.i32Store(0, 2);
        this.code.i32Const(HEADER_MEM_ANY_DIRTY_OFFSET);
        this.code.i32Const(1);
        this.code.i32Store(0, 2);

        const bmWord = memIdx >>> 5;
        if (bmWord < this.layout.bmWords) {
          this.code.i32Const(this.layout.bmBaseOffset + bmWord * 4);
          this.code.i32Load(0, 2);
          this.code.i32Const(1 << (memIdx & 31));
          this.code.u8(OP_I32_AND);
          this.pushControl('if');
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(this.lFlags);
          this.code.i32Const(FLAG_PUBLISH_PENDING);
          this.code.u8(OP_I32_OR);
          this.code.u8(OP_LOCAL_SET);
          this.code.u32(this.lFlags);
          this.popControl();
        }

        this.emitElse();
        // Slow fallback via env.memStore
        this.code.i32Const(memIdx);
        if (foldedOff !== undefined) this.code.f64Const(foldedOff);
        else if (offF64 >= 0) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offF64);
        } else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(offI32);
          this.code.u8(offRep === 'i32_u' ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
        }
        if (foldedVal !== undefined) this.code.f64Const(foldedVal);
        else if (valF64 >= 0) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(valF64);
        } else {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(valI32);
          this.code.u8(valRep === 'i32_u' ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
        }
        this.code.i32Const(size);
        this.code.i32Const(little);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.memStore);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpI32B);
        this.code.i32Const(0);
        this.code.u8(OP_I32_LT_S);
        this.code.u8(OP_BR_IF);
        this.code.u32(this.controlStack.length - 1);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpI32B);
        this.pushControl('if');
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lFlags);
        this.code.i32Const(FLAG_PUBLISH_PENDING);
        this.code.u8(OP_I32_OR);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lFlags);
        this.popControl();
        this.popControl();
        this.popLocalScope();
        return;
      }
      case 'resistor': {
        const site = source.resistorSites.get(op);
        if (site !== undefined) {
          this.setValue(op.result, {
            rep: 'intent',
            localIndex: -1,
            constResistorSlot: site.slot,
          });
          return;
        }
        const hostPinIdx = this.collector.hostPinMap.get(op.to.kind === 'pin' ? op.to.name : '')!;
        this.emitFullSyncOut();
        this.code.i32Const(hostPinIdx);
        this.emitAsF64(op.resistance, foldCtx);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTime);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.resistorDyn);
        this.bindComputed(op.result, 'intent');
        return;
      }
      case 'combineIntents': {
        if (op.values.length === 0) {
          this.setValue(op.result, { rep: 'intent', localIndex: -1, emptyIntent: true });
          return;
        }
        if (op.values.length === 1) {
          const single = this.getValue(op.values[0]!);
          if (single !== undefined) {
            this.setValue(op.result, single);
            return;
          }
        }
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.combineDynReset);
        for (const v of op.values) {
          this.emitAsIntent(v, foldCtx);
          this.code.u8(OP_CALL);
          this.code.u32(this.imports.combineDynPush);
        }
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.combineDynFinish);
        this.bindComputed(op.result, 'intent');
        return;
      }
      case 'writeIntent': {
        if (op.pin.kind !== 'pin') return;
        const pinIdx = this.collector.binding.pins?.get(op.pin.name);
        if (validIndex(pinIdx)) {
          const localPin = this.collector.pinLocalMap.get(pinIdx)!;
          const cacheLocal = this.lPinCache[localPin]!;
          const isDead = this.collector.binding.deadPins?.has(op.pin.name) === true;
          const singleWrite = source.singleWritePins.has(op.pin.name) ? 1 : 0;
          const valInfo = this.getValue(op.value);
          const staticHandle = valInfo?.emptyIntent
            ? 0
            : valInfo?.constResistorSlot !== undefined
              ? valInfo.constResistorSlot + 1
              : undefined;

          if (!source.deferPinPublish && !isDead) {
            const emitBridgeOrFastPinWrite = (
              handleIsLocal: boolean,
              handleConst: number,
            ): void => {
              this.pushControl('block'); // $done
              // Hot inline path: use Wasm switched-net bridge when enabled and not customWriteIntent.
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.i32Const(FLAG_HAS_WASM_BRIDGE | FLAG_CUSTOM_WRITE_INTENT);
              this.code.u8(OP_I32_AND);
              this.code.i32Const(FLAG_HAS_WASM_BRIDGE);
              this.code.u8(OP_I32_EQ);
              if (handleIsLocal) {
                this.code.u8(OP_LOCAL_GET);
                this.code.u32(this.lTmpI32);
                this.code.i32Const(0);
                this.code.u8(OP_I32_GE_S);
                this.code.u8(OP_I32_AND);
              }
              this.pushControl('if');
              this.code.i32Const(pinIdx);
              if (handleIsLocal) {
                this.code.u8(OP_LOCAL_GET);
                this.code.u32(this.lTmpI32);
              } else {
                this.code.i32Const(handleConst);
              }
              this.code.i32Const(singleWrite);
              this.code.u8(OP_CALL);
              this.code.u32(this.imports.writePinWasm);
              this.code.u8(OP_LOCAL_TEE);
              this.code.u32(this.lTmpI32B);
              this.code.i32Const(2);
              this.code.u8(OP_I32_LT_S);
              this.pushControl('if');
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.i32Const(FLAG_FUSED_PENDING);
              this.code.u8(OP_I32_OR);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTmpI32B);
              this.code.i32Const(1);
              this.code.u8(OP_I32_EQ);
              this.code.u8(OP_SELECT);
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(this.lFlags);
              this.code.u8(OP_BR);
              this.code.u32(2);
              this.popControl();
              this.popControl();

              // Outlined cold fallback for bridge miss / customWriteIntent / dynamic negative handle.
              this.code.i32Const(pinIdx);
              if (handleIsLocal) {
                this.code.u8(OP_LOCAL_GET);
                this.code.u32(this.lTmpI32);
              } else {
                this.code.i32Const(handleConst);
              }
              this.code.i32Const(singleWrite);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTime);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.u8(OP_CALL);
              this.code.u32(this.imports.writePinFastHelper);
              this.code.u8(OP_LOCAL_TEE);
              this.code.u32(this.lTmpI32B);
              this.code.i32Const(0);
              this.code.u8(OP_I32_LT_S);
              this.code.u8(OP_BR_IF);
              this.code.u32(this.controlStack.length - 1);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTmpI32B);
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(this.lFlags);
              this.popControl();
            };

            if (staticHandle !== undefined) {
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.i32Const(FLAG_CUSTOM_WRITE_INTENT);
              this.code.u8(OP_I32_AND);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(cacheLocal);
              this.code.i32Const(staticHandle + 1);
              this.code.u8(OP_I32_NE);
              this.code.u8(OP_I32_OR);
              this.pushControl('if');
              emitBridgeOrFastPinWrite(false, staticHandle);
              this.code.i32Const(staticHandle + 1);
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(cacheLocal);
              this.popControl();
            } else {
              // Dynamic intent (e.g. from select result): load handle once
              this.emitAsIntent(op.value, foldCtx);
              this.code.u8(OP_LOCAL_TEE);
              this.code.u32(this.lTmpI32);
              this.code.i32Const(0);
              this.code.u8(OP_I32_LT_S);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lFlags);
              this.code.i32Const(FLAG_CUSTOM_WRITE_INTENT);
              this.code.u8(OP_I32_AND);
              this.code.u8(OP_I32_OR);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(cacheLocal);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTmpI32);
              this.code.i32Const(1);
              this.code.u8(0x6a); // i32.add
              this.code.u8(OP_I32_NE);
              this.code.u8(OP_I32_OR);
              this.pushControl('if');
              emitBridgeOrFastPinWrite(true, 0);
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTmpI32);
              this.code.i32Const(1);
              this.code.u8(0x6a); // i32.add
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(cacheLocal);
              this.popControl();
            }
          } else {
            this.emitAsIntent(op.value, foldCtx);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(this.lTmpI32);
            this.emitFullSyncOut();
            this.code.i32Const(pinIdx);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lTmpI32);
            this.code.i32Const(source.deferPinPublish ? 1 : 0);
            this.code.i32Const(source.deferPinPublish ? 0 : singleWrite);
            this.code.i32Const(isDead ? 1 : 0);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lTime);
            this.code.u8(OP_CALL);
            this.code.u32(this.imports.writePin);
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lFlags);
            this.code.i32Const(~(FLAG_HAS_WASM_BRIDGE | FLAG_MIRRORS_VALID));
            this.code.u8(OP_I32_AND);
            this.code.u8(OP_I32_OR);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(this.lFlags);
            if (!source.deferPinPublish) {
              this.code.u8(OP_LOCAL_GET);
              this.code.u32(this.lTmpI32);
              this.code.i32Const(1);
              this.code.u8(0x6a); // i32.add
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(cacheLocal);
            } else {
              this.code.i32Const(0);
              this.code.u8(OP_LOCAL_SET);
              this.code.u32(cacheLocal);
            }
          }
          return;
        }
        const hostPinIdx = this.collector.hostPinMap.get(op.pin.name)!;
        this.emitFullSyncOut();
        this.code.i32Const(hostPinIdx);
        this.emitAsIntent(op.value, foldCtx);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTime);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.writeHostPin);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lFlags);
        this.code.i32Const(~(FLAG_HAS_WASM_BRIDGE | FLAG_MIRRORS_VALID));
        this.code.u8(OP_I32_AND);
        this.code.u8(OP_I32_OR);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lFlags);
        this.emitZeroPinCache();
        return;
      }
      case 'assert': {
        const c = foldedBool(foldCtx, op.condition);
        if (c === true) return;
        this.emitAsBool(op.condition, foldCtx);
        this.code.u8(OP_I32_EQZ);
        this.pushControl('if');
        this.emitFullSyncOut();
        let msgIdx = -1;
        if (op.message !== undefined) {
          const msgOps = op.message.body.operations;
          msgIdx = this.collector.messageMap.get(
            (
              msgOps[0] as Extract<OperationIR, { kind: 'constant' }> & {
                constant: { value: string };
              }
            ).constant.value,
          )!;
        }
        this.code.i32Const(msgIdx);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTime);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.hostAssert);
        this.emitHeaderSyncIn(true);
        this.popControl();
        return;
      }
      case 'if': {
        const cond = foldedBool(foldCtx, op.condition);
        if (cond !== undefined) {
          const live = cond ? op.yes : op.no;
          if (live) this.emitRegion(live, meta);
          return;
        }
        this.emitAsBool(op.condition, foldCtx);
        this.pushControl('if');
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        this.dirtyStates.clear();
        for (const s of baseDirty) this.dirtyStates.add(s);
        this.checkedBarrierStates.clear();
        for (const s of baseChecked) this.checkedBarrierStates.add(s);
        this.emitRegion(op.yes, meta);
        const yesDirty = new Set(this.dirtyStates);
        const yesChecked = new Set(this.checkedBarrierStates);
        if (op.no) {
          this.emitElse();
          this.dirtyStates.clear();
          for (const s of baseDirty) this.dirtyStates.add(s);
          this.checkedBarrierStates.clear();
          for (const s of baseChecked) this.checkedBarrierStates.add(s);
          let outlined:
            | {
                readonly funcIdx: number;
                readonly freeVars: readonly { readonly id: number; readonly rep: 'bool' | 'f64' }[];
                readonly reloadLocalIndices: readonly number[];
              }
            | undefined;
          if (!this.helperMode && this.builder !== undefined) {
            const yesOps = countRegionOps(op.yes, source);
            const noOps = countRegionOps(op.no, source);
            if (
              yesOps > 0 &&
              noOps >= 32 &&
              noOps >= yesOps * 2 &&
              !(this.elseDepth === 0 && hasOutlineableChildElse(op.no, source, foldCtx))
            ) {
              outlined = this.tryOutlineColdBranch(op.no, meta);
            }
          }
          if (outlined !== undefined) {
            this.emitFullSyncOut();
            this.emitZeroDirtyWords();
            for (let i = 0; i < outlined.freeVars.length; i++) {
              const fv = outlined.freeVars[i]!;
              if (fv.rep === 'bool') this.emitAsBool(fv.id, foldCtx);
              else this.emitAsF64(fv.id, foldCtx);
            }
            this.code.u8(OP_CALL);
            this.code.u32(outlined.funcIdx);
            this.emitHeaderSyncIn(false);
            this.code.i32Const(HEADER_STATUS_OFFSET);
            this.code.i32Load(0, 2);
            this.code.u8(OP_LOCAL_TEE);
            this.code.u32(this.lTmpI32);
            this.code.i32Const(STATUS_PC);
            this.code.u8(OP_I32_NE);
            this.pushControl('if');
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lTmpI32);
            this.code.u8(OP_LOCAL_SET);
            this.code.u32(this.lExitStatus);
            this.code.u8(OP_BR);
            this.code.u32(this.controlStack.length - 1);
            this.popControl();
            this.emitLoadCheckedStates(outlined.reloadLocalIndices, 'subset');
            this.dirtyStates.clear();
            this.checkedBarrierStates.clear();
          } else {
            this.elseDepth++;
            try {
              this.emitRegion(op.no, meta);
            } finally {
              this.elseDepth--;
            }
            this.intersectInto(this.dirtyStates, yesDirty);
            this.intersectInto(this.checkedBarrierStates, yesChecked);
          }
        } else {
          this.intersectInto(yesDirty, baseDirty);
          this.intersectInto(yesChecked, baseChecked);
          this.dirtyStates.clear();
          for (const s of yesDirty) this.dirtyStates.add(s);
          this.checkedBarrierStates.clear();
          for (const s of yesChecked) this.checkedBarrierStates.add(s);
        }
        this.popControl();
        return;
      }
      case 'select': {
        const isIntent = op.type.kind === 'intent';
        const isBool = op.type.kind === 'bool';
        const cond = foldedBool(foldCtx, op.condition);
        if (cond !== undefined) {
          const taken = cond ? op.yes : op.no;
          const yielded = this.emitValueRegion(taken, meta);
          if (isIntent) {
            this.emitCoerceToTarget(yielded, 'intent', op.result);
          } else if (isBool) {
            this.emitCoerceTop(yielded, 'bool');
            this.bindComputed(op.result, 'bool');
          } else if (yielded === 'i32_u' || yielded === 'i32_s') {
            this.bindComputed(op.result, yielded);
          } else {
            this.emitCoerceTop(yielded, 'f64');
            this.bindComputed(op.result, 'f64');
          }
          return;
        }
        const outRep: ValRep = isIntent ? 'intent' : isBool ? 'bool' : 'f64';
        const wasmOut: ValType = outRep === 'f64' ? VAL_F64 : VAL_I32;
        this.emitAsBool(op.condition, foldCtx);
        this.pushControl('if', wasmOut);
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        this.dirtyStates.clear();
        for (const s of baseDirty) this.dirtyStates.add(s);
        this.checkedBarrierStates.clear();
        for (const s of baseChecked) this.checkedBarrierStates.add(s);
        const yesRep = this.emitValueRegion(op.yes, meta);
        if (outRep !== 'intent') this.emitCoerceTop(yesRep, outRep);
        const yesDirty = new Set(this.dirtyStates);
        const yesChecked = new Set(this.checkedBarrierStates);
        this.emitElse();
        this.dirtyStates.clear();
        for (const s of baseDirty) this.dirtyStates.add(s);
        this.checkedBarrierStates.clear();
        for (const s of baseChecked) this.checkedBarrierStates.add(s);
        const noRep = this.emitValueRegion(op.no, meta);
        if (outRep !== 'intent') this.emitCoerceTop(noRep, outRep);
        this.intersectInto(this.dirtyStates, yesDirty);
        this.intersectInto(this.checkedBarrierStates, yesChecked);
        this.popControl();
        this.bindComputed(op.result, outRep);
        return;
      }
      case 'and':
      case 'or': {
        this.emitAsBool(op.left, foldCtx);
        this.pushControl('if', VAL_I32);
        if (op.kind === 'and') {
          const baseDirty = new Set(this.dirtyStates);
          const baseChecked = new Set(this.checkedBarrierStates);
          const rightRep = this.emitValueRegion(op.right, meta);
          this.emitCoerceTop(rightRep, 'bool');
          this.intersectInto(this.dirtyStates, baseDirty);
          this.intersectInto(this.checkedBarrierStates, baseChecked);
          this.emitElse();
          this.code.i32Const(0);
          this.dirtyStates.clear();
          for (const s of baseDirty) this.dirtyStates.add(s);
          this.checkedBarrierStates.clear();
          for (const s of baseChecked) this.checkedBarrierStates.add(s);
        } else {
          this.code.i32Const(1);
          this.emitElse();
          const baseDirty = new Set(this.dirtyStates);
          const baseChecked = new Set(this.checkedBarrierStates);
          const rightRep = this.emitValueRegion(op.right, meta);
          this.emitCoerceTop(rightRep, 'bool');
          this.intersectInto(this.dirtyStates, baseDirty);
          this.intersectInto(this.checkedBarrierStates, baseChecked);
        }
        this.popControl();
        this.bindComputed(op.result, 'bool');
        return;
      }
      case 'match': {
        this.pushLocalScope();
        const isDynamicLevel = foldCtx.dynamicPinLevels.has(op.value);
        const matchVal = this.allocLocal(isDynamicLevel ? VAL_I32 : VAL_F64);
        if (isDynamicLevel) this.emitValueOnStack(op.value, foldCtx);
        else this.emitAsF64(op.value, foldCtx);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(matchVal);
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        let mergedDirty: Set<number> | undefined;
        let mergedChecked: Set<number> | undefined;
        let depth = 0;
        for (const arm of op.arms) {
          this.code.u8(OP_LOCAL_GET);
          this.code.u32(matchVal);
          if (isDynamicLevel) {
            const pat = arm.pattern as Extract<MatchPatternIR, { kind: 'enum' }>;
            this.code.i32Const(logicLevelEnumCode(pat.member)!);
            this.code.u8(OP_I32_EQ);
          } else {
            const pat = arm.pattern as Extract<MatchPatternIR, { kind: 'number' | 'bool' }>;
            const pv = pat.kind === 'bool' ? (pat.value ? 1 : 0) : pat.value;
            this.code.f64Const(pv);
            this.code.u8(OP_F64_EQ);
          }
          this.pushControl('if');
          depth++;
          this.dirtyStates.clear();
          for (const s of baseDirty) this.dirtyStates.add(s);
          this.checkedBarrierStates.clear();
          for (const s of baseChecked) this.checkedBarrierStates.add(s);
          this.emitRegion(arm.body, meta);
          if (mergedDirty === undefined) {
            mergedDirty = new Set(this.dirtyStates);
            mergedChecked = new Set(this.checkedBarrierStates);
          } else {
            this.intersectInto(mergedDirty, this.dirtyStates);
            this.intersectInto(mergedChecked!, this.checkedBarrierStates);
          }
          this.emitElse();
        }
        if (op.otherwise) {
          this.dirtyStates.clear();
          for (const s of baseDirty) this.dirtyStates.add(s);
          this.checkedBarrierStates.clear();
          for (const s of baseChecked) this.checkedBarrierStates.add(s);
          this.emitRegion(op.otherwise, meta);
          if (mergedDirty === undefined) {
            mergedDirty = new Set(this.dirtyStates);
            mergedChecked = new Set(this.checkedBarrierStates);
          } else {
            this.intersectInto(mergedDirty, this.dirtyStates);
            this.intersectInto(mergedChecked!, this.checkedBarrierStates);
          }
        } else {
          if (mergedDirty === undefined) {
            mergedDirty = new Set(baseDirty);
            mergedChecked = new Set(baseChecked);
          } else {
            this.intersectInto(mergedDirty, baseDirty);
            this.intersectInto(mergedChecked!, baseChecked);
          }
        }
        while (depth-- > 0) this.popControl();
        this.dirtyStates.clear();
        for (const s of mergedDirty!) this.dirtyStates.add(s);
        this.checkedBarrierStates.clear();
        for (const s of mergedChecked!) this.checkedBarrierStates.add(s);
        this.popLocalScope();
        return;
      }
      case 'while': {
        this.emitFlushPendingBarriers();
        this.dirtyStates.clear();
        this.checkedBarrierStates.clear();
        const savedTracking = this.trackingSsaUses;
        this.trackingSsaUses = false;
        this.pushControl('block'); // $break
        this.pushControl('loop'); // $continue
        const testRep = this.emitValueRegion(op.test, meta);
        this.emitCoerceTop(testRep, 'bool');
        this.code.u8(OP_I32_EQZ);
        this.code.u8(OP_BR_IF);
        this.code.u32(1); // $break
        this.emitRegion(op.body, meta);
        this.dirtyStates.clear();
        this.checkedBarrierStates.clear();
        this.code.u8(OP_BR);
        this.code.u32(0); // $continue
        this.popControl(); // end $continue
        this.popControl(); // end $break
        this.trackingSsaUses = savedTracking;
        return;
      }
      case 'return': {
        if (!this.helperMode) throw new TypeError(`Unsupported Wasm op: ${op.kind}`);
        this.code.i32Const(HEADER_FLAGS_OFFSET);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lFlags);
        this.code.i32Store(0, 2);
        if (this.helperReturnKind !== undefined) {
          if (this.helperReturnKind === STATE_KIND_BOOL) this.code.i32Const(0);
          else this.code.f64Const(0);
        }
        this.code.u8(OP_RETURN);
        return;
      }
      case 'returnValue': {
        if (!this.helperMode) throw new TypeError(`Unsupported Wasm op: ${op.kind}`);
        this.code.i32Const(HEADER_FLAGS_OFFSET);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lFlags);
        this.code.i32Store(0, 2);
        if (this.helperReturnKind === STATE_KIND_BOOL) this.emitAsBool(op.value, foldCtx);
        else this.emitAsF64(op.value, foldCtx);
        this.code.u8(OP_RETURN);
        return;
      }
      case 'call':
      case 'callValue': {
        this.emitCallOp(op, meta);
        return;
      }
      case 'redirect': {
        // Inside conditional branch (hasBranchRedirect === true)
        this.emitFlushPendingBarriers();
        this.emitRedirectTargetAndPc(op.target, meta);
        this.emitAsF64(op.delay, foldCtx);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(this.lExitDur);
        this.code.u8(OP_BR);
        this.code.u32(this.branchDepthToExit());
        return;
      }
      default:
        throw new TypeError(`Unsupported Wasm op: ${op.kind}`);
    }
  }

  private emitCoerceToTarget(rep: ValRep, target: 'intent' | 'bool' | 'f64', id: number): void {
    if (target === 'intent') {
      this.bindComputed(id, 'intent');
    } else {
      this.emitCoerceTop(rep, target);
      this.bindComputed(id, target);
    }
  }

  private intersectInto(target: Set<number>, other: ReadonlySet<number>): void {
    for (const item of target) {
      if (!other.has(item)) target.delete(item);
    }
  }

  private tryOutlineColdBranch(
    region: RegionIR,
    meta: EntryMeta,
  ):
    | {
        readonly funcIdx: number;
        readonly freeVars: readonly { readonly id: number; readonly rep: 'bool' | 'f64' }[];
        readonly reloadLocalIndices: readonly number[];
      }
    | undefined {
    const builder = this.builder;
    if (builder === undefined) return undefined;

    const binding = this.collector.binding;
    const { source, fold: foldCtx } = meta;
    const definedInRegion = new Set<number>();
    const regionLocalKinds = new Map<number, StateValueKind>();
    const valueKinds = new Map<number, StateValueKind>();
    const writtenStateSlots = new Set<number>();
    const freeVars: { readonly id: number; readonly rep: 'bool' | 'f64' }[] = [];
    const freeVarSeen = new Set<number>();
    const constBindings: [number, ValueBinding][] = [];
    const constBindingSeen = new Set<number>();
    const ssaUseMap = new Map<number, number>();
    const ssaNonInt32Set = new Set<number>();
    let ssaMaxId = 0;
    let usesTime = false;

    const isNonNumericFolded = (id: number): boolean =>
      foldCtx.foldedNulls.has(id) ||
      typeof foldCtx.constants.get(id) === 'string' ||
      foldCtx.dynamicSamplePins.has(id) ||
      foldCtx.dynamicPinLevels.has(id);

    const recordUse = (id: number, int32Bitwise: boolean): boolean => {
      if (id > ssaMaxId) ssaMaxId = id;
      if (!int32Bitwise) ssaNonInt32Set.add(id);
      if (definedInRegion.has(id)) {
        ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
        return true;
      }
      const folded = foldCtx.constants.get(id);
      if (typeof folded === 'number') return true;
      if (typeof folded === 'boolean' || foldCtx.constBools.has(id)) {
        if (!valueKinds.has(id)) valueKinds.set(id, STATE_KIND_BOOL);
        return true;
      }
      if (foldCtx.foldedNulls.has(id) || typeof folded === 'string') return false;
      const b = this.getValue(id);
      if (
        b === undefined ||
        b.rep === 'intent' ||
        b.emptyIntent ||
        b.constResistorSlot !== undefined
      ) {
        return false;
      }
      if (b.constNum !== undefined || b.constBool !== undefined) {
        if (!constBindingSeen.has(id)) {
          constBindingSeen.add(id);
          constBindings.push([id, b]);
        }
        if (!valueKinds.has(id)) {
          valueKinds.set(
            id,
            b.constBool !== undefined || b.rep === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER,
          );
        }
        return true;
      }
      if (b.localIndex < 0) return false;
      if (!freeVarSeen.has(id)) {
        if (freeVars.length >= 16) return false;
        freeVarSeen.add(id);
        const rep: 'bool' | 'f64' = b.rep === 'bool' ? 'bool' : 'f64';
        freeVars.push({ id, rep });
        valueKinds.set(id, rep === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER);
      }
      ssaUseMap.set(id, (ssaUseMap.get(id) ?? 0) + 1);
      return true;
    };

    const walkRegion = (r: RegionIR, allowYield: boolean): boolean => {
      for (const op of r.operations) {
        if (source.deadOps.has(op)) continue;
        if (
          'result' in op &&
          !isValueUsed(source.usedValues, op.result) &&
          isPureEliminableOp(op)
        ) {
          continue;
        }
        if ('result' in op) {
          if (op.result > ssaMaxId) ssaMaxId = op.result;
          definedInRegion.add(op.result);
          valueKinds.set(op.result, op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER);
        }
        switch (op.kind) {
          case 'constant':
            if (
              op.constant.kind !== 'number' &&
              op.constant.kind !== 'bool' &&
              op.constant.kind !== 'string' &&
              op.constant.kind !== 'enum'
            ) {
              return false;
            }
            break;
          case 'refEqual':
            if (op.left.kind === 'parameter' || op.right.kind === 'parameter') return false;
            break;
          case 'readSample':
            if (op.pin.kind !== 'pin' || !foldCtx.constantSamples.has(op.result)) return false;
            break;
          case 'field':
          case 'isNone':
          case 'nonNull':
          case 'optional':
            if (!foldCtx.constants.has(op.result) && !foldCtx.foldedNulls.has(op.result)) {
              return false;
            }
            break;
          case 'now':
            usesTime = true;
            break;
          case 'read':
            if (op.resource !== 'state') return false;
            if (
              !validIndex(binding.states.get(op.name)) ||
              (op.type.kind !== 'number' && op.type.kind !== 'bool')
            ) {
              return false;
            }
            break;
          case 'write': {
            const slot = binding.states.get(op.name);
            if (
              !validIndex(slot) ||
              (binding.entryBlockedStates?.has(op.name) &&
                !tracksEntryBlockedState(binding, op.name)) ||
              isNonNumericFolded(op.value) ||
              !recordUse(op.value, false)
            ) {
              return false;
            }
            writtenStateSlots.add(slot);
            break;
          }
          case 'unary': {
            const fc = foldCtx.constants.get(op.result);
            if (
              typeof fc === 'number' ||
              typeof fc === 'boolean' ||
              foldCtx.constBools.has(op.result)
            ) {
              break;
            }
            if (
              !isSupportedUnary(op.operator) ||
              isNonNumericFolded(op.value) ||
              (op.type.kind !== 'number' && op.type.kind !== 'bool') ||
              !recordUse(op.value, op.operator === 'bitNot')
            ) {
              return false;
            }
            break;
          }
          case 'binary': {
            const fc = foldCtx.constants.get(op.result);
            if (
              typeof fc === 'number' ||
              typeof fc === 'boolean' ||
              foldCtx.constBools.has(op.result)
            ) {
              break;
            }
            if (
              !isSupportedBinary(op.operator) ||
              isNonNumericFolded(op.left) ||
              isNonNumericFolded(op.right) ||
              (op.type.kind !== 'number' && op.type.kind !== 'bool')
            ) {
              return false;
            }
            const isBitwise =
              op.operator === 'bitAnd' ||
              op.operator === 'bitOr' ||
              op.operator === 'bitXor' ||
              op.operator === 'shiftLeft' ||
              op.operator === 'shiftRight' ||
              op.operator === 'shiftRightUnsigned';
            if (!recordUse(op.left, isBitwise) || !recordUse(op.right, isBitwise)) return false;
            break;
          }
          case 'numeric': {
            const fc = foldCtx.constants.get(op.result);
            if (
              typeof fc === 'number' ||
              typeof fc === 'boolean' ||
              foldCtx.constBools.has(op.result)
            ) {
              break;
            }
            if (!isSupportedNumeric(op.builtin) || op.args.some(isNonNumericFolded)) return false;
            for (const arg of op.args) {
              if (!recordUse(arg, false)) return false;
            }
            break;
          }
          case 'local':
            if (
              (op.type.kind !== 'number' && op.type.kind !== 'bool') ||
              isNonNumericFolded(op.initial) ||
              !recordUse(op.initial, false)
            ) {
              return false;
            }
            regionLocalKinds.set(
              op.local,
              op.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER,
            );
            break;
          case 'localRead':
            if (!regionLocalKinds.has(op.local)) return false;
            break;
          case 'localWrite':
            if (
              !regionLocalKinds.has(op.local) ||
              isNonNumericFolded(op.value) ||
              !recordUse(op.value, false)
            ) {
              return false;
            }
            break;
          case 'load8':
          case 'load16le':
          case 'load16be':
          case 'load32le':
          case 'load32be':
            if (
              op.memory.kind !== 'memory' ||
              !validIndex(binding.memories.get(op.memory.name)) ||
              isNonNumericFolded(op.offset) ||
              !recordUse(op.offset, false)
            ) {
              return false;
            }
            break;
          case 'store8':
          case 'store16le':
          case 'store16be':
          case 'store32le':
          case 'store32be':
            if (
              op.memory.kind !== 'memory' ||
              !validIndex(binding.memories.get(op.memory.name)) ||
              (binding.entryBlockedMemories?.has(op.memory.name) &&
                !tracksCodeWrite(binding, op.memory.name)) ||
              isNonNumericFolded(op.offset) ||
              isNonNumericFolded(op.value) ||
              !recordUse(op.offset, false) ||
              !recordUse(op.value, false)
            ) {
              return false;
            }
            if (tracksCodeWrite(binding, op.memory.name)) usesTime = true;
            break;
          case 'if': {
            const cond = foldedBool(foldCtx, op.condition);
            if (cond !== undefined) {
              const live = cond ? op.yes : op.no;
              if (live && !walkRegion(live, allowYield)) return false;
            } else {
              if (!recordUse(op.condition, false)) return false;
              if (!walkRegion(op.yes, allowYield)) return false;
              if (op.no && !walkRegion(op.no, allowYield)) return false;
            }
            break;
          }
          case 'select': {
            if (op.type.kind !== 'number' && op.type.kind !== 'bool') return false;
            const cond = foldedBool(foldCtx, op.condition);
            if (cond !== undefined) {
              const live = cond ? op.yes.body : op.no.body;
              const last = live.operations[live.operations.length - 1];
              if (last?.kind !== 'yield') return false;
              if (!walkRegion(live, true)) return false;
            } else {
              if (!recordUse(op.condition, false)) return false;
              const yLast = op.yes.body.operations[op.yes.body.operations.length - 1];
              const nLast = op.no.body.operations[op.no.body.operations.length - 1];
              if (yLast?.kind !== 'yield' || nLast?.kind !== 'yield') return false;
              if (!walkRegion(op.yes.body, true) || !walkRegion(op.no.body, true)) return false;
            }
            break;
          }
          case 'and':
          case 'or': {
            if (!recordUse(op.left, false)) return false;
            const last = op.right.body.operations[op.right.body.operations.length - 1];
            if (last?.kind !== 'yield') return false;
            if (!walkRegion(op.right.body, true)) return false;
            break;
          }
          case 'match': {
            if (foldCtx.dynamicPinLevels.has(op.value)) return false;
            if (!recordUse(op.value, false)) return false;
            if (!op.arms.length && !op.otherwise) return false;
            if ('result' in op) return false;
            for (const arm of op.arms) {
              if ('result' in arm.body) return false;
              if (arm.pattern.kind !== 'number' && arm.pattern.kind !== 'bool') return false;
              if (!walkRegion(arm.body, allowYield)) return false;
            }
            if (op.otherwise && !walkRegion(op.otherwise, allowYield)) return false;
            break;
          }
          case 'while': {
            const last = op.test.body.operations[op.test.body.operations.length - 1];
            if (last?.kind !== 'yield') return false;
            if (!walkRegion(op.test.body, true)) return false;
            if (!walkRegion(op.body, allowYield)) return false;
            break;
          }
          case 'call':
          case 'callValue': {
            if (!this.nativeCalleeImports?.has(op.name)) return false;
            if (op.args.some((arg) => arg.kind !== 'value')) return false;
            const helperIdx = this.collector.helperMap.get(op.name);
            if (helperIdx === undefined) return false;
            for (const arg of op.args) {
              if (arg.kind !== 'value' || !recordUse(arg.value, false)) return false;
            }
            const helperMeta = this.collector.helpers[helperIdx]!;
            const helperRaw = this.collector.helperRawList[helperIdx]!;
            if (helperMeta.usesTime) usesTime = true;
            for (const name of helperRaw.compiled.body.writeStates) {
              const slot = binding.states.get(name);
              if (slot !== undefined) writtenStateSlots.add(slot);
            }
            break;
          }
          case 'yield':
            if (!allowYield || !recordUse(op.value, false)) return false;
            break;
          default:
            return false;
        }
      }
      return true;
    };

    if (!walkRegion(region, false)) return undefined;

    const reloadLocalIndices: number[] = [];
    for (const slot of writtenStateSlots) {
      const localIdx = this.collector.stateLocalMap.get(slot);
      if (localIdx !== undefined && this.collector.readLocalSet.has(localIdx)) {
        reloadLocalIndices.push(localIdx);
      }
    }
    reloadLocalIndices.sort((a, b) => a - b);

    const ssaUseIds = new Int32Array(ssaUseMap.size);
    const ssaUseVals = new Int32Array(ssaUseMap.size);
    let ssaWriteIdx = 0;
    for (const [id, count] of ssaUseMap) {
      ssaUseIds[ssaWriteIdx] = id;
      ssaUseVals[ssaWriteIdx] = count;
      ssaWriteIdx++;
    }

    const outlinedMeta: EntryMeta = {
      ...meta,
      ssaUseIds,
      ssaUseVals,
      ssaMaxId,
      ssaNonInt32Uses: ssaNonInt32Set,
    };

    const paramKinds: StateValueKind[] = freeVars.map((fv) =>
      fv.rep === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER,
    );
    const paramTypes: ValType[] = freeVars.map((fv): ValType =>
      fv.rep === 'bool' ? VAL_I32 : VAL_F64,
    );
    const sub = new WasmStepEmitter(
      this.collector,
      this.layout,
      [],
      [],
      this.imports,
      0,
      this.nativeCalleeImports,
      {
        paramKinds,
        returnKind: undefined,
        valueKinds,
        usesTime,
        useSourceLiveness: true,
      },
    );
    sub.emitOutlinedBranch(region, outlinedMeta, freeVars, constBindings, usesTime);
    const funcIdx = builder.addFunction(paramTypes, [], sub.localTypes, sub.code);
    return { funcIdx, freeVars, reloadLocalIndices };
  }

  private emitRegion(region: RegionIR, meta: EntryMeta): void {
    this.pushLocalScope();
    for (const op of region.operations) {
      this.emitOperation(op, meta);
    }
    this.emitFlushPendingBarriers();
    this.popLocalScope();
  }

  private emitValueRegion(vr: ValueRegionIR, meta: EntryMeta): ValRep {
    this.pushLocalScope();
    const ops = vr.body.operations;
    for (let i = 0; i < ops.length - 1; i++) {
      this.emitOperation(ops[i]!, meta);
    }
    this.emitFlushPendingBarriers();
    const last = ops[ops.length - 1]!;
    if (last.kind !== 'yield') {
      this.popLocalScope();
      throw new TypeError('Expected yield');
    }
    const emitted = this.emitValueOnStack(last.value, meta.fold);
    this.popLocalScope();
    return emitted.rep;
  }

  private constNumOf(id: number, foldCtx: FoldContext): number | undefined {
    const b = this.getValue(id);
    if (b?.constNum !== undefined) return b.constNum;
    const folded = foldCtx.constants.get(id);
    return typeof folded === 'number' ? folded : undefined;
  }

  private isExactInt32Operand(id: number, foldCtx: FoldContext): boolean {
    const c = this.constNumOf(id, foldCtx);
    if (c !== undefined) return Number.isInteger(c) && c >= -2147483648 && c <= 4294967295;
    const rep = this.repOf(id, foldCtx);
    return rep === 'i32_s' || rep === 'i32_u' || rep === 'bool';
  }

  private emitBinaryOp(
    resultId: number,
    operator: string,
    leftId: number,
    rightId: number,
    foldCtx: FoldContext,
  ): void {
    if (
      (operator === 'equal' || operator === 'notEqual') &&
      (foldCtx.dynamicPinLevels.has(leftId) || foldCtx.dynamicPinLevels.has(rightId))
    ) {
      const emitLevel = (id: number): void => {
        if (foldCtx.dynamicPinLevels.has(id)) {
          this.emitValueOnStack(id, foldCtx);
        } else {
          this.code.i32Const(logicLevelEnumCode(foldCtx.constants.get(id))!);
        }
      };
      emitLevel(leftId);
      emitLevel(rightId);
      this.code.u8(operator === 'equal' ? OP_I32_EQ : OP_I32_NE);
      this.bindComputed(resultId, 'bool');
      return;
    }
    switch (operator) {
      case 'bitAnd': {
        const lConst = this.constNumOf(leftId, foldCtx);
        const rConst = this.constNumOf(rightId, foldCtx);
        if (rConst !== undefined && Number.isInteger(rConst) && (rConst | 0) === -1) {
          this.emitAsInt32(leftId, foldCtx);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        if (lConst !== undefined && Number.isInteger(lConst) && (lConst | 0) === -1) {
          this.emitAsInt32(rightId, foldCtx);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        this.emitAsInt32(leftId, foldCtx);
        this.emitAsInt32(rightId, foldCtx);
        this.code.u8(OP_I32_AND);
        const nonNegMask =
          (rConst !== undefined && Number.isInteger(rConst) && (rConst | 0) >= 0) ||
          (lConst !== undefined && Number.isInteger(lConst) && (lConst | 0) >= 0);
        this.bindComputed(resultId, nonNegMask ? 'i32_u' : 'i32_s');
        return;
      }
      case 'bitOr':
      case 'bitXor': {
        const lConst = this.constNumOf(leftId, foldCtx);
        const rConst = this.constNumOf(rightId, foldCtx);
        if (rConst === 0) {
          this.emitAsInt32(leftId, foldCtx);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        if (lConst === 0) {
          this.emitAsInt32(rightId, foldCtx);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        this.emitAsInt32(leftId, foldCtx);
        this.emitAsInt32(rightId, foldCtx);
        this.code.u8(operator === 'bitOr' ? OP_I32_OR : OP_I32_XOR);
        this.bindComputed(resultId, 'i32_s');
        return;
      }
      case 'shiftLeft':
      case 'shiftRight': {
        const rConst = this.constNumOf(rightId, foldCtx);
        if (rConst !== undefined && Number.isInteger(rConst) && ((rConst | 0) & 31) === 0) {
          this.emitAsInt32(leftId, foldCtx);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        this.emitAsInt32(leftId, foldCtx);
        this.emitAsInt32(rightId, foldCtx);
        this.code.u8(operator === 'shiftLeft' ? OP_I32_SHL : OP_I32_SHR_S);
        this.bindComputed(resultId, 'i32_s');
        return;
      }
      case 'shiftRightUnsigned': {
        const rConst = this.constNumOf(rightId, foldCtx);
        if (rConst !== undefined && Number.isInteger(rConst) && ((rConst | 0) & 31) === 0) {
          this.emitAsInt32(leftId, foldCtx);
          this.bindComputed(resultId, 'i32_u');
          return;
        }
        this.emitAsInt32(leftId, foldCtx);
        this.emitAsInt32(rightId, foldCtx);
        this.code.u8(OP_I32_SHR_U);
        this.bindComputed(resultId, 'i32_u');
        return;
      }
      case 'add':
      case 'subtract': {
        if (
          this.trackingSsaUses &&
          !this.ssaNonInt32Uses.has(resultId) &&
          this.isExactInt32Operand(leftId, foldCtx) &&
          this.isExactInt32Operand(rightId, foldCtx)
        ) {
          this.emitAsInt32(leftId, foldCtx);
          this.emitAsInt32(rightId, foldCtx);
          this.code.u8(operator === 'add' ? OP_I32_ADD : OP_I32_SUB);
          this.bindComputed(resultId, 'i32_s');
          return;
        }
        this.emitAsF64(leftId, foldCtx);
        this.emitAsF64(rightId, foldCtx);
        this.code.u8(operator === 'add' ? OP_F64_ADD : OP_F64_SUB);
        this.bindComputed(resultId, 'f64');
        return;
      }
      case 'multiply':
      case 'divide': {
        this.emitAsF64(leftId, foldCtx);
        this.emitAsF64(rightId, foldCtx);
        this.code.u8(operator === 'multiply' ? OP_F64_MUL : OP_F64_DIV);
        this.bindComputed(resultId, 'f64');
        return;
      }
      case 'remainder':
      case 'power': {
        this.emitAsF64(leftId, foldCtx);
        this.emitAsF64(rightId, foldCtx);
        this.code.u8(OP_CALL);
        this.code.u32(operator === 'remainder' ? this.imports.mathRem : this.imports.mathPow);
        this.bindComputed(resultId, 'f64');
        return;
      }
      case 'equal':
      case 'notEqual':
      case 'lessThan':
      case 'lessThanOrEqual':
      case 'greaterThan':
      case 'greaterThanOrEqual': {
        const lRep = this.repOf(leftId, foldCtx);
        const rRep = this.repOf(rightId, foldCtx);
        const signedOp =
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
                    : OP_I32_GE_S;
        const unsignedOp =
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
                    : OP_I32_GE_U;
        const flippedSignedOp =
          operator === 'lessThan'
            ? OP_I32_GT_S
            : operator === 'lessThanOrEqual'
              ? OP_I32_GE_S
              : operator === 'greaterThan'
                ? OP_I32_LT_S
                : operator === 'greaterThanOrEqual'
                  ? OP_I32_LE_S
                  : signedOp;
        const flippedUnsignedOp =
          operator === 'lessThan'
            ? OP_I32_GT_U
            : operator === 'lessThanOrEqual'
              ? OP_I32_GE_U
              : operator === 'greaterThan'
                ? OP_I32_LT_U
                : operator === 'greaterThanOrEqual'
                  ? OP_I32_LE_U
                  : unsignedOp;
        const lConst = this.constNumOf(leftId, foldCtx);
        const rConst = this.constNumOf(rightId, foldCtx);
        if (lRep === 'i32_s' && rRep === 'i32_s') {
          this.emitValueOnStack(leftId, foldCtx);
          this.emitValueOnStack(rightId, foldCtx);
          this.code.u8(signedOp);
        } else if ((lRep === 'i32_u' && rRep === 'i32_u') || (lRep === 'bool' && rRep === 'bool')) {
          this.emitValueOnStack(leftId, foldCtx);
          this.emitValueOnStack(rightId, foldCtx);
          this.code.u8(unsignedOp);
        } else if (
          lRep === 'i32_s' &&
          rConst !== undefined &&
          Number.isInteger(rConst) &&
          rConst >= -2147483648 &&
          rConst <= 2147483647
        ) {
          this.emitValueOnStack(leftId, foldCtx);
          if (rConst === 0 && operator === 'equal') {
            this.code.u8(OP_I32_EQZ);
          } else {
            this.code.i32Const(rConst | 0);
            this.code.u8(signedOp);
          }
        } else if (
          rRep === 'i32_s' &&
          lConst !== undefined &&
          Number.isInteger(lConst) &&
          lConst >= -2147483648 &&
          lConst <= 2147483647
        ) {
          this.emitValueOnStack(rightId, foldCtx);
          if (lConst === 0 && operator === 'equal') {
            this.code.u8(OP_I32_EQZ);
          } else {
            this.code.i32Const(lConst | 0);
            this.code.u8(flippedSignedOp);
          }
        } else if (
          lRep === 'i32_u' &&
          rConst !== undefined &&
          Number.isInteger(rConst) &&
          rConst >= 0 &&
          rConst <= 4294967295
        ) {
          this.emitValueOnStack(leftId, foldCtx);
          if (rConst === 0 && operator === 'equal') {
            this.code.u8(OP_I32_EQZ);
          } else {
            this.code.i32Const(rConst | 0);
            this.code.u8(unsignedOp);
          }
        } else if (
          rRep === 'i32_u' &&
          lConst !== undefined &&
          Number.isInteger(lConst) &&
          lConst >= 0 &&
          lConst <= 4294967295
        ) {
          this.emitValueOnStack(rightId, foldCtx);
          if (lConst === 0 && operator === 'equal') {
            this.code.u8(OP_I32_EQZ);
          } else {
            this.code.i32Const(lConst | 0);
            this.code.u8(flippedUnsignedOp);
          }
        } else {
          this.emitAsF64(leftId, foldCtx);
          this.emitAsF64(rightId, foldCtx);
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
        this.bindComputed(resultId, 'bool');
        return;
      }
      default:
        throw new TypeError(`Unsupported Wasm binary op: ${operator}`);
    }
  }

  private repOf(id: number, foldCtx: FoldContext): ValRep {
    const b = this.getValue(id);
    if (b !== undefined) return b.rep;
    if (typeof foldCtx.constants.get(id) === 'boolean' || foldCtx.constBools.has(id)) return 'bool';
    return 'f64';
  }

  private emitNumericOp(
    resultId: number,
    builtin: string,
    args: readonly number[],
    foldCtx: FoldContext,
  ): void {
    switch (builtin) {
      case 'abs':
      case 'floor':
      case 'ceil':
      case 'trunc':
      case 'sqrt':
        this.emitAsF64(args[0]!, foldCtx);
        this.code.u8(
          builtin === 'abs'
            ? OP_F64_ABS
            : builtin === 'floor'
              ? OP_F64_FLOOR
              : builtin === 'ceil'
                ? OP_F64_CEIL
                : builtin === 'trunc'
                  ? OP_F64_TRUNC
                  : OP_F64_SQRT,
        );
        this.bindComputed(resultId, 'f64');
        return;
      case 'round':
        this.emitAsF64(args[0]!, foldCtx);
        this.code.u8(OP_CALL);
        this.code.u32(this.imports.mathRound);
        this.bindComputed(resultId, 'f64');
        return;
      case 'min':
      case 'max':
      case 'pow':
        this.emitAsF64(args[0]!, foldCtx);
        this.emitAsF64(args[1]!, foldCtx);
        this.code.u8(OP_CALL);
        this.code.u32(
          builtin === 'min'
            ? this.imports.mathMin
            : builtin === 'max'
              ? this.imports.mathMax
              : this.imports.mathPow,
        );
        this.bindComputed(resultId, 'f64');
        return;
      case 'isNaN':
        this.emitAsF64(args[0]!, foldCtx);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_NE);
        this.bindComputed(resultId, 'bool');
        return;
      case 'isFinite':
        this.emitAsF64(args[0]!, foldCtx);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_SUB);
        this.code.f64Const(0);
        this.code.u8(OP_F64_EQ);
        this.bindComputed(resultId, 'bool');
        return;
      case 'isInteger':
        this.emitAsF64(args[0]!, foldCtx);
        this.code.u8(OP_LOCAL_TEE);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_SUB);
        this.code.f64Const(0);
        this.code.u8(OP_F64_EQ);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_TRUNC);
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(this.lTmpF64);
        this.code.u8(OP_F64_EQ);
        this.code.u8(OP_I32_AND);
        this.bindComputed(resultId, 'bool');
        return;
      case 'isSafeInteger':
        this.emitAsF64(args[0]!, foldCtx);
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
        this.bindComputed(resultId, 'bool');
        return;
      default:
        throw new TypeError(`Unsupported Wasm numeric op: ${builtin}`);
    }
  }

  private emitCallOp(
    op: Extract<OperationIR, { kind: 'call' | 'callValue' }>,
    meta: EntryMeta,
  ): void {
    if (this.helperMode) {
      this.emitNativeHelperCall(op, meta);
      return;
    }
    const helperIdx = this.collector.helperMap.get(op.name)!;
    const helperRaw = this.collector.helperRawList[helperIdx]!;
    const helperMeta = this.collector.helpers[helperIdx]!;
    const compiled = helperRaw.compiled;
    const argc = op.args.length;

    // Save evaluated argument locals so both guarded preamble and slow callHelper can use them cheaply
    const argLocals: { localIndex: number; kind: StateValueKind }[] = [];
    for (let i = 0; i < argc; i++) {
      const a = op.args[i]!;
      if (a.kind !== 'value') throw new TypeError('Invalid call arg');
      const kind = helperRaw.paramKinds[i]!;
      const loc = this.allocLocal(kind === STATE_KIND_BOOL ? VAL_I32 : VAL_F64);
      if (kind === STATE_KIND_BOOL) this.emitAsBool(a.value, meta.fold);
      else this.emitAsF64(a.value, meta.fold);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(loc);
      argLocals.push({ localIndex: loc, kind });
    }

    const guarded = !helperMeta.callsHost
      ? matchGuardedCall(op, compiled, this.collector.binding)
      : undefined;

    let retLocal: number | undefined;
    let retRep: ValRep | undefined;
    if (op.kind === 'callValue') {
      retRep = helperMeta.returnKind === STATE_KIND_BOOL ? 'bool' : 'f64';
      retLocal = this.allocLocal(retRep === 'f64' ? VAL_F64 : VAL_I32);
    }

    this.pushLocalScope();
    if (guarded !== undefined) {
      // Evaluate preamble using local values map in Wasm
      const savedValuesMap = this.valuesMap;
      const savedTracking = this.trackingSsaUses;
      const gValues = new Map<number, ValueBinding>();
      const gFold: FoldContext = {
        binding: this.collector.binding,
        constants: new Map(),
        constBools: new Map(),
        foldedNulls: new Set(),
        constantSamples: new Map(),
        sampleDerived: new Set(),
        dynamicSamplePins: new Map(),
        dynamicPinLevels: new Map(),
      };
      this.valuesMap = gValues;
      this.trackingSsaUses = false;

      const emitGExpr = (item: OperationIR): void => {
        switch (item.kind) {
          case 'parameter': {
            const al = argLocals[item.index]!;
            gValues.set(item.result, {
              rep: al.kind === STATE_KIND_BOOL ? 'bool' : 'f64',
              localIndex: al.localIndex,
            });
            break;
          }
          case 'constant':
            if (item.constant.kind === 'bool') {
              gValues.set(item.result, {
                rep: 'bool',
                localIndex: -1,
                constBool: item.constant.value,
              });
            } else if (item.constant.kind === 'number') {
              gValues.set(item.result, {
                rep: 'f64',
                localIndex: -1,
                constNum: item.constant.value,
              });
            }
            break;
          case 'read': {
            const slot = this.collector.binding.states.get(item.name)!;
            const localIdx = this.collector.stateLocalMap.get(slot)!;
            const sk = this.collector.stateKinds[localIdx]!;
            this.code.u8(OP_LOCAL_GET);
            this.code.u32(this.lState[localIdx]!);
            this.bindComputed(
              item.result,
              sk === STATE_KIND_BOOL
                ? 'bool'
                : sk === STATE_KIND_U32
                  ? 'i32_u'
                  : sk === STATE_KIND_I32 || sk === STATE_KIND_BITS32
                    ? 'i32_s'
                    : 'f64',
            );
            break;
          }
          case 'unary':
            if (item.operator === 'not') {
              this.emitAsBool(item.value, gFold);
              this.code.u8(OP_I32_EQZ);
              this.bindComputed(item.result, 'bool');
            } else if (item.operator === 'bitNot') {
              this.emitAsInt32(item.value, gFold);
              this.code.i32Const(-1);
              this.code.u8(OP_I32_XOR);
              this.bindComputed(item.result, 'i32_s');
            } else if (item.operator === 'negate') {
              this.emitAsF64(item.value, gFold);
              this.code.u8(OP_F64_NEG);
              this.bindComputed(item.result, 'f64');
            } else {
              this.emitAsF64(item.value, gFold);
              this.bindComputed(item.result, 'f64');
            }
            break;
          case 'binary':
            this.emitBinaryOp(item.result, item.operator, item.left, item.right, gFold);
            break;
          case 'numeric':
            this.emitNumericOp(item.result, item.builtin, item.args, gFold);
            break;
          case 'and':
          case 'or': {
            this.emitAsBool(item.left, gFold);
            this.pushControl('if', VAL_I32);
            if (item.kind === 'and') {
              emitGValueRegion(item.right, 'bool');
              this.emitElse();
              this.code.i32Const(0);
            } else {
              this.code.i32Const(1);
              this.emitElse();
              emitGValueRegion(item.right, 'bool');
            }
            this.popControl();
            this.bindComputed(item.result, 'bool');
            break;
          }
          case 'select': {
            const outTarget = item.type.kind === 'bool' ? 'bool' : 'f64';
            this.emitAsBool(item.condition, gFold);
            this.pushControl('if', outTarget === 'bool' ? VAL_I32 : VAL_F64);
            emitGValueRegion(item.yes, outTarget);
            this.emitElse();
            emitGValueRegion(item.no, outTarget);
            this.popControl();
            this.bindComputed(item.result, outTarget);
            break;
          }
          default:
            break;
        }
      };

      const emitGValueRegion = (vr: ValueRegionIR, target: 'bool' | 'f64'): void => {
        const bOps = vr.body.operations;
        for (let i = 0; i < bOps.length - 1; i++) emitGExpr(bOps[i]!);
        const last = bOps[bOps.length - 1]!;
        if (last.kind === 'yield') {
          if (target === 'bool') this.emitAsBool(last.value, gFold);
          else this.emitAsF64(last.value, gFold);
        }
      };

      for (const gop of guarded.preamble) emitGExpr(gop);

      if (op.kind === 'callValue' && guarded.retId !== undefined) {
        if (retRep === 'bool') this.emitAsBool(guarded.retId, gFold);
        else this.emitAsF64(guarded.retId, gFold);
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(retLocal!);
      }

      // Check guard condition
      this.emitAsBool(guarded.condId, gFold);
      this.valuesMap = savedValuesMap;
      this.trackingSsaUses = savedTracking;

      this.pushControl('if');
      this.emitCallHelperInvocation(helperIdx, argLocals, retLocal, retRep);
      this.popControl();
      this.popLocalScope();

      if (op.kind === 'callValue') {
        this.setValue(op.result, { rep: retRep!, localIndex: retLocal! });
      }
      return;
    }

    // Unguarded call
    this.emitCallHelperInvocation(helperIdx, argLocals, retLocal, retRep);
    this.popLocalScope();
    if (op.kind === 'callValue') {
      this.setValue(op.result, { rep: retRep!, localIndex: retLocal! });
    }
  }

  private emitNativeHelperCall(
    op: Extract<OperationIR, { kind: 'call' | 'callValue' }>,
    meta: EntryMeta,
  ): void {
    const callee = this.nativeCalleeImports?.get(op.name);
    if (callee === undefined) throw new TypeError(`Missing native callee import: ${op.name}`);
    this.code.i32Const(HEADER_FLAGS_OFFSET);
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lFlags);
    this.code.i32Store(0, 2);

    for (let i = 0; i < op.args.length; i++) {
      const a = op.args[i]!;
      if (a.kind !== 'value') throw new TypeError('Invalid call arg');
      if (callee.paramKinds[i] === STATE_KIND_BOOL) this.emitAsBool(a.value, meta.fold);
      else this.emitAsF64(a.value, meta.fold);
    }
    this.code.u8(OP_CALL);
    this.code.u32(callee.importIdx);

    if (op.kind === 'callValue') {
      this.bindComputed(op.result, callee.returnKind === STATE_KIND_BOOL ? 'bool' : 'f64');
    } else if (callee.returnKind !== undefined) {
      this.code.u8(OP_DROP);
    }

    this.emitHeaderSyncIn(false);
    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.u8(OP_LOCAL_TEE);
    this.code.u32(this.lTmpI32);
    this.code.i32Const(STATUS_PC);
    this.code.u8(OP_I32_NE);
    this.pushControl('if');
    this.code.u8(OP_LOCAL_GET);
    this.code.u32(this.lTmpI32);
    this.code.u8(OP_LOCAL_SET);
    this.code.u32(this.lExitStatus);
    this.code.u8(OP_BR);
    this.code.u32(this.controlStack.length - 1);
    this.popControl();

    this.dirtyStates.clear();
  }

  private emitCallHelperInvocation(
    helperIdx: number,
    argLocals: readonly { readonly localIndex: number; readonly kind: StateValueKind }[],
    retLocal: number | undefined,
    retRep: ValRep | undefined,
  ): void {
    const helperMeta = this.collector.helpers[helperIdx]!;
    const helperRaw = this.collector.helperRawList[helperIdx]!;
    if (helperMeta.callsHost) {
      this.dirtyStates.clear();
      this.checkedBarrierStates.clear();
      this.emitFullSyncOut();
    } else {
      for (const slot of helperRaw.touchedSlots) this.dirtyStates.delete(slot);
      const syncOutLocalIndices = helperMeta.touchedLocalIndices.filter((li) =>
        this.collector.writtenStateIndices.has(this.collector.stateSlots[li]!),
      );
      this.emitSubsetSyncOut(syncOutLocalIndices, helperMeta.usesTime);
    }
    const nativeImport =
      helperMeta.nativeImportName !== undefined
        ? this.nativeCalleeImports?.get(helperMeta.nativeImportName)
        : undefined;
    if (nativeImport !== undefined) {
      for (let i = 0; i < argLocals.length; i++) {
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(argLocals[i]!.localIndex);
      }
      this.code.u8(OP_CALL);
      this.code.u32(nativeImport.importIdx);

      if (retLocal !== undefined) {
        this.code.u8(OP_LOCAL_SET);
        this.code.u32(retLocal);
      } else if (helperMeta.returnKind !== undefined) {
        this.code.u8(OP_DROP);
      }

      this.emitHeaderSyncIn(false);
      this.code.i32Const(HEADER_STATUS_OFFSET);
      this.code.i32Load(0, 2);
      this.code.u8(OP_LOCAL_TEE);
      this.code.u32(this.lTmpI32);
      this.code.i32Const(STATUS_PC);
      this.code.u8(OP_I32_NE);
      this.pushControl('if');
      this.code.u8(OP_LOCAL_GET);
      this.code.u32(this.lTmpI32);
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(this.lExitStatus);
      this.code.u8(OP_BR);
      this.code.u32(this.controlStack.length - 1);
      this.popControl();

      this.emitLoadCheckedStates(helperMeta.writtenLocalIndices, 'subset');
      return;
    }

    this.code.i32Const(helperIdx);
    this.code.i32Const(argLocals.length);
    for (let i = 0; i < 4; i++) {
      if (i < argLocals.length) {
        const al = argLocals[i]!;
        this.code.u8(OP_LOCAL_GET);
        this.code.u32(al.localIndex);
        if (al.kind === STATE_KIND_BOOL) this.code.u8(OP_F64_CONVERT_I32_U);
      } else {
        this.code.f64Const(0);
      }
    }
    this.code.u8(OP_CALL);
    this.code.u32(this.imports.callHelper);

    if (retLocal !== undefined) {
      if (retRep === 'bool') {
        this.code.f64Const(0);
        this.code.u8(OP_F64_NE);
      }
      this.code.u8(OP_LOCAL_SET);
      this.code.u32(retLocal);
    } else {
      this.code.u8(OP_DROP);
    }

    this.code.i32Const(HEADER_STATUS_OFFSET);
    this.code.i32Load(0, 2);
    this.code.i32Const(STATUS_RELOAD_FALLBACK);
    this.code.u8(OP_I32_EQ);
    this.pushControl('if');
    if (helperMeta.callsHost) {
      this.code.i32Const(HEADER_RET_PC_OFFSET);
      this.code.i32Const(STATE_BASE_OFFSET + this.collector.binding.pc.index * 8);
      this.code.f64Load(0, 3);
      this.code.f64Store(0, 3);
      this.code.u8(OP_RETURN);
    } else {
      this.emitExitViaFlush(STATUS_RELOAD_FALLBACK);
    }
    this.popControl();

    if (helperMeta.callsHost) {
      this.emitHeaderSyncIn(true);
      this.emitZeroDirtyWords();
      this.emitZeroPinCache();
      this.emitLoadCheckedStates(this.readLocalIndices, 'mid');
    } else {
      this.emitHeaderSyncIn(false);
      this.emitLoadCheckedStates(helperMeta.writtenLocalIndices, 'subset');
    }
  }
}

function emitToInt32SlowHelper(builder: WasmModuleBuilder): number {
  const code = new ByteWriter(96);
  // param 0 = x (f64); fast path |x| < 2^52 is inlined at call sites.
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

/** Outlined cold `writePinFast` fallback helper shared across all `writeIntent` sites. */
function emitWritePinFastHelper(builder: WasmModuleBuilder, writePinFast: number): number {
  const code = new ByteWriter(48);
  // params: 0=pinIdx(i32), 1=handle(i32), 2=singleWrite(i32), 3=time(f64), 4=flags(i32); local 5=r(i32)
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_LOCAL_GET);
  code.u32(1);
  code.u8(OP_LOCAL_GET);
  code.u32(2);
  code.u8(OP_LOCAL_GET);
  code.u32(3);
  code.u8(OP_CALL);
  code.u32(writePinFast);
  code.u8(OP_LOCAL_TEE);
  code.u32(5);
  code.i32Const(0);
  code.u8(OP_I32_LT_S);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.i32Const(-1);
  code.u8(OP_RETURN);
  code.u8(OP_END);

  code.u8(OP_LOCAL_GET);
  code.u32(4);
  code.i32Const(~(FLAG_HAS_WASM_BRIDGE | FLAG_MIRRORS_VALID));
  code.u8(OP_I32_AND);
  code.u8(OP_LOCAL_GET);
  code.u32(5);
  code.u8(OP_I32_OR);
  return builder.addFunction(
    [VAL_I32, VAL_I32, VAL_I32, VAL_F64, VAL_I32],
    [VAL_I32],
    [VAL_I32],
    code,
  );
}

const isU32Const = (v: unknown): boolean =>
  typeof v === 'number' &&
  Number.isInteger(v) &&
  v >= 0 &&
  v <= 4294967295 &&
  (v !== 0 || !Object.is(v, -0));

const isI32Const = (v: unknown): boolean =>
  typeof v === 'number' &&
  Number.isInteger(v) &&
  v >= -2147483648 &&
  v <= 2147483647 &&
  (v !== 0 || !Object.is(v, -0));

const isNonNegI32Mask = (v: unknown): boolean =>
  typeof v === 'number' && Number.isInteger(v) && (v | 0) >= 0;

const depsHold = (deps: readonly number[] | null, allowed: ReadonlySet<number>): boolean => {
  if (deps === null) return false;
  for (let i = 0; i < deps.length; i++) {
    if (!allowed.has(deps[i]!)) return false;
  }
  return true;
};

function promoteInt32StateSlots(metas: readonly EntryMeta[], collector: ShardCollector): void {
  const { binding } = collector;
  const excluded = new Set<number>([binding.pc.index]);
  for (const meta of metas) {
    if (meta.delay !== undefined) {
      excluded.add(meta.delay.counter);
      if (meta.delay.pending !== undefined) {
        excluded.add(meta.delay.pending.state);
        excluded.add(meta.delay.pending.period);
        excluded.add(meta.delay.pending.active);
      }
    }
    for (const slot of meta.helperWrittenSlots) excluded.add(slot);
  }

  const u32Slots = new Set<number>();
  const i32Slots = new Set<number>();
  for (let i = 0; i < collector.stateSlots.length; i++) {
    const slot = collector.stateSlots[i]!;
    if (collector.stateKinds[i] === STATE_KIND_NUMBER && !excluded.has(slot)) {
      u32Slots.add(slot);
      i32Slots.add(slot);
    }
  }
  if (u32Slots.size === 0 && i32Slots.size === 0) return;

  const writtenInShard = new Set<number>();
  const readByPureBitwise = new Set<number>();
  const readByCompareOrBitwise = new Set<number>();
  const readByNonPureBitwise = new Set<number>();
  const u32WritesBySlot = new Map<number, PromoWrite[]>();
  const i32WritesBySlot = new Map<number, PromoWrite[]>();
  const u32Dependents = new Map<number, number[]>();
  const i32Dependents = new Map<number, number[]>();

  const u32Queue: number[] = [];
  const u32Queued = new Set<number>();
  const enqueueU32 = (slot: number): void => {
    if (u32Slots.delete(slot)) {
      const deps = u32Dependents.get(slot);
      if (deps !== undefined) {
        for (let i = 0; i < deps.length; i++) {
          const target = deps[i]!;
          if (u32Slots.has(target) && !u32Queued.has(target)) {
            u32Queued.add(target);
            u32Queue.push(target);
          }
        }
      }
    }
  };

  const i32Queue: number[] = [];
  const i32Queued = new Set<number>();
  const enqueueI32 = (slot: number): void => {
    if (i32Slots.delete(slot)) {
      const deps = i32Dependents.get(slot);
      if (deps !== undefined) {
        for (let i = 0; i < deps.length; i++) {
          const target = deps[i]!;
          if (i32Slots.has(target) && !i32Queued.has(target)) {
            i32Queued.add(target);
            i32Queue.push(target);
          }
        }
      }
    }
  };

  for (let m = 0; m < metas.length; m++) {
    const promo = metas[m]!.promo;
    for (let i = 0; i < promo.readByPureBitwise.length; i++) {
      readByPureBitwise.add(promo.readByPureBitwise[i]!);
    }
    for (let i = 0; i < promo.readByCompareOrBitwise.length; i++) {
      readByCompareOrBitwise.add(promo.readByCompareOrBitwise[i]!);
    }
    for (let i = 0; i < promo.readByNonPureBitwise.length; i++) {
      readByNonPureBitwise.add(promo.readByNonPureBitwise[i]!);
    }
    for (let i = 0; i < promo.writes.length; i++) {
      const w = promo.writes[i]!;
      const slot = w.slot;
      writtenInShard.add(slot);
      if (u32Slots.has(slot)) {
        if (!depsHold(w.expr.u32Deps, u32Slots)) {
          u32Slots.delete(slot);
        } else {
          let list = u32WritesBySlot.get(slot);
          if (list === undefined) {
            list = [];
            u32WritesBySlot.set(slot, list);
          }
          list.push(w);
          const deps = w.expr.u32Deps!;
          for (let d = 0; d < deps.length; d++) {
            const dep = deps[d]!;
            let rev = u32Dependents.get(dep);
            if (rev === undefined) {
              rev = [];
              u32Dependents.set(dep, rev);
            }
            if (!rev.includes(slot)) rev.push(slot);
          }
        }
      }
      if (i32Slots.has(slot)) {
        if (!depsHold(w.expr.i32Deps, i32Slots)) {
          i32Slots.delete(slot);
        } else {
          let list = i32WritesBySlot.get(slot);
          if (list === undefined) {
            list = [];
            i32WritesBySlot.set(slot, list);
          }
          list.push(w);
          const deps = w.expr.i32Deps!;
          for (let d = 0; d < deps.length; d++) {
            const dep = deps[d]!;
            let rev = i32Dependents.get(dep);
            if (rev === undefined) {
              rev = [];
              i32Dependents.set(dep, rev);
            }
            if (!rev.includes(slot)) rev.push(slot);
          }
        }
      }
    }
  }

  for (const [dep, targets] of u32Dependents) {
    if (!u32Slots.has(dep)) {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]!;
        if (u32Slots.has(target) && !u32Queued.has(target)) {
          u32Queued.add(target);
          u32Queue.push(target);
        }
      }
    }
  }
  while (u32Queue.length > 0) {
    const slot = u32Queue.pop()!;
    u32Queued.delete(slot);
    if (!u32Slots.has(slot)) continue;
    const writes = u32WritesBySlot.get(slot);
    if (writes === undefined) continue;
    for (let i = 0; i < writes.length; i++) {
      if (!depsHold(writes[i]!.expr.u32Deps, u32Slots)) {
        enqueueU32(slot);
        break;
      }
    }
  }

  for (const [dep, targets] of i32Dependents) {
    if (!i32Slots.has(dep)) {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]!;
        if (i32Slots.has(target) && !i32Queued.has(target)) {
          i32Queued.add(target);
          i32Queue.push(target);
        }
      }
    }
  }
  while (i32Queue.length > 0) {
    const slot = i32Queue.pop()!;
    i32Queued.delete(slot);
    if (!i32Slots.has(slot)) continue;
    const writes = i32WritesBySlot.get(slot);
    if (writes === undefined) continue;
    for (let i = 0; i < writes.length; i++) {
      if (!depsHold(writes[i]!.expr.i32Deps, i32Slots)) {
        enqueueI32(slot);
        break;
      }
    }
  }

  for (let m = 0; m < metas.length; m++) {
    const checks = metas[m]!.promo.compareChecks;
    for (let i = 0; i < checks.length; i++) {
      const c = checks[i]!;
      readByNonPureBitwise.add(c.slot);
      if (depsHold(c.u32Deps, u32Slots) || depsHold(c.i32Deps, i32Slots)) {
        readByCompareOrBitwise.add(c.slot);
      }
    }
  }

  const hasConcreteU32Write = (slot: number): boolean => {
    const list = u32WritesBySlot.get(slot);
    if (list === undefined) return false;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.expr.concreteU32) return true;
    }
    return false;
  };
  const hasConcreteI32Write = (slot: number): boolean => {
    const list = i32WritesBySlot.get(slot);
    if (list === undefined) return false;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.expr.concreteI32) return true;
    }
    return false;
  };

  for (let i = 0; i < collector.stateSlots.length; i++) {
    const slot = collector.stateSlots[i]!;
    if (collector.stateKinds[i] !== STATE_KIND_NUMBER || excluded.has(slot)) continue;
    if (writtenInShard.has(slot)) {
      if (u32Slots.has(slot) && (readByCompareOrBitwise.has(slot) || hasConcreteU32Write(slot))) {
        collector.stateKinds[i] = STATE_KIND_U32;
      } else if (
        i32Slots.has(slot) &&
        (readByCompareOrBitwise.has(slot) || hasConcreteI32Write(slot))
      ) {
        collector.stateKinds[i] = STATE_KIND_I32;
      }
    } else if (readByPureBitwise.has(slot) && !readByNonPureBitwise.has(slot)) {
      collector.stateKinds[i] = STATE_KIND_BITS32;
    }
  }
}

const functionsCallsHostCache = new WeakMap<
  ReadonlyMap<string, DirectFunctionIR>,
  {
    pinSamples: DirectJitBinding['constantPinSamples'];
    memo: Map<DirectFunctionIR, boolean>;
  }
>();

/**
 * Compile eligible entries of one looping resident shard into a WebAssembly module + execution plan.
 * Returns `undefined` when no entry is eligible or synchronous Wasm compilation is rejected.
 */
export function compileWasmShardArtifact(
  orderedEntries: readonly Instruction[],
  binding: DirectJitBinding,
): CompiledWasmShardArtifact | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) {
    return undefined;
  }

  const collector: ShardCollector = {
    binding,
    stateSlots: [binding.pc.index],
    stateLocalMap: new Map([[binding.pc.index, 0]]),
    stateKinds: [STATE_KIND_NUMBER],
    readLocalSet: new Set([0]),
    writtenStateIndices: new Set([binding.pc.index]),
    pinIndices: [],
    pinLocalMap: new Map(),
    hostPinNames: [],
    hostPinMap: new Map(),
    resistorMap: new Map(),
    resistors: [],
    helperMap: new Map(),
    helpers: [],
    helperRawList: [],
    messageMap: new Map(),
    messages: [],
  };

  // Determine conservatively whether a helper touches host objects via its Instruction metadata:
  // If `stateCalls` or ops ever touched `F.host`, Instruction marked `callsHost` privately.
  // Check helper IR operations directly for `send`/`notify`/`readSample`(non-const)/`writeIntent`/`resistor`/`random`/`assert`/non-state `read`.
  let helperCallsHostMemo: Map<DirectFunctionIR, boolean>;
  if (binding.functions !== undefined) {
    let cached = functionsCallsHostCache.get(binding.functions);
    if (cached === undefined || cached.pinSamples !== binding.constantPinSamples) {
      cached = { pinSamples: binding.constantPinSamples, memo: new Map() };
      functionsCallsHostCache.set(binding.functions, cached);
    }
    helperCallsHostMemo = cached.memo;
  } else {
    helperCallsHostMemo = new Map();
  }

  const isRegionCallingHost = (
    region: RegionIR,
    visiting: Set<string>,
    cycleFlag: { hit: boolean },
  ): boolean => {
    for (const op of region.operations) {
      if (
        op.kind === 'send' ||
        op.kind === 'notify' ||
        op.kind === 'random' ||
        op.kind === 'assert' ||
        op.kind === 'debugTrap'
      ) {
        return true;
      }
      if (op.kind === 'read' && op.resource !== 'state') return true;
      if (op.kind === 'readSample') {
        if (op.pin.kind !== 'pin' || !binding.constantPinSamples?.has(op.pin.name)) return true;
      }
      if (op.kind === 'writeIntent') return true;
      if (op.kind === 'resistor') return true;
      if (op.kind === 'call' || op.kind === 'callValue') {
        const callee = binding.functions?.get(op.name);
        if (!callee) return true;
        const memoized = helperCallsHostMemo.get(callee);
        if (memoized !== undefined) {
          if (memoized) return true;
          continue;
        }
        if (visiting.has(op.name)) {
          cycleFlag.hit = true;
          return true;
        }
        const subCycle = { hit: false };
        visiting.add(op.name);
        const nested = isRegionCallingHost(callee.body, visiting, subCycle);
        visiting.delete(op.name);
        if (!subCycle.hit) helperCallsHostMemo.set(callee, nested);
        else cycleFlag.hit = true;
        if (nested) return true;
      }
      if (op.kind === 'if') {
        if (isRegionCallingHost(op.yes, visiting, cycleFlag)) return true;
        if (op.no && isRegionCallingHost(op.no, visiting, cycleFlag)) return true;
      } else if (op.kind === 'match') {
        if (op.arms.some((a) => isRegionCallingHost(a.body, visiting, cycleFlag))) return true;
        if (op.otherwise && isRegionCallingHost(op.otherwise, visiting, cycleFlag)) return true;
      } else if (op.kind === 'select') {
        if (
          isRegionCallingHost(op.yes.body, visiting, cycleFlag) ||
          isRegionCallingHost(op.no.body, visiting, cycleFlag)
        ) {
          return true;
        }
      } else if (op.kind === 'and' || op.kind === 'or') {
        if (isRegionCallingHost(op.right.body, visiting, cycleFlag)) return true;
      } else if (op.kind === 'while') {
        if (
          isRegionCallingHost(op.test.body, visiting, cycleFlag) ||
          isRegionCallingHost(op.body, visiting, cycleFlag)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const helperBodyCallsHost = (inst: Instruction): boolean => {
    // Match against resolved functions or scan binding.functions via run? Not needed:
    // we can look up in entry.wasmSource.resolvedFunctions by name when analyzing calls, or store below!
    void inst;
    return false;
  };
  void helperBodyCallsHost;

  const nameCallsHost = (fn: DirectFunctionIR, name: string): boolean => {
    if (isNativeWasmHelperEligible(binding, name)) return false;
    const cached = helperCallsHostMemo.get(fn);
    if (cached !== undefined) return cached;
    const subCycle = { hit: false };
    const res = isRegionCallingHost(fn.body, new Set([name]), subCycle);
    if (!subCycle.hit) helperCallsHostMemo.set(fn, res);
    return res;
  };

  const metas: EntryMeta[] = [];
  for (const entry of orderedEntries) {
    const meta = analyzeEntryForWasm(entry, collector, nameCallsHost);
    if (meta !== undefined) metas.push(meta);
  }

  if (metas.length === 0) return undefined;

  promoteInt32StateSlots(metas, collector);

  const regionUsesTime = (r: RegionIR, visiting: Set<string>): boolean =>
    r.operations.some((op) => {
      if (op.kind === 'now') return true;
      if (
        op.kind === 'store8' ||
        op.kind === 'store16le' ||
        op.kind === 'store16be' ||
        op.kind === 'store32le' ||
        op.kind === 'store32be' ||
        op.kind === 'storeF32le' ||
        op.kind === 'storeF64le'
      ) {
        return op.memory.kind === 'memory' && tracksCodeWrite(binding, op.memory.name);
      }
      if (op.kind === 'if') {
        return (
          regionUsesTime(op.yes, visiting) ||
          (op.no !== undefined && regionUsesTime(op.no, visiting))
        );
      }
      if (op.kind === 'match') {
        return (
          op.arms.some((arm) => regionUsesTime(arm.body, visiting)) ||
          (op.otherwise !== undefined && regionUsesTime(op.otherwise, visiting))
        );
      }
      if (op.kind === 'select') {
        return regionUsesTime(op.yes.body, visiting) || regionUsesTime(op.no.body, visiting);
      }
      if (op.kind === 'and' || op.kind === 'or') {
        return regionUsesTime(op.right.body, visiting);
      }
      if (op.kind === 'while') {
        return regionUsesTime(op.test.body, visiting) || regionUsesTime(op.body, visiting);
      }
      if (op.kind === 'call' || op.kind === 'callValue') {
        const callee = binding.functions?.get(op.name);
        if (callee === undefined) return true;
        if (visiting.has(op.name)) return false;
        visiting.add(op.name);
        const nested = regionUsesTime(callee.body, visiting);
        visiting.delete(op.name);
        return nested;
      }
      return false;
    });

  // Finalize helper metadata with exact touchedLocalIndices, writtenLocalIndices, and native eligibility
  for (let i = 0; i < collector.helperRawList.length; i++) {
    const raw = collector.helperRawList[i]!;
    const fn = raw.compiled.fn;
    const callsHost = fn !== undefined ? nameCallsHost(fn, raw.name) : true;
    const touchedLocalIndices: number[] = [];
    for (const slot of raw.touchedSlots) {
      const localIdx = collector.stateLocalMap.get(slot);
      if (localIdx !== undefined) touchedLocalIndices.push(localIdx);
    }
    const writtenLocalIndices: number[] = [];
    for (const name of raw.compiled.body.writeStates) {
      const slot = binding.states.get(name);
      if (slot === undefined) continue;
      const localIdx = collector.stateLocalMap.get(slot);
      if (
        localIdx !== undefined &&
        collector.readLocalSet.has(localIdx) &&
        !writtenLocalIndices.includes(localIdx)
      ) {
        writtenLocalIndices.push(localIdx);
      }
    }
    const nativeOk =
      !callsHost && fn !== undefined && isNativeWasmHelperEligible(binding, raw.name);
    collector.helpers[i] = {
      run: raw.compiled.run,
      paramKinds: raw.paramKinds,
      returnKind: raw.returnKind,
      callsHost,
      usesTime: callsHost || (fn !== undefined && regionUsesTime(fn.body, new Set([raw.name]))),
      touchedLocalIndices,
      writtenLocalIndices,
      touchedStateSlots: raw.touchedSlots,
      writtenMemIndices: raw.writtenMemIndices,
      ...(nativeOk ? { nativeImportName: raw.name } : {}),
    };
  }

  const sessionLayout = computeWasmSessionLayout(binding);

  // Build Wasm binary module importing shared session memory
  const builder = new WasmModuleBuilder();
  builder.importMemory('env', 'memory', sessionLayout.memoryPages);

  const checkPc = builder.addImport('env', 'checkPc', [VAL_F64], [VAL_F64]);
  const checkDuration = builder.addImport('env', 'checkDuration', [VAL_F64], [VAL_F64]);
  const throwTimeRange = builder.addImport('env', 'throwTimeRange', [], []);
  const checkBoolean = builder.addImport('env', 'checkBoolean', [VAL_F64], [VAL_I32]);
  const mathRem = builder.addImport('env', 'mathRem', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathPow = builder.addImport('env', 'mathPow', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathRound = builder.addImport('env', 'mathRound', [VAL_F64], [VAL_F64]);
  const mathMin = builder.addImport('env', 'mathMin', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathMax = builder.addImport('env', 'mathMax', [VAL_F64, VAL_F64], [VAL_F64]);
  const readPinLevel = builder.addImport('env', 'readPinLevel', [VAL_I32], [VAL_I32]);
  const memLoad = builder.addImport(
    'env',
    'memLoad',
    [VAL_I32, VAL_F64, VAL_I32, VAL_I32],
    [VAL_F64],
  );
  const memStore = builder.addImport(
    'env',
    'memStore',
    [VAL_I32, VAL_F64, VAL_F64, VAL_I32, VAL_I32],
    [VAL_I32],
  );
  const writeCode = builder.addImport(
    'env',
    'writeCode',
    [VAL_I32, VAL_I32, VAL_F64, VAL_F64],
    [VAL_I32],
  );
  const writePinFast = builder.addImport(
    'env',
    'writePinFast',
    [VAL_I32, VAL_I32, VAL_I32, VAL_F64],
    [VAL_I32],
  );
  const writePinWasm = builder.addImport(
    'env',
    'writePinWasm',
    [VAL_I32, VAL_I32, VAL_I32],
    [VAL_I32],
  );
  const writePin = builder.addImport(
    'env',
    'writePin',
    [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_F64],
    [VAL_I32],
  );
  const writeHostPin = builder.addImport(
    'env',
    'writeHostPin',
    [VAL_I32, VAL_I32, VAL_F64],
    [VAL_I32],
  );
  const hostAssert = builder.addImport('env', 'hostAssert', [VAL_I32, VAL_F64], []);
  const settleFusedFast = builder.addImport(
    'env',
    'settleFusedFast',
    [VAL_F64, VAL_I32],
    [VAL_I32],
  );
  const settleFusedWasm = builder.addImport('env', 'settleFusedWasm', [VAL_F64], [VAL_I32]);
  const settleFusedFull = builder.addImport('env', 'settleFusedFull', [VAL_F64], [VAL_I32]);
  const finishCheckpoint = builder.addImport(
    'env',
    'finishCheckpoint',
    [VAL_F64, VAL_I32],
    [VAL_I32],
  );
  const pauseInline = builder.addImport(
    'env',
    'pauseInline',
    [VAL_F64, VAL_I32, VAL_I32],
    [VAL_I32],
  );
  const resistorDyn = builder.addImport(
    'env',
    'resistorDyn',
    [VAL_I32, VAL_F64, VAL_F64],
    [VAL_I32],
  );
  const combineDynReset = builder.addImport('env', 'combineDynReset', [], []);
  const combineDynPush = builder.addImport('env', 'combineDynPush', [VAL_I32], []);
  const combineDynFinish = builder.addImport('env', 'combineDynFinish', [], [VAL_I32]);
  const callHelper = builder.addImport(
    'env',
    'callHelper',
    [VAL_I32, VAL_I32, VAL_F64, VAL_F64, VAL_F64, VAL_F64],
    [VAL_F64],
  );

  const nativeCalleeImports = new Map<string, NativeCalleeImport>();
  for (let i = 0; i < collector.helpers.length; i++) {
    const h = collector.helpers[i]!;
    if (h.nativeImportName === undefined || nativeCalleeImports.has(h.nativeImportName)) continue;
    const pTypes: ValType[] = h.paramKinds.map((k): ValType =>
      k === STATE_KIND_BOOL ? VAL_I32 : VAL_F64,
    );
    const rTypes: ValType[] =
      h.returnKind === undefined ? [] : [h.returnKind === STATE_KIND_BOOL ? VAL_I32 : VAL_F64];
    const importIdx = builder.addImport('env', `nh:${h.nativeImportName}`, pTypes, rTypes);
    nativeCalleeImports.set(h.nativeImportName, {
      importIdx,
      paramKinds: h.paramKinds,
      returnKind: h.returnKind,
    });
  }
  const nativeHelperNames = [...nativeCalleeImports.keys()];

  const toInt32Slow = emitToInt32SlowHelper(builder);
  const writePinFastHelper =
    collector.pinIndices.length > 0 ? emitWritePinFastHelper(builder, writePinFast) : -1;
  const readLocalIndices = [...collector.readLocalSet].sort((a, b) => a - b);
  const writtenLocalIndices = [...collector.writtenStateIndices]
    .map((slot) => collector.stateLocalMap.get(slot)!)
    .sort((a, b) => a - b);

  const emitter = new WasmStepEmitter(
    collector,
    sessionLayout,
    readLocalIndices,
    writtenLocalIndices,
    {
      toInt32Slow,
      writePinFastHelper,
      checkPc,
      checkDuration,
      throwTimeRange,
      checkBoolean,
      mathRem,
      mathPow,
      mathRound,
      mathMin,
      mathMax,
      readPinLevel,
      memLoad,
      memStore,
      writeCode,
      writePinFast,
      writePinWasm,
      writePin,
      writeHostPin,
      hostAssert,
      settleFusedFast,
      settleFusedWasm,
      settleFusedFull,
      finishCheckpoint,
      pauseInline,
      resistorDyn,
      combineDynReset,
      combineDynPush,
      combineDynFinish,
      callHelper,
    },
    metas.length,
    nativeCalleeImports,
    undefined,
    builder,
  );

  const sortedPcs = metas.map((m) => m.entry.pcValue).sort((a, b) => a - b);
  emitter.emitShard(metas, sortedPcs);
  const stepFunc = builder.addFunction([VAL_F64, VAL_F64], [], emitter.localTypes, emitter.code);
  builder.exportFunction('step', stepFunc);

  const binary = builder.finish();
  let module: WasmModuleHandle;
  try {
    module = new wasmApi.Module(binary);
  } catch {
    return undefined;
  }

  const allEntriesCovered = metas.length === orderedEntries.length;
  const resumableSuffixFree = orderedEntries.every(
    (entry) => entry.duration === undefined || (entry.suffix.length === 0 && !entry.isolated),
  );
  const resumeEntries: [number, { readonly stop: boolean }][] = [];
  if (resumableSuffixFree) {
    for (const entry of orderedEntries) {
      if (entry.duration !== undefined && entry.resumeId !== 0) {
        resumeEntries.push([entry.resumeId, { stop: entry.stop }]);
      }
    }
  }

  const plan: WasmShardPlan = {
    wasmPcs: metas.map((m) => m.entry.pcValue),
    allEntriesCovered,
    pcIndex: binding.pc.index,
    sessionLayout,
    stateSlots: collector.stateSlots,
    stateKinds: collector.stateKinds,
    readLocalIndices,
    hostPinNames: collector.hostPinNames,
    resistors: collector.resistors,
    helpers: collector.helpers,
    nativeHelperNames,
    messages: collector.messages,
    resumableSuffixFree,
    resumeEntries,
    wasmBytes: binary.byteLength,
  };

  return { module, plan };
}

/**
 * Compile one eligible host-free helper function into a standalone WebAssembly module
 * importing the shared session linear memory, arithmetic/memory helpers, and native callees.
 */
export function compileNativeWasmHelperArtifact(
  fnName: string,
  binding: DirectJitBinding,
  layout: WasmSessionMemoryLayout,
): CompiledNativeWasmHelper | undefined {
  const analysis = analyzeNativeHelper(fnName, binding, new Set([fnName]), { hit: false });
  if (analysis === undefined) return undefined;
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) return undefined;

  const builder = new WasmModuleBuilder();
  builder.importMemory('env', 'memory', layout.memoryPages);
  const checkBoolean = builder.addImport('env', 'checkBoolean', [VAL_F64], [VAL_I32]);
  const mathRem = builder.addImport('env', 'mathRem', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathPow = builder.addImport('env', 'mathPow', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathRound = builder.addImport('env', 'mathRound', [VAL_F64], [VAL_F64]);
  const mathMin = builder.addImport('env', 'mathMin', [VAL_F64, VAL_F64], [VAL_F64]);
  const mathMax = builder.addImport('env', 'mathMax', [VAL_F64, VAL_F64], [VAL_F64]);
  const readPinLevel = builder.addImport('env', 'readPinLevel', [VAL_I32], [VAL_I32]);
  const memLoad = builder.addImport(
    'env',
    'memLoad',
    [VAL_I32, VAL_F64, VAL_I32, VAL_I32],
    [VAL_F64],
  );
  const memStore = builder.addImport(
    'env',
    'memStore',
    [VAL_I32, VAL_F64, VAL_F64, VAL_I32, VAL_I32],
    [VAL_I32],
  );
  const writeCode = builder.addImport(
    'env',
    'writeCode',
    [VAL_I32, VAL_I32, VAL_F64, VAL_F64],
    [VAL_I32],
  );

  const calleeImports = new Map<string, NativeCalleeImport>();
  for (const calleeName of analysis.directCallees) {
    const calleeFn = binding.functions!.get(calleeName)!;
    const cParamKinds: StateValueKind[] = calleeFn.params.map((p) =>
      p.type.kind === 'bool' ? STATE_KIND_BOOL : STATE_KIND_NUMBER,
    );
    const cReturnKind: StateValueKind | undefined =
      calleeFn.returns?.kind === 'bool'
        ? STATE_KIND_BOOL
        : calleeFn.returns?.kind === 'number'
          ? STATE_KIND_NUMBER
          : undefined;
    const pTypes: ValType[] = cParamKinds.map((k): ValType =>
      k === STATE_KIND_BOOL ? VAL_I32 : VAL_F64,
    );
    const rTypes: ValType[] =
      cReturnKind === undefined ? [] : [cReturnKind === STATE_KIND_BOOL ? VAL_I32 : VAL_F64];
    const importIdx = builder.addImport('env', `nh:${calleeName}`, pTypes, rTypes);
    calleeImports.set(calleeName, {
      importIdx,
      paramKinds: cParamKinds,
      returnKind: cReturnKind,
    });
  }

  const toInt32Slow = emitToInt32SlowHelper(builder);

  const helperCollector: ShardCollector = {
    binding,
    stateSlots: [],
    stateLocalMap: new Map(),
    stateKinds: [],
    readLocalSet: new Set(),
    writtenStateIndices: new Set(),
    pinIndices: [],
    pinLocalMap: new Map(),
    hostPinNames: [],
    hostPinMap: new Map(),
    resistorMap: new Map(),
    resistors: [],
    helperMap: new Map(),
    helpers: [],
    helperRawList: [],
    messageMap: new Map(),
    messages: [],
  };

  const helperMeta: EntryMeta = {
    entry: {} as Instruction,
    source: {
      operations: analysis.fn.body.operations,
      deadOps: new Set(),
      usedValues: new Set(),
      constBools: analysis.fold.constBools,
      constants: undefined,
      deferPinPublish: false,
      singleWritePins: new Set(),
      hasBranchRedirect: false,
      requiresBatchFallback: false,
      delay: undefined,
      resistorSites: new Map(),
      resolvedFunctions: new Map(),
    },
    fold: analysis.fold,
    delay: undefined,
    readsTime: analysis.usesTime,
    dynamicDuration: false,
    writesDynamicPc: false,
    hasPause: false,
    resumeId: 0,
    hasStateReloadOp: false,
    writtenStateSlots: new Set(),
    helperWrittenSlots: new Set(),
    writtenMemories: new Set(),
    barrierStates: [],
    barrierMemories: [],
    promo: {} as EntryPromoFacts,
    ssaUseIds: analysis.ssaUseIds,
    ssaUseVals: analysis.ssaUseVals,
    ssaMaxId: analysis.ssaMaxId,
    ssaNonInt32Uses: analysis.ssaNonInt32Uses,
  };

  const emitter = new WasmStepEmitter(
    helperCollector,
    layout,
    [],
    [],
    {
      toInt32Slow,
      writePinFastHelper: -1,
      checkPc: -1,
      checkDuration: -1,
      throwTimeRange: -1,
      checkBoolean,
      mathRem,
      mathPow,
      mathRound,
      mathMin,
      mathMax,
      readPinLevel,
      memLoad,
      memStore,
      writeCode,
      writePinFast: -1,
      writePinWasm: -1,
      writePin: -1,
      writeHostPin: -1,
      hostAssert: -1,
      settleFusedFast: -1,
      settleFusedWasm: -1,
      settleFusedFull: -1,
      finishCheckpoint: -1,
      pauseInline: -1,
      resistorDyn: -1,
      combineDynReset: -1,
      combineDynPush: -1,
      combineDynFinish: -1,
      callHelper: -1,
    },
    0,
    calleeImports,
    {
      paramKinds: analysis.paramKinds,
      returnKind: analysis.returnKind,
      valueKinds: analysis.valueKinds,
      usesTime: analysis.usesTime,
    },
  );

  emitter.emitNativeHelper(analysis.fn, helperMeta, analysis.usesTime);

  const paramTypes: ValType[] = analysis.paramKinds.map((k): ValType =>
    k === STATE_KIND_BOOL ? VAL_I32 : VAL_F64,
  );
  const resultTypes: ValType[] =
    analysis.returnKind === undefined
      ? []
      : [analysis.returnKind === STATE_KIND_BOOL ? VAL_I32 : VAL_F64];
  const fnIdx = builder.addFunction(paramTypes, resultTypes, emitter.localTypes, emitter.code);
  builder.exportFunction('fn', fnIdx);

  const binary = builder.finish();
  let module: WasmModuleHandle;
  try {
    module = new wasmApi.Module(binary);
  } catch {
    return undefined;
  }

  return {
    name: fnName,
    module,
    paramKinds: analysis.paramKinds,
    returnKind: analysis.returnKind,
    directCallees: analysis.directCallees,
    usesTime: analysis.usesTime,
    wasmBytes: binary.byteLength,
  };
}
