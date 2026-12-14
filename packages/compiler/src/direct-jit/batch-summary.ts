import type {
  DeclarationIR,
  InputPath,
  OperationIR,
  RegionIR,
  ValueRegionIR,
  ValueTypeIR,
} from '@mica-js/device-model';
import { analyzeBody, inputs } from '../analysis.js';
import { Emitter, value } from '../compiler.js';
import type { GeneratedPosition } from '../types.js';
import { runtimeHelpers } from '../values.js';
import { type GuardFacts, compilePureBoolGuardIR, guardImplies } from './guard-facts.js';
import { binary, numeric, predicates, unary, type DirectFunctionIR } from './helpers.js';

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

export interface DirectBatchCodeRegion {
  readonly base: number;
  readonly end: number;
}

export interface DirectBatchCommitLayout {
  readonly pcIndex: number;
  readonly dirtyWords: readonly number[];
  readonly dirtyMasks: readonly number[];
  readonly codeRegions?: readonly DirectBatchCodeRegion[];
  readonly trackStats?: boolean;
}

export interface DirectBatchRunnerOptions {
  readonly guards?: readonly DirectBatchPathGuard[];
  readonly trustedStates?: boolean;
  readonly commit?: DirectBatchCommitLayout;
}

export interface DirectBatchRunner {
  readonly nextAtPs: number;
  readonly nextPc: number;
  readonly instructions: number;
  /** Values align with summary.writes and are available after a successful run. */
  readonly values: readonly Scalar[];
  run(states: readonly unknown[], nowPs: number, endExclusivePs: number, entryPc: number): boolean;
  readonly runCommit?: (
    states: unknown[],
    stateDirty: Int32Array | number[],
    nowPs: number,
    endExclusivePs: number,
    entryPc: number,
    regionBase: number,
    regionEnd: number,
  ) => number;
  readonly commitPending?: (states: unknown[], stateDirty: Int32Array | number[]) => void;
  readonly runCommitFrame?: (
    frame: {
      readonly states: unknown[];
      readonly stateDirty: Int32Array | number[];
      time: number;
    },
    nowPs: number,
    endExclusivePs: number,
    entryPc: number,
  ) => number;
}

