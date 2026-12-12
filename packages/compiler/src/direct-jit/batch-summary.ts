import type {
  DeclarationIR,
  InputPath,
  OperationIR,
  RegionIR,
  ValueTypeIR,
} from '@mica-js/device-model';
import { analyzeBody, inputs } from '../analysis.js';
import { Emitter, value } from '../compiler.js';
import type { GeneratedPosition } from '../types.js';
import { runtimeHelpers } from '../values.js';
import { type GuardFacts, compilePureBoolGuardIR, guardImplies } from './guard-facts.js';
import { binary, numeric, unary, type DirectFunctionIR } from './helpers.js';

type Scalar = number | boolean;
type ScalarType = 'number' | 'bool';
type RecordDeclaration = Extract<DeclarationIR, { kind: 'record' }>;

interface BatchResources {
  readonly stateTypes: ReadonlyMap<string, ScalarType>;
  readonly constants?: ReadonlyMap<string, unknown>;
  readonly functions?: ReadonlyMap<string, DirectFunctionIR>;
}

export interface DirectBatchSummaryBinding extends BatchResources {
  readonly states: ReadonlyMap<string, number>;
  readonly records: ReadonlyMap<string, RecordDeclaration>;
}

export interface DirectBatchStateSlot {
  readonly name: string;
  readonly index: number;
  readonly type: ScalarType;
}

export interface DirectBatchRunner {
  readonly nextAtPs: number;
  readonly nextPc: number;
  readonly instructions: number;
  /** Values align with summary.writes and are available after a successful run. */
  readonly values: readonly Scalar[];
  run(states: readonly unknown[], nowPs: number, endExclusivePs: number, entryPc: number): boolean;
}

export interface DirectBatchSummary {
  /** Static union of state reads, including those in conditional branches and called helpers. */
  readonly reads: readonly DirectBatchStateSlot[];
  /** Final state updates, excluding the implicit logical PC update. */
  readonly writes: readonly DirectBatchStateSlot[];
  /** Extra scalar arguments supplied from the bound mark, or zero for the base signature. */
  readonly memberPcCount: number;
  /** Scratch belongs to one runner and is reused on every attempt. */
  createRunner(memberPcs?: readonly number[]): DirectBatchRunner;
}

export interface DirectBatchInstructionEffects {
  readonly reads: ReadonlySet<string>;
  /** Includes every intermediate write; the runtime must guard even restored slots. */
  readonly writes: ReadonlySet<string>;
}

export interface DirectBatchPathGuard {
  readonly reads: readonly DirectBatchStateSlot[];
  test(states: readonly unknown[]): boolean;
  readonly subsumes?: (other: DirectBatchPathGuard) => boolean;
}

const pathGuardMeta = new WeakMap<
  DirectBatchPathGuard,
  {
    readonly facts: GuardFacts;
    readonly reads: ReadonlyMap<number, ScalarType>;
  }
>();

export interface DirectBatchMemberEffects extends DirectBatchInstructionEffects {
  /** When present, these effects describe only the instruction's guarded true path. */
  readonly guard?: DirectBatchPathGuard;
}

// Count operations at all call sites (even when a helper's emitted body is reused).
// These bounds also limit source size and recursion in the compiler.
const maxOperations = 16_384;
const maxDepth = 64;
const baseParameterCount = 3;
const maxMemberPcCount = 64;
const unsupported = Symbol('Unsupported Direct batch IR');
const headers = ['nextAtPs', 'nextPc', 'instructions'] as const;
const unboundRun: DirectBatchRunner['run'] = () => false;

function scalar(type: unknown): type is ScalarType {
  return type === 'number' || type === 'bool';
}

function validIndex(index: unknown): index is number {
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0;
}

function mismatchedStateTypes(reads: readonly DirectBatchStateSlot[]): string {
  return reads
    .map(({ index, type }) => `typeof S[${index}] !== "${type === 'bool' ? 'boolean' : 'number'}"`)
    .join(' || ');
}

