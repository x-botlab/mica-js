import type {
  ArgumentIR,
  BinaryOperator,
  ComputationIR,
  ConstantIR,
  InputPath,
  MemoryRefIR,
  OperationIR,
  PinRefIR,
  RegionIR,
  SourceInfo,
  StoreKind,
  ValueRegionIR,
  ValueTypeIR,
} from '@mica-js/device-model';
import type {
  Artifact,
  CompiledBody,
  CompiledComputation,
  CompileOptions,
  GeneratedRange,
  GeneratedPosition,
  ResumePoint,
} from './types.js';
import { combineIntents, createBytes, createEnum, createRecord, runtimeHelpers } from './values.js';
import { analyzeBody, analyzeGenerator } from './analysis.js';
import type { BodyAnalysis } from './analysis.js';
import { layoutMetadata } from './metadata.js';
import type { GeneratedTemporary } from './metadata.js';

const EMPTY_INTENT = combineIntents([]);

const binaryOperators: Partial<Record<BinaryOperator, string>> = {
  add: '+',
  subtract: '-',
  multiply: '*',
  divide: '/',
  remainder: '%',
  power: '**',
  lessThan: '<',
  lessThanOrEqual: '<=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  concat: '+',
  bitAnd: '&',
  bitOr: '|',
  bitXor: '^',
  shiftLeft: '<<',
  shiftRight: '>>',
  shiftRightUnsigned: '>>>',
};
const numericBuiltins = new Set([
  'isNaN',
  'isFinite',
  'isInteger',
  'isSafeInteger',
  'abs',
  'floor',
  'ceil',
  'trunc',
  'round',
  'sqrt',
  'min',
  'max',
  'pow',
]);
const numberBuiltins = new Set(['isNaN', 'isFinite', 'isInteger', 'isSafeInteger']);

/** Inputs must already have passed device-model validation and contextual binding. */
export function compileBody(region: RegionIR, options: CompileOptions = {}): CompiledBody {
  return new Emitter(analyzeGenerator(region, options), options, false).compileExecutable(region);
}

export function compileBodyArtifact(
  region: RegionIR,
  options: CompileOptions = {},
): Artifact<CompiledBody> {
  return new Emitter(analyzeBody(region, options), options).compile(region);
}

export function compileComputation(
  computation: ComputationIR,
  options: CompileOptions = {},
): CompiledComputation {
  return completeComputation(compileBody(computation.body, options));
}

export function compileComputationArtifact(
  computation: ComputationIR,
  options: CompileOptions = {},
): Artifact<CompiledComputation> {
  const body = compileBodyArtifact(
    computation.source && !computation.body.source
      ? { ...computation.body, source: computation.source }
      : computation.body,
    options,
  );
  return Object.freeze(
    Object.defineProperties(
      {},
      {
        ...Object.getOwnPropertyDescriptors(body),
        execute: { value: completeComputation(body.execute), enumerable: true },
      },
    ),
  ) as Artifact<CompiledComputation>;
}

function completeComputation(body: CompiledBody): CompiledComputation {
  return (host) => {
    const generator = body(host);
    const result = generator.next();
    if (!result.done) {
      generator.return(undefined);
      throw new TypeError(`Computation unexpectedly suspended with ${result.value.kind}`);
    }
    return result.value;
  };
}

function name(prefix: string, id: number): string {
  if (!Number.isSafeInteger(id) || id < 0)
    throw new TypeError('IR identifiers must be nonnegative safe integers');
  return `${prefix}${id}`;
}
export const value = (id: number): string => name('v', id);
export const local = (id: number): string => name('l', id);
const quote = (text: string): string => JSON.stringify(text);
const inlineLiteral = (value: unknown): string | undefined => {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0))
    return String(value);
  if (typeof value === 'string')
    return JSON.stringify(value)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  return undefined;
};

function snapshotSource(source: SourceInfo): SourceInfo {
  if (source.uri !== undefined) {
    return Object.freeze({
      ...source,
      range: Object.freeze({
        start: Object.freeze({ ...source.range.start }),
        end: Object.freeze({ ...source.range.end }),
      }),
    });
  }
  return Object.freeze({ ...source });
}

export class Emitter {
  constructor(
    protected readonly analysis: BodyAnalysis,
    protected readonly options: CompileOptions,
    private readonly captureMetadata = true,
  ) {
    this.knownBooleans = collectKnownBooleans(analysis);
  }

  private readonly ranges = new Map<number, GeneratedRange>();
  private readonly temporaries: GeneratedTemporary[] = [];
  protected readonly knownBooleans: Set<number>;
  protected lines: string[] = [];
  protected readonly constants: unknown[] = [];
  private readonly primitiveConstants = new Map<unknown, number>();
  private readonly negativeZero = Symbol('negative zero');
  private readonly positions: GeneratedPosition[] = [];
  private readonly resume: ResumePoint[] = [];
  protected readonly types = new Map<number, ValueTypeIR>();
  protected indent = 0;
  protected serial = 0;
  /**
   * Resumable bodies may bind a fixed resource name to a per-instance handle. The
   * generator path leaves this undefined, so its emitted code is unchanged.
   */
  protected bindingFor?: (kind: 'pin' | 'state' | 'memory', name: string) => string | undefined;
  protected directBindingFor?: (
    kind: 'pin' | 'state' | 'memory' | 'const' | 'property',
    name: string,
  ) => number | undefined;
  protected hoistConstResistors = false;
  protected constIntentCount = 0;
  private readonly constIntentSlots = new Map<string, number>();
  private readonly hoistedConstResistors = new Set<number>();

