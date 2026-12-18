import type {
  InputPath,
  MemoryRefIR,
  OperationIR,
  PinRefIR,
  RegionIR,
  StoreKind,
  ValueRegionIR,
} from '@mica-js/device-model';
import { analyzeBody } from './analysis.js';
import type { BodyAnalysis } from './analysis.js';
import { Emitter } from './compiler.js';
import { value } from './compiler.js';
import type {
  CompileOptions,
  DirectResumableResources,
  ExecutionHost,
  GeneratedPosition,
  ReactionFrame,
  ResourceHandle,
} from './types.js';
import { createEnum, runtimeHelpers } from './values.js';
import { appendLines } from './direct-jit/helpers.js';

/**
 * Synchronous reaction/function compiler.
 *
 * A `SynchronousProgram` is instance independent: it owns the emitted functions and a
 * compiler-owned constant pool. `bind(host)` creates the per-instance resource handles and
 * returns a runner, so one program may be shared by many device instances without leaking
 * state between them.
 *
 * The compiler admits a body only when the complete reachable static call graph is
 * suspension free and acyclic. Anything it cannot prove falls back as a whole by returning
 * `undefined`; it never executes part of a body and then discovers a suspension.
 */
export type SynchronousResolver = (name: string) => RegionIR | undefined;

export interface SynchronousCompileOptions extends CompileOptions {
  /**
   * Fixed resource handles are bound by default because synchronous reactions are the hot
   * path this backend exists for. Set this to `false` to emit the same generic `host.read`,
   * `host.sample`, `host.load`, ... operations as the generator backend; `program.bind` then
   * never calls `host.bind`.
   */
  readonly bindResources?: boolean;
  /**
   * Static function resolver. Every `call`/`callValue` reachable from the root must resolve
   * to a region, otherwise the whole program is rejected. The reachable call graph must be
   * acyclic; a recursive or mutually recursive graph is rejected as a whole. The resolver is
   * consulted once per call name.
   */
  readonly resolveFunction?: SynchronousResolver;
  /** Emit flat typed-bank fast paths backed by `ExecutionHost.bindDirect` alongside `R[index]`. */
  readonly directResources?: boolean;
  /** Memoize statically valid constant resistor intents per runner and fold empty/single combines. */
  readonly hoistConstResistors?: boolean;
}

export interface SynchronousRunner {
  (args?: readonly unknown[], reaction?: ReactionFrame): unknown;
  readonly runReaction?: (reaction?: ReactionFrame) => unknown;
}

export interface SynchronousProgram {
  /** Generated source, retained for diagnostics; it is not evaluated again by `bind`. */
  readonly source: string;
  /** Names of the non-root functions compiled into this program, in first-use order. */
  readonly functions: readonly string[];
  /**
   * Fixed resource names per compiled body; body 0 is the root. Exposed so a runtime can
   * inspect bindings and tests can assert per-instance isolation.
   */
  readonly resources: readonly (readonly (readonly [ResourceKind, string])[])[];
  /**
   * Bind the program to one host/instance. When resource binding is enabled, handles are
   * cached for the lifetime of the returned runner; the program itself never captures a
   * host or an instance.
   */
  bind(host: ExecutionHost): SynchronousRunner;
}

export interface SynchronousBoundLibrary {
  /** Returns a lazily compiled synchronous runner for `name`, or `undefined` when unsupported. */
  getRunner(name: string): SynchronousRunner | undefined;
  /** Returns a direct positional-argument runner bound to `host`, or `undefined` when unsupported. */
  getPositionalRunner(name: string): ((...args: unknown[]) => unknown) | undefined;
}

export interface SynchronousFunctionLibrary {
  /** Returns whether `name` and its reachable call graph are eligible for synchronous execution (memoized O(V+E)). */
  isSupported(name: string): boolean;
  /** Number of individual functions compiled into JS so far across all bound hosts. */
  readonly compiledCount: number;
  /** Creates a per-host lazy binder sharing compiled single-function units across instances. */
  bind(host: ExecutionHost): SynchronousBoundLibrary;
}

export type ResourceKind = 'pin' | 'state' | 'memory' | 'const' | 'property';

/** Shared immutable argument list for calls and runners that pass no arguments. */
const EMPTY_ARGS: readonly unknown[] = Object.freeze([]);

interface ResolvedBody {
  readonly name: string;
  readonly region: RegionIR;
  readonly analysis: BodyAnalysis;
}

const suspensionOperations = new Set<OperationIR['kind']>([
  'wait',
  'elapse',
  'receive',
  'waitUntil',
  'redirect',
  'stop',
]);

/**
 * One compiler-owned constant table shared by every emitted function. This mirrors the
 * generator emitter's capture rules (primitive de-duplication and signed zero), but keeps
 * the table in one place so separate function emitters can share it.
 */
class ConstantPool {
  private readonly values: unknown[] = [];
  private readonly primitives = new Map<unknown, number>();
  private readonly negativeZero = Symbol('negative zero');

  capture(input: unknown): string {
    const primitive = input === null || typeof input !== 'object';
    const key = Object.is(input, -0) ? this.negativeZero : input;
    if (primitive) {
      const existing = this.primitives.get(key);
      if (existing !== undefined) return `C[${existing}]`;
    }
    const index = this.values.push(input) - 1;
    if (primitive) this.primitives.set(key, index);
    return `C[${index}]`;
  }

  freeze(): readonly unknown[] {
    return Object.freeze(this.values.slice());
  }
}

/** Resource names bound per body; body 0 is the root. */
class ResourcePlan {
  readonly specs: [ResourceKind, string][][];

  private readonly indices = new Map<string, number>();

  constructor(count: number) {
    this.specs = Array.from({ length: count }, () => []);
  }

  index(body: number, kind: ResourceKind, name: string): number {
    const key = `${body}\0${kind}\0${name}`;
    let index = this.indices.get(key);
    if (index === undefined) {
      index = this.specs[body]!.length;
      this.specs[body]!.push([kind, name]);
      this.indices.set(key, index);
    }
    return index;
  }

  expression(body: number, kind: ResourceKind, name: string): string {
    return `R[${this.index(body, kind, name)}]`;
  }
}

/**
 * The generator emitter's operation emission is reused verbatim. Only the call operation is
 * replaced: static calls become direct calls to the emitted synchronous function instead of
 * `host.call` plus `yield* H.delegate`. No source text is rewritten after emission.
 */
const syncUnaryOps: Record<string, string> = {
  positive: '+',
  negate: '-',
  not: '!',
  bitNot: '~',
};

const syncBinaryOps: Record<string, string> = {
  add: '+',
  subtract: '-',
  multiply: '*',
  divide: '/',
  remainder: '%',
  power: '**',
  equal: '===',
  notEqual: '!==',
  lessThan: '<',
  lessThanOrEqual: '<=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  bitAnd: '&',
  bitOr: '|',
  bitXor: '^',
  shiftLeft: '<<',
  shiftRight: '>>',
  shiftRightUnsigned: '>>>',
};

const inlineSyncLiteral = (val: unknown): string | undefined => {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val === null) return 'null';
  if (typeof val === 'number' && Number.isSafeInteger(val) && !Object.is(val, -0))
    return String(val);
  if (typeof val === 'string')
    return JSON.stringify(val)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  return undefined;
};