function fieldLayout(
  declaration: RecordDeclaration,
): ReadonlyMap<string, { type: ScalarType; index: number }> {
  const fields = new Map<string, { type: ScalarType; index: number }>();
  if (declaration.fields.length > maxOperations) throw unsupported;
  for (const field of declaration.fields) {
    if (fields.has(field.name) || !scalar(field.type)) throw unsupported;
    fields.set(field.name, { type: field.type, index: fields.size });
  }
  return fields;
}

/**
 * Input declarations must already have passed device-model validation. This compiler
 * checks the smaller subset admitted for speculation, including the complete call closure.
 * Its runner gets only the state bank, scalar arguments and compiler-owned scratch.
 */
export function compileDirectBatchSummary(
  declaration: DirectFunctionIR,
  binding: DirectBatchSummaryBinding,
): DirectBatchSummary | undefined {
  try {
    if (declaration.kind !== 'function' || declaration.pure !== true) return undefined;
    const returns = declaration.returns;
    const parameterCount = declaration.params.length;
    const memberPcCount = parameterCount - baseParameterCount;
    if (
      memberPcCount < 0 ||
      memberPcCount > maxMemberPcCount ||
      !declaration.params.every((param) => param.type.kind === 'number') ||
      returns?.kind !== 'optional' ||
      returns.inner.kind !== 'record'
    )
      return undefined;
    const compiler = new BatchCompiler(binding, binding);
    const fields = compiler.fields(returns.inner.name);
    for (const name of headers) {
      if (fields.get(name)?.type !== 'number') return undefined;
    }
    const writes: DirectBatchStateSlot[] = [];
    const writeFields: number[] = [];
    const writeIndices = new Set<number>();
    for (const [name, field] of fields) {
      if ((headers as readonly string[]).includes(name)) continue;
      const slot = compiler.state(name, field.type);
      if (writeIndices.has(slot.index)) return undefined;
      writeIndices.add(slot.index);
      writes.push(slot);
      writeFields.push(field.index);
    }

    compiler.scan(declaration.body, 'summary');
    const reads = Object.freeze([...compiler.reads.values()]);
    const helpers = compiler.emitHelpers();
    const source = new SummaryEmitter(compiler, declaration.body).source(
      'summarize',
      parameterCount,
    );
    const memberNames = Array.from({ length: memberPcCount }, (_, index) => `m${index}`);
    const memberBindings = memberNames.map((name, index) => `const ${name}=M[${index}];`).join('');
    const memberArgs = memberNames.map((name) => `,${name}`).join('');
    const guard = mismatchedStateTypes(reads);
    const output = [
      ...headers.map((name) => `O.${name}=result[${fields.get(name)!.index}];`),
      ...writeFields.map((field, index) => `V[${index}]=result[${field}];`),
    ].join('\n');
    // Source identifiers come from checked integer IDs and compiler-owned tables.
    // User names only participate in map lookups; constant values are captured data.
    const bind = new Function(
      'O',
      'V',
      'R',
      'C',
      'H',
      'M',
      `"use strict";
      ${helpers.join('\n')}
      ${source}${memberBindings}
      return (S,a0,a1,a2) => {
        if (typeof a0 !== "number" || typeof a1 !== "number" || typeof a2 !== "number"${guard ? ` || ${guard}` : ''}) return false;
        const result = summarize(S,a0,a1,a2${memberArgs});
        if (result === null) return false;
        ${output}
        return true;
      };`,
    ) as (
      output: DirectBatchRunner,
      values: Scalar[],
      records: Scalar[][],
      constants: readonly unknown[],
      helpers: typeof runtimeHelpers,
      memberPcs: readonly number[] | undefined,
    ) => DirectBatchRunner['run'];
    const recordSizes = Object.freeze(compiler.recordSizes);
    const constants = Object.freeze(compiler.constants);
    Object.freeze(writes);
    return Object.freeze({
      reads,
      writes,
      memberPcCount,
      createRunner(memberPcs?: readonly number[]): DirectBatchRunner {
        if ((memberPcs?.length ?? 0) !== memberPcCount)
          throw new RangeError('Wrong number of Direct batch member PCs');
        const boundPcs = memberPcCount === 0 ? undefined : new Array<number>(memberPcCount);
        if (boundPcs !== undefined)
          for (let i = 0; i < memberPcCount; i++) {
            const pc = memberPcs![i];
            if (!validIndex(pc)) throw new RangeError('Invalid Direct batch member PC');
            boundPcs[i] = pc;
          }
        const values = writes.map(({ type }) => (type === 'bool' ? false : 0));
        const runner = {
          nextAtPs: 0,
          nextPc: 0,
          instructions: 0,
          values,
          run: unboundRun,
        };
        runner.run = bind(
          runner,
          values,
          recordSizes.map((length) => new Array<Scalar>(length)),
          constants,
          runtimeHelpers,
          boundPcs,
        );
        return runner;
      },
    });
  } catch (error) {
    if (error === unsupported) return undefined;
    throw error;
  }
}