export interface DirectBatchSummary {
  /** Static union of state reads, including those in conditional branches and called helpers. */
  readonly reads: readonly DirectBatchStateSlot[];
  /** Final state updates, excluding the implicit logical PC update. */
  readonly writes: readonly DirectBatchStateSlot[];
  /** Extra scalar arguments supplied from the bound mark, or zero for the base signature. */
  readonly memberPcCount: number;
  /** Scratch belongs to one runner and is reused on every attempt. */
  createRunner(
    memberPcs?: readonly number[],
    options?: DirectBatchRunnerOptions,
  ): DirectBatchRunner;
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
    readonly pureExpr?: string;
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
    const atFieldIndex = fields.get('nextAtPs')!.index;
    const pcFieldIndex = fields.get('nextPc')!.index;
    const instFieldIndex = fields.get('instructions')!.index;
    const recordSizes = Object.freeze(compiler.recordSizes);
    const constants = Object.freeze(compiler.constants);
    Object.freeze(writes);
    const compileSpecializedFactory = (
      options: DirectBatchRunnerOptions,
    ): {
      readonly fallbackGuards: readonly DirectBatchPathGuard[];
      readonly bindSpecialized: (
        output: DirectBatchRunner,
        values: Scalar[],
        records: Scalar[][],
        consts: readonly unknown[],
        helperRuntime: typeof runtimeHelpers,
        memberPcs: readonly number[] | undefined,
        guards: readonly DirectBatchPathGuard[],
      ) => {
        readonly run: DirectBatchRunner['run'];
        readonly runCommit?: DirectBatchRunner['runCommit'];
        readonly commitPending?: DirectBatchRunner['commitPending'];
        readonly runCommitFrame?: DirectBatchRunner['runCommitFrame'];
      };
    } => {
      const trusted = options.trustedStates === true;
      const fallbackGuards: DirectBatchPathGuard[] = [];
      const guardChecks: string[] = [];
      for (const candidateGuard of options.guards ?? []) {
        const meta = trusted ? pathGuardMeta.get(candidateGuard) : undefined;
        if (meta?.pureExpr !== undefined) {
          guardChecks.push(`if (!((${meta.pureExpr}) === true))`);
        } else {
          const idx = fallbackGuards.push(candidateGuard) - 1;
          guardChecks.push(`if (!G[${idx}].test(S))`);
        }
      }
      const guardFalseLines = guardChecks.map((check) => `${check} return false;`).join('\n');
      const guardZeroLines = guardChecks.map((check) => `${check} return 0;`).join('\n');
      const guardNegOneLines = guardChecks.map((check) => `${check} return -1;`).join('\n');
      const runCheck = trusted
        ? ''
        : `if (typeof a0 !== "number" || typeof a1 !== "number" || typeof a2 !== "number"${guard ? ` || ${guard}` : ''}) return false;`;
      const runCommitCheck = trusted
        ? ''
        : `if (typeof a0 !== "number" || typeof a1 !== "number" || typeof a2 !== "number"${guard ? ` || ${guard}` : ''}) return 0;`;
      const runCommitFrameCheck = trusted
        ? ''
        : `if (typeof a0 !== "number" || typeof a1 !== "number" || typeof a2 !== "number"${guard ? ` || ${guard}` : ''}) return -1;`;
      let commitBody = '';
      let hasRunCommitFrame = false;
      let hasLegacyCommit = false;
      if (options.commit !== undefined) {
        const { pcIndex, dirtyWords, dirtyMasks, codeRegions, trackStats } = options.commit;
        const makeExtractLines = (failReturn: string) =>
          writeFields
            .map((fieldIdx, i) => {
              const typeCheck =
                writes[i]!.type === 'bool'
                  ? `typeof w${i} !== "boolean"`
                  : `typeof w${i} !== "number" || !Number.isFinite(w${i})`;
              return `const w${i} = result[${fieldIdx}];\nif (${typeCheck}) ${failReturn}`;
            })
            .join('\n');
        const writeStatesInline = writes
          .map(({ index }, i) => `S[${index}] = w${i};`)
          .concat([`S[${pcIndex}] = nPc;`])
          .join('\n');
        const markDirtyInline = dirtyWords
          .map((word, i) => `SD[${word}] |= ${dirtyMasks[i]!};`)
          .join('\n');
        if (codeRegions !== undefined && codeRegions.length > 0) {
          hasRunCommitFrame = true;
          const regionCheck = codeRegions
            .map(({ base, end }) => `(nPc >= ${base} && nPc < ${end})`)
            .join(' || ');
          const extractFrameLines = makeExtractLines('return -2;');
          const updateStatsLines =
            trackStats === false
              ? ''
              : `O.nextAtPs = nAt;\nO.nextPc = nPc;\nO.instructions = nInst;`;
          commitBody = `
        const runCommitFrame = (F, a0, a1, a2) => {
          const S = F.states;
          ${runCommitFrameCheck}
          ${guardNegOneLines}
          const result = summarize(S, a0, a1, a2${memberArgs});
          if (result === null) return -1;
          const nAt = result[${atFieldIndex}];
          const nPc = result[${pcFieldIndex}];
          const nInst = result[${instFieldIndex}];
          if (!Number.isSafeInteger(nAt) || nAt <= a0 || nAt >= a1 || typeof nPc !== "number" || !Number.isSafeInteger(nPc) || nPc < 0 || !Number.isSafeInteger(nInst) || nInst <= 0 || !(${regionCheck})) return -2;
          ${extractFrameLines}
          ${updateStatsLines}
          F.time = nAt;
          const SD = F.stateDirty;
          ${writeStatesInline}
          ${markDirtyInline}
          return nPc;
        };`;
        } else {
          hasLegacyCommit = true;
          const extractLines = makeExtractLines('return -1;');
          const stashValues = writeFields.map((_, i) => `V[${i}] = w${i};`).join(' ');
          const pendingStates = writes
            .map(({ index }, i) => `S[${index}] = V[${i}];`)
            .concat([`S[${pcIndex}] = O.nextPc;`])
            .join('\n');
          commitBody = `
        const runCommit = (S, SD, a0, a1, a2, rBase, rEnd) => {
          ${runCommitCheck}
          ${guardZeroLines}
          const result = summarize(S, a0, a1, a2${memberArgs});
          if (result === null) return 0;
          const nAt = result[${atFieldIndex}];
          const nPc = result[${pcFieldIndex}];
          const nInst = result[${instFieldIndex}];
          if (!Number.isSafeInteger(nAt) || nAt <= a0 || nAt >= a1 || typeof nPc !== "number" || !Number.isSafeInteger(nPc) || nPc < 0 || !Number.isSafeInteger(nInst) || nInst <= 0) return -1;
          ${extractLines}
          O.nextAtPs = nAt;
          O.nextPc = nPc;
          O.instructions = nInst;
          if (nPc < rBase || nPc >= rEnd) {
            ${stashValues}
            return -2;
          }
          ${writeStatesInline}
          ${markDirtyInline}
          return 1;
        };
        const commitPending = (S, SD) => {
          ${pendingStates}
          ${markDirtyInline}
        };`;
        }
      }
      const bindSpecialized = new Function(
        'O',
        'V',
        'R',
        'C',
        'H',
        'M',
        'G',
        `"use strict";
        ${helpers.join('\n')}
        ${source}${memberBindings}
        const run = (S, a0, a1, a2) => {
          ${runCheck}
          ${guardFalseLines}
          const result = summarize(S, a0, a1, a2${memberArgs});
          if (result === null) return false;
          ${output}
          return true;
        };
        ${commitBody}
        return { run${hasLegacyCommit ? ', runCommit, commitPending' : ''}${hasRunCommitFrame ? ', runCommitFrame' : ''} };`,
      ) as ReturnType<typeof compileSpecializedFactory>['bindSpecialized'];
      return { fallbackGuards, bindSpecialized };
    };
    return Object.freeze({
      reads,
      writes,
      memberPcCount,
      createRunner(
        memberPcs?: readonly number[],
        options?: DirectBatchRunnerOptions,
      ): DirectBatchRunner {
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
        type MutableRunner = {
          nextAtPs: number;
          nextPc: number;
          instructions: number;
          values: Scalar[];
          run: DirectBatchRunner['run'];
          runCommit?: DirectBatchRunner['runCommit'] | undefined;
          commitPending?: DirectBatchRunner['commitPending'] | undefined;
          runCommitFrame?: DirectBatchRunner['runCommitFrame'] | undefined;
        };
        const runner: MutableRunner = {
          nextAtPs: 0,
          nextPc: 0,
          instructions: 0,
          values,
          run: unboundRun,
        };
        runner.nextAtPs = 0.5;
        runner.nextAtPs = 0;
        const records = recordSizes.map((length) => new Array<Scalar>(length));
        if (options === undefined) {
          runner.run = bind(
            runner as DirectBatchRunner,
            values,
            records,
            constants,
            runtimeHelpers,
            boundPcs,
          );
        } else {
          const { fallbackGuards, bindSpecialized } = compileSpecializedFactory(options);
          const compiled = bindSpecialized(
            runner as DirectBatchRunner,
            values,
            records,
            constants,
            runtimeHelpers,
            boundPcs,
            fallbackGuards,
          );
          runner.run = compiled.run;
          if (compiled.runCommit !== undefined) runner.runCommit = compiled.runCommit;
          if (compiled.commitPending !== undefined) runner.commitPending = compiled.commitPending;
          if (compiled.runCommitFrame !== undefined)
            runner.runCommitFrame = compiled.runCommitFrame;
        }
        return runner as DirectBatchRunner;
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
    const pureExpr =
      pure !== undefined && pureCoversReads && !pure.needsHelper && flatConstants.length === 0
        ? pure.parts.map((part) => (typeof part === 'string' ? part : part.source)).join('')
        : undefined;
    let test: DirectBatchPathGuard['test'];
    if (pureExpr !== undefined) {
      test = new Function(
        `"use strict";
        return (S) => {
          ${typeMismatch ? `if (${typeMismatch}) return false;` : ''}
          return (${pureExpr}) === true;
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
      pathGuardMeta.set(guardObj, {
        facts: pure.facts,
        reads: readTypeBySlot,
        ...(pureExpr === undefined ? {} : { pureExpr }),
      });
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

function summaryInlineScalarLiteral(val: unknown): string | undefined {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val === null) return 'null';
  if (typeof val === 'number' && Number.isSafeInteger(val) && !Object.is(val, -0)) {
    return val < 0 ? `(${val})` : String(val);
  }
  return undefined;
}

function isTotalSinkableSubOp(op: OperationIR): boolean {
  return op.kind === 'yield' || isTotalSinkableOp(op);
}

function isTotalSinkableOp(op: OperationIR): boolean {
  switch (op.kind) {
    case 'constant':
    case 'parameter':
    case 'read':
    case 'unary':
    case 'binary':
    case 'numeric':
    case 'optional':
    case 'isNone':
      return true;
    case 'select':
      return (
        op.yes.body.operations.every(isTotalSinkableSubOp) &&
        op.no.body.operations.every(isTotalSinkableSubOp)
      );
    case 'and':
    case 'or':
      return op.right.body.operations.every(isTotalSinkableSubOp);
    default:
      return false;
  }
}

function collectOpRefs(op: OperationIR, out: Set<number>): void {
  for (const id of inputs(op)) out.add(id);
  switch (op.kind) {
    case 'if':
      collectRegionRefs(op.yes, out);
      if (op.no !== undefined) collectRegionRefs(op.no, out);
      break;
    case 'select':
      collectRegionRefs(op.yes.body, out);
      collectRegionRefs(op.no.body, out);
      break;
    case 'and':
    case 'or':
      collectRegionRefs(op.right.body, out);
      break;
    default:
      break;
  }
}

function collectRegionRefs(region: RegionIR, out: Set<number>): void {
  for (let i = 0; i < region.operations.length; i++) {
    collectOpRefs(region.operations[i]!, out);
  }
}

function countOpRefs(op: OperationIR, counts: Map<number, number>): void {
  for (const id of inputs(op)) counts.set(id, (counts.get(id) ?? 0) + 1);
  switch (op.kind) {
    case 'if':
      countRegionRefs(op.yes, counts);
      if (op.no !== undefined) countRegionRefs(op.no, counts);
      break;
    case 'select':
      countRegionRefs(op.yes.body, counts);
      countRegionRefs(op.no.body, counts);
      break;
    case 'and':
    case 'or':
      countRegionRefs(op.right.body, counts);
      break;
    default:
      break;
  }
}

function countRegionRefs(region: RegionIR, counts: Map<number, number>): void {
  for (let i = 0; i < region.operations.length; i++) {
    countOpRefs(region.operations[i]!, counts);
  }
}

class SummaryEmitter extends Emitter {
  private readonly inlinedExprs = new Map<number, string>();
  private readonly bodyUses = new Map<number, number>();
  private readonly deferredStateIds = new Set<number>();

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
    countRegionRefs(body, this.bodyUses);
    for (const { operation } of this.analysis.nodes) {
      if ('result' in operation && operation.type.kind === 'bool')
        this.knownBooleans.add(operation.result);
    }
  }

  protected override val(id: number): string {
    return this.inlinedExprs.get(id) ?? super.val(id);
  }

  protected override boolTest(id: number): string {
    if (!this.knownBooleans.has(id) && this.inlinedExprs.has(id)) {
      return `H.checkBoolean(${this.val(id)})`;
    }
    return super.boolTest(id);
  }

  protected override region(
    region: RegionIR,
    path: InputPath,
    output?: { slot: string; label: string },
  ): void {
    const ops = region.operations;
    if (ops.length <= 2) {
      super.region(region, path, output);
      return;
    }
    const sinkableDefs = new Map<number, OperationIR>();
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (!('result' in op) || !isTotalSinkableOp(op)) continue;
      if (op.kind === 'parameter') {
        this.types.set(op.result, op.type);
        this.inlinedExprs.set(op.result, `a${op.index}`);
        continue;
      }
      if (op.kind === 'constant') {
        const lit =
          op.constant.kind === 'none'
            ? 'null'
            : op.constant.kind === 'bool' || op.constant.kind === 'number'
              ? summaryInlineScalarLiteral(op.constant.value)
              : undefined;
        if (lit !== undefined) {
          this.types.set(op.result, op.type);
          this.inlinedExprs.set(op.result, lit);
          continue;
        }
      }
      if (op.kind === 'read' && op.resource === 'const') {
        const lit = summaryInlineScalarLiteral(this.compiler.constValue(op.name));
        if (lit !== undefined) {
          this.types.set(op.result, op.type);
          this.inlinedExprs.set(op.result, lit);
          continue;
        }
      }
      sinkableDefs.set(op.result, op);
    }
    if (sinkableDefs.size === 0 && this.inlinedExprs.size === 0) {
      super.region(region, path, output);
      return;
    }
    const emitted = new Set<number>();
    const emitNeeded = (id: number): void => {
      const def = sinkableDefs.get(id);
      if (def === undefined || emitted.has(id)) return;
      emitted.add(id);
      const refs = new Set<number>();
      collectOpRefs(def, refs);
      for (const ref of refs) emitNeeded(ref);
      if ((this.bodyUses.get(id) ?? 0) === 1) {
        const expr = this.tryInlineSingleUseOp(def);
        if (expr !== undefined) {
          if ('type' in def) this.types.set(id, def.type);
          this.inlinedExprs.set(id, expr);
          if (def.kind === 'read' && def.resource === 'state') {
            this.deferredStateIds.add(id);
          } else {
            for (const ref of refs) {
              if (this.deferredStateIds.has(ref)) {
                this.deferredStateIds.add(id);
                break;
              }
            }
          }
          return;
        }
      }
      this.operation(def, path, undefined);
    };
    const refs = new Set<number>();
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if ('result' in op && (sinkableDefs.has(op.result) || this.inlinedExprs.has(op.result))) {
        continue;
      }
      refs.clear();
      collectOpRefs(op, refs);
      for (const ref of refs) emitNeeded(ref);
      this.operation(op, path, output);
    }
  }

  private tryInlineSingleUseOp(op: OperationIR): string | undefined {
    let expr: string | undefined;
    switch (op.kind) {
      case 'read':
        if (op.resource === 'state') {
          const slot = this.compiler.reads.get(op.name);
          if (slot !== undefined) expr = `S[${slot.index}]`;
        } else if (op.resource === 'const') {
          const val = this.compiler.constValue(op.name);
          expr = summaryInlineScalarLiteral(val) ?? this.capture(val);
        }
        break;
      case 'unary': {
        const operator = unary[op.operator];
        if (operator !== undefined) expr = `(${operator}${this.val(op.value)})`;
        break;
      }
      case 'binary': {
        if (op.operator === 'equal' || op.operator === 'notEqual') {
          const lt = this.types.get(op.left)?.kind;
          const rt = this.types.get(op.right)?.kind;
          if ((lt === 'number' || lt === 'bool') && (rt === 'number' || rt === 'bool')) {
            expr = `(${this.val(op.left)} ${op.operator === 'equal' ? '===' : '!=='} ${this.val(op.right)})`;
          }
        } else {
          const operator = binary[op.operator];
          if (operator !== undefined) {
            expr = `(${this.val(op.left)} ${operator} ${this.val(op.right)})`;
          }
        }
        break;
      }
      case 'numeric': {
        if (numeric.has(op.builtin)) {
          const receiver = predicates.has(op.builtin) ? 'Number' : 'Math';
          expr = `${receiver}.${op.builtin}(${op.args.map((id) => this.val(id)).join(', ')})`;
        }
        break;
      }
      case 'optional':
        expr = this.val(op.value);
        break;
      case 'isNone':
        expr = `(${this.val(op.value)} === null)`;
        break;
      case 'select': {
        const hoisted: string[] = [];
        const hoistedIds = new Set<number>();
        const yBools = new Set<number>();
        const nBools = new Set<number>();
        const yExpr = this.tryPureValueRegionExpr(
          op.yes,
          new Map(),
          new Map(),
          yBools,
          hoisted,
          hoistedIds,
          new Set(),
          0,
        );
        const nExpr =
          yExpr === undefined
            ? undefined
            : this.tryPureValueRegionExpr(
                op.no,
                new Map(),
                new Map(),
                nBools,
                hoisted,
                hoistedIds,
                new Set(),
                0,
              );
        if (yExpr !== undefined && nExpr !== undefined && hoisted.length === 0) {
          const yOps = op.yes.body.operations;
          const nOps = op.no.body.operations;
          const yYield = yOps[yOps.length - 1]!;
          const nYield = nOps[nOps.length - 1]!;
          const yBool =
            yYield.kind === 'yield' &&
            (yBools.has(yYield.value) || this.knownBooleans.has(yYield.value));
          const nBool =
            nYield.kind === 'yield' &&
            (nBools.has(nYield.value) || this.knownBooleans.has(nYield.value));
          const cond = this.boolTest(op.condition);
          if (nExpr === 'false' && yBool) expr = `(${cond} && ${yExpr})`;
          else if (yExpr === 'true' && nBool) expr = `(${cond} || ${nExpr})`;
          else expr = `(${cond} ? ${yExpr} : ${nExpr})`;
        }
        break;
      }
      case 'and':
      case 'or': {
        const hoisted: string[] = [];
        const hoistedIds = new Set<number>();
        const rBools = new Set<number>();
        const rExpr = this.tryPureValueRegionExpr(
          op.right,
          new Map(),
          new Map(),
          rBools,
          hoisted,
          hoistedIds,
          new Set(),
          0,
        );
        if (rExpr !== undefined && hoisted.length === 0) {
          const rOps = op.right.body.operations;
          const rYield = rOps[rOps.length - 1]!;
          const rYieldId = rYield.kind === 'yield' ? rYield.value : -1;
          const rightBool =
            rBools.has(rYieldId) || this.knownBooleans.has(rYieldId)
              ? rExpr
              : `H.checkBoolean(${rExpr})`;
          expr = `(${this.boolTest(op.left)} ${op.kind === 'and' ? '&&' : '||'} ${rightBool})`;
        }
        break;
      }
      default:
        return undefined;
    }
    if (expr === undefined || expr.length > 160) return undefined;
    return expr;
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
    const val = this.compiler.constValue(name);
    return summaryInlineScalarLiteral(val) ?? this.capture(val);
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
      case 'if': {
        if (operation.no === undefined) {
          const yesOps = operation.yes.operations;
          const isNullReturn =
            (yesOps.length === 2 &&
              yesOps[0]!.kind === 'constant' &&
              yesOps[0]!.constant.kind === 'none' &&
              yesOps[1]!.kind === 'returnValue' &&
              yesOps[1]!.value === yesOps[0]!.result) ||
            (yesOps.length === 1 &&
              yesOps[0]!.kind === 'returnValue' &&
              this.val(yesOps[0]!.value) === 'null');
          if (isNullReturn) {
            this.line(`if (${this.boolTest(operation.condition)}) return null;`);
            break;
          }
        }
        super.emitOperation(operation, path, position, output);
        break;
      }
      case 'select': {
        const hoisted: string[] = [];
        const hoistedIds = new Set<number>();
        const yBools = new Set<number>();
        const nBools = new Set<number>();
        const yesExpr = this.tryPureValueRegionExpr(
          operation.yes,
          new Map(),
          new Map(),
          yBools,
          hoisted,
          hoistedIds,
          new Set(),
          0,
        );
        const noExpr =
          yesExpr === undefined
            ? undefined
            : this.tryPureValueRegionExpr(
                operation.no,
                new Map(),
                new Map(),
                nBools,
                hoisted,
                hoistedIds,
                new Set(),
                0,
              );
        if (yesExpr !== undefined && noExpr !== undefined) {
          for (const stmt of hoisted) this.line(stmt);
          const yOps = operation.yes.body.operations;
          const nOps = operation.no.body.operations;
          const yYield = yOps[yOps.length - 1]!;
          const nYield = nOps[nOps.length - 1]!;
          const yBool =
            yYield.kind === 'yield' &&
            (yBools.has(yYield.value) || this.knownBooleans.has(yYield.value));
          const nBool =
            nYield.kind === 'yield' &&
            (nBools.has(nYield.value) || this.knownBooleans.has(nYield.value));
          const cond = this.boolTest(operation.condition);
          let combined: string;
          if (noExpr === 'false' && yBool) combined = `(${cond} && ${yesExpr})`;
          else if (yesExpr === 'true' && nBool) combined = `(${cond} || ${noExpr})`;
          else combined = `(${cond} ? ${yesExpr} : ${noExpr})`;
          this.line(`const ${value(operation.result)}=${combined};`);
          break;
        }
        super.emitOperation(operation, path, position, output);
        break;
      }
      case 'and':
      case 'or': {
        const hoisted: string[] = [];
        const hoistedIds = new Set<number>();
        const rightBools = new Set<number>();
        const rightExpr = this.tryPureValueRegionExpr(
          operation.right,
          new Map(),
          new Map(),
          rightBools,
          hoisted,
          hoistedIds,
          new Set(),
          0,
        );
        if (rightExpr !== undefined) {
          for (const stmt of hoisted) this.line(stmt);
          const yieldOp =
            operation.right.body.operations[operation.right.body.operations.length - 1]!;
          const yieldId = yieldOp.kind === 'yield' ? yieldOp.value : -1;
          const rightBool =
            rightBools.has(yieldId) || this.knownBooleans.has(yieldId)
              ? rightExpr
              : `H.checkBoolean(${rightExpr})`;
          this.line(
            `const ${value(operation.result)}=(${this.boolTest(operation.left)} ${operation.kind === 'and' ? '&&' : '||'} ${rightBool});`,
          );
          break;
        }
        super.emitOperation(operation, path, position, output);
        break;
      }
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

  private tryPureValueRegionExpr(
    vr: ValueRegionIR,
    env: ReadonlyMap<number, string>,
    localTypes: ReadonlyMap<number, ValueTypeIR>,
    subBools: Set<number>,
    hoisted: string[],
    hoistedIds: Set<number>,
    branchTainted: ReadonlySet<number>,
    depth: number,
  ): string | undefined {
    if (depth > 8) return undefined;
    const ops = vr.body.operations;
    if (ops.length < 1 || ops.length > 64) return undefined;
    const yieldOp = ops[ops.length - 1]!;
    if (yieldOp.kind !== 'yield') return undefined;
    const counts = new Map<number, number>();
    countRegionRefs(vr.body, counts);
    const subEnv = new Map(env);
    const subTypes = new Map(localTypes);
    const localBoolIds = new Set(subBools);
    const localTainted = new Set(branchTainted);
    const resolve = (id: number): string => subEnv.get(id) ?? this.val(id);
    const resolveType = (id: number): ValueTypeIR | undefined =>
      subTypes.get(id) ?? this.types.get(id);
    const isInputTainted = (id: number): boolean =>
      localTainted.has(id) || (!subEnv.has(id) && this.deferredStateIds.has(id));
    const asBool = (id: number): string => {
      const expr = resolve(id);
      return localBoolIds.has(id) || this.knownBooleans.has(id) ? expr : `H.checkBoolean(${expr})`;
    };
    const opInputsTainted = (op: OperationIR): boolean => {
      for (const id of inputs(op)) {
        if (isInputTainted(id)) return true;
      }
      return false;
    };
    for (let i = 0; i < ops.length - 1; i++) {
      const op = ops[i]!;
      if (!('result' in op)) return undefined;
      const multiUse = (counts.get(op.result) ?? 0) > 1;
      let isTainted = opInputsTainted(op);
      subTypes.set(op.result, op.type);
      let expr: string | undefined;
      switch (op.kind) {
        case 'constant':
          expr =
            op.constant.kind === 'none'
              ? 'null'
              : op.constant.kind === 'bool' || op.constant.kind === 'number'
                ? summaryInlineScalarLiteral(op.constant.value)
                : undefined;
          if (op.constant.kind === 'bool') localBoolIds.add(op.result);
          break;
        case 'parameter':
          expr = `a${op.index}`;
          break;
        case 'read':
          if (op.resource === 'state') {
            isTainted = true;
            const slot = this.compiler.reads.get(op.name);
            if (slot === undefined) return undefined;
            expr = `S[${slot.index}]`;
          } else if (op.resource === 'const') {
            const val = this.compiler.constValue(op.name);
            expr = summaryInlineScalarLiteral(val) ?? this.capture(val);
          } else {
            return undefined;
          }
          break;
        case 'unary': {
          const operator = unary[op.operator];
          if (operator === undefined) return undefined;
          if (op.operator === 'not') localBoolIds.add(op.result);
          expr = `(${operator}${resolve(op.value)})`;
          break;
        }
        case 'binary': {
          if (op.operator === 'equal' || op.operator === 'notEqual') {
            const lt = resolveType(op.left)?.kind;
            const rt = resolveType(op.right)?.kind;
            if ((lt !== 'number' && lt !== 'bool') || (rt !== 'number' && rt !== 'bool')) {
              return undefined;
            }
            localBoolIds.add(op.result);
            expr = `(${resolve(op.left)} ${op.operator === 'equal' ? '===' : '!=='} ${resolve(op.right)})`;
            break;
          }
          const operator = binary[op.operator];
          if (operator === undefined) return undefined;
          if (
            op.operator === 'lessThan' ||
            op.operator === 'lessThanOrEqual' ||
            op.operator === 'greaterThan' ||
            op.operator === 'greaterThanOrEqual'
          ) {
            localBoolIds.add(op.result);
          }
          expr = `(${resolve(op.left)} ${operator} ${resolve(op.right)})`;
          break;
        }
        case 'numeric': {
          if (!numeric.has(op.builtin)) return undefined;
          const isPred = predicates.has(op.builtin);
          if (isPred) localBoolIds.add(op.result);
          const receiver = isPred ? 'Number' : 'Math';
          expr = `${receiver}.${op.builtin}(${op.args.map(resolve).join(', ')})`;
          break;
        }
        case 'optional':
          expr = resolve(op.value);
          break;
        case 'isNone':
          localBoolIds.add(op.result);
          expr = `(${resolve(op.value)} === null)`;
          break;
        case 'callValue': {
          isTainted = true;
          const helper = this.compiler.boundHelper(op.name);
          if (!op.args.every((arg) => arg.kind === 'value')) return undefined;
          const args = op.args
            .map((arg) => `,${resolve((arg as { value: number }).value)}`)
            .join('');
          expr = `f${helper.id}(S${args})`;
          break;
        }
        case 'and':
        case 'or': {
          const rBools = new Set(localBoolIds);
          rBools.delete(-1);
          const rExpr = this.tryPureValueRegionExpr(
            op.right,
            subEnv,
            subTypes,
            rBools,
            hoisted,
            hoistedIds,
            localTainted,
            depth + 1,
          );
          if (rExpr === undefined) return undefined;
          const rOps = op.right.body.operations;
          const rYield = rOps[rOps.length - 1]!;
          const rYieldId = rYield.kind === 'yield' ? rYield.value : -1;
          const rightBool = rBools.has(rYieldId) ? rExpr : `H.checkBoolean(${rExpr})`;
          isTainted = isTainted || rBools.has(-1);
          localBoolIds.add(op.result);
          expr = `(${asBool(op.left)} ${op.kind === 'and' ? '&&' : '||'} ${rightBool})`;
          break;
        }
        case 'select': {
          const yBools = new Set(localBoolIds);
          yBools.delete(-1);
          const nBools = new Set(localBoolIds);
          nBools.delete(-1);
          const yExpr = this.tryPureValueRegionExpr(
            op.yes,
            subEnv,
            subTypes,
            yBools,
            hoisted,
            hoistedIds,
            localTainted,
            depth + 1,
          );
          const nExpr =
            yExpr === undefined
              ? undefined
              : this.tryPureValueRegionExpr(
                  op.no,
                  subEnv,
                  subTypes,
                  nBools,
                  hoisted,
                  hoistedIds,
                  localTainted,
                  depth + 1,
                );
          if (yExpr === undefined || nExpr === undefined) return undefined;
          if (yBools.has(-1) || nBools.has(-1)) isTainted = true;
          const yOps = op.yes.body.operations;
          const nOps = op.no.body.operations;
          const yYield = yOps[yOps.length - 1]!;
          const nYield = nOps[nOps.length - 1]!;
          const yBool =
            yYield.kind === 'yield' &&
            (yBools.has(yYield.value) || this.knownBooleans.has(yYield.value));
          const nBool =
            nYield.kind === 'yield' &&
            (nBools.has(nYield.value) || this.knownBooleans.has(nYield.value));
          const cond = asBool(op.condition);
          if (nExpr === 'false' && yBool) {
            localBoolIds.add(op.result);
            expr = `(${cond} && ${yExpr})`;
          } else if (yExpr === 'true' && nBool) {
            localBoolIds.add(op.result);
            expr = `(${cond} || ${nExpr})`;
          } else {
            expr = `(${cond} ? ${yExpr} : ${nExpr})`;
          }
          break;
        }
        default:
          return undefined;
      }
      if (expr === undefined) return undefined;
      if (isTainted) localTainted.add(op.result);
      if (multiUse && op.kind !== 'constant' && op.kind !== 'parameter') {
        if (
          !isTainted &&
          (op.kind === 'unary' || op.kind === 'binary' || op.kind === 'numeric') &&
          hoisted.length < 32
        ) {
          const sym = value(op.result);
          if (!hoistedIds.has(op.result)) {
            hoistedIds.add(op.result);
            hoisted.push(`const ${sym}=${expr};`);
          }
          subEnv.set(op.result, sym);
        } else {
          return undefined;
        }
      } else {
        subEnv.set(op.result, expr);
      }
    }
    if (localBoolIds.has(yieldOp.value) || this.knownBooleans.has(yieldOp.value)) {
      subBools.add(yieldOp.value);
    }
    if (isInputTainted(yieldOp.value)) {
      subBools.add(-1);
    }
    return resolve(yieldOp.value);
  }
}