const pureSamplerAllowedOps = new Set<OperationIR['kind']>([
  'parameter',
  'constant',
  'readSample',
  'field',
  'unary',
  'binary',
  'numeric',
  'isNone',
  'nonNull',
  'optional',
  'refEqual',
  'length',
  'index',
  'select',
  'returnValue',
  'yield',
]);

class SynchronousEmitter extends Emitter {
  private inlineExprs = new Map<number, string>();
  private foldableOps = new Set<OperationIR>();
  private useCount = new Map<number, number>();
  private callArgIds = new Set<number>();
  private boolTestIds = new Set<number>();
  private posNumConsts = new Map<number, number>();
  private select10Map = new Map<number, string>();
  private forceDirectPinSample = false;

  private readonly positionalParams: boolean;

  constructor(
    analysis: BodyAnalysis,
    options: CompileOptions,
    private readonly pool: ConstantPool,
    private readonly plan: ResourcePlan,
    private readonly bodyIndex: number,
    private readonly functions: ReadonlyMap<string, number>,
    bindResources: boolean,
    private readonly useDirectResources: boolean,
    hoistConstResistors: boolean,
    private readonly usedHelpers: Set<string>,
    private readonly externalCallees?: Map<string, number>,
  ) {
    super(analysis, options, false);
    this.positionalParams = bodyIndex > 0 || externalCallees !== undefined;
    if (bindResources) {
      this.bindingFor = (kind, name) => this.plan.expression(this.bodyIndex, kind, name);
      if (useDirectResources) {
        this.directBindingFor = (kind, name) => this.plan.index(this.bodyIndex, kind, name);
      }
      this.hoistConstResistors = hoistConstResistors;
    }
  }

  protected override val(id: number): string {
    return this.inlineExprs.get(id) ?? value(id);
  }

  protected override capture(input: unknown): string {
    return this.pool.capture(input);
  }

  protected override ref(ref: PinRefIR | MemoryRefIR): string {
    return ref.kind === 'parameter' && this.positionalParams ? `a${ref.index}` : super.ref(ref);
  }

  protected override reactionValueExpr(binding: 'previous' | 'current'): string {
    return this.positionalParams
      ? `H.reactionValue(undefined, ${JSON.stringify(binding)})`
      : super.reactionValueExpr(binding);
  }

  protected override emitDirectStateReadExpr(directIndex: number): string {
    this.usedHelpers.add('rs');
    return `(SF ? DS[DSI[${directIndex}]] : rs(D, R, ${directIndex}))`;
  }

  protected override emitDirectConstReadExpr(
    directIndex: number,
    resource: string,
    name: string,
  ): string {
    this.usedHelpers.add('rc');
    return `(CF ? DC[${directIndex}] : rc(host, D, ${directIndex}, ${this.capture(resource)}, ${this.capture(name)}))`;
  }

  protected override emitDirectPinSampleExpr(directIndex: number): string {
    if (this.forceDirectPinSample) return `DP[${directIndex}].sample`;
    this.usedHelpers.add('ps');
    return `(PF ? DP[${directIndex}].sample : ps(D, R, ${directIndex}))`;
  }

  protected override emitDirectStateWrite(
    directIndex: number,
    _bound: string,
    val: string,
    maybeObject: boolean,
  ): void {
    const helper = maybeObject ? 'wso' : 'ws';
    const fastHelper = maybeObject ? 'wsof' : 'wsf';
    this.usedHelpers.add(helper);
    this.line(
      `WF ? ${fastHelper}(D, R, ${directIndex}, ${val}) : ${helper}(D, R, ${directIndex}, ${val});`,
    );
  }

  protected override emitDirectMemoryStore(
    kind: StoreKind,
    directIndex: number,
    _bound: string,
    off: string,
    val: string,
  ): void {
    this.usedHelpers.add(kind);
    this.line(
      `MF ? smf_${kind}(D, R, ${directIndex}, ${off}, ${val}) : sm_${kind}(D, R, ${directIndex}, ${off}, ${val});`,
    );
  }