/**
 * Inspect bound original instruction IR without running it. Only scalar operations,
 * state access, and the ordinary elapse/redirect timing controls are eligible.
 * Timing and semantic equivalence with the summary are the device's responsibility.
 */
export function analyzeDirectBatchInstruction(
  body: RegionIR,
  resources: BatchResources,
): DirectBatchInstructionEffects | undefined {
  try {
    const compiler = new BatchCompiler(resources);
    compiler.scan(body, 'instruction');
    return { reads: new Set(compiler.reads.keys()), writes: compiler.writes };
  } catch (error) {
    if (error === unsupported) return undefined;
    throw error;
  }
}

/**
 * Analyze members against one validated Direct binding. If only the true path
 * qualifies, the caller must prove the guard's reads are invariant across the
 * whole batch and run its test on live state before every attempt.
 */
export function createDirectBatchMemberAnalyzer(
  binding: DirectBatchSummaryBinding,
): (body: RegionIR) => DirectBatchMemberEffects | undefined {
  const guards = new Map<string, DirectBatchPathGuard | undefined>();
  return (body) => {
    const ordinary = analyzeDirectBatchInstruction(body, binding);
    if (ordinary !== undefined) return ordinary;

    // There is no prelude, argument evaluation or alternate branch before the
    // original route. A true guard unconditionally redirects past that route.
    const [call, branch] = body.operations;
    if (
      call?.kind !== 'callValue' ||
      call.pure !== true ||
      call.args.length !== 0 ||
      call.type.kind !== 'bool' ||
      !validIndex(call.result) ||
      branch?.kind !== 'if' ||
      branch.condition !== call.result ||
      branch.no !== undefined ||
      branch.yes.operations.at(-1)?.kind !== 'redirect' ||
      body.operations.at(-1)?.kind !== 'elapse'
    )
      return undefined;
    try {
      const path = new BatchCompiler(binding);
      path.scan(branch.yes, 'guardedInstruction');
      if (!guards.has(call.name)) guards.set(call.name, compilePathGuard(call.name, binding));
      const guard = guards.get(call.name);
      if (guard === undefined) return undefined;
      return { reads: new Set(path.reads.keys()), writes: path.writes, guard };
    } catch (error) {
      if (error === unsupported) return undefined;
      throw error;
    }
  };
}