  compileExecutable(region: RegionIR): CompiledBody {
    return this.generate(region).execute;
  }

  compile(region: RegionIR): Artifact<CompiledBody> {
    const generated = this.generate(region);
    const analysis = this.analysis;
    let layout: ReturnType<typeof layoutMetadata> | undefined;
    const metadata = (): ReturnType<typeof layoutMetadata> =>
      (layout ??= layoutMetadata(
        analysis,
        this.ranges,
        this.resume,
        generated.source,
        this.options,
        this.temporaries,
      ));
    return Object.freeze({
      ...generated,
      positions: Object.freeze(this.positions.slice()),
      resume: Object.freeze(this.resume.slice()),
      optimizations: analysis.optimizations,
      get effects() {
        return analysis.effects;
      },
      get mir() {
        return analysis.graph;
      },
      get dependencies() {
        return metadata().dependencies;
      },
      get sourceMap() {
        return metadata().sourceMap;
      },
      get frameLayout() {
        return metadata().frameLayout;
      },
      get resumeMap() {
        return metadata().resumeMap;
      },
      get exitMap() {
        return metadata().exitMap;
      },
    });
  }

  private generate(region: RegionIR): {
    execute: CompiledBody;
    source: string;
    constants: readonly unknown[];
  } {
    this.line('function* compiledBody(host, args = [], reaction) {');
    this.indent++;
    this.region(region, []);
    this.indent--;
    this.line('}');
    const source = this.lines.join('\n');
    const constants = Object.freeze(this.constants.slice());
    // Only trusted templates enter Function; model strings and numbers are captured data.
    const factory = new Function('C', 'H', `"use strict"; return (${source});`) as (
      constants: readonly unknown[],
      helpers: typeof runtimeHelpers,
    ) => CompiledBody;
    return { execute: factory(constants, runtimeHelpers), source, constants };
  }

  protected line(text: string): void {
    this.lines.push(`${'  '.repeat(this.indent)}${text}`);
  }

  protected block(header: string, body: () => void): void {
    this.line(`${header} {`);
    this.indent++;
    body();
    this.indent--;
    this.line('}');
  }

  protected capture(input: unknown): string {
    const primitive = input === null || typeof input !== 'object';
    const key = Object.is(input, -0) ? this.negativeZero : input;
    const existing = primitive ? this.primitiveConstants.get(key) : undefined;
    if (existing !== undefined) return `C[${existing}]`;
    const index = this.constants.push(input) - 1;
    if (primitive) this.primitiveConstants.set(key, index);
    return `C[${index}]`;
  }

  protected ref(ref: PinRefIR | MemoryRefIR): string {
    return ref.kind === 'parameter' ? `args[${ref.index}]` : this.capture(ref.name);
  }
  protected val(id: number): string {
    return value(id);
  }
  protected boolTest(id: number): string {
    const slot = this.val(id);
    return this.knownBooleans.has(id)
      ? slot
      : `(typeof ${slot} === "boolean" ? ${slot} : H.checkBoolean(${slot}))`;
  }
  protected valueRegionIsBoolean(region: ValueRegionIR): boolean {
    return regionYieldsKnownBoolean(region.body, this.knownBooleans);
  }
  protected reactionValueExpr(binding: 'previous' | 'current'): string {
    return !this.captureMetadata
      ? `(reaction !== undefined ? reaction.${binding} : H.reactionValue(reaction, ${quote(binding)}))`
      : `H.reactionValue(reaction, ${quote(binding)})`;
  }
  protected emitDirectStateReadExpr(directIndex: number, bound: string): string {
    return `(DS !== undefined && DSI[${directIndex}] >= 0 ? DS[DSI[${directIndex}]] : ${bound}.read())`;
  }
  protected emitDirectConstReadExpr(directIndex: number, resource: string, name: string): string {
    return `(DC !== undefined && DCM[${directIndex}] !== 0 ? DC[${directIndex}] : host.read(${this.capture(resource)}, ${this.capture(name)}))`;
  }
  protected emitDirectPinSampleExpr(directIndex: number, bound: string): string {
    return `(DP !== undefined && DP[${directIndex}] !== undefined && DM[DPS[${directIndex}]] === 0 ? DP[${directIndex}].sample : ${bound}.sample())`;
  }
  protected emitDirectStateWrite(
    directIndex: number,
    bound: string,
    val: string,
    maybeObject: boolean,
  ): void {
    const objectGuard = maybeObject ? `(typeof ${val} !== "object" || ${val} === null) && ` : '';
    this.line(
      `if (DS !== undefined && DST !== undefined) { const si = DSI[${directIndex}], st = DST[${directIndex}]; if (si >= 0 && ${objectGuard}st.subscribers.size === 0 && (st.waiters === undefined || st.waiters.size === 0) && (st.stateListeners === undefined || st.stateListeners.size === 0)) { DS[si] = ${val}; if (SD !== undefined && SDP !== undefined) { const w = si >>> 5; if (SD[w] === 0) SDP[0]++; SD[w] |= 1 << (si & 31); } else D.markStateDirty(si >>> 5, 1 << (si & 31)); st.version++; if (VE !== undefined) VE[0]++; else D.bumpVersionEpoch(); } else ${bound}.write(${val}); } else ${bound}.write(${val});`,
    );
  }
  protected emitDirectMemoryStore(
    kind: StoreKind,
    directIndex: number,
    bound: string,
    off: string,
    val: string,
  ): void {
    const isFloat = kind === 'storeF32le' || kind === 'storeF64le';
    const size =
      kind === 'store8' ? 1 : kind.startsWith('store16') ? 2 : kind === 'storeF64le' ? 8 : 4;
    const writeStmt =
      kind === 'store8'
        ? `MB[${directIndex}][${off}] = ${val};`
        : kind === 'store16le'
          ? `MV[${directIndex}].setUint16(${off}, ${val}, true);`
          : kind === 'store16be'
            ? `MV[${directIndex}].setUint16(${off}, ${val}, false);`
            : kind === 'store32le'
              ? `MV[${directIndex}].setUint32(${off}, ${val}, true);`
              : kind === 'store32be'
                ? `MV[${directIndex}].setUint32(${off}, ${val}, false);`
                : kind === 'storeF32le'
                  ? `if (${val} === ${val}) MV[${directIndex}].setFloat32(${off}, ${val}, true); else MV[${directIndex}].setUint32(${off}, 0x7fc00000, true);`
                  : `if (${val} === ${val}) MV[${directIndex}].setFloat64(${off}, ${val}, true); else { MV[${directIndex}].setUint32(${off}, 0, true); MV[${directIndex}].setUint32(${off} + 4, 0x7ff80000, true); }`;
    const valGuard = isFloat ? `typeof ${val} === "number"` : `(${val} | 0) === ${val}`;
    this.line(
      `if (MB !== undefined && MB[${directIndex}] !== undefined && MC[${directIndex}] === 0 && (${off} | 0) === ${off} && ${off} >= 0 && ${off} <= ML[${directIndex}] - ${size} && ${valGuard}) { const ms = MS[${directIndex}]; if (ms.subscribers.size === 0 && (ms.waiters === undefined || ms.waiters.size === 0)) { ${writeStmt} ms.version++; if (VE !== undefined) VE[0]++; else D.bumpVersionEpoch(); } else ${bound}.${kind}(${off}, ${val}); } else ${bound}.${kind}(${off}, ${val});`,
    );
  }