  private analyzeFunctionFolding(root: RegionIR): boolean {
    this.useCount.clear();
    this.callArgIds.clear();
    this.boolTestIds.clear();
    this.foldableOps.clear();

    let pinSampleCount = 0;
    let pureSampler = this.useDirectResources;
    const bump = (id: number): void => {
      this.useCount.set(id, (this.useCount.get(id) ?? 0) + 1);
    };

    const scanUses = (region: RegionIR): void => {
      for (const op of region.operations) {
        if (!pureSamplerAllowedOps.has(op.kind)) pureSampler = false;
        switch (op.kind) {
          case 'readSample':
            if (
              op.pin.kind === 'pin' &&
              this.directBindingFor?.('pin', op.pin.name) !== undefined
            ) {
              pinSampleCount++;
            } else {
              pureSampler = false;
            }
            break;
          case 'unary':
          case 'field':
          case 'length':
          case 'optional':
          case 'isNone':
          case 'nonNull':
          case 'local':
          case 'localWrite':
          case 'write':
          case 'resistor':
          case 'writeIntent':
          case 'send':
          case 'returnValue':
          case 'yield':
            bump(
              op.kind === 'local' ? op.initial : op.kind === 'resistor' ? op.resistance : op.value,
            );
            break;
          case 'binary':
            bump(op.left);
            bump(op.right);
            break;
          case 'numeric':
          case 'bytes':
          case 'combineIntents':
            for (const id of op.kind === 'numeric'
              ? op.args
              : op.kind === 'bytes'
                ? op.elements
                : op.values) {
              bump(id);
            }
            break;
          case 'record':
            for (const f of op.fields) bump(f.value);
            break;
          case 'index':
            bump(op.value);
            bump(op.index);
            break;
          case 'load8':
          case 'load16le':
          case 'load16be':
          case 'load32le':
          case 'load32be':
          case 'loadF32le':
          case 'loadF64le':
            bump(op.offset);
            break;
          case 'store8':
          case 'store16le':
          case 'store16be':
          case 'store32le':
          case 'store32be':
          case 'storeF32le':
          case 'storeF64le':
            bump(op.offset);
            bump(op.value);
            break;
          case 'copyBytes':
            bump(op.offset);
            bump(op.length);
            break;
          case 'call':
          case 'callValue':
            for (const arg of op.args) {
              if (arg.kind === 'value') {
                bump(arg.value);
                this.callArgIds.add(arg.value);
              }
            }
            break;
          case 'if':
            bump(op.condition);
            this.boolTestIds.add(op.condition);
            scanUses(op.yes);
            if (op.no) scanUses(op.no);
            break;
          case 'select':
            bump(op.condition);
            this.boolTestIds.add(op.condition);
            scanUses(op.yes.body);
            scanUses(op.no.body);
            break;
          case 'and':
          case 'or':
            bump(op.left);
            this.boolTestIds.add(op.left);
            scanUses(op.right.body);
            break;
          case 'match':
            bump(op.value);
            for (const arm of op.arms) scanUses(arm.body);
            if (op.otherwise) scanUses(op.otherwise);
            break;
          case 'while':
            scanUses(op.test.body);
            scanUses(op.body);
            break;
          case 'loop':
            scanUses(op.body);
            break;
          case 'assert':
            bump(op.condition);
            this.boolTestIds.add(op.condition);
            if (op.message) scanUses(op.message.body);
            break;
          case 'debugTrap':
            if (op.pc !== undefined) bump(op.pc);
            break;
          default:
            break;
        }
      }
    };
    scanUses(root);

    const markChain = (region: RegionIR): void => {
      const candidates = new Map<number, OperationIR>();
      const consume = (id: number): void => {
        const cand = candidates.get(id);
        if (cand !== undefined) {
          this.foldableOps.add(cand);
          candidates.delete(id);
        }
      };

      for (const op of region.operations) {
        const node = this.analysis.byOperation.get(op);
        if (node !== undefined && this.analysis.eliminated.has(node.position)) continue;
        if (node !== undefined && this.analysis.folded.has(node.position)) continue;
        switch (op.kind) {
          case 'constant':
          case 'localRead':
            break;
          case 'readSample':
            if (
              op.pin.kind === 'pin' &&
              this.useCount.get(op.result) === 1 &&
              !this.callArgIds.has(op.result) &&
              (!this.boolTestIds.has(op.result) || this.knownBooleans.has(op.result)) &&
              this.directBindingFor?.('pin', op.pin.name) !== undefined
            ) {
              candidates.set(op.result, op);
            }
            break;
          case 'field':
            consume(op.value);
            if (
              this.useCount.get(op.result) === 1 &&
              !this.callArgIds.has(op.result) &&
              (!this.boolTestIds.has(op.result) || this.knownBooleans.has(op.result)) &&
              /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(op.field)
            ) {
              candidates.set(op.result, op);
            }
            break;
          case 'unary':
            consume(op.value);
            if (
              this.useCount.get(op.result) === 1 &&
              !this.callArgIds.has(op.result) &&
              (!this.boolTestIds.has(op.result) || this.knownBooleans.has(op.result)) &&
              syncUnaryOps[op.operator] !== undefined
            ) {
              candidates.set(op.result, op);
            }
            break;
          case 'binary':
            consume(op.left);
            consume(op.right);
            if (
              this.useCount.get(op.result) === 1 &&
              !this.callArgIds.has(op.result) &&
              (!this.boolTestIds.has(op.result) || this.knownBooleans.has(op.result))
            ) {
              candidates.set(op.result, op);
            }
            break;
          case 'select': {
            consume(op.condition);
            const leafArms =
              this.isPureLeafValueRegion(op.yes) && this.isPureLeafValueRegion(op.no);
            if (!leafArms) {
              candidates.clear();
              markChain(op.yes.body);
              markChain(op.no.body);
            }
            if (
              this.useCount.get(op.result) === 1 &&
              !this.callArgIds.has(op.result) &&
              (!this.boolTestIds.has(op.result) || this.knownBooleans.has(op.result)) &&
              (leafArms ||
                (this.simpleValueExpr(op.yes) !== undefined &&
                  this.simpleValueExpr(op.no) !== undefined))
            ) {
              candidates.set(op.result, op);
            }
            break;
          }
          case 'optional':
          case 'isNone':
          case 'nonNull':
          case 'length':
            consume(op.value);
            break;
          case 'index':
            consume(op.value);
            consume(op.index);
            break;
          case 'numeric':
          case 'bytes':
          case 'combineIntents':
            for (const id of op.kind === 'numeric'
              ? op.args
              : op.kind === 'bytes'
                ? op.elements
                : op.values) {
              consume(id);
            }
            break;
          case 'record':
            for (const f of op.fields) consume(f.value);
            break;
          case 'load8':
          case 'load16le':
          case 'load16be':
          case 'load32le':
          case 'load32be':
          case 'loadF32le':
          case 'loadF64le':
            consume(op.offset);
            break;
          case 'returnValue':
          case 'yield':
            consume(op.value);
            break;
          case 'write':
          case 'writeIntent':
          case 'send':
            consume(op.value);
            candidates.clear();
            break;
          case 'local':
            consume(op.initial);
            candidates.clear();
            break;
          case 'localWrite':
            consume(op.value);
            candidates.clear();
            break;
          case 'store8':
          case 'store16le':
          case 'store16be':
          case 'store32le':
          case 'store32be':
          case 'storeF32le':
          case 'storeF64le':
            consume(op.offset);
            consume(op.value);
            candidates.clear();
            break;
          case 'copyBytes':
            consume(op.offset);
            consume(op.length);
            candidates.clear();
            break;
          case 'if':
            consume(op.condition);
            candidates.clear();
            markChain(op.yes);
            if (op.no) markChain(op.no);
            break;
          case 'and':
          case 'or':
            consume(op.left);
            candidates.clear();
            markChain(op.right.body);
            break;
          case 'match':
            consume(op.value);
            candidates.clear();
            for (const arm of op.arms) markChain(arm.body);
            if (op.otherwise) markChain(op.otherwise);
            break;
          case 'while':
            candidates.clear();
            markChain(op.test.body);
            markChain(op.body);
            break;
          case 'loop':
            candidates.clear();
            markChain(op.body);
            break;
          case 'assert':
            consume(op.condition);
            candidates.clear();
            if (op.message) markChain(op.message.body);
            break;
          case 'debugTrap':
            if (op.pc !== undefined) consume(op.pc);
            candidates.clear();
            break;
          default:
            candidates.clear();
            break;
        }
      }
    };
    markChain(root);

    return pureSampler && pinSampleCount >= 4;
  }

  private isPureLeafValueRegion(region: ValueRegionIR): boolean {
    const ops = region.body.operations;
    if (ops.length === 0 || ops.length > 8) return false;
    const tail = ops[ops.length - 1]!;
    if (tail.kind !== 'yield') return false;
    const defined = new Set<number>();
    for (let i = 0; i < ops.length - 1; i++) {
      const op = ops[i]!;
      const node = this.analysis.byOperation.get(op);
      if (node !== undefined && this.analysis.eliminated.has(node.position)) continue;
      if (op.kind === 'constant') {
        const c = op.constant;
        if (
          c.kind !== 'number' &&
          c.kind !== 'bool' &&
          c.kind !== 'string' &&
          c.kind !== 'none' &&
          c.kind !== 'enum'
        ) {
          return false;
        }
        const val =
          c.kind === 'none' ? null : c.kind === 'enum' ? createEnum(c.name, c.member) : c.value;
        if (inlineSyncLiteral(val) === undefined) return false;
        defined.add(op.result);
      } else if (op.kind === 'localRead') {
        defined.add(op.result);
      } else {
        return false;
      }
    }
    return defined.has(tail.value);
  }

  private tryFoldSingleUseOp(op: OperationIR): string | undefined {
    switch (op.kind) {
      case 'readSample': {
        const directIndex =
          op.pin.kind === 'pin' ? this.directBindingFor?.('pin', op.pin.name) : undefined;
        return directIndex !== undefined ? this.emitDirectPinSampleExpr(directIndex) : undefined;
      }
      case 'field':
        return `${this.val(op.value)}.${op.field}`;
      case 'unary': {
        const operator = syncUnaryOps[op.operator];
        return operator !== undefined ? `(${operator}${this.val(op.value)})` : undefined;
      }
      case 'binary': {
        if (op.operator === 'equal' || op.operator === 'notEqual') {
          let type = this.types.get(op.left);
          if (type?.kind === 'optional') type = type.inner;
          const eq =
            type &&
            (type.kind === 'number' ||
              type.kind === 'string' ||
              type.kind === 'bool' ||
              type.kind === 'enum')
              ? `(${this.val(op.left)} === ${this.val(op.right)})`
              : `H.equalValues(${this.val(op.left)}, ${this.val(op.right)})`;
          return op.operator === 'notEqual' ? `!${eq}` : eq;
        }
        const operator = syncBinaryOps[op.operator];
        return operator !== undefined
          ? `(${this.val(op.left)} ${operator} ${this.val(op.right)})`
          : undefined;
      }
      case 'select': {
        const yesExpr = this.simpleValueExpr(op.yes);
        const noExpr = yesExpr === undefined ? undefined : this.simpleValueExpr(op.no);
        if (yesExpr === undefined || noExpr === undefined) return undefined;
        const condExpr = this.boolTest(op.condition);
        if (yesExpr === '1' && noExpr === '0') {
          this.select10Map.set(op.result, condExpr);
        }
        return `(${condExpr} ? ${yesExpr} : ${noExpr})`;
      }
      default:
        return undefined;
    }
  }