function compilePathGuard(
  name: string,
  binding: DirectBatchSummaryBinding,
): DirectBatchPathGuard | undefined {
  const declaration = binding.functions?.get(name);
  if (declaration?.params.length !== 0 || declaration.returns?.kind !== 'bool') return undefined;
  try {
    const compiler = new BatchCompiler(binding, binding);
    const entry = compiler.helper(name);
    const reads = Object.freeze([...compiler.reads.values()]);
    const readTypeBySlot = new Map<number, ScalarType>();
    const guaranteedBoolStates = new Set<string>();
    for (const r of reads) {
      readTypeBySlot.set(r.index, r.type);
      if (r.type === 'bool') guaranteedBoolStates.add(r.name);
    }
    const typeMismatch = mismatchedStateTypes(reads);

    const flatConstants: unknown[] = [];
    const pure = compilePureBoolGuardIR(declaration, {
      states: binding.states,
      bindingConstant: (constName) => {
        const val = binding.constants?.get(constName);
        if (
          typeof val === 'boolean' ||
          typeof val === 'string' ||
          (typeof val === 'number' && Number.isFinite(val))
        ) {
          return val;
        }
        return undefined;
      },
      literal: (value) => {
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        if (typeof value === 'number' && Number.isSafeInteger(value)) {
          return Object.is(value, -0) ? '-0' : String(value);
        }
        if (typeof value === 'string') {
          return JSON.stringify(value)
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
        }
        return `C[${flatConstants.push(value) - 1}]`;
      },
      resolveFn: (callee) => binding.functions?.get(callee),
      useBitHelpers: false,
      guaranteedBoolStates,
    });

    const pureCoversReads =
      pure !== undefined && [...pure.readSlots].every((slot) => readTypeBySlot.has(slot));
    let test: DirectBatchPathGuard['test'];
    if (pure !== undefined && pureCoversReads && !pure.needsHelper && flatConstants.length === 0) {
      const expr = pure.parts
        .map((part) => (typeof part === 'string' ? part : part.source))
        .join('');
      test = new Function(
        `"use strict";
        return (S) => {
          ${typeMismatch ? `if (${typeMismatch}) return false;` : ''}
          return (${expr}) === true;
        };`,
      )() as DirectBatchPathGuard['test'];
    } else {
      const bind = new Function(
        'C',
        'H',
        `"use strict";
        ${compiler.emitHelpers().join('\n')}
        return (S) => {
          ${typeMismatch ? `if (${typeMismatch}) return false;` : ''}
          return f${entry.id}(S) === true;
        };`,
      ) as (
        constants: readonly unknown[],
        helpers: typeof runtimeHelpers,
      ) => DirectBatchPathGuard['test'];
      test = bind(Object.freeze(compiler.constants), runtimeHelpers);
    }

    if (pure !== undefined && pureCoversReads) {
      const subsumes = (other: DirectBatchPathGuard): boolean => {
        const otherMeta = pathGuardMeta.get(other);
        if (otherMeta === undefined) return false;
        if (!guardImplies(pure.facts, otherMeta.facts)) return false;
        for (const [slot, type] of otherMeta.reads) {
          if (readTypeBySlot.get(slot) !== type) return false;
        }
        return true;
      };
      const guardObj: DirectBatchPathGuard = Object.freeze({ reads, test, subsumes });
      pathGuardMeta.set(guardObj, { facts: pure.facts, reads: readTypeBySlot });
      return guardObj;
    }

    return Object.freeze({ reads, test });
  } catch (error) {
    if (error === unsupported) return undefined;
    throw error;
  }
}

interface Helper {
  readonly id: number;
  readonly declaration: DirectFunctionIR;
  readonly cost: number;
}

class BatchCompiler {
  readonly reads = new Map<string, DirectBatchStateSlot>();
  readonly writes = new Set<string>();
  readonly helpers: Helper[] = [];
  readonly constants: unknown[] = [];
  readonly recordSizes: number[] = [];
  private readonly layouts = new Map<string, ReturnType<typeof fieldLayout>>();
  private readonly callees = new Map<string, Helper | null>();
  private budget = maxOperations;

  constructor(
    private readonly resources: BatchResources,
    private readonly binding?: DirectBatchSummaryBinding,
  ) {}

  consume(cost: number): void {
    this.budget -= cost;
    if (this.budget < 0) throw unsupported;
  }

  state(name: string, expected?: ScalarType): DirectBatchStateSlot {
    const actual = this.resources.stateTypes.get(name);
    if (!scalar(actual) || (expected !== undefined && actual !== expected)) throw unsupported;
    const index = this.binding?.states.get(name);
    if (this.binding !== undefined && !validIndex(index)) throw unsupported;
    return Object.freeze({ name, index: index ?? -1, type: actual });
  }

  read(name: string, type: ScalarType): void {
    let slot = this.reads.get(name);
    if (slot === undefined) {
      slot = this.state(name, type);
      this.reads.set(name, slot);
    } else if (type !== slot.type) throw unsupported;
  }

  constValue(name: string): unknown {
    return this.resources.constants?.get(name);
  }