  protected simpleValueExpr(region: ValueRegionIR): string | undefined {
    return this.simpleValueRegion(region);
  }

  private simpleValueRegion(region: ValueRegionIR): string | undefined {
    if (this.captureMetadata) return undefined;
    const ops = region.body.operations;
    if (ops.length === 0 || ops.length > 8) return undefined;
    const tail = ops[ops.length - 1]!;
    if (tail.kind !== 'yield') return undefined;
    const uses = new Map<number, number>();
    const bump = (id: number): void => {
      uses.set(id, (uses.get(id) ?? 0) + 1);
    };
    bump(tail.value);
    for (let i = 0; i < ops.length - 1; i++) {
      const op = ops[i]!;
      switch (op.kind) {
        case 'field':
        case 'unary':
        case 'isNone':
          bump(op.value);
          break;
        case 'binary':
          bump(op.left);
          bump(op.right);
          break;
        case 'constant':
        case 'localRead':
        case 'read':
        case 'readSample':
        case 'reactionValue':
        case 'refEqual':
          break;
        default:
          return undefined;
      }
    }

    const exprs = new Map<number, string>();
    const localTypes = new Map<number, ValueTypeIR>();
    const resolve = (id: number): string => exprs.get(id) ?? this.val(id);
    const unaryOps: Record<string, string> = {
      positive: '+',
      negate: '-',
      not: '!',
      bitNot: '~',
    };

    for (let i = 0; i < ops.length - 1; i++) {
      const op = ops[i]!;
      const node = this.analysis.byOperation.get(op);
      if (node !== undefined && this.analysis.eliminated.has(node.position)) continue;
      if (!('result' in op)) return undefined;
      localTypes.set(op.result, op.type);
      const count = uses.get(op.result) ?? 0;
      const repeatable = op.kind === 'constant' || op.kind === 'localRead';
      if (!repeatable && count !== 1) return undefined;
      if (node !== undefined && this.analysis.folded.has(node.position)) {
        const folded = this.analysis.folded.get(node.position);
        exprs.set(op.result, inlineLiteral(folded) ?? this.capture(folded));
        continue;
      }
      switch (op.kind) {
        case 'constant': {
          if (op.constant.kind === 'bytes') return undefined;
          const cv = this.constant(op.constant);
          exprs.set(op.result, inlineLiteral(cv) ?? this.capture(cv));
          break;
        }
        case 'localRead':
          exprs.set(op.result, local(op.local));
          break;
        case 'read': {
          if (op.resource === 'state') {
            const directIndex = this.directBindingFor?.('state', op.name);
            if (directIndex === undefined) return undefined;
            exprs.set(op.result, this.emitDirectStateReadExpr(directIndex, `R[${directIndex}]`));
            break;
          }
          if (op.resource === 'const' || op.resource === 'property') {
            const directIndex = this.directBindingFor?.(op.resource, op.name);
            if (directIndex === undefined) return undefined;
            exprs.set(op.result, this.emitDirectConstReadExpr(directIndex, op.resource, op.name));
            break;
          }
          return undefined;
        }
        case 'readSample': {
          if (op.pin.kind !== 'pin') return undefined;
          const directIndex = this.directBindingFor?.('pin', op.pin.name);
          if (directIndex === undefined) return undefined;
          exprs.set(op.result, this.emitDirectPinSampleExpr(directIndex, `R[${directIndex}]`));
          break;
        }
        case 'reactionValue':
          exprs.set(op.result, this.reactionValueExpr(op.binding));
          break;
        case 'field':
          if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(op.field)) return undefined;
          exprs.set(op.result, `${resolve(op.value)}.${op.field}`);
          break;
        case 'unary': {
          const operator = unaryOps[op.operator];
          if (!operator) return undefined;
          exprs.set(op.result, `(${operator}${resolve(op.value)})`);
          break;
        }
        case 'binary': {
          const left = resolve(op.left);
          const right = resolve(op.right);
          if (op.operator === 'equal' || op.operator === 'notEqual') {
            let type = localTypes.get(op.left) ?? this.types.get(op.left);
            if (type?.kind === 'optional') type = type.inner;
            const eq =
              type &&
              (type.kind === 'number' ||
                type.kind === 'string' ||
                type.kind === 'bool' ||
                type.kind === 'enum')
                ? `(${left} === ${right})`
                : `H.equalValues(${left}, ${right})`;
            exprs.set(op.result, op.operator === 'notEqual' ? `!${eq}` : eq);
          } else {
            const operator = binaryOperators[op.operator];
            if (!operator) return undefined;
            exprs.set(op.result, `(${left} ${operator} ${right})`);
          }
          break;
        }
        case 'isNone':
          exprs.set(op.result, `(${resolve(op.value)} === null)`);
          break;
        case 'refEqual':
          exprs.set(op.result, `(${this.ref(op.left)} === ${this.ref(op.right)})`);
          break;
        default:
          return undefined;
      }
    }
    return resolve(tail.value);
  }
  /** Bound handle for a fixed resource name; parameter refs never bind. */
  private boundRef(kind: 'pin' | 'memory', ref: PinRefIR | MemoryRefIR): string | undefined {
    if (!this.bindingFor || ref.kind === 'parameter') return undefined;
    return this.bindingFor(kind, ref.name);
  }
  private boundName(name: string): string | undefined {
    return this.bindingFor?.('state', name);
  }

  protected argument(argument: ArgumentIR): string {
    return argument.kind === 'value' ? this.val(argument.value) : this.ref(argument);
  }

  private constant(constant: ConstantIR): unknown {
    switch (constant.kind) {
      case 'number':
      case 'bool':
      case 'string':
        return constant.value;
      case 'none':
        return null;
      case 'enum':
        return createEnum(constant.name, constant.member);
      case 'bytes':
        return Object.freeze(Array.from(createBytes(constant.value)));
      case 'record':
        return createRecord(constant.fields.map((field) => [field.name, field.value]));
      default:
        return exhaustive(constant);
    }
  }

  private position(operation: OperationIR, path: InputPath): GeneratedPosition {
    const position: GeneratedPosition = Object.freeze({
      path: Object.freeze([...path]),
      kind: operation.kind,
      line: this.lines.length + 1,
      column: this.indent * 2 + 1,
      ...(this.analysis.byOperation.get(operation)?.source
        ? { source: snapshotSource(this.analysis.byOperation.get(operation)!.source!) }
        : {}),
    });
    this.positions.push(position);
    return position;
  }

  private suspension(position: GeneratedPosition | undefined, delegated = false): void {
    if (!position) return;
    this.resume.push(
      Object.freeze({
        ...position,
        line: this.lines.length + 1,
        column: this.indent * 2 + 1,
        id: this.resume.length,
        delegated,
      }),
    );
  }

  protected region(
    region: RegionIR,
    path: InputPath,
    output?: { slot: string; label: string },
  ): void {
    if (this.captureMetadata) {
      region.operations.forEach((operation, index) => {
        this.operation(operation, [...path, 'operations', index], output);
      });
    } else {
      for (const operation of region.operations) this.operation(operation, path, output);
    }
  }

  protected valueRegion(region: ValueRegionIR, slot: string, path: InputPath): void {
    if (this.captureMetadata && !slot.startsWith('v')) {
      const key = JSON.stringify([...path, 'body']);
      const owner = this.analysis.nodes.find((node) =>
        [...node.children.values()].some((child) => JSON.stringify(child.path) === key),
      )!;
      const nested = [...owner.children.values()].find(
        (child) => JSON.stringify(child.path) === key,
      )!;
      this.temporaries.push({
        key: `region:${nested.id}`,
        name: slot,
        region: owner.region,
        definition: owner.position,
        type: region.type,
      });
    }
    const label = `valueRegion${this.serial++}`;
    this.block(`${label}:`, () => this.region(region.body, [...path, 'body'], { slot, label }));
  }

  private equality(left: number, right: number): string {
    let type = this.types.get(left);
    if (type?.kind === 'optional') type = type.inner;
    if (
      type &&
      (type.kind === 'number' ||
        type.kind === 'string' ||
        type.kind === 'bool' ||
        type.kind === 'enum')
    ) {
      return `(${this.val(left)} === ${this.val(right)})`;
    }
    return `H.equalValues(${this.val(left)}, ${this.val(right)})`;
  }

  protected operation(
    operation: OperationIR,
    path: InputPath,
    output?: { slot: string; label: string },
  ): void {
    if ('result' in operation) this.types.set(operation.result, operation.type);
    const node = this.analysis.byOperation.get(operation)!;
    if (this.analysis.eliminated.has(node.position)) return;
    const position = this.captureMetadata ? this.position(operation, path) : undefined;
    try {
      if ('result' in operation && this.analysis.folded.has(node.position)) {
        const folded = this.analysis.folded.get(node.position);
        const emitted = !this.captureMetadata
          ? (inlineLiteral(folded) ?? this.capture(folded))
          : this.capture(folded);
        this.line(`const ${value(operation.result)} = ${emitted};`);
      } else this.emitOperation(operation, path, position, output);
    } finally {
      if (position)
        this.ranges.set(
          node.position,
          Object.freeze({
            start: Object.freeze({ line: position.line, column: position.column }),
            end: Object.freeze({
              line: this.lines.length,
              column: this.lines[this.lines.length - 1]!.length + 1,
            }),
          }),
        );
    }
  }

  protected emitOperation(
    operation: OperationIR,
    path: InputPath,
    position: GeneratedPosition | undefined,
    output?: { slot: string; label: string },
  ): void {
    const assign = (expression: string): void => {
      if (!('result' in operation)) throw new TypeError('Expected a result-producing operation');
      this.line(`const ${value(operation.result)} = ${expression};`);
    };
    const child = (region: RegionIR, key: string): void =>
      this.region(region, [...path, key], output);
    switch (operation.kind) {
      case 'constant': {
        const constantValue = this.constant(operation.constant);
        if (operation.constant.kind === 'bytes') {
          assign(`H.createBytes(${this.capture(constantValue)})`);
          break;
        }
        assign(
          !this.captureMetadata
            ? (inlineLiteral(constantValue) ?? this.capture(constantValue))
            : this.capture(constantValue),
        );
        break;
      }
      case 'read': {
        if (operation.resource === 'state') {
          const directIndex = this.directBindingFor?.('state', operation.name);
          if (directIndex !== undefined) {
            assign(this.emitDirectStateReadExpr(directIndex, `R[${directIndex}]`));
            break;
          }
          const bound = this.boundName(operation.name);
          assign(
            bound
              ? `${bound}.read()`
              : `host.read(${this.capture(operation.resource)}, ${this.capture(operation.name)})`,
          );
          break;
        }
        if (operation.resource === 'const' || operation.resource === 'property') {
          const directIndex = this.directBindingFor?.(operation.resource, operation.name);
          if (directIndex !== undefined) {
            assign(this.emitDirectConstReadExpr(directIndex, operation.resource, operation.name));
            break;
          }
        }
        assign(`host.read(${this.capture(operation.resource)}, ${this.capture(operation.name)})`);
        break;
      }
      case 'parameter':
        assign(`args[${operation.index}]`);
        break;
      case 'reactionValue':
        assign(this.reactionValueExpr(operation.binding));
        break;
      case 'reactionCapture':
        assign(`H.reactionCapture(reaction, ${operation.index})`);
        break;
      case 'unary': {
        const operators = { positive: '+', negate: '-', not: '!', bitNot: '~' };
        const operator = operators[operation.operator];
        if (!operator) throw new TypeError('Unknown unary operator');
        assign(`(${operator}${this.val(operation.value)})`);
        break;
      }
      case 'binary': {
        if (operation.operator === 'equal' || operation.operator === 'notEqual') {
          assign(
            `${operation.operator === 'notEqual' ? '!' : ''}${this.equality(operation.left, operation.right)}`,
          );
        } else {
          const operator = binaryOperators[operation.operator];
          if (!operator) throw new TypeError('Unknown binary operator');
          assign(`(${this.val(operation.left)} ${operator} ${this.val(operation.right)})`);
        }
        break;
      }
      case 'numeric': {
        if (!numericBuiltins.has(operation.builtin)) throw new TypeError('Unknown numeric builtin');
        const receiver = numberBuiltins.has(operation.builtin) ? 'Number' : 'Math';
        assign(
          `${receiver}.${operation.builtin}(${operation.args.map((id) => this.val(id)).join(', ')})`,
        );
        break;
      }
      case 'record':
        if (
          operation.fields.every(
            (field) => field.name !== '__proto__' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field.name),
          )
        ) {
          assign(
            `Object.freeze({ ${operation.fields.map((field) => `${field.name}: ${this.val(field.value)}`).join(', ')} })`,
          );
          break;
        }
        assign(
          `H.createRecord([${operation.fields.map((field) => `[${this.capture(field.name)}, ${this.val(field.value)}]`).join(', ')}])`,
        );
        break;
      case 'field':
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(operation.field)) {
          assign(`${this.val(operation.value)}.${operation.field}`);
          break;
        }
        assign(`${this.val(operation.value)}[${this.capture(operation.field)}]`);
        break;
      case 'bytes':
        assign(`H.createBytes([${operation.elements.map((id) => this.val(id)).join(', ')}])`);
        break;
      case 'length':
        assign(`${this.val(operation.value)}.length`);
        break;
      case 'index':
        assign(`H.readIndex(${this.val(operation.value)}, ${this.val(operation.index)})`);
        break;
      case 'optional':
        assign(this.val(operation.value));
        break;
      case 'isNone':
        assign(`(${this.val(operation.value)} === null)`);
        break;
      case 'nonNull':
        assign(`H.nonNull(${this.val(operation.value)})`);
        break;
      case 'localRead':
        assign(local(operation.local));
        break;
      case 'local':
        this.line(`let ${local(operation.local)} = ${this.val(operation.initial)};`);
        break;
      case 'localWrite':
        this.line(`${local(operation.local)} = ${this.val(operation.value)};`);
        break;
      case 'write': {
        const directIndex = this.directBindingFor?.('state', operation.name);
        const bound = this.boundName(operation.name);
        const val = this.val(operation.value);
        if (directIndex !== undefined && bound) {
          const valueType = this.types.get(operation.value);
          const maybeObject =
            valueType === undefined || (valueType.kind !== 'number' && valueType.kind !== 'bool');
          this.emitDirectStateWrite(directIndex, bound, val, maybeObject);
          break;
        }
        if (bound) this.line(`${bound}.write(${val});`);
        else this.line(`host.write(${this.capture(operation.name)}, ${val});`);
        break;
      }
      case 'memoryLength': {
        const bound = this.boundRef('memory', operation.memory);
        assign(bound ? `${bound}.length()` : `host.memoryLength(${this.ref(operation.memory)})`);
        break;
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
      case 'loadF32le':
      case 'loadF64le': {
        const off = this.val(operation.offset);
        const directIndex =
          operation.memory.kind === 'memory'
            ? this.directBindingFor?.('memory', operation.memory.name)
            : undefined;
        const bound = this.boundRef('memory', operation.memory);
        if (directIndex !== undefined && bound) {
          const size =
            operation.kind === 'load8'
              ? 1
              : operation.kind.startsWith('load16')
                ? 2
                : operation.kind === 'loadF64le'
                  ? 8
                  : 4;
          const readExpr =
            operation.kind === 'load8'
              ? `MB[${directIndex}][${off}]`
              : operation.kind === 'load16le'
                ? `MV[${directIndex}].getUint16(${off}, true)`
                : operation.kind === 'load16be'
                  ? `MV[${directIndex}].getUint16(${off}, false)`
                  : operation.kind === 'load32le'
                    ? `MV[${directIndex}].getUint32(${off}, true)`
                    : operation.kind === 'load32be'
                      ? `MV[${directIndex}].getUint32(${off}, false)`
                      : operation.kind === 'loadF32le'
                        ? `MV[${directIndex}].getFloat32(${off}, true)`
                        : `MV[${directIndex}].getFloat64(${off}, true)`;
          assign(
            `(MB !== undefined && MB[${directIndex}] !== undefined && (${off} | 0) === ${off} && ${off} >= 0 && ${off} <= ML[${directIndex}] - ${size} ? ${readExpr} : ${bound}.${operation.kind}(${off}))`,
          );
          break;
        }
        assign(
          bound
            ? `${bound}.${operation.kind}(${off})`
            : `host.load(${quote(operation.kind)}, ${this.ref(operation.memory)}, ${off})`,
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
        const off = this.val(operation.offset);
        const val = this.val(operation.value);
        const directIndex =
          operation.memory.kind === 'memory'
            ? this.directBindingFor?.('memory', operation.memory.name)
            : undefined;
        const bound = this.boundRef('memory', operation.memory);
        if (directIndex !== undefined && bound) {
          this.emitDirectMemoryStore(operation.kind, directIndex, bound, off, val);
          break;
        }
        if (bound) this.line(`${bound}.${operation.kind}(${off}, ${val});`);
        else
          this.line(
            `host.store(${quote(operation.kind)}, ${this.ref(operation.memory)}, ${off}, ${val});`,
          );
        break;
      }
      case 'copyBytes': {
        const bound = this.boundRef('memory', operation.memory);
        assign(
          bound
            ? `${bound}.copy(${this.val(operation.offset)}, ${this.val(operation.length)})`
            : `host.copyBytes(${this.ref(operation.memory)}, ${this.val(operation.offset)}, ${this.val(operation.length)})`,
        );
        break;
      }
      case 'readSample': {
        const directIndex =
          operation.pin.kind === 'pin'
            ? this.directBindingFor?.('pin', operation.pin.name)
            : undefined;
        if (directIndex !== undefined) {
          assign(this.emitDirectPinSampleExpr(directIndex, `R[${directIndex}]`));
          break;
        }
        const bound = this.boundRef('pin', operation.pin);
        assign(bound ? `${bound}.sample()` : `host.sample(${this.ref(operation.pin)})`);
        break;
      }
      case 'resistor': {
        const bound = this.boundRef('pin', operation.to);
        if (this.hoistConstResistors && bound && operation.to.kind === 'pin') {
          const r = this.analysis.constants.get(operation.resistance);
          if (typeof r === 'number' && Number.isFinite(r) && r >= 0.001 && r <= 1_000_000_000) {
            const key = `${bound}\0${Object.is(r, -0) ? 0 : r}`;
            let slotIndex = this.constIntentSlots.get(key);
            if (slotIndex === undefined) {
              slotIndex = this.constIntentCount++;
              this.constIntentSlots.set(key, slotIndex);
            }
            this.hoistedConstResistors.add(operation.result);
            assign(`(CI[${slotIndex}] ??= ${bound}.resistor(${this.capture(r)}))`);
            break;
          }
        }
        assign(
          bound
            ? `${bound}.resistor(${this.val(operation.resistance)})`
            : `host.resistor(${this.ref(operation.to)}, ${this.val(operation.resistance)})`,
        );
        break;
      }
      case 'combineIntents':
        if (this.hoistConstResistors) {
          if (operation.values.length === 0) {
            assign(this.capture(EMPTY_INTENT));
            break;
          }
          if (
            operation.values.length === 1 &&
            this.hoistedConstResistors.has(operation.values[0]!)
          ) {
            assign(this.val(operation.values[0]!));
            break;
          }
        }
        assign(`H.combineIntents([${operation.values.map((id) => this.val(id)).join(', ')}])`);
        break;
      case 'refEqual':
        assign(`(${this.ref(operation.left)} === ${this.ref(operation.right)})`);
        break;
      case 'writeIntent': {
        const directIndex =
          operation.pin.kind === 'pin'
            ? this.directBindingFor?.('pin', operation.pin.name)
            : undefined;
        if (directIndex !== undefined) {
          const val = this.val(operation.value);
          this.line(
            `if (DP !== undefined && DP[${directIndex}] !== undefined) { if (DP[${directIndex}].intent !== ${val}) { DP[${directIndex}].intent = ${val}; D.markPin(DPS[${directIndex}]); } } else R[${directIndex}].intent(${val});`,
          );
          break;
        }
        const bound = this.boundRef('pin', operation.pin);
        if (bound) this.line(`${bound}.intent(${this.val(operation.value)});`);
        else this.line(`host.intent(${this.ref(operation.pin)}, ${this.val(operation.value)});`);
        break;
      }
      case 'call':
      case 'callValue': {
        this.suspension(position, true);
        const slot = `call${this.serial++}`;
        this.line(
          `const ${slot} = yield* H.delegate(host.call(${this.capture(operation.name)}, [${operation.args.map((argument) => this.argument(argument)).join(', ')}]));`,
        );
        this.line(`if (${slot} === H.terminated) return;`);
        if (operation.kind === 'callValue') assign(slot);
        break;
      }
      case 'send':
        this.line(`host.send(${this.capture(operation.channel)}, ${this.val(operation.value)});`);
        break;
      case 'notify':
        this.line(`host.notify(${this.capture(operation.notification)});`);
        break;
      case 'receive':
        this.suspension(position);
        assign(`yield { kind: "receive", channel: ${this.capture(operation.channel)} }`);
        break;
      case 'now':
        assign('host.now()');
        break;
      case 'random':
        assign('host.random()');
        break;
      case 'if':
        this.block(`if (${this.boolTest(operation.condition)})`, () => child(operation.yes, 'yes'));
        if (operation.no) this.block('else', () => child(operation.no!, 'no'));
        break;
      case 'match': {
        operation.arms.forEach((arm, index) => {
          const pattern = arm.pattern;
          const constant =
            pattern.kind === 'none'
              ? null
              : pattern.kind === 'enum'
                ? createEnum(pattern.name, pattern.member)
                : pattern.value;
          this.block(
            `${index ? 'else if' : 'if'} (H.equalValues(${this.val(operation.value)}, ${this.capture(constant)}))`,
            () => {
              this.region(arm.body, [...path, 'arms', index, 'body'], output);
            },
          );
        });
        if (operation.otherwise) {
          this.block(operation.arms.length ? 'else' : '', () =>
            child(operation.otherwise!, 'otherwise'),
          );
        }
        break;
      }
      case 'while':
        this.block('while (true)', () => {
          const slot = `condition${this.serial++}`;
          this.line(`let ${slot};`);
          this.valueRegion(operation.test, slot, [...path, 'test']);
          this.line(
            this.valueRegionIsBoolean(operation.test)
              ? `if (!${slot}) break;`
              : `if (!(typeof ${slot} === "boolean" ? ${slot} : H.checkBoolean(${slot}))) break;`,
          );
          this.block('', () => child(operation.body, 'body'));
        });
        break;
      case 'loop':
        this.block('while (true)', () => child(operation.body, 'body'));
        break;
      case 'and':
      case 'or': {
        const slot = value(operation.result);
        if (!this.captureMetadata && this.valueRegionIsBoolean(operation.right)) {
          const rightExpr = this.simpleValueRegion(operation.right);
          if (rightExpr !== undefined) {
            const operator = operation.kind === 'and' ? '&&' : '||';
            this.line(
              `const ${slot} = (${this.boolTest(operation.left)} ${operator} ${rightExpr});`,
            );
            break;
          }
        }
        this.line(`let ${slot} = ${this.boolTest(operation.left)};`);
        this.block(`if (${operation.kind === 'or' ? '!' : ''}${slot})`, () => {
          this.valueRegion(operation.right, slot, [...path, 'right']);
          if (!this.valueRegionIsBoolean(operation.right)) {
            this.line(
              `${slot} = (typeof ${slot} === "boolean" ? ${slot} : H.checkBoolean(${slot}));`,
            );
          }
        });
        break;
      }
      case 'select': {
        const slot = value(operation.result);
        const yesExpr = this.simpleValueRegion(operation.yes);
        const noExpr = yesExpr === undefined ? undefined : this.simpleValueRegion(operation.no);
        if (yesExpr !== undefined && noExpr !== undefined) {
          this.line(
            `const ${slot} = (${this.boolTest(operation.condition)} ? ${yesExpr} : ${noExpr});`,
          );
          break;
        }
        this.line(`let ${slot};`);
        this.block(`if (${this.boolTest(operation.condition)})`, () =>
          this.valueRegion(operation.yes, slot, [...path, 'yes']),
        );
        this.block('else', () => this.valueRegion(operation.no, slot, [...path, 'no']));
        break;
      }
      case 'assert':
        this.block(`if (!${this.boolTest(operation.condition)})`, () => {
          if (operation.message) {
            const slot = `message${this.serial++}`;
            this.line(`let ${slot};`);
            this.valueRegion(operation.message, slot, [...path, 'message']);
            this.line(`host.assert(false, ${slot});`);
          } else this.line('host.assert(false, undefined);');
        });
        break;
      case 'debugTrap': {
        const pcExpr =
          operation.pc === undefined ? 'undefined' : `H.checkPc(${this.val(operation.pc)})`;
        const detailExpr =
          operation.detail === undefined ? 'undefined' : this.capture(operation.detail);
        this.line(
          `host.debugTrap?.(${this.capture(operation.filter)}, ${this.capture(operation.reason)}, ${detailExpr}, ${pcExpr});`,
        );
        break;
      }
      case 'wait':
      case 'elapse': {
        const duration = `duration${this.serial++}`;
        this.line(`const ${duration} = H.checkDuration(${this.val(operation.duration)});`);
        this.suspension(position);
        const signal = `yield { kind: ${JSON.stringify(operation.kind === 'wait' ? 'ticks' : 'elapse')}, duration: ${duration} };`;
        if (operation.kind === 'elapse') this.line(`if (${duration} !== 0) ${signal}`);
        else this.line(signal);
        break;
      }
      case 'waitUntil':
        this.suspension(position);
        this.line(`yield { kind: "waitUntil", predicate: ${this.capture(operation.predicate)} };`);
        this.line('return;');
        break;
      case 'redirect':
        this.suspension(position);
        this.line(
          `yield { kind: "redirect", pc: H.checkPc(${this.val(operation.target)}), delay: H.checkDuration(${this.val(operation.delay)}) };`,
        );
        this.line('return;');
        break;
      case 'stop':
        this.suspension(position);
        this.line('yield { kind: "stop" };');
        this.line('return;');
        break;
      case 'return':
        this.line('return;');
        break;
      case 'returnValue':
        this.line(`return ${this.val(operation.value)};`);
        break;
      case 'break':
        this.line('break;');
        break;
      case 'continue':
        this.line('continue;');
        break;
      case 'yield':
        if (!output) throw new TypeError('Value-region yield is outside a value region');
        this.line(`${output.slot} = ${this.val(operation.value)};`);
        this.line(`break ${output.label};`);
        break;
      default:
        exhaustive(operation);
    }
  }
}