  protected override operation(
    op: OperationIR,
    path: InputPath,
    output?: { slot: string; label: string },
  ): void {
    if ('result' in op) this.types.set(op.result, op.type);
    const node = this.analysis.byOperation.get(op)!;
    if (this.analysis.eliminated.has(node.position)) return;

    if ('result' in op && this.analysis.folded.has(node.position)) {
      const folded = this.analysis.folded.get(node.position);
      if (!this.callArgIds.has(op.result)) {
        const lit = inlineSyncLiteral(folded);
        this.inlineExprs.set(op.result, lit ?? this.capture(folded));
        if (typeof folded === 'number' && Number.isFinite(folded) && folded > 0) {
          this.posNumConsts.set(op.result, folded);
        }
        return;
      }
      super.operation(op, path, output);
      return;
    }

    if (
      'result' in op &&
      !this.callArgIds.has(op.result) &&
      op.kind === 'constant' &&
      (op.constant.kind === 'number' ||
        op.constant.kind === 'bool' ||
        op.constant.kind === 'string' ||
        op.constant.kind === 'none' ||
        op.constant.kind === 'enum')
    ) {
      const val =
        op.constant.kind === 'none'
          ? null
          : op.constant.kind === 'enum'
            ? createEnum(op.constant.name, op.constant.member)
            : op.constant.value;
      const lit = inlineSyncLiteral(val);
      if (lit !== undefined) {
        this.inlineExprs.set(op.result, lit);
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
          this.posNumConsts.set(op.result, val);
        }
        return;
      }
    }

    if (op.kind === 'binary' && op.operator === 'multiply') {
      const kLeft = this.posNumConsts.get(op.left);
      const selRight = kLeft !== undefined ? this.select10Map.get(op.right) : undefined;
      const kRight = selRight === undefined ? this.posNumConsts.get(op.right) : undefined;
      const selLeft = kRight !== undefined ? this.select10Map.get(op.left) : undefined;
      const k = selRight !== undefined ? kLeft : selLeft !== undefined ? kRight : undefined;
      const condExpr = selRight ?? selLeft;
      if (k !== undefined && condExpr !== undefined) {
        const expr = `(${condExpr} ? ${k} : 0)`;
        if (this.foldableOps.has(op)) {
          this.inlineExprs.set(op.result, expr);
          return;
        }
        this.line(`const ${value(op.result)} = ${expr};`);
        return;
      }
    }

    if (this.foldableOps.has(op) && 'result' in op) {
      const expr = this.tryFoldSingleUseOp(op);
      if (expr !== undefined) {
        this.inlineExprs.set(op.result, expr);
        return;
      }
    }

    super.operation(op, path, output);
  }

  emitFunction(
    index: number,
    region: RegionIR,
    paramCount = 0,
  ): { lines: string[]; constIntents: number } {
    this.lines = [];
    this.indent = 1;
    const isPurePinSampler = this.analyzeFunctionFolding(region);
    if (isPurePinSampler) {
      this.inlineExprs.clear();
      this.posNumConsts.clear();
      this.select10Map.clear();
      this.types.clear();
      this.forceDirectPinSample = true;
      this.block('if (PF)', () => this.region(region, []));
      this.forceDirectPinSample = false;
    }
    this.inlineExprs.clear();
    this.posNumConsts.clear();
    this.select10Map.clear();
    this.types.clear();
    this.region(region, []);
    const bodyLines = this.lines;
    const header = !this.positionalParams
      ? 'function f0(host, args, reaction, F) {'
      : `function f${index}(host, F${paramCount > 0 ? ', ' + Array.from({ length: paramCount }, (_, i) => `a${i}`).join(', ') : ''}) {`;
    const prelude: string[] = [header];
    const specs = this.plan.specs[index]!;
    if (specs.length > 0) {
      const bodyText = bodyLines.join('\n');
      const uses = (ident: string): boolean => new RegExp(`\\b${ident}\\b`).test(bodyText);
      const usesR = uses('R');
      const usesD = uses('D');
      if (usesR) prelude.push(`  const R = F.h[${index}];`);
      if (this.useDirectResources) {
        const bindings: string[] = [];
        if (uses('DS')) bindings.push('DS = D?.states');
        if (uses('DSI')) bindings.push('DSI = D?.stateIndices');
        if (uses('SF')) bindings.push(`SF = (F.m[${index}] & 2) !== 0`);
        if (uses('WF')) bindings.push(`WF = (F.m[${index}] & 8) !== 0`);
        if (uses('MF')) bindings.push(`MF = (F.m[${index}] & 16) !== 0`);
        if (uses('DP')) bindings.push('DP = D?.pins');
        if (uses('DPS')) bindings.push('DPS = D?.pinSlots');
        if (uses('DM')) bindings.push('DM = D?.deferred');
        if (uses('PF')) {
          bindings.push('DF = D?.deferredCount', `PF = (F.m[${index}] & 1) !== 0 && DF[0] === 0`);
        }
        if (uses('MB')) bindings.push('MB = D?.memoryBytes');
        if (uses('MV')) bindings.push('MV = D?.memoryViews');
        if (uses('ML')) bindings.push('ML = D?.memoryLengths');
        if (uses('MS')) bindings.push('MS = D?.memorySlots');
        if (uses('MC')) bindings.push('MC = D?.memoryCodeMask');
        if (uses('DC')) bindings.push('DC = D?.constants');
        if (uses('DCM')) bindings.push('DCM = D?.constantMask');
        if (uses('CF')) bindings.push(`CF = (F.m[${index}] & 4) !== 0`);
        if (uses('VE')) bindings.push('VE = D?.versionEpoch');
        if (bindings.length > 0 || usesD) {
          prelude.push(`  const D = F.d[${index}];`);
          if (bindings.length > 0) prelude.push(`  const ${bindings.join(', ')};`);
        }
      }
      if (this.constIntentCount > 0) {
        prelude.push(`  const CI = F.ci[${index}];`);
      }
    }
    return {
      lines: [...prelude, ...bodyLines, '}'],
      constIntents: this.constIntentCount,
    };
  }

  protected override emitOperation(
    operation: OperationIR,
    path: InputPath,
    position: GeneratedPosition | undefined,
    output?: { slot: string; label: string },
  ): void {
    if (this.positionalParams) {
      if (operation.kind === 'parameter') {
        this.line(`const ${value(operation.result)} = a${operation.index};`);
        return;
      }
      if (operation.kind === 'reactionValue') {
        this.line(
          `const ${value(operation.result)} = H.reactionValue(undefined, ${JSON.stringify(operation.binding)});`,
        );
        return;
      }
      if (operation.kind === 'reactionCapture') {
        this.line(
          `const ${value(operation.result)} = H.reactionCapture(undefined, ${operation.index});`,
        );
        return;
      }
    }
    if (operation.kind === 'call' || operation.kind === 'callValue') {
      if (this.externalCallees !== undefined) {
        let slot = this.externalCallees.get(operation.name);
        if (slot === undefined) {
          slot = this.externalCallees.size;
          this.externalCallees.set(operation.name, slot);
        }
        const args = operation.args.map((argument) => this.argument(argument)).join(', ');
        const call = `F.fn[${slot}](host${args.length ? `, ${args}` : ''})`;
        if (operation.kind === 'callValue') {
          this.line(`const ${value(operation.result)} = ${call};`);
        } else {
          this.line(`${call};`);
        }
        return;
      }
      const target = this.functions.get(operation.name);
      if (target === undefined) throw new Unsupported();
      const args = operation.args.map((argument) => this.argument(argument)).join(', ');
      // Model functions are invoked like Instance.invoke: no reaction frame is inherited.
      const call = `f${target}(host, F${args.length ? `, ${args}` : ''})`;
      if (operation.kind === 'callValue') {
        this.line(`const ${value(operation.result)} = ${call};`);
      } else {
        this.line(`${call};`);
      }
      return;
    }
    super.emitOperation(operation, path, position, output);
  }
}