  boundHelper(name: string): Helper {
    const helper = this.callees.get(name);
    if (!helper) throw unsupported;
    return helper;
  }

  emitHelpers(): string[] {
    return this.helpers.map(({ id, declaration }) =>
      new SummaryEmitter(this, declaration.body).source(`f${id}`, declaration.params.length),
    );
  }

  fields(name: string): ReturnType<typeof fieldLayout> {
    let layout = this.layouts.get(name);
    if (layout === undefined) {
      const declaration = this.binding?.records.get(name);
      if (declaration?.kind !== 'record' || declaration.name !== name) throw unsupported;
      layout = fieldLayout(declaration);
      this.layouts.set(name, layout);
    }
    return layout;
  }

  helper(name: string): Helper {
    const existing = this.callees.get(name);
    if (existing === null) throw unsupported;
    if (existing !== undefined) {
      this.consume(existing.cost);
      return existing;
    }
    if (this.callees.size === maxDepth) throw unsupported;
    const fn = this.resources.functions?.get(name);
    if (fn?.kind !== 'function' || fn.name !== name || fn.pure !== true) throw unsupported;
    const params = fn.params.map(({ type }) => type.kind);
    if (!params.every(scalar)) throw unsupported;
    const returns = fn.returns?.kind;
    if (returns !== undefined && !scalar(returns)) throw unsupported;

    const id = this.callees.size;
    this.callees.set(name, null);
    const budget = this.budget;
    this.scan(fn.body, 'helper');
    const helper = { id, declaration: fn, cost: budget - this.budget };
    this.helpers.push(helper);
    this.callees.set(name, helper);
    return helper;
  }

  /**
   * The device-model checker owns types, scope and control flow. This scan further
   * restricts effects and cost, collects dependencies, and checks emitted identifiers.
   * Always scan all branches, including those the emitter could fold away.
   */
  scan(
    region: RegionIR,
    mode: 'summary' | 'helper' | 'instruction' | 'guardedInstruction',
    depth = 0,
  ): void {
    if (depth > maxDepth) throw unsupported;
    const instruction = mode === 'instruction' || mode === 'guardedInstruction';
    const child = (body: RegionIR) => this.scan(body, mode, depth + 1);
    const checkType = (type: ValueTypeIR) => {
      const inner = type.kind === 'optional' ? type.inner : type;
      if (scalar(inner.kind)) return;
      if (mode !== 'summary' || inner.kind !== 'record') throw unsupported;
      this.fields(inner.name);
    };
    for (let index = 0; index < region.operations.length; index++) {
      const op = region.operations[index]!;
      this.consume(1);
      if ('result' in op) {
        if (!validIndex(op.result)) throw unsupported;
        checkType(op.type);
      }
      if (!inputs(op).every(validIndex)) throw unsupported;
      switch (op.kind) {
        case 'constant':
          if (
            op.constant.kind !== 'none' &&
            (op.constant.kind === 'number'
              ? typeof op.constant.value !== 'number'
              : op.constant.kind !== 'bool' || typeof op.constant.value !== 'boolean')
          )
            throw unsupported;
          break;
        case 'parameter':
          if (instruction || !validIndex(op.index)) throw unsupported;
          break;
        case 'read': {
          const type = op.type.kind;
          if (!scalar(type)) throw unsupported;
          if (op.resource === 'state') this.read(op.name, type);
          else if (op.resource === 'const') {
            if (typeof this.constValue(op.name) !== (type === 'bool' ? 'boolean' : 'number'))
              throw unsupported;
          } else throw unsupported;
          break;
        }
        case 'unary':
          if (!Object.hasOwn(unary, op.operator)) throw unsupported;
          break;
        case 'binary':
          if (!Object.hasOwn(binary, op.operator)) throw unsupported;
          break;
        case 'numeric':
          if (!numeric.has(op.builtin)) throw unsupported;
          break;
        case 'local':
        case 'localRead':
        case 'localWrite':
          if (!validIndex(op.local)) throw unsupported;
          if (op.kind === 'local') checkType(op.type);
          break;
        case 'if':
          child(op.yes);
          if (op.no !== undefined) child(op.no);
          break;
        case 'select':
          child(op.yes.body);
          child(op.no.body);
          break;
        case 'and':
        case 'or':
          child(op.right.body);
          break;
        case 'call':
        case 'callValue':
          if (op.pure !== true || !op.args.every((arg) => arg.kind === 'value')) throw unsupported;
          this.helper(op.name);
          break;
        case 'record': {
          if (mode !== 'summary' || op.type.kind !== 'record') throw unsupported;
          const fields = this.fields(op.type.name);
          if (fields.size !== op.fields.length || op.fields.some(({ name }) => !fields.has(name)))
            throw unsupported;
          this.consume(fields.size);
          break;
        }
        case 'optional':
        case 'isNone':
          break;
        case 'yield':
          if (mode === 'guardedInstruction' && depth === 0) throw unsupported;
          break;
        case 'returnValue':
        case 'return':
          if (mode === 'guardedInstruction') throw unsupported;
          break;
        case 'write':
          if (!instruction || op.resource !== 'state') throw unsupported;
          this.state(op.name);
          this.writes.add(op.name);
          break;
        case 'elapse':
          if (mode !== 'instruction') throw unsupported;
          break;
        case 'redirect':
          if (
            mode === 'guardedInstruction' &&
            depth === 0 &&
            index === region.operations.length - 1
          )
            break;
          if (mode !== 'instruction') throw unsupported;
          break;
        case 'now':
          if (mode !== 'guardedInstruction') throw unsupported;
          break;
        default:
          throw unsupported;
      }
    }
  }
}