function collectKnownBooleans(analysis: BodyAnalysis): Set<number> {
  const known = new Set<number>();
  for (const node of analysis.nodes) {
    const op = node.operation;
    if (!('result' in op)) continue;
    if (analysis.folded.has(node.position)) {
      if (typeof analysis.folded.get(node.position) === 'boolean') known.add(op.result);
      continue;
    }
    if (
      (op.kind === 'constant' && op.constant.kind === 'bool') ||
      (op.kind === 'unary' && op.operator === 'not') ||
      (op.kind === 'binary' &&
        (op.operator === 'equal' ||
          op.operator === 'notEqual' ||
          op.operator === 'lessThan' ||
          op.operator === 'lessThanOrEqual' ||
          op.operator === 'greaterThan' ||
          op.operator === 'greaterThanOrEqual')) ||
      op.kind === 'isNone' ||
      op.kind === 'refEqual' ||
      (op.kind === 'numeric' && numberBuiltins.has(op.builtin)) ||
      op.kind === 'and' ||
      op.kind === 'or'
    ) {
      known.add(op.result);
    }
  }
  return known;
}

function regionYieldsKnownBoolean(region: RegionIR, knownBooleans: ReadonlySet<number>): boolean {
  let foundYield = false;
  const visit = (body: RegionIR): boolean => {
    for (const op of body.operations) {
      if (op.kind === 'yield') {
        if (!knownBooleans.has(op.value)) return false;
        foundYield = true;
      } else if (op.kind === 'if') {
        if (!visit(op.yes) || (op.no !== undefined && !visit(op.no))) return false;
      } else if (op.kind === 'match') {
        for (const arm of op.arms) if (!visit(arm.body)) return false;
        if (op.otherwise !== undefined && !visit(op.otherwise)) return false;
      } else if (op.kind === 'while' || op.kind === 'loop') {
        if (!visit(op.body)) return false;
      }
    }
    return true;
  };
  return visit(region) && foundYield;
}

function exhaustive(value: never): never {
  throw new TypeError(`Unsupported IR operation: ${String((value as { kind?: unknown }).kind)}`);
}