function regionParamCount(region: RegionIR): number {
  let maxIndex = -1;
  const checkRef = (ref: PinRefIR | MemoryRefIR): void => {
    if (ref.kind === 'parameter' && ref.index > maxIndex) maxIndex = ref.index;
  };
  const visitRegion = (body: RegionIR): void => {
    for (const op of body.operations) {
      switch (op.kind) {
        case 'parameter':
          if (op.index > maxIndex) maxIndex = op.index;
          break;
        case 'readSample':
        case 'writeIntent':
          checkRef(op.pin);
          break;
        case 'resistor':
          checkRef(op.to);
          break;
        case 'refEqual':
          checkRef(op.left);
          checkRef(op.right);
          break;
        case 'memoryLength':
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
        case 'copyBytes':
          checkRef(op.memory);
          break;
        case 'call':
        case 'callValue':
          for (const arg of op.args) {
            if (arg.kind !== 'value') checkRef(arg);
          }
          break;
        case 'if':
          visitRegion(op.yes);
          if (op.no !== undefined) visitRegion(op.no);
          break;
        case 'match':
          for (const arm of op.arms) visitRegion(arm.body);
          if (op.otherwise !== undefined) visitRegion(op.otherwise);
          break;
        case 'while':
          visitRegion(op.test.body);
          visitRegion(op.body);
          break;
        case 'loop':
          visitRegion(op.body);
          break;
        case 'select':
          visitRegion(op.yes.body);
          visitRegion(op.no.body);
          break;
        case 'and':
        case 'or':
          visitRegion(op.right.body);
          break;
        case 'assert':
          if (op.message !== undefined) visitRegion(op.message.body);
          break;
      }
    }
  };
  visitRegion(region);
  return maxIndex + 1;
}

class Unsupported extends Error {}

function analyze(region: RegionIR, options: CompileOptions): BodyAnalysis | undefined {
  try {
    return analyzeBody(region, options, false);
  } catch {
    return undefined;
  }
}

/**
 * Walk the reachable call graph once. A body is rejected as a whole when it contains a
 * suspension/terminal operation, an unresolvable call, or a call cycle. `byName` records
 * completed functions; `visiting` makes self/mutual recursion fail closed instead of relying
 * on native JavaScript stack depth or generator delegation behavior.
 */
function resolveBodies(
  root: RegionIR,
  resolveFunction: SynchronousResolver | undefined,
  options: CompileOptions,
): ResolvedBody[] | undefined {
  const rootAnalysis = analyze(root, options);
  if (rootAnalysis === undefined) return undefined;
  const bodies: ResolvedBody[] = [{ name: '', region: root, analysis: rootAnalysis }];
  const byName = new Map<string, number>();
  const visiting = new Set<string>();

  const visit = (body: ResolvedBody): boolean => {
    for (const node of body.analysis.nodes) {
      const operation = node.operation;
      if (suspensionOperations.has(operation.kind)) return false;
      if (operation.kind !== 'call' && operation.kind !== 'callValue') continue;
      if (visiting.has(operation.name)) return false;
      if (byName.has(operation.name)) continue;
      const resolved = resolveFunction?.(operation.name);
      if (resolved === undefined) return false;
      const index = bodies.length;
      byName.set(operation.name, index);
      visiting.add(operation.name);
      const analysis = analyze(resolved, options);
      if (analysis === undefined) return false;
      const callee: ResolvedBody = { name: operation.name, region: resolved, analysis };
      bodies.push(callee);
      if (!visit(callee)) return false;
      visiting.delete(operation.name);
    }
    return true;
  };

  return visit(bodies[0]!) ? bodies : undefined;
}

/**
 * Compile a model function (supporting parameters on root body 0 and returning
 * the body's `return` value) into one synchronous JavaScript runner.
 * Returns `undefined` when the body or its reachable call graph is not supported.
 */
export function compileSynchronousFunction(
  region: RegionIR,
  options: SynchronousCompileOptions = {},
): SynchronousProgram | undefined {
  return compileSynchronousBody(region, options);
}

/**
 * Compile a model body into one ordinary JavaScript function (plus one function per
 * statically called model function). Returns `undefined` before executing anything when the
 * body or its reachable call graph is not supported.
 */
export function compileSynchronousBody(
  region: RegionIR,
  options: SynchronousCompileOptions = {},
): SynchronousProgram | undefined {
  try {
    const bodies = resolveBodies(region, options.resolveFunction, options);
    if (bodies === undefined) return undefined;
    const indexByName = new Map<string, number>();
    bodies.forEach((body, index) => {
      if (index > 0) indexByName.set(body.name, index);
    });
    const pool = new ConstantPool();
    const plan = new ResourcePlan(bodies.length);
    const bindResources = options.bindResources !== false;
    const directResources = bindResources && options.directResources === true;
    const hoistConstResistors = bindResources && options.hoistConstResistors === true;
    const constIntentCounts = new Array<number>(bodies.length).fill(0);
    const usedHelpers = new Set<string>();
    const fnLines: string[] = [];
    for (let index = 0; index < bodies.length; index++) {
      const body = bodies[index]!;
      const emitter = new SynchronousEmitter(
        body.analysis,
        options,
        pool,
        plan,
        index,
        indexByName,
        bindResources,
        directResources,
        hoistConstResistors,
        usedHelpers,
      );
      const paramCount = index === 0 ? 0 : regionParamCount(body.region);
      const emitted = emitter.emitFunction(index, body.region, paramCount);
      constIntentCounts[index] = emitted.constIntents;
      appendLines(fnLines, emitted.lines);
    }
    const lines = emitUsedHelperLines(usedHelpers);
    appendLines(lines, fnLines);
    lines.push('return f0;');
    const source = `"use strict";\n${lines.join('\n')}`;
    // Only compiler templates enter Function; model constants and names stay in `C`.
    const factory = new Function('C', 'H', source) as (
      constants: readonly unknown[],
      helpers: typeof runtimeHelpers,
    ) => (
      host: ExecutionHost,
      args: readonly unknown[],
      reaction: ReactionFrame | undefined,
      frame: SyncFrame,
    ) => unknown;
    const execute = factory(pool.freeze(), runtimeHelpers);
    const resources = Object.freeze(
      plan.specs.map((specs) =>
        Object.freeze(specs.map(([kind, name]) => Object.freeze([kind, name] as const))),
      ),
    );
    const names = Object.freeze(bodies.slice(1).map((body) => body.name));

    return Object.freeze({
      source,
      functions: names,
      resources,
      bind(host: ExecutionHost): SynchronousRunner {
        const frame = createSyncFrame(
          host,
          resources,
          directResources,
          hoistConstResistors,
          constIntentCounts,
        );
        return Object.assign(
          (args?: readonly unknown[], reaction?: ReactionFrame): unknown =>
            execute(host, args ?? EMPTY_ARGS, reaction, frame),
          {
            runReaction: (reaction?: ReactionFrame): unknown =>
              execute(host, EMPTY_ARGS, reaction, frame),
          },
        );
      },
    });
  } catch {
    // The fallback is all-or-nothing: a partially emitted body is never exposed.
    return undefined;
  }
}