class SummaryEmitter extends Emitter {
  constructor(
    private readonly compiler: BatchCompiler,
    private readonly body: RegionIR,
  ) {
    super(analyzeBody(body, {}, false), {}, false);
    this.directBindingFor = (kind, name) => {
      if (kind === 'state') return compiler.reads.get(name)?.index;
      // The verifier already checked every const's scalar type and value.
      if (kind === 'const') return 0;
      return undefined;
    };
    for (const { operation } of this.analysis.nodes) {
      if ('result' in operation && operation.type.kind === 'bool')
        this.knownBooleans.add(operation.result);
    }
  }

  source(name: string, parameterCount: number): string {
    const params = Array.from({ length: parameterCount }, (_, index) => `,a${index}`).join('');
    this.block(`function ${name}(S${params})`, () => this.region(this.body, []));
    return this.lines.join('\n');
  }

  protected override capture(input: unknown): string {
    return `C[${this.compiler.constants.push(input) - 1}]`;
  }

  protected override emitDirectStateReadExpr(index: number): string {
    return `S[${index}]`;
  }

  protected override emitDirectConstReadExpr(_index: number, _kind: string, name: string): string {
    return this.capture(this.compiler.constValue(name));
  }

  protected override emitOperation(
    operation: OperationIR,
    path: InputPath,
    position: GeneratedPosition | undefined,
    output?: { slot: string; label: string },
  ): void {
    switch (operation.kind) {
      case 'parameter':
        this.line(`const ${value(operation.result)}=a${operation.index};`);
        break;
      case 'record': {
        if (operation.type.kind !== 'record') throw unsupported;
        const fields = this.compiler.fields(operation.type.name);
        const entry = this.compiler.recordSizes.push(fields.size) - 1;
        const target = value(operation.result);
        this.line(`const ${target}=R[${entry}];`);
        for (const field of operation.fields) {
          this.line(`${target}[${fields.get(field.name)!.index}]=${this.val(field.value)};`);
        }
        break;
      }
      case 'call':
      case 'callValue': {
        const helper = this.compiler.boundHelper(operation.name);
        const args = operation.args
          .map((arg) => {
            if (arg.kind !== 'value') throw unsupported;
            return `,${this.val(arg.value)}`;
          })
          .join('');
        const call = `f${helper.id}(S${args});`;
        this.line(operation.kind === 'call' ? call : `const ${value(operation.result)}=${call}`);
        break;
      }
      default:
        super.emitOperation(operation, path, position, output);
    }
  }
}