interface CompiledSingleFunctionUnit {
  readonly execute: (host: ExecutionHost, frame: SyncFrame, ...args: unknown[]) => unknown;
  readonly resources: readonly (readonly (readonly [ResourceKind, string])[])[];
  readonly constIntentCounts: readonly number[];
  readonly callees: readonly string[];
}

const EMPTY_FN_INDEX = new Map<string, number>();

/**
 * Creates a lazy O(V + E) synchronous function library over a shared resolver.
 * Each function in the call graph is analyzed and compiled into a standalone JS unit
 * AT MOST ONCE on first use, and callee calls dispatch directly through a self-replacing
 * per-host closure table (`F.fn[slot]`) — eliminating both cold-start eager compilation
 * and O(N^2) transitive callee duplication across multi-entry models.
 */
export function createSynchronousFunctionLibrary(
  resolveFunction: SynchronousResolver,
  options: Omit<SynchronousCompileOptions, 'resolveFunction'> = {},
): SynchronousFunctionLibrary {
  const bindResources = options.bindResources !== false;
  const directResources = bindResources && options.directResources === true;
  const hoistConstResistors = bindResources && options.hoistConstResistors === true;

  const analysisCache = new Map<string, BodyAnalysis | null>();
  const eligibleCache = new Map<string, boolean>();
  const unitCache = new Map<string, CompiledSingleFunctionUnit | null>();
  const visiting = new Set<string>();
  let compiledCount = 0;

  const getAnalysis = (name: string): { region: RegionIR; analysis: BodyAnalysis } | undefined => {
    const region = resolveFunction(name);
    if (region === undefined) return undefined;
    let cached = analysisCache.get(name);
    if (cached === undefined) {
      cached = analyze(region, options) ?? null;
      analysisCache.set(name, cached);
    }
    return cached !== null ? { region, analysis: cached } : undefined;
  };

  const isSupported = (name: string): boolean => {
    const cached = eligibleCache.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return false;
    const entry = getAnalysis(name);
    if (entry === undefined) return false;

    visiting.add(name);
    let ok = true;
    for (const node of entry.analysis.nodes) {
      const op = node.operation;
      if (suspensionOperations.has(op.kind)) {
        ok = false;
        break;
      }
      if (op.kind === 'call' || op.kind === 'callValue') {
        if (!isSupported(op.name)) {
          ok = false;
          break;
        }
      }
    }
    visiting.delete(name);
    // Only cache when not currently nested inside another active DFS frame that could have hit a cycle
    if (ok || visiting.size === 0) {
      eligibleCache.set(name, ok);
    }
    return ok;
  };

  const compileUnit = (name: string): CompiledSingleFunctionUnit | undefined => {
    const cached = unitCache.get(name);
    if (cached !== undefined) return cached ?? undefined;
    const entry = getAnalysis(name);
    if (entry === undefined) {
      unitCache.set(name, null);
      return undefined;
    }
    try {
      const pool = new ConstantPool();
      const plan = new ResourcePlan(1);
      const usedHelpers = new Set<string>();
      const externalCallees = new Map<string, number>();
      const emitter = new SynchronousEmitter(
        entry.analysis,
        options,
        pool,
        plan,
        0,
        EMPTY_FN_INDEX,
        bindResources,
        directResources,
        hoistConstResistors,
        usedHelpers,
        externalCallees,
      );
      const paramCount = regionParamCount(entry.region);
      const emitted = emitter.emitFunction(0, entry.region, paramCount);
      const lines = emitUsedHelperLines(usedHelpers);
      appendLines(lines, emitted.lines);
      lines.push('return f0;');
      const source = `"use strict";\n${lines.join('\n')}`;
      const factory = new Function('C', 'H', source) as (
        constants: readonly unknown[],
        helpers: typeof runtimeHelpers,
      ) => (host: ExecutionHost, frame: SyncFrame, ...args: unknown[]) => unknown;
      const execute = factory(pool.freeze(), runtimeHelpers);
      const resources = Object.freeze([
        Object.freeze(plan.specs[0]!.map(([kind, rName]) => Object.freeze([kind, rName] as const))),
      ]);
      const callees = new Array<string>(externalCallees.size);
      for (const [calleeName, slot] of externalCallees) {
        callees[slot] = calleeName;
      }
      const unit: CompiledSingleFunctionUnit = {
        execute,
        resources,
        constIntentCounts: [emitted.constIntents],
        callees,
      };
      unitCache.set(name, unit);
      compiledCount++;
      return unit;
    } catch {
      unitCache.set(name, null);
      return undefined;
    }
  };

  return {
    isSupported,
    get compiledCount() {
      return compiledCount;
    },
    bind(host: ExecutionHost): SynchronousBoundLibrary {
      const boundPositionalCache = new Map<
        string,
        (host: ExecutionHost, ...args: unknown[]) => unknown
      >();
      const boundRunnerCache = new Map<string, SynchronousRunner | null>();
      const boundDirectCache = new Map<string, ((...args: unknown[]) => unknown) | null>();

      const bindPositional = (
        name: string,
      ): ((host: ExecutionHost, ...args: unknown[]) => unknown) | undefined => {
        const existing = boundPositionalCache.get(name);
        if (existing !== undefined) return existing;
        const unit = compileUnit(name);
        if (unit === undefined) return undefined;
        let calleeFns: ((host: ExecutionHost, ...args: unknown[]) => unknown)[] | undefined;
        if (unit.callees.length > 0) {
          calleeFns = new Array(unit.callees.length);
          for (let slot = 0; slot < unit.callees.length; slot++) {
            const calleeName = unit.callees[slot]!;
            const s = slot;
            calleeFns[s] = (h: ExecutionHost, ...callArgs: unknown[]) => {
              const target = bindPositional(calleeName);
              if (target === undefined) {
                throw new Error(`Unresolved synchronous callee "${calleeName}"`);
              }
              calleeFns![s] = target;
              return target(h, ...callArgs);
            };
          }
        }
        const frame = createSyncFrame(
          host,
          unit.resources,
          directResources,
          hoistConstResistors,
          unit.constIntentCounts,
          calleeFns,
        );
        const exec = unit.execute;
        const bound = (h: ExecutionHost, ...callArgs: unknown[]) => exec(h, frame, ...callArgs);
        boundPositionalCache.set(name, bound);
        return bound;
      };

      return {
        getPositionalRunner(name: string): ((...args: unknown[]) => unknown) | undefined {
          const cached = boundDirectCache.get(name);
          if (cached !== undefined) return cached ?? undefined;
          if (!isSupported(name)) {
            boundDirectCache.set(name, null);
            return undefined;
          }
          const bound = bindPositional(name);
          if (bound === undefined) {
            boundDirectCache.set(name, null);
            return undefined;
          }
          const wrapped = (...args: unknown[]) => bound(host, ...args);
          boundDirectCache.set(name, wrapped);
          return wrapped;
        },
        getRunner(name: string): SynchronousRunner | undefined {
          const cached = boundRunnerCache.get(name);
          if (cached !== undefined) return cached ?? undefined;
          if (!isSupported(name)) {
            boundRunnerCache.set(name, null);
            return undefined;
          }
          const bound = bindPositional(name);
          if (bound === undefined) {
            boundRunnerCache.set(name, null);
            return undefined;
          }
          const runner: SynchronousRunner = (args?: readonly unknown[]): unknown => {
            const a = args ?? EMPTY_ARGS;
            switch (a.length) {
              case 0:
                return bound(host);
              case 1:
                return bound(host, a[0]);
              case 2:
                return bound(host, a[0], a[1]);
              case 3:
                return bound(host, a[0], a[1], a[2]);
              case 4:
                return bound(host, a[0], a[1], a[2], a[3]);
              default:
                return bound(host, ...a);
            }
          };
          boundRunnerCache.set(name, runner);
          return runner;
        },
      };
    },
  };
}

function emitUsedHelperLines(usedHelpers: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  if (usedHelpers.has('rs')) {
    lines.push(
      'function rs(D, R, i) {',
      '  return D != null && D.states !== undefined && D.stateIndices[i] >= 0 ? D.states[D.stateIndices[i]] : R[i].read();',
      '}',
    );
  }
  if (usedHelpers.has('rc')) {
    lines.push(
      'function rc(host, D, i, r, n) {',
      '  return D != null && D.constants !== undefined && D.constantMask[i] !== 0 ? D.constants[i] : host.read(r, n);',
      '}',
    );
  }
  if (usedHelpers.has('ps')) {
    lines.push(
      'function ps(D, R, i) {',
      '  return D != null && D.pins !== undefined && D.pins[i] !== undefined && D.deferred[D.pinSlots[i]] === 0 && (D.dead === undefined || D.dead[D.pinSlots[i]] === 0) ? D.pins[i].sample : R[i].sample();',
      '}',
    );
  }
  for (const [name, fastName, checkObject] of [
    ['ws', 'wsf', false],
    ['wso', 'wsof', true],
  ] as const) {
    if (!usedHelpers.has(name)) continue;
    lines.push(
      `function ${name}(D, R, i, v) {`,
      '  if (D) {',
      '    const DS = D.states, DST = D.stateSlots;',
      '    if (DS !== undefined && DST !== undefined) {',
      '      const si = D.stateIndices[i], st = DST[i];',
      `      if (si >= 0 && ${checkObject ? '(typeof v !== "object" || v === null) && ' : ''}st.subscribers.size === 0 && (st.waiters === undefined || st.waiters.size === 0) && (st.stateListeners === undefined || st.stateListeners.size === 0)) {`,
      '        DS[si] = v;',
      '        const SD = D.stateDirty, SDP = D.stateDirtyPending;',
      '        if (SD !== undefined && SDP !== undefined) {',
      '          const w = si >>> 5;',
      '          if (SD[w] === 0) SDP[0]++;',
      '          SD[w] |= 1 << (si & 31);',
      '        } else D.markStateDirty(si >>> 5, 1 << (si & 31));',
      '        st.version++;',
      '        const VE = D.versionEpoch;',
      '        if (VE !== undefined) VE[0]++;',
      '        else D.bumpVersionEpoch();',
      '        return;',
      '      }',
      '    }',
      '  }',
      '  R[i].write(v);',
      '}',
      `function ${fastName}(D, R, i, v) {`,
      '  const si = D.stateIndices[i], st = D.stateSlots[i];',
      `  if (${checkObject ? '(typeof v !== "object" || v === null) && ' : ''}st.subscribers.size === 0 && (st.waiters === undefined || st.waiters.size === 0) && (st.stateListeners === undefined || st.stateListeners.size === 0)) {`,
      '    D.states[si] = v;',
      '    const SD = D.stateDirty, w = si >>> 5;',
      '    if (SD[w] === 0) D.stateDirtyPending[0]++;',
      '    SD[w] |= 1 << (si & 31);',
      '    st.version++;',
      '    D.versionEpoch[0]++;',
      '    return;',
      '  }',
      '  R[i].write(v);',
      '}',
    );
  }
  const storeSpecs: readonly [StoreKind, number, string, string, boolean][] = [
    ['store8', 1, 'MB[i][o] = v;', 'D.memoryBytes[i][o] = v;', false],
    [
      'store16le',
      2,
      'const b = MB[i]; b[o] = v; b[o + 1] = v >>> 8;',
      'const b = D.memoryBytes[i]; b[o] = v; b[o + 1] = v >>> 8;',
      false,
    ],
    [
      'store16be',
      2,
      'const b = MB[i]; b[o] = v >>> 8; b[o + 1] = v;',
      'const b = D.memoryBytes[i]; b[o] = v >>> 8; b[o + 1] = v;',
      false,
    ],
    [
      'store32le',
      4,
      'D.memoryViews[i].setUint32(o, v, true);',
      'D.memoryViews[i].setUint32(o, v, true);',
      false,
    ],
    [
      'store32be',
      4,
      'D.memoryViews[i].setUint32(o, v, false);',
      'D.memoryViews[i].setUint32(o, v, false);',
      false,
    ],
    [
      'storeF32le',
      4,
      'if (v === v) D.memoryViews[i].setFloat32(o, v, true); else D.memoryViews[i].setUint32(o, 0x7fc00000, true);',
      'if (v === v) D.memoryViews[i].setFloat32(o, v, true); else D.memoryViews[i].setUint32(o, 0x7fc00000, true);',
      true,
    ],
    [
      'storeF64le',
      8,
      'if (v === v) D.memoryViews[i].setFloat64(o, v, true); else { D.memoryViews[i].setUint32(o, 0, true); D.memoryViews[i].setUint32(o + 4, 0x7ff80000, true); }',
      'if (v === v) D.memoryViews[i].setFloat64(o, v, true); else { D.memoryViews[i].setUint32(o, 0, true); D.memoryViews[i].setUint32(o + 4, 0x7ff80000, true); }',
      true,
    ],
  ];
  for (const [kind, size, writeStmt, fastWriteStmt, isFloat] of storeSpecs) {
    if (!usedHelpers.has(kind)) continue;
    const valGuard = isFloat ? 'typeof v === "number"' : '(v | 0) === v';
    lines.push(
      `function sm_${kind}(D, R, i, o, v) {`,
      '  if (D) {',
      '    const MB = D.memoryBytes;',
      `    if (MB !== undefined && MB[i] !== undefined && D.memoryCodeMask[i] === 0 && (o | 0) === o && o >= 0 && o <= D.memoryLengths[i] - ${size} && ${valGuard}) {`,
      '      const ms = D.memorySlots[i];',
      '      if (ms.subscribers.size === 0 && (ms.waiters === undefined || ms.waiters.size === 0)) {',
      `        ${writeStmt}`,
      '        ms.version++;',
      '        const VE = D.versionEpoch;',
      '        if (VE !== undefined) VE[0]++;',
      '        else D.bumpVersionEpoch();',
      '        return;',
      '      }',
      '    }',
      '  }',
      `  R[i].${kind}(o, v);`,
      '}',
      `function smf_${kind}(D, R, i, o, v) {`,
      `  if ((o | 0) === o && o >= 0 && o <= D.memoryLengths[i] - ${size} && ${valGuard}) {`,
      '    const ms = D.memorySlots[i];',
      '    if (ms.subscribers.size === 0 && (ms.waiters === undefined || ms.waiters.size === 0)) {',
      `      ${fastWriteStmt}`,
      '      ms.version++;',
      '      D.versionEpoch[0]++;',
      '      return;',
      '    }',
      '  }',
      `  R[i].${kind}(o, v);`,
      '}',
    );
  }
  return lines;
}

function createSyncFrame(
  host: ExecutionHost,
  resources: readonly (readonly (readonly [ResourceKind, string])[])[],
  directResources: boolean,
  hoistConstResistors: boolean,
  constIntentCounts: readonly number[],
  fn?: readonly ((host: ExecutionHost, ...args: unknown[]) => unknown)[],
): SyncFrame {
  const handles = resources.map((specs) =>
    bindHandles(host, specs as readonly (readonly [ResourceKind, string])[]),
  );
  const direct = directResources
    ? resources.map((specs) =>
        specs.length && typeof host.bindDirect === 'function'
          ? host.bindDirect(specs as readonly (readonly [ResourceKind, string])[])
          : null,
      )
    : undefined;
  const constIntents = hoistConstResistors
    ? constIntentCounts.map((count) =>
        count > 0 ? new Array<unknown>(count).fill(undefined) : null,
      )
    : undefined;
  const fastMasks = new Uint8Array(resources.length);
  if (direct !== undefined) {
    for (let i = 0; i < resources.length; i++) {
      const d = direct[i];
      if (d === undefined || d === null) continue;
      const specs = resources[i]!;
      let allPins = d.deferredCount !== undefined && d.deferredCount.length > 0;
      let allStates = d.stateSlots !== undefined;
      let allConst = d.constants !== undefined && d.constantMask !== undefined;
      for (let k = 0; k < specs.length; k++) {
        const kind = specs[k]![0];
        if (kind === 'pin') {
          if (
            d.pins[k] === undefined ||
            d.pinSlots[k]! < 0 ||
            (d.dead !== undefined && d.dead[d.pinSlots[k]!] !== 0)
          ) {
            allPins = false;
          }
        } else if (kind === 'state') {
          if (d.stateIndices[k]! < 0 || d.stateSlots?.[k] === undefined) allStates = false;
        } else if (kind === 'const' || kind === 'property') {
          if (d.constantMask![k] === 0) allConst = false;
        }
      }
      let mask = 0;
      if (allPins) mask |= 1;
      if (allStates) {
        mask |= 2;
        if (
          d.stateDirty !== undefined &&
          d.stateDirtyPending !== undefined &&
          d.versionEpoch !== undefined
        ) {
          mask |= 8;
        }
      }
      if (allConst) mask |= 4;
      let allMems =
        d.memoryBytes !== undefined &&
        d.memoryViews !== undefined &&
        d.memoryLengths !== undefined &&
        d.memorySlots !== undefined &&
        d.memoryCodeMask !== undefined &&
        d.versionEpoch !== undefined;
      if (allMems) {
        for (let k = 0; k < specs.length; k++) {
          if (specs[k]![0] === 'memory') {
            if (
              d.memoryBytes![k] === undefined ||
              d.memoryCodeMask![k] !== 0 ||
              d.memorySlots![k] === undefined
            ) {
              allMems = false;
              break;
            }
          }
        }
      }
      if (allMems) mask |= 16;
      fastMasks[i] = mask;
    }
  }
  return fn !== undefined
    ? { h: handles, d: direct, ci: constIntents, m: fastMasks, fn }
    : { h: handles, d: direct, ci: constIntents, m: fastMasks };
}

interface SyncFrame {
  readonly h: readonly (readonly ResourceHandle[])[];
  readonly d: readonly (DirectResumableResources | null)[] | undefined;
  readonly ci: readonly (unknown[] | null)[] | undefined;
  readonly m: Uint8Array;
  readonly fn?: readonly ((host: ExecutionHost, ...args: unknown[]) => unknown)[] | undefined;
}

const emptyHandles: readonly ResourceHandle[] = Object.freeze([]);

function bindHandles(
  host: ExecutionHost,
  specs: readonly (readonly [ResourceKind, string])[],
): readonly ResourceHandle[] {
  if (!specs.length) return emptyHandles;
  if (typeof host.bind === 'function') return host.bind(specs);
  return Object.freeze(specs.map(([kind, name]) => genericHandle(host, kind, name)));
}

/**
 * A host without the optional `bind` capability still gets a synchronous runner. Every
 * method delegates to the original generic host operation at the moment it is used, so an
 * unknown resource name fails at the operation, never when the runner is bound.
 */
function genericHandle(host: ExecutionHost, kind: ResourceKind, name: string): ResourceHandle {
  if (kind === 'pin') {
    return Object.freeze({
      sample: () => host.sample(name),
      intent: (value: unknown) => host.intent(name, value),
      resistor: (resistance: unknown) => host.resistor(name, resistance),
    });
  }
  if (kind === 'state') {
    return Object.freeze({
      read: () => host.read('state', name),
      write: (value: unknown) => host.write(name, value),
    });
  }
  if (kind === 'const' || kind === 'property') {
    return Object.freeze({});
  }
  return Object.freeze({
    load8: (offset: unknown) => host.load('load8', name, offset),
    load16le: (offset: unknown) => host.load('load16le', name, offset),
    load16be: (offset: unknown) => host.load('load16be', name, offset),
    load32le: (offset: unknown) => host.load('load32le', name, offset),
    load32be: (offset: unknown) => host.load('load32be', name, offset),
    loadF32le: (offset: unknown) => host.load('loadF32le', name, offset),
    loadF64le: (offset: unknown) => host.load('loadF64le', name, offset),
    store8: (offset: unknown, value: unknown) => host.store('store8', name, offset, value),
    store16le: (offset: unknown, value: unknown) => host.store('store16le', name, offset, value),
    store16be: (offset: unknown, value: unknown) => host.store('store16be', name, offset, value),
    store32le: (offset: unknown, value: unknown) => host.store('store32le', name, offset, value),
    store32be: (offset: unknown, value: unknown) => host.store('store32be', name, offset, value),
    storeF32le: (offset: unknown, value: unknown) => host.store('storeF32le', name, offset, value),
    storeF64le: (offset: unknown, value: unknown) => host.store('storeF64le', name, offset, value),
    length: () => host.memoryLength(name),
    copy: (offset: unknown, length: unknown) => host.copyBytes(name, offset, length),
  });
}
