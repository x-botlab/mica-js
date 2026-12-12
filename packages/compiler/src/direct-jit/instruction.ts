import type {
  DirectJitBinding,
  DirectJitDelay,
  DirectJitInstruction,
  DirectJitPinSample,
} from '../types.js';
import type {
  MatchPatternIR,
  MemoryRefIR,
  OperationIR,
  RegionIR,
  ValueRegionIR,
} from '@mica-js/device-model';
import { type Primitive, fold } from '../analysis.js';
import { checkDuration, combineIntents, createBytes } from '../values.js';
import {
  type CallEffects,
  type DirectFunctionIR,
  type Folded,
  type FrameLine,
  type FrameOperand,
  OUTLINE_CHAIN_MIN_LINES,
  OUTLINE_CHAIN_MIN_RATIO,
  OUTLINE_MAX_SLOTS,
  OUTLINE_MIN_LINES,
  OUTLINE_MIN_RATIO,
  afterString,
  appendLines,
  binary,
  comparisons,
  constantsOf,
  countStatements,
  dirty,
  functionPrelude,
  guard,
  helpers,
  hosted,
  intersectSets,
  isAsciiDigit,
  isSelectLabel,
  isWordCode,
  numeric,
  predicates,
  publish,
  referenceResults,
  shapeOf,
  unary,
  unsupported,
  validIndex,
  wideResults,
} from './helpers.js';
import {
  STATE_AND_TIME_FREE_HOST_EFFECTS,
  STATE_FREE_HOST_EFFECTS,
  type UsedValueSet,
  bindingScanMemo,
  collectLocalWriteInfo,
  computeSingleWritePins,
  findDeadStores,
  findUsedValues,
  hasBranchRedirect,
  isPureEliminableOp,
  isValueUsed,
  mergeAdjacentIfs,
  optimizeStraightLineIR,
  regionReadsSample,
} from './analysis.js';
import type { ResidentStateView } from './helpers.js';

const EMPTY_FUNCTION_CONSTANTS: readonly unknown[] = Object.freeze([]);
const COMPILED_PURE_FUNCTIONS_LIMIT = 256;
const compiledPureFunctions = new Map<string, unknown>();

const BARRIER_DEFERRABLE_OPS = new Set<OperationIR['kind']>([
  'constant',
  'unary',
  'binary',
  'numeric',
  'field',
  'bytes',
  'index',
  'refEqual',
  'length',
  'optional',
  'isNone',
  'nonNull',
  'now',
  'local',
  'localRead',
  'localWrite',
  'write',
  'combineIntents',
  'parameter',
]);

const supportedLocalKinds = new Set(['number', 'bool', 'sample', 'intent', 'optional', 'enum']);

function regionAlwaysOverridesPc(region: RegionIR, pcName: string): boolean {
  for (const op of region.operations) {
    if (op.kind === 'write' && op.name === pcName) return true;
    if (op.kind === 'redirect' || op.kind === 'stop') return true;
    if (
      op.kind === 'if' &&
      op.no !== undefined &&
      regionAlwaysOverridesPc(op.yes, pcName) &&
      regionAlwaysOverridesPc(op.no, pcName)
    ) {
      return true;
    }
    if (
      op.kind === 'match' &&
      op.otherwise !== undefined &&
      op.arms.every((arm) => regionAlwaysOverridesPc(arm.body, pcName)) &&
      regionAlwaysOverridesPc(op.otherwise, pcName)
    ) {
      return true;
    }
  }
  return false;
}

export type ResolveFunction = (name: string) => {
  readonly target: string;
  readonly run: unknown;
  readonly body: Instruction;
  readonly fn?: DirectFunctionIR;
};

export interface WasmResistorSite {
  readonly slot: number;
  readonly pin: string;
  readonly resistance: number;
}

export interface WasmEntrySource {
  readonly operations: readonly OperationIR[];
  readonly deadOps: ReadonlySet<OperationIR>;
  readonly usedValues: UsedValueSet;
  readonly constBools: ReadonlyMap<number, boolean>;
  readonly constants: ReadonlyMap<number, Primitive> | undefined;
  readonly deferPinPublish: boolean;
  readonly singleWritePins: ReadonlySet<string>;
  readonly hasBranchRedirect: boolean;
  readonly requiresBatchFallback: boolean;
  readonly delay: DirectJitDelay | undefined;
  readonly resistorSites: ReadonlyMap<OperationIR, WasmResistorSite>;
  readonly resolvedFunctions: ReadonlyMap<string, NonNullable<ReturnType<ResolveFunction>>>;
}

export interface GuardedFastPath {
  readonly guardName: string;
  readonly guardReadSlots: ReadonlySet<number>;
  /** Rendered with ResidentState; undefined falls back to `${guardTarget}(F)`. */
  readonly guardParts: FrameLine | undefined;
  readonly guardTarget: string;
  readonly fast: Instruction;
}

export class Instruction {
  readonly readStates = new Set<string>();
  readonly writeStates = new Set<string>();
  readonly readMemories = new Set<string>();
  readonly writeMemories = new Set<string>();
  readonly stateCalls = new Map<string, CallEffects>();
  readonly targets = new Set<number>();
  readonly frameUses = new Map<number, number>();
  guardedFastPath?: GuardedFastPath;
  private callsHost = false;
  get hasHostCall(): boolean {
    return this.callsHost;
  }
  get hasConditionalExit(): boolean {
    return this.exitLabel !== undefined;
  }
  private readonly operands: FrameOperand[] = [];
  private readonly frameLines = new Map<readonly string[], Map<number, FrameLine>>();

  private operand(part: FrameOperand): string {
    if (part.kind === 'host') this.callsHost = true;
    if (this.fn || this.binding.host !== true) return part.source;
    return '\x01' + (this.operands.push(part) - 1) + '\x02';
  }
  private stateRef(slot: number): string {
    return this.operand({ kind: 'state', slot, source: `S[${slot}]` });
  }
  private stateDirty(slot: number): string {
    return this.operand({ kind: 'dirty', slot, source: dirty('SD', slot) });
  }
  private timeRef(): string {
    return this.operand({ kind: 'time', source: 'F.time' });
  }
  private hostRef(source: string): string {
    this.dirtyStates.clear();
    this.checkedBarrierStates.clear();
    return this.operand({ kind: 'host', source });
  }
  private stateFreeHostRef(source: string): string {
    this.usesTime = true;
    if (!this.fn && !this.stateCalls.has(source)) {
      this.stateCalls.set(source, STATE_FREE_HOST_EFFECTS);
    }
    return this.operand({ kind: 'helper', source });
  }
  private pureHostRef(source: string): string {
    if (!this.fn && !this.stateCalls.has(source)) {
      this.stateCalls.set(source, STATE_AND_TIME_FREE_HOST_EFFECTS);
    }
    return this.operand({ kind: 'helper', source });
  }
  private resolveOperands(lines: string[]): void {
    let indexed: Map<number, FrameLine> | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.includes('\x01')) continue;
      const parts: (string | FrameOperand)[] = [];
      let at = 0;
      for (let start = line.indexOf('\x01'); start >= 0; start = line.indexOf('\x01', at)) {
        const end = line.indexOf('\x02', start + 1);
        const operand = this.operands[Number(line.slice(start + 1, end))]!;
        parts.push(line.slice(at, start), operand);
        if (operand.kind === 'state')
          this.frameUses.set(operand.slot, (this.frameUses.get(operand.slot) ?? 0) + 1);
        at = end + 1;
      }
      parts.push(line.slice(at));
      (indexed ??= new Map()).set(i, parts);
      lines[i] = parts.map((part) => (typeof part === 'string' ? part : part.source)).join('');
    }
    if (indexed) this.frameLines.set(lines, indexed);
  }
  render(
    lines: string[],
    state?: ResidentStateView,
    start = 0,
    end = lines.length,
  ): readonly string[] {
    const indexed = state && this.frameLines.get(lines);
    if (!indexed || !state)
      return start === 0 && end === lines.length ? lines : lines.slice(start, end);
    const result: string[] = [];
    for (let i = start; i < end; i++) {
      const parts = indexed.get(i);
      if (parts) appendLines(result, state.render(parts, this));
      else result.push(lines[i]!);
    }
    return result;
  }
  private usesTime = false;
  slots: string[] = [];
  /** Emitted source characters (bodies and guard); bounds the size of one generated function. */
  size = 0;
  /** Emitted source characters remaining in resident step functions after cold-branch outlining. */
  residentSize = 0;
  /** Emitted statements, reported by `emitStats` against the block's IR operation count. */
  statements = 0;
  /** IR operations in this block, folded or not: the denominator of the statement ratio. */
  operations = 0;
  /** Labeled `select` blocks that survived the pure-expression form. */
  selects = 0;
  /** Generated source characters of `compileFunction`; zero for instruction bodies. */
  functionSourceSize = 0;
  /** Operations whose statement was removed by folding; the counterfactual of `statements`. */
  foldedOperations = 0;
  /** IR operations anywhere in the block, nested value and statement regions included. */
  nestedOperations = 0;
  /** Emitted before the implicit PC write; a declared busy-wait head folds rounds here. */
  readonly guard: string[] = [];
  /** Entry test against the runtime write barrier; empty when the block writes no slot. */
  barrier: string[] = [];
  prefix: string[] = [];
  suffix: string[] = [];
  /** Numeric instruction key; shards sort by it while `pc` holds the emitted literal. */
  pcValue = 0;
  nextPcValue = 0;
  unconditionalPcWrite = false;
  pc = '';
  nextPc = '';
  /**
   * Stable artifact identity assigned once after compilation. It covers the binding, PC,
   * body and delay identity (or a process-unique private identity) and lets shard sources
   * reuse without hashing every emitted line.
   */
  artifactKey = '';
  /** Cache-stable continuation key used by resident shards; zero when none is needed. */
  resumeId = 0;
  duration?: string;
  /** Set when `duration` is a computed slot instead of a compile-time literal. */
  dynamicDuration = false;
  /** Zero-duration terminator: no due time, no continuation, prefix and suffix stay inline. */
  immediate = false;
  stop = false;
  /** Publish before and after a synchronous loop instruction. */
  get isolated(): boolean {
    return this.backedges !== undefined;
  }
  private backedges?: { lines: string[]; head: number; tail: number }[];
  private outlineBranches?: { start: number; end: number }[];
  private elseDepth = 0;
  private readonly values = new Map<number, string>();
  private readonly locals = new Map<number, string>();
  /**
   * Compile-time known primitive results. These emit no statement at all: every use inlines
   * the literal instead, so a constant used by an operation costs zero statements rather
   * than one.
   */
  private readonly folded = new Map<number, Folded>();
  /** Folded optional null (`none`) results originating from constant samples. */
  private readonly foldedNulls = new Set<number>();
  /** Static sample snapshots bound from constant-voltage net pins. */
  private readonly constantSamples = new Map<number, DirectJitPinSample>();
  /** Extended constant table populated lazily when constantPinSamples unlock downstream folding. */
  private dynamicConstants?: Map<number, Primitive>;
  /** SSA result IDs derived from constantPinSamples, so unrelated nonNull/optional ops stay untouched. */
  private sampleDerived?: Set<number>;
  /** Constant values the reference analyzer proved for this body; undefined if it declined. */
  private constants?: ReadonlyMap<number, Primitive>;
  /** Slots this block writes; the runtime barrier is emitted from these indices. */
  private readonly writtenStates = new Set<number>();
  private readonly writtenMemories = new Set<number>();
  /** Results whose type is an object value; identity comparison would change their meaning. */
  private readonly references = new Set<number>();
  /** Results whose emitted operations guarantee booleans, not just declared bool types. */
  private readonly booleanResults = new Set<number>();
  private readonly booleanLocals = new Set<number>();
  private readonly writtenLocals = new Set<number>();
  private readonly nonBooleanWrittenLocals = new Set<number>();
  private readonly intentResults = new Set<number>();
  private readonly uint32Results = new Set<number>();
  private readonly int32Results = new Set<number>();
  private readonly numberResults = new Set<number>();
  private readonly pendingBarrierStates = new Map<number, number>();
  private deadOps: ReadonlySet<OperationIR> = new Set();
  private usedValues: UsedValueSet = new Set();
  private dirtyStates = new Set<number>();
  private checkedBarrierStates = new Set<number>();
  /** Label of the block that wraps conditional exits; undefined for linear bodies. */
  private exitLabel: string | undefined;
  /** Slot holding the duration of whichever exit path ran. */
  private exitDuration: string | undefined;
  private labels = 0;
  private deferPinPublish = false;
  private singleWritePins: ReadonlySet<string> = new Set();
  wasmSource?: WasmEntrySource;
  private wasmResistorSites?: Map<OperationIR, WasmResistorSite> | undefined;
  private wasmResolvedFunctions?: Map<string, NonNullable<ReturnType<ResolveFunction>>> | undefined;

  constructor(
    private readonly binding: DirectJitBinding,
    private readonly capture: (value: unknown) => string,
    private readonly resistorSlot?: (pin: string, resistance: number) => number,
    private readonly resolveFunction?: ResolveFunction,
    private readonly fn?: DirectFunctionIR,
    private readonly omitStateBarriers = false,
  ) {}

  compileFunction(constants: readonly unknown[]): unknown {
    const fn = this.fn!;
    const scalar = (type: { readonly kind: string }): boolean =>
      type.kind === 'number' || type.kind === 'bool' || type.kind === 'enum';
    if (fn.params.some(({ type }) => !scalar(type)) || (fn.returns && !scalar(fn.returns)))
      throw unsupported;
    const memo = bindingScanMemo(this.binding);
    this.deferPinPublish = regionReadsSample(
      fn.body,
      this.binding.functions,
      this.binding.constantPinSamples,
      memo.readsSample,
    );
    try {
      collectLocalWriteInfo(fn.body, this.writtenLocals, this.nonBooleanWrittenLocals);
      this.constants = constantsOf(fn.body);
      const mergedOps = mergeAdjacentIfs(fn.body.operations, this.writtenLocals);
      const { operations, forwardedReads, constBools } = optimizeStraightLineIR(mergedOps);
      this.deadOps = findDeadStores(operations, () => false, forwardedReads);
      this.usedValues = findUsedValues(operations, this.deadOps, constBools);
      this.dirtyStates = new Set();
      this.checkedBarrierStates = new Set();
      this.pendingBarrierStates.clear();
      this.region(
        operations === fn.body.operations ? fn.body : { ...fn.body, operations },
        this.prefix,
      );
      this.flushPendingBarriers(this.prefix);
      this.compact();
      const params = fn.params.map((_, index) => `a${index}`);
      const lines = [...functionPrelude(this.slots, this.prefix), ...this.prefix];
      const source = `"use strict"; return function(F${params.map((param) => `,${param}`).join('')}) {\n${lines.join('\n')}\n};`;
      this.functionSourceSize = source.length;
      if (constants.length === 0) {
        const cached = compiledPureFunctions.get(source);
        if (cached !== undefined) return cached;
        const compiled = new Function('C', 'H', source)(EMPTY_FUNCTION_CONSTANTS, helpers);
        if (compiledPureFunctions.size >= COMPILED_PURE_FUNCTIONS_LIMIT) {
          compiledPureFunctions.clear();
        }
        compiledPureFunctions.set(source, compiled);
        return compiled;
      }
      return new Function('C', 'H', source)(Object.freeze([...constants]), helpers);
    } finally {
      this.deferPinPublish = false;
    }
  }

  compile(instruction: DirectJitInstruction): this {
    this.pcValue = instruction.pc;
    if (instruction.requiresBatchFallback === true) {
      this.guard.push(
        `if (F.batchFallbackPc !== ${instruction.pc}) return "invalidated";`,
        'F.batchFallbackPc = undefined;',
      );
    }
    this.nextPcValue = instruction.nextPc;
    this.unconditionalPcWrite = regionAlwaysOverridesPc(instruction.body, this.binding.pc.name);
    const memo = bindingScanMemo(this.binding);
    this.deferPinPublish = regionReadsSample(
      instruction.body,
      this.binding.functions,
      this.binding.constantPinSamples,
      memo.readsSample,
    );
    this.singleWritePins = this.deferPinPublish
      ? new Set()
      : computeSingleWritePins(instruction.body, this.binding.functions, memo.pinWrites);
    collectLocalWriteInfo(instruction.body, this.writtenLocals, this.nonBooleanWrittenLocals);
    const shape = shapeOf(instruction.body);
    this.constants = shape.constants;
    this.operations = shape.operations;
    this.nestedOperations = shape.nestedOperations;
    this.pc = this.literal(instruction.pc);
    this.nextPc = this.literal(instruction.nextPc);
    this.readStates.add(this.binding.pc.name);
    this.state(this.binding.pc.name, true);
    const delay = this.binding.delayLoops?.get(instruction.pc);
    if (delay !== undefined && validIndex(delay.counter) && validIndex(delay.cycles)) {
      const pending = delay.pending;
      const paced =
        pending !== undefined &&
        validIndex(pending.state) &&
        validIndex(pending.period) &&
        validIndex(pending.active)
          ? pending
          : undefined;

      this.guard.push(
        `if (${this.stateRef(delay.counter)} > 1) {`,
        // Fold only the rounds that end before the horizon: the deadline split stays exact,
        // and a short horizon still makes progress instead of failing to skip at all.
        `let rounds = Math.min(${this.stateRef(delay.counter)} - 1, Math.floor((deadline - ${this.timeRef()}) / ${delay.cycles}));`,
      );
      if (paced !== undefined)
        this.guard.push(
          // A paced device consumes time through its service accumulator; stop before the
          // round that would reach the next service boundary, so the following dispatch still
          // advances SysTick / the UART bit clock exactly up to that boundary. A remaining
          // budget of zero fits no complete round: fold nothing and let the real tail activate
          // the service.
          `if (${this.stateRef(paced.active)}) {`,
          `const remaining = Math.max(0, ${this.stateRef(paced.period)} - ${this.stateRef(paced.state)});`,
          `rounds = Math.min(rounds, remaining > 0 ? Math.floor((remaining - 1) / ${delay.cycles}) : 0);`,
          '}',
        );
      this.guard.push(
        'if (rounds > 0) {',
        `${this.timeRef()} += rounds * ${delay.cycles};`,
        `if (${this.timeRef()} > 7200000000000000) throw new RangeError("Time out of range");`,
        `${this.stateRef(delay.counter)} = ${this.stateRef(delay.counter)} - rounds;`,
        this.stateDirty(delay.counter),
        ...(paced !== undefined
          ? [
              `${this.stateRef(paced.state)} += rounds * ${delay.cycles};`,
              this.stateDirty(paced.state),
            ]
          : []),
        '}',
        `if (${this.timeRef()} >= deadline) { ${this.timeRef()} = deadline; return "deadline"; }`,
        '}',
      );
    }
    let output = this.prefix;
    let terminal = false;
    this.dirtyStates = new Set(this.omitStateBarriers ? [] : [this.binding.pc.index]);
    this.checkedBarrierStates = new Set();
    this.pendingBarrierStates.clear();
    const captureWasm = this.binding.wasmShards === true;
    if (captureWasm) {
      this.wasmResistorSites = new Map();
      this.wasmResolvedFunctions = new Map();
    }
    const mergedOps = mergeAdjacentIfs(instruction.body.operations, this.writtenLocals);
    const { operations, forwardedReads, constBools } = optimizeStraightLineIR(mergedOps);
    const normalizedBody: RegionIR =
      operations === instruction.body.operations ? instruction.body : { operations };
    this.deadOps = findDeadStores(
      operations,
      (name) => this.tracksEntryBlockedState(name),
      forwardedReads,
    );
    this.usedValues = findUsedValues(operations, this.deadOps, constBools);
    const branchRedirect = hasBranchRedirect(normalizedBody);
    if (branchRedirect) {
      // A redirect inside a branch terminates the instruction from a nested position, while
      // the linear operations after that branch and the tail `elapse` still belong to every
      // path that did not redirect. One labeled body plus a shared duration slot turns the
      // conditional redirects and the tail elapse into a single continuation.
      this.compileConditional(operations);
      this.extractGuardedFastPath(instruction, operations);
    } else {
      for (const operation of operations) {
        if (this.deadOps.has(operation)) continue;
        if (terminal) throw unsupported;
        if (operation.kind === 'elapse') {
          this.flushPendingBarriers(output);
          if (this.terminated) throw unsupported;
          this.terminate(this.delay(operation.duration));
          this.dirtyStates.clear();
          this.checkedBarrierStates.clear();
          output = this.suffix;
        } else if (operation.kind === 'redirect') {
          this.flushPendingBarriers(output);
          if (this.terminated) throw unsupported;
          const delay = this.delay(operation.delay);
          const pcIdx = this.binding.pc.index;
          const targetExpr = this.value(operation.target);
          if (this.omitStateBarriers) {
            if (/^-?(?:\d+(?:\.\d+)?)$/.test(targetExpr)) {
              output.push(`${this.stateRef(pcIdx)} = ${targetExpr};`);
            } else if (/^v\d+$/.test(targetExpr)) {
              output.push(
                `${this.stateRef(pcIdx)} = typeof ${targetExpr} === "number" && ${targetExpr} < Infinity && ${targetExpr} > -Infinity ? ${targetExpr} : H.checkPc(${targetExpr});`,
              );
            } else {
              output.push(
                `{ const _pc = ${targetExpr}; ${this.stateRef(pcIdx)} = typeof _pc === "number" && _pc < Infinity && _pc > -Infinity ? _pc : H.checkPc(_pc); }`,
              );
            }
          } else {
            output.push(`${this.stateRef(pcIdx)} = H.checkPc(${targetExpr});`);
          }
          if (!this.dirtyStates.has(pcIdx)) {
            output.push(this.stateDirty(pcIdx));
            this.dirtyStates.add(pcIdx);
          }
          this.terminate(delay);
          this.dirtyStates.clear();
          this.checkedBarrierStates.clear();
          output = this.suffix;
          terminal = true;
        } else if (operation.kind === 'stop') {
          this.flushPendingBarriers(output);
          this.stop = true;
          terminal = true;
        } else if (operation.kind === 'yield') {
          this.flushPendingBarriers(output);
          // A bare yield carries no result. Model validation rejects it today, so only the
          // tail-of-body shape is admitted: any later operation is dead code and declines the
          // whole block. Treating it as a zero-duration exit reuses the `elapse 0` path, which
          // advances no time and needs no continuation slot.
          if (this.terminated) throw unsupported;
          this.terminate({ value: '0', zero: true, dynamic: false });
          terminal = true;
        } else {
          this.operation(operation, output);
        }
      }
      this.flushPendingBarriers(output);
    }
    if (!this.terminated && !this.stop) throw unsupported;
    // Admit synchronous, zero-time instructions only; no continuation or delay folding
    // may cross the loop's publication boundary. A conditional-exit body is the exception:
    // its loop runs entirely inside the prefix, the conditional redirects break out after
    // the loop, and the empty suffix publishes on resume (see the assembly sites).
    if (
      this.isolated &&
      this.exitLabel === undefined &&
      (!this.immediate || this.stop || this.guard.length)
    )
      throw unsupported;
    this.compact();
    for (const lines of [this.guard, this.prefix, this.suffix]) this.resolveOperands(lines);
    this.operands.length = 0;
    this.barrier = this.emitBarrier();
    let size = 0;
    let statements = 0;
    let selects = 0;
    for (const block of [this.barrier, this.guard, this.prefix, this.suffix])
      for (const line of block) {
        size += line.length;
        statements += countStatements(line);
        if (isSelectLabel(line)) selects++;
      }
    this.size = size;
    this.residentSize = this.computeResidentSize();
    this.statements = statements;
    this.selects = selects;
    if (captureWasm) {
      this.wasmSource = {
        operations,
        deadOps: this.deadOps,
        usedValues: this.usedValues,
        constBools,
        constants: this.constants,
        deferPinPublish: this.deferPinPublish,
        singleWritePins: this.singleWritePins,
        hasBranchRedirect: branchRedirect,
        requiresBatchFallback: instruction.requiresBatchFallback === true,
        delay,
        resistorSites: this.wasmResistorSites!,
        resolvedFunctions: this.wasmResolvedFunctions!,
      };
      this.wasmResistorSites = undefined;
      this.wasmResolvedFunctions = undefined;
    }
    this.deferPinPublish = false;
    this.singleWritePins = new Set();
    return this;
  }

  /**
   * Copy an immutable emission for reuse by another session. The stored template itself is
   * never mutated: line arrays and sets are shared, while the mutable continuation id starts
   * at zero and branch metadata that the shard emitter sorts gets a fresh array.
   */
  emissionClone(): Instruction {
    const clone = Object.create(Instruction.prototype) as Instruction;
    Object.assign(clone, {
      readStates: this.readStates,
      writeStates: this.writeStates,
      readMemories: this.readMemories,
      writeMemories: this.writeMemories,
      stateCalls: this.stateCalls,
      targets: this.targets,
      frameLines: this.frameLines,
      frameUses: this.frameUses,
      slots: this.slots,
      size: this.size,
      residentSize: this.residentSize,
      statements: this.statements,
      operations: this.operations,
      selects: this.selects,
      functionSourceSize: this.functionSourceSize,
      foldedOperations: this.foldedOperations,
      nestedOperations: this.nestedOperations,
      guard: this.guard,
      barrier: this.barrier,
      prefix: this.prefix,
      suffix: this.suffix,
      pcValue: this.pcValue,
      nextPcValue: this.nextPcValue,
      unconditionalPcWrite: this.unconditionalPcWrite,
      pc: this.pc,
      nextPc: this.nextPc,
      artifactKey: this.artifactKey,
      resumeId: 0,
      duration: this.duration,
      dynamicDuration: this.dynamicDuration,
      immediate: this.immediate,
      stop: this.stop,
      backedges: this.backedges,
      outlineBranches: this.outlineBranches?.map((branch) => ({ ...branch })),
      exitLabel: this.exitLabel,
      exitDuration: this.exitDuration,
      labels: this.labels,
      wasmSource: this.wasmSource,
      callsHost: this.callsHost,
      guardedFastPath: this.guardedFastPath,
    });
    return clone;
  }

  /**
   * Compile a body whose redirects live inside conditional branches and whose tail is an
   * `elapse`. Each redirect writes the shared exit duration slot, writes the destination PC
   * and breaks out of the labeled body, so the linear operations that follow the branch only
   * run when no redirect fired. The tail `elapse` writes the same slot with its own duration;
   * the assembler then emits one `elapsed` site and one continuation for both exit classes.
   */
  private compileConditional(operations: readonly OperationIR[]): void {
    const tail = operations[operations.length - 1];
    // The tail elapse supplies the duration for every path that did not redirect.
    if (tail?.kind !== 'elapse' || this.guard.length) throw unsupported;
    const label = `exit${this.labels++}`;
    const duration = this.slot();
    this.exitDuration = duration;
    this.exitLabel = label;
    this.prefix.push(`${label}: {`);
    for (let index = 0; index < operations.length; index++) {
      const operation = operations[index]!;
      if (this.deadOps.has(operation)) continue;
      if (operation.kind === 'elapse') {
        this.flushPendingBarriers(this.prefix);
        // Only the tail elapse is admitted: an earlier one would terminate the instruction on
        // a path that then never reaches the conditional branch.
        if (index !== operations.length - 1) throw unsupported;
        this.prefix.push(`${duration} = ${this.delay(operation.duration).value};`);
      } else if (
        operation.kind === 'redirect' ||
        operation.kind === 'stop' ||
        operation.kind === 'yield'
      ) {
        // A top-level exit while a conditional exit exists has no unified duration slot.
        throw unsupported;
      } else {
        this.operation(operation, this.prefix);
      }
    }
    this.flushPendingBarriers(this.prefix);
    this.prefix.push('}');
    this.duration = duration;
    this.dynamicDuration = true;
  }

  /**
   * Entry write barrier. Only slots read by `beforeInstruction` (and the code memory) are
   * checked before an instruction starts; ordinary observer slots publish dynamically at a
   * write site and are checkpointed at the next instruction boundary. Keeping this split means
   * a block can stay resident while observers move, without weakening hook-prefix semantics.
   */
  private emitBarrier(): string[] {
    const lines: string[] = [];
    // The implicit PC write marks any instruction already executed in this batch. Publish
    // that prefix first, then enter the loop in a fresh batch with fresh entry masks.
    if (this.isolated) {
      const pc = this.binding.pc.index;
      lines.push(`if (SD[${pc >>> 5}] & ${(1 << (pc & 31)) >>> 0}) ${publish}`);
    }
    const emit = (
      bank: 'BS' | 'BM',
      written: ReadonlySet<number>,
      names: ReadonlySet<string> | undefined,
      slots: ReadonlyMap<string, number>,
    ): void => {
      if (!names?.size || !written.size) return;
      const indices = new Set<number>();
      for (const name of names) {
        if (bank === 'BM' && this.tracksCodeWrite(name)) continue;
        if (bank === 'BS' && this.tracksEntryBlockedState(name)) continue;
        const index = slots.get(name);
        if (validIndex(index) && written.has(index)) indices.add(index);
      }
      if (!indices.size) return;
      const words = new Map<number, number>();
      for (const index of indices)
        words.set(index >>> 5, (words.get(index >>> 5) ?? 0) | (1 << (index & 31)));
      for (const [word, mask] of [...words].sort(([left], [right]) => left - right))
        lines.push(`if (${bank}[${word}] & ${mask >>> 0}) return "fallback";`);
    };
    emit('BS', this.writtenStates, this.binding.entryBlockedStates, this.binding.states);
    emit('BM', this.writtenMemories, this.binding.entryBlockedMemories, this.binding.memories);
    return lines;
  }

  private get terminated(): boolean {
    return this.duration !== undefined || this.immediate;
  }

  private canOutline(): boolean {
    return (
      this.exitLabel === undefined &&
      this.slots.length <= OUTLINE_MAX_SLOTS &&
      !this.isolated &&
      this.outlineBranches !== undefined &&
      this.outlineBranches.length > 0
    );
  }

  private computeResidentSize(): number {
    if (!this.canOutline() || !this.outlineBranches) return this.size;
    let saved = 0;
    let cursor = 0;
    const callOverhead = 250 + this.slots.length * 14;
    const sorted = [...this.outlineBranches].sort((a, b) => a.start - b.start);
    for (const { start, end } of sorted) {
      if (start < cursor) continue;
      let removed = 0;
      for (let i = start; i < end; i++) removed += this.prefix[i]!.length;
      if (removed > callOverhead) saved += removed - callOverhead;
      cursor = end;
    }
    return Math.max(0, this.size - saved);
  }

  /** Keep the short path in the resident step function, without changing shard placement. */
  outlinePrefix(helpers: string[][], state?: ResidentStateView): readonly string[] {
    const outlineBranches = this.outlineBranches;
    if (!this.canOutline() || !outlineBranches) return this.render(this.prefix, state);

    const lines: string[] = [];
    const slots = this.slots.join(',');
    const params = ['F', 'S', 'M', 'SD', 'MD', 'MV', 'P', 'R', 'BS', 'BM', 'C', ...this.slots].join(
      ',',
    );
    let cursor = 0;
    // Prefer the outer branch when candidates nest. Its whole body already moves off
    // the short path, so there is no need to add calls inside that body.
    for (const { start, end } of outlineBranches.sort((a, b) => a.start - b.start)) {
      if (start < cursor) continue;
      const name = `outlined${helpers.length}`;
      appendLines(lines, this.render(this.prefix, state, cursor, start));
      const call = `${name}(${params});`;
      if (slots) {
        appendLines(lines, state?.call(`const result = ${call}`) ?? [`const result = ${call}`]);
        this.slots.forEach((slot, index) => lines.push(`${slot} = result[${index}];`));
      } else appendLines(lines, state?.call(call) ?? [call]);
      // Compact slot names are already fixed. Pass them by value and copy them back
      // on normal return. State and memory banks (including dirty masks) are shared
      // directly, so completed writes remain visible if the helper throws.
      const helperLines = [`function ${name}(${params}) {`];
      for (let i = start; i < end; i++) helperLines.push(this.prefix[i]!);
      if (slots) helperLines.push(`return [${slots}];`);
      helperLines.push('}');
      helpers.push(helperLines);
      cursor = end;
    }
    appendLines(lines, this.render(this.prefix, state, cursor));
    return lines;
  }

  /**
   * Register reuse. Every IR result takes its own virtual slot, and a fully decoded Thumb
   * instruction produces well over a thousand of them: the generated function then carries
   * a thousand locals, which keeps V8 from optimising it and makes every execution pay for
   * a huge frame. Values whose live ranges do not overlap can share one slot, so the
   * emitted lines are scanned once: a slot is allocated at its definition and released
   * after the last line that mentions it. Slots assigned more than once (locals, branch
   * outputs) keep the same slot from the first definition through the last use.
   */
  private compact(): void {
    const total = this.slots.length;
    // A single virtual slot cannot be reused and every emitted token already names it, so
    // compaction is the identity. Constant-only bodies arrive here with no slots at all.
    if (total <= 1) return;
    const bound = this.prefix.length;
    // `elapsed()` reads the duration between the prefix and the suffix, so the slot stays
    // live through the whole prefix even though the emitted use is not part of either block.
    // Without this boundary use the slot looks dead after its definition and a later prefix
    // value reuses it, silently replacing the duration (for example with zero).
    const duration = this.duration === undefined ? [] : [this.duration];
    const lines = [...this.prefix, ...duration, ...this.suffix];
    const lineCount = lines.length;
    const offsets = new Int32Array(lineCount + 1);
    const definitions = new Int32Array(lineCount).fill(-1);
    const firstDefinition = new Int32Array(total).fill(-1);
    const lastDefinition = new Int32Array(total).fill(-1);
    const lastUse = new Int32Array(total).fill(-1);
    const end = new Int32Array(total).fill(-1);
    const tokens: number[] = [];

    // The previous implementation scanned every line twice with `/\bv\d+\b/` and allocated a
    // Map entry per virtual slot. This pass keeps the same token boundaries but stores
    // definitions and uses in dense arrays plus one flat token buffer.
    for (let index = 0; index < lineCount; index++) {
      offsets[index] = tokens.length;
      const line = lines[index]!;
      let position = 0;
      const hasQuote = line.indexOf('"') >= 0;
      if (line.charCodeAt(0) === 118) {
        let cursor = 1;
        let virtual = 0;
        while (cursor < line.length && isAsciiDigit(line.charCodeAt(cursor))) {
          virtual = virtual * 10 + (line.charCodeAt(cursor) - 48);
          cursor++;
        }
        if (
          cursor > 1 &&
          line.charCodeAt(cursor) === 32 &&
          line.charCodeAt(cursor + 1) === 61 &&
          line.charCodeAt(cursor + 2) === 32
        ) {
          if (virtual >= total) return;
          definitions[index] = virtual;
          if (firstDefinition[virtual]! < 0) firstDefinition[virtual] = index;
          lastDefinition[virtual] = index;
          position = cursor + 3;
        }
      }
      while (position < line.length) {
        if (hasQuote) {
          if (line.charCodeAt(position) === 34) {
            position = afterString(line, position);
            continue;
          }
          if (line.charCodeAt(position) !== 118) {
            position++;
            continue;
          }
        } else {
          position = line.indexOf('v', position);
          if (position < 0) break;
        }
        if (position > 0 && isWordCode(line.charCodeAt(position - 1))) {
          position++;
          continue;
        }
        let cursor = position + 1;
        let virtual = 0;
        while (cursor < line.length && isAsciiDigit(line.charCodeAt(cursor))) {
          virtual = virtual * 10 + (line.charCodeAt(cursor) - 48);
          cursor++;
        }
        if (cursor === position + 1) {
          position++;
          continue;
        }
        if (cursor < line.length && isWordCode(line.charCodeAt(cursor))) {
          position = cursor;
          continue;
        }
        if (virtual >= total) return;
        tokens.push(virtual);
        lastUse[virtual] = index;
        position = cursor;
      }
    }
    offsets[lineCount] = tokens.length;

    // Only the define-before-use shape is compacted; anything else keeps the virtual slots,
    // which is always correct.
    for (let index = 0; index < lineCount; index++)
      for (let token = offsets[index]!; token < offsets[index + 1]!; token++) {
        const virtual = tokens[token]!;
        if (firstDefinition[virtual]! < 0 || firstDefinition[virtual]! > index) return;
      }

    for (let virtual = 0; virtual < total; virtual++)
      if (lastDefinition[virtual]! >= 0)
        end[virtual] = Math.max(lastDefinition[virtual]!, lastUse[virtual]!);

    // A slot defined before a loop and touched in it must keep its physical register
    // across the backedge, even if its last textual use is near the top of the loop.
    // This also covers writes to outer locals and values captured by nested loops.
    const backedgeEnds = this.backedges && new Map<number, number[]>();
    for (const edge of this.backedges ?? []) {
      const offset = edge.lines === this.prefix ? 0 : bound + duration.length;
      const head = offset + edge.head;
      const tail = offset + edge.tail;
      const release: number[] = [];
      const extend = (slot: number): void => {
        if (firstDefinition[slot]! < head && end[slot]! < tail) {
          end[slot] = tail;
          release.push(slot);
        }
      };
      for (let index = head; index < tail; index++) {
        const definition = definitions[index]!;
        if (definition >= 0) extend(definition);
        for (let token = offsets[index]!; token < offsets[index + 1]!; token++)
          extend(tokens[token]!);
      }
      if (release.length) backedgeEnds!.set(tail, release);
    }

    const physical = new Int32Array(total).fill(-1);
    const free: number[] = [];
    let count = 0;
    for (let index = 0; index < lineCount; index++) {
      const definition = definitions[index]!;
      if (definition >= 0 && physical[definition]! < 0)
        physical[definition] = free.length > 0 ? free.pop()! : count++;
      if (definition >= 0 && end[definition] === index) {
        end[definition] = -1;
        free.push(physical[definition]!);
      }
      for (let token = offsets[index]!; token < offsets[index + 1]!; token++) {
        const virtual = tokens[token]!;
        if (end[virtual] !== index) continue;
        end[virtual] = -1;
        free.push(physical[virtual]!);
      }
      const release = backedgeEnds?.get(index);
      if (release)
        for (const virtual of release) {
          if (end[virtual] !== index) continue;
          end[virtual] = -1;
          free.push(physical[virtual]!);
        }
    }

    let unchanged = count === total;
    if (unchanged) {
      for (let virtual = 0; virtual < total; virtual++) {
        if (physical[virtual]! !== virtual) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) return;

    const names = Array.from({ length: count }, (_, index) => `v${index}`);
    const rewrite = (line: string, lineIndex: number): string => {
      if (definitions[lineIndex]! < 0 && offsets[lineIndex]! === offsets[lineIndex + 1]!) {
        return line;
      }
      const hasQuote = line.indexOf('"') >= 0;
      let output = '';
      let cursor = 0;
      let scan = 0;
      while (scan < line.length) {
        if (hasQuote) {
          if (line.charCodeAt(scan) === 34) {
            scan = afterString(line, scan);
            continue;
          }
          if (line.charCodeAt(scan) !== 118) {
            scan++;
            continue;
          }
        } else {
          scan = line.indexOf('v', scan);
          if (scan < 0) break;
        }
        if (scan > 0 && isWordCode(line.charCodeAt(scan - 1))) {
          scan++;
          continue;
        }
        let position = scan + 1;
        let virtual = 0;
        while (position < line.length && isAsciiDigit(line.charCodeAt(position))) {
          virtual = virtual * 10 + (line.charCodeAt(position) - 48);
          position++;
        }
        if (
          position === scan + 1 ||
          (position < line.length && isWordCode(line.charCodeAt(position)))
        ) {
          scan = position;
          continue;
        }
        const slot = virtual < total ? physical[virtual]! : -1;
        if (slot < 0 || slot === virtual) {
          scan = position;
          continue;
        }
        output += line.slice(cursor, scan);
        output += names[slot]!;
        cursor = position;
        scan = position;
      }
      return cursor === 0 ? line : output + line.slice(cursor);
    };
    for (let index = 0; index < bound; index++) {
      this.prefix[index] = rewrite(this.prefix[index]!, index);
    }
    if (this.duration !== undefined) this.duration = rewrite(this.duration, bound);
    const suffixBase = bound + duration.length;
    for (let index = 0; index < this.suffix.length; index++) {
      this.suffix[index] = rewrite(this.suffix[index]!, suffixBase + index);
    }
    this.slots = names;
  }

  /** A zero duration advances no time, so the instruction needs no continuation slot. */
  private terminate(delay: { value: string; zero: boolean; dynamic: boolean }): void {
    if (delay.zero) this.immediate = true;
    else {
      this.duration = delay.value;
      this.dynamicDuration = delay.dynamic;
    }
  }

  private delay(id: number): { value: string; zero: boolean; dynamic: boolean } {
    const folded = this.folded.get(id);
    if (folded !== undefined && typeof folded.value === 'number') {
      // A folded duration is validated at compile time by the same helper the runtime uses;
      // a rejected value declines the block, so the interpreter raises the original error.
      try {
        checkDuration(folded.value);
      } catch {
        throw unsupported;
      }
      return { value: folded.text, zero: folded.value === 0, dynamic: false };
    }
    // A computed duration keeps its slot: the emitted body validates it at the operation's
    // own position, exactly like the generator backend's `H.checkDuration`.
    const slot = this.values.get(id);
    if (slot === undefined) throw unsupported;
    return { value: slot, zero: false, dynamic: true };
  }

  /**
   * Literal source text for values the compiler has already validated as primitive numbers or
   * booleans. NaN, infinities and non-safe integers keep travelling as closure data.
   */
  private literal(value: unknown): string {
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      return Object.is(value, -0) ? '-0' : String(value);
    }
    if (typeof value === 'string') {
      // JSON encoding is a complete, injection-safe JavaScript string literal; the line
      // separators need escaping for older parsers but remain the same string at runtime.
      return JSON.stringify(value)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    }
    return this.capture(value);
  }

  private value(id: number): string {
    const slot = this.expressionOf(id);
    if (!slot) throw unsupported;
    return slot;
  }

  /** A compiled value: its slot when it has one, otherwise the inlined literal text. */
  private expressionOf(id: number): string | undefined {
    const existing = this.values.get(id) ?? this.folded.get(id)?.text;
    if (existing !== undefined) return existing;
    if (this.foldedNulls.has(id)) return 'null';
    const sample = this.constantSamples.get(id);
    if (sample !== undefined) return this.capture(sample);
    return undefined;
  }

  /**
   * A condition slot holds a boolean in every conforming program, so the type check is a
   * `typeof` test inlined at the use site; the host helper only runs on the failure path.
   * A call per condition dominated small instruction blocks. Constants and operators that
   * can only produce a boolean need no test at all.
   */
  private condition(id: number): string {
    const folded = this.folded.get(id);
    if (folded !== undefined && typeof folded.value === 'boolean') return folded.text;
    if (this.booleanResults.has(id)) return this.value(id);
    return guard(this.value(id));
  }

  private isGuaranteedBoolean(id: number): boolean {
    if (this.booleanResults.has(id)) return true;
    const folded = this.folded.get(id);
    return folded !== undefined && typeof folded.value === 'boolean';
  }

  /**
   * Records a value the analyzer proved constant and emits nothing. Only `constant` and the
   * arithmetic shapes the reference analyzer folds qualify: their results are primitives, so
   * the inlined literal reproduces the runtime value bit for bit. Everything else keeps a
   * slot, because its value is only known once the instruction runs — or because evaluating
   * it can throw (`nonNull` of a known null) or allocate (`bytes`).
   */
  private bindingConstant(name: string): number | boolean | string | undefined {
    const value = this.binding.constants?.get(name);
    if (
      typeof value === 'boolean' ||
      typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      return value;
    }
    return undefined;
  }

  private foldResult(operation: OperationIR): boolean {
    if (!('result' in operation)) return false;
    switch (operation.kind) {
      case 'constant': {
        const { constant } = operation;
        if (constant.kind === 'string') return this.foldConstant(operation.result, constant.value);
        if (constant.kind === 'enum') return this.foldConstant(operation.result, constant.member);
        if (constant.kind === 'number' || constant.kind === 'bool')
          return this.foldConstant(operation.result, constant.value);
        return false;
      }
      case 'read': {
        if (operation.resource !== 'const') return false;
        const constant = this.bindingConstant(operation.name);
        if (constant === undefined) return false;
        if (typeof constant === 'boolean') this.booleanResults.add(operation.result);
        this.ensureDynamicConstants();
        return this.foldConstant(operation.result, constant);
      }
      case 'localRead': {
        if (this.writtenLocals.has(operation.local)) return false;
        const slot = this.locals.get(operation.local);
        if (slot === undefined) return false;
        if (this.booleanLocals.has(operation.local)) this.booleanResults.add(operation.result);
        if (referenceResults.has(operation.type.kind)) this.references.add(operation.result);
        if (operation.type.kind === 'intent') this.intentResults.add(operation.result);
        this.values.set(operation.result, slot);
        this.foldedOperations++;
        return true;
      }
      case 'readSample': {
        if (operation.pin.kind !== 'pin') return false;
        const sample = this.binding.constantPinSamples?.get(operation.pin.name);
        if (sample === undefined) return false;
        this.constantSamples.set(operation.result, sample);
        this.ensureDynamicConstants();
        this.foldedOperations++;
        return true;
      }
      case 'field': {
        const sample = this.constantSamples.get(operation.value);
        if (sample === undefined) return false;
        this.markSampleDerived(operation.result);
        if (operation.field === 'voltage') {
          if (sample.voltage === null) {
            this.foldedNulls.add(operation.result);
            this.recordDynamicConstant(operation.result, null);
            this.foldedOperations++;
            return true;
          }
          return this.foldConstant(operation.result, sample.voltage);
        }
        if (operation.field === 'level') return this.foldConstant(operation.result, sample.level);
        if (operation.field === 'status') return this.foldConstant(operation.result, sample.status);
        return false;
      }
      case 'isNone': {
        if (!this.sampleDerived?.has(operation.value)) return false;
        if (this.foldedNulls.has(operation.value)) {
          this.booleanResults.add(operation.result);
          this.markSampleDerived(operation.result);
          return this.foldConstant(operation.result, true);
        }
        const foldedVal = this.dynamicConstants?.get(operation.value);
        if (foldedVal !== undefined) {
          this.booleanResults.add(operation.result);
          this.markSampleDerived(operation.result);
          return this.foldConstant(operation.result, false);
        }
        return false;
      }
      case 'nonNull': {
        if (!this.sampleDerived?.has(operation.value) || this.foldedNulls.has(operation.value))
          return false;
        const foldedVal = this.dynamicConstants?.get(operation.value);
        if (foldedVal === undefined || foldedVal === null) return false;
        this.markSampleDerived(operation.result);
        return this.foldConstant(operation.result, foldedVal);
      }
      case 'optional': {
        if (!this.sampleDerived?.has(operation.value)) return false;
        this.markSampleDerived(operation.result);
        if (this.foldedNulls.has(operation.value)) {
          this.foldedNulls.add(operation.result);
          this.recordDynamicConstant(operation.result, null);
          this.foldedOperations++;
          return true;
        }
        const foldedVal = this.dynamicConstants?.get(operation.value);
        if (foldedVal !== undefined) return this.foldConstant(operation.result, foldedVal);
        return false;
      }
      case 'unary':
      case 'binary':
      case 'numeric': {
        const value =
          this.constants?.get(operation.result) ??
          (this.dynamicConstants !== undefined
            ? fold(operation, this.dynamicConstants)?.value
            : undefined);
        if (value !== undefined) {
          if (this.dynamicConstants !== undefined && !this.constants?.has(operation.result))
            this.markSampleDerived(operation.result);
          if (typeof value === 'boolean') this.booleanResults.add(operation.result);
          return this.foldConstant(operation.result, value);
        }
        if (operation.kind === 'binary') {
          const leftFold = this.folded.get(operation.left)?.value;
          const rightFold = this.folded.get(operation.right)?.value;
          const leftTyped =
            this.uint32Results.has(operation.left) || this.int32Results.has(operation.left);
          const rightTyped =
            this.uint32Results.has(operation.right) || this.int32Results.has(operation.right);
          switch (operation.operator) {
            case 'shiftRightUnsigned':
              if (rightFold === 0 && this.uint32Results.has(operation.left)) {
                return this.aliasValue(operation.result, operation.left);
              }
              break;
            case 'subtract':
              if (rightFold === 0 && (leftTyped || this.numberResults.has(operation.left))) {
                return this.aliasValue(operation.result, operation.left);
              }
              break;
            case 'add':
              if (rightFold === 0 && leftTyped) {
                return this.aliasValue(operation.result, operation.left);
              }
              if (leftFold === 0 && rightTyped) {
                return this.aliasValue(operation.result, operation.right);
              }
              break;
            case 'multiply':
              if (rightFold === 1 && (leftTyped || this.numberResults.has(operation.left))) {
                return this.aliasValue(operation.result, operation.left);
              }
              if (leftFold === 1 && (rightTyped || this.numberResults.has(operation.right))) {
                return this.aliasValue(operation.result, operation.right);
              }
              break;
            case 'bitOr':
            case 'bitXor':
              if (rightFold === 0 && this.int32Results.has(operation.left)) {
                return this.aliasValue(operation.result, operation.left);
              }
              if (leftFold === 0 && this.int32Results.has(operation.right)) {
                return this.aliasValue(operation.result, operation.right);
              }
              break;
          }
        }
        return false;
      }
      case 'select': {
        if (!this.sampleDerived?.has(operation.condition)) return false;
        const cond = this.folded.get(operation.condition);
        if (cond === undefined || typeof cond.value !== 'boolean') return false;
        const taken = cond.value ? operation.yes : operation.no;
        const dead = cond.value ? operation.no : operation.yes;
        if (!this.canPruneDeadRegion(dead.body, true)) return false;
        const value = this.foldPureValueRegion(taken.body);
        if (value === undefined) return false;
        this.markSampleDerived(operation.result);
        if (value.value === null) {
          this.foldedNulls.add(operation.result);
          this.recordDynamicConstant(operation.result, null);
          this.foldedOperations++;
          return true;
        }
        if (typeof value.value === 'boolean') this.booleanResults.add(operation.result);
        return this.foldConstant(operation.result, value.value);
      }
      case 'and':
      case 'or': {
        if (operation.right.body.operations.at(-1)?.kind !== 'yield') return false;
        const left = this.folded.get(operation.left);
        if (left === undefined || typeof left.value !== 'boolean') return false;
        if (operation.kind === 'and') {
          if (left.value === false) {
            this.booleanResults.add(operation.result);
            return this.foldConstant(operation.result, false);
          }
          const right = this.constantBooleanRegion(operation.right.body);
          if (right === undefined) return false;
          this.booleanResults.add(operation.result);
          return this.foldConstant(operation.result, right);
        }
        if (left.value === true) {
          this.booleanResults.add(operation.result);
          return this.foldConstant(operation.result, true);
        }
        const right = this.constantBooleanRegion(operation.right.body);
        if (right === undefined) return false;
        this.booleanResults.add(operation.result);
        return this.foldConstant(operation.result, right);
      }
      default:
        return false;
    }
  }

  private constantBooleanRegion(region: RegionIR): boolean | undefined {
    const operations = region.operations;
    const last = operations[operations.length - 1];
    if (last?.kind !== 'yield') return undefined;
    for (let index = 0; index < operations.length - 1; index++) {
      const op = operations[index]!;
      if (
        op.kind !== 'constant' &&
        op.kind !== 'unary' &&
        op.kind !== 'binary' &&
        op.kind !== 'numeric'
      )
        return undefined;
      if (!('result' in op)) return undefined;
      if (op.kind === 'constant') {
        const { kind } = op.constant;
        if (kind !== 'number' && kind !== 'bool' && kind !== 'string' && kind !== 'enum')
          return undefined;
      } else if (!this.constants?.has(op.result)) {
        return undefined;
      }
    }
    const val = this.constants?.get(last.value) ?? this.folded.get(last.value)?.value;
    return typeof val === 'boolean' ? val : undefined;
  }

  private ensureDynamicConstants(): Map<number, Primitive> {
    if (this.dynamicConstants !== undefined) return this.dynamicConstants;
    const map = new Map<number, Primitive>(this.constants);
    for (const [id, entry] of this.folded) map.set(id, entry.value);
    for (const id of this.foldedNulls) map.set(id, null);
    this.dynamicConstants = map;
    return map;
  }

  private recordDynamicConstant(id: number, value: Primitive): void {
    if (this.dynamicConstants !== undefined) this.dynamicConstants.set(id, value);
  }

  private markSampleDerived(id: number): void {
    (this.sampleDerived ??= new Set()).add(id);
  }

  private foldPureValueRegion(region: RegionIR): { value: Primitive } | undefined {
    const operations = region.operations;
    const last = operations[operations.length - 1];
    if (last?.kind !== 'yield') return undefined;
    const localKnown = new Map<number, Primitive>(this.dynamicConstants ?? this.constants);
    if (this.dynamicConstants === undefined) {
      for (const [id, entry] of this.folded) localKnown.set(id, entry.value);
      for (const id of this.foldedNulls) localKnown.set(id, null);
    }
    const localSamples = new Map<number, DirectJitPinSample>(this.constantSamples);
    for (let index = 0; index < operations.length - 1; index++) {
      const op = operations[index]!;
      if (!('result' in op)) return undefined;
      if (op.kind === 'readSample') {
        if (op.pin.kind !== 'pin') return undefined;
        const sample = this.binding.constantPinSamples?.get(op.pin.name);
        if (sample === undefined) return undefined;
        localSamples.set(op.result, sample);
        continue;
      }
      if (op.kind === 'field') {
        const sample = localSamples.get(op.value);
        if (sample === undefined) return undefined;
        if (op.field === 'voltage') localKnown.set(op.result, sample.voltage);
        else if (op.field === 'level') localKnown.set(op.result, sample.level);
        else if (op.field === 'status') localKnown.set(op.result, sample.status);
        else return undefined;
        continue;
      }
      const folded = fold(op, localKnown);
      if (folded === undefined) return undefined;
      localKnown.set(op.result, folded.value);
    }
    if (!localKnown.has(last.value)) return undefined;
    return { value: localKnown.get(last.value)! };
  }

  private foldConstant(id: number, value: Primitive): true {
    this.folded.set(id, { value, text: this.literal(value) });
    if (typeof value === 'number') {
      this.numberResults.add(id);
      if (Number.isInteger(value)) {
        if (value >= 0 && value <= 0xffffffff) this.uint32Results.add(id);
        if ((value | 0) === value) this.int32Results.add(id);
      }
    }
    this.recordDynamicConstant(id, value);
    this.foldedOperations++;
    return true;
  }

  private aliasValue(resultId: number, sourceId: number): boolean {
    const expr = this.values.get(sourceId) ?? this.folded.get(sourceId)?.text;
    if (expr === undefined) return false;
    this.values.set(resultId, expr);
    const folded = this.folded.get(sourceId);
    if (folded !== undefined) this.folded.set(resultId, folded);
    if (this.booleanResults.has(sourceId)) this.booleanResults.add(resultId);
    if (this.uint32Results.has(sourceId)) this.uint32Results.add(resultId);
    if (this.int32Results.has(sourceId)) this.int32Results.add(resultId);
    if (this.numberResults.has(sourceId)) this.numberResults.add(resultId);
    if (this.references.has(sourceId)) this.references.add(resultId);
    if (this.intentResults.has(sourceId)) this.intentResults.add(resultId);
    this.foldedOperations++;
    return true;
  }

  private flushPendingBarriers(lines: string[]): void {
    if (this.pendingBarrierStates.size === 0) return;
    if (this.pendingBarrierStates.size === 1) {
      for (const [word, mask] of this.pendingBarrierStates) {
        lines.push(`if (BS[${word}] & ${mask >>> 0}) F.publishPending = true;`);
      }
      this.pendingBarrierStates.clear();
      return;
    }
    for (const [word, mask] of [...this.pendingBarrierStates].sort(([a], [b]) => a - b)) {
      lines.push(`if (BS[${word}] & ${mask >>> 0}) F.publishPending = true;`);
    }
    this.pendingBarrierStates.clear();
  }

  private slot(): string {
    const slot = `v${this.slots.length}`;
    this.slots.push(slot);
    return slot;
  }

  private state(name: string, write: boolean): number {
    const index = this.binding.states.get(name);
    // Ordinary observer slots stay compilable; their writes publish at the instruction boundary.
    if (
      !validIndex(index) ||
      (write && this.binding.entryBlockedStates?.has(name) && !this.tracksEntryBlockedState(name))
    )
      throw unsupported;
    (write ? this.writeStates : this.readStates).add(name);
    if (write) this.writtenStates.add(index);
    return index;
  }

  private tracksEntryBlockedState(name: string): boolean {
    return (
      this.binding.trackEntryBlockedStates === true &&
      this.binding.entryBlockedStates?.has(name) === true
    );
  }

  private memory(operation: { readonly kind: string; readonly memory: MemoryRefIR }): number {
    if (operation.memory.kind !== 'memory') throw unsupported;
    const name = operation.memory.name;
    const index = this.binding.memories.get(name);
    const write = operation.kind.startsWith('store');
    if (
      !validIndex(index) ||
      (write && this.binding.entryBlockedMemories?.has(name) && !this.tracksCodeWrite(name))
    )
      throw unsupported;
    (write ? this.writeMemories : this.readMemories).add(name);
    if (write) this.writtenMemories.add(index);
    return index;
  }

  private tracksCodeWrite(name: string): boolean {
    return this.binding.trackCodeWrites === true && this.binding.codeMemories?.has(name) === true;
  }

  /**
   * A value region that is exactly one last yield over pure scalar (or cached constant-resistor
   * intent) operations folds into a single expression. Anything else returns undefined and keeps
   * the labeled block.
   */
  private expression(
    region: ValueRegionIR,
    outerValues?: ReadonlyMap<number, string>,
    outerConstNumbers?: ReadonlyMap<number, number>,
  ): string | undefined {
    const kind = region.type.kind;
    if (kind !== 'number' && kind !== 'bool' && kind !== 'intent') return undefined;
    const { operations } = region.body;
    const last = operations[operations.length - 1];
    if (last?.kind !== 'yield') return undefined;
    const values = new Map<number, string>(outerValues);
    const constNumbers = new Map<number, number>(outerConstNumbers);
    for (let index = 0; index < operations.length - 1; index++) {
      if (!this.fold(operations[index]!, values, constNumbers)) return undefined;
    }
    const resultExpr = values.get(last.value) ?? this.expressionOf(last.value);
    if (resultExpr !== undefined && kind === 'intent') this.intentResults.add(last.value);
    return resultExpr;
  }

  /** Local expression for one pure operation; operands fall back to emitted values. */
  private fold(
    operation: OperationIR,
    values: Map<number, string>,
    constNumbers: Map<number, number>,
  ): boolean {
    if (!('result' in operation) || !('type' in operation)) return false;
    const kind = operation.type.kind;
    if (kind !== 'number' && kind !== 'bool' && kind !== 'intent') return false;
    const operand = (id: number): string | undefined => values.get(id) ?? this.expressionOf(id);
    switch (operation.kind) {
      case 'constant': {
        if (operation.constant.kind !== 'number' && operation.constant.kind !== 'bool')
          return false;
        if (operation.constant.kind === 'bool') this.booleanResults.add(operation.result);
        else constNumbers.set(operation.result, operation.constant.value);
        values.set(operation.result, this.literal(operation.constant.value));
        return true;
      }
      case 'read': {
        if (operation.resource !== 'state') {
          if (operation.resource === 'const') {
            const constant = this.bindingConstant(operation.name);
            if (constant !== undefined) {
              if (typeof constant === 'boolean') this.booleanResults.add(operation.result);
              else if (typeof constant === 'number') constNumbers.set(operation.result, constant);
              values.set(operation.result, this.literal(constant));
              return true;
            }
          }
          if (this.binding.host !== true) return false;
          this.usesTime = true;
          values.set(
            operation.result,
            `${this.hostRef('F.host.read')}(${this.literal(operation.resource)}, ${this.literal(operation.name)})`,
          );
          return true;
        }
        values.set(operation.result, `${this.stateRef(this.state(operation.name, false))}`);
        return true;
      }
      case 'localRead': {
        const slot = this.locals.get(operation.local);
        if (!slot) return false;
        if (this.booleanLocals.has(operation.local)) this.booleanResults.add(operation.result);
        if (referenceResults.has(operation.type.kind)) this.references.add(operation.result);
        if (operation.type.kind === 'intent') this.intentResults.add(operation.result);
        values.set(operation.result, slot);
        return true;
      }
      case 'unary': {
        const operator = unary[operation.operator];
        const value = operand(operation.value);
        if (!operator || value === undefined) return false;
        if (operation.operator === 'not') this.booleanResults.add(operation.result);
        values.set(operation.result, `(${operator}${value})`);
        return true;
      }
      case 'binary': {
        const operator = binary[operation.operator];
        const left = operand(operation.left);
        const right = operand(operation.right);
        if (!operator || left === undefined || right === undefined) return false;
        if (comparisons.has(operation.operator)) this.booleanResults.add(operation.result);
        values.set(operation.result, `(${left} ${operator} ${right})`);
        return true;
      }
      case 'numeric': {
        if (!numeric.has(operation.builtin)) return false;
        const args: string[] = [];
        for (const id of operation.args) {
          const value = operand(id);
          if (value === undefined) return false;
          args.push(value);
        }
        if (predicates.has(operation.builtin)) this.booleanResults.add(operation.result);
        const owner = predicates.has(operation.builtin) ? 'Number' : 'Math';
        values.set(operation.result, `${owner}.${operation.builtin}(${args.join(',')})`);
        return true;
      }
      case 'nonNull': {
        const value = operand(operation.value);
        if (value === undefined) return false;
        values.set(operation.result, `H.nonNull(${value})`);
        return true;
      }
      case 'resistor': {
        if (
          this.binding.host !== true ||
          operation.to.kind !== 'pin' ||
          this.resistorSlot === undefined
        )
          return false;
        const pinIndex = this.binding.pins?.get(operation.to.name);
        if (!validIndex(pinIndex)) return false;
        const resistanceValue =
          constNumbers.get(operation.resistance) ?? this.folded.get(operation.resistance)?.value;
        if (
          typeof resistanceValue !== 'number' ||
          !Number.isFinite(resistanceValue) ||
          resistanceValue < 0.001 ||
          resistanceValue > 1_000_000_000
        )
          return false;
        const rSlot = this.resistorSlot(operation.to.name, resistanceValue);
        this.wasmResistorSites?.set(operation, {
          slot: rSlot,
          pin: operation.to.name,
          resistance: resistanceValue,
        });
        this.intentResults.add(operation.result);
        values.set(
          operation.result,
          `(R[${rSlot}] ?? (R[${rSlot}] = ${this.pureHostRef('F.host.resistor')}(${this.capture(operation.to.name)}, ${this.literal(resistanceValue)})))`,
        );
        return true;
      }
      case 'combineIntents': {
        if (operation.values.length === 0) {
          this.intentResults.add(operation.result);
          values.set(operation.result, this.capture(combineIntents([])));
          return true;
        }
        if (operation.values.length === 1 && this.intentResults.has(operation.values[0]!)) {
          const single = operand(operation.values[0]!);
          if (single === undefined) return false;
          this.intentResults.add(operation.result);
          values.set(operation.result, single);
          return true;
        }
        return false;
      }
      case 'select': {
        const foldedCond = this.folded.get(operation.condition);
        if (foldedCond !== undefined && typeof foldedCond.value === 'boolean') {
          const taken = foldedCond.value ? operation.yes : operation.no;
          const dead = foldedCond.value ? operation.no : operation.yes;
          if (this.canPruneDeadRegion(dead.body, true)) {
            const takenExpr = this.expression(taken, values, constNumbers);
            if (takenExpr === undefined) return false;
            values.set(operation.result, takenExpr);
            if (kind === 'intent') this.intentResults.add(operation.result);
            else if (kind === 'bool') {
              const takenLast = taken.body.operations.at(-1);
              if (takenLast?.kind === 'yield' && this.isGuaranteedBoolean(takenLast.value))
                this.booleanResults.add(operation.result);
            }
            return true;
          }
        }
        const condText = operand(operation.condition);
        if (condText === undefined) return false;
        const condExpr = this.isGuaranteedBoolean(operation.condition) ? condText : guard(condText);
        const yesExpr = this.expression(operation.yes, values, constNumbers);
        if (yesExpr === undefined) return false;
        const noExpr = this.expression(operation.no, values, constNumbers);
        if (noExpr === undefined) return false;
        values.set(operation.result, `(${condExpr} ? ${yesExpr} : ${noExpr})`);
        if (kind === 'intent') this.intentResults.add(operation.result);
        else if (kind === 'bool') {
          const yesLast = operation.yes.body.operations.at(-1);
          const noLast = operation.no.body.operations.at(-1);
          if (
            yesLast?.kind === 'yield' &&
            noLast?.kind === 'yield' &&
            this.isGuaranteedBoolean(yesLast.value) &&
            this.isGuaranteedBoolean(noLast.value)
          ) {
            this.booleanResults.add(operation.result);
          }
        }
        return true;
      }
      default:
        return false;
    }
  }

  /** Host-based operations require the runtime to have supplied a frame host. */
  private requireHost(): void {
    if (this.binding.host !== true) throw unsupported;
  }

  /** Assertion messages admit only a string constant region, so they stay compile-time data. */
  private message(region: ValueRegionIR): string {
    const operations = region.body.operations;
    const constant = operations[0];
    const delivered = operations[1];
    if (
      operations.length !== 2 ||
      constant?.kind !== 'constant' ||
      constant.constant.kind !== 'string' ||
      delivered?.kind !== 'yield' ||
      delivered.value !== constant.result
    )
      throw unsupported;
    return this.literal(constant.constant.value);
  }

  /** Match constants: validated numbers/booleans inline, names and strings stay data. */
  private pattern(pattern: MatchPatternIR): string {
    switch (pattern.kind) {
      case 'none':
        return 'null';
      case 'number':
      case 'bool':
        return this.literal(pattern.value);
      case 'string':
        return this.literal(pattern.value);
      case 'enum':
        return this.literal(pattern.member);
    }
  }

  private region(
    region: RegionIR,
    lines: string[],
    output?: { slot: string; label: string },
  ): void {
    let exited = false;
    for (const operation of region.operations) {
      if (this.deadOps.has(operation)) continue;
      // Anything after a branch-level redirect on the same path is unreachable.
      if (exited) throw unsupported;
      if (operation.kind === 'yield') {
        this.flushPendingBarriers(lines);
        if (!output) throw unsupported;
        lines.push(`${output.slot} = ${this.value(operation.value)}; break ${output.label};`);
      } else if (operation.kind === 'redirect') {
        this.flushPendingBarriers(lines);
        // A conditional exit belongs to the labeled body installed by compileConditional.
        // Value regions cannot break to it, and a linear body has no label at all.
        if (output !== undefined || this.exitLabel === undefined || this.exitDuration === undefined)
          throw unsupported;
        const delay = this.delay(operation.delay);
        const pcIdx = this.binding.pc.index;
        lines.push(`${this.stateRef(pcIdx)} = H.checkPc(${this.value(operation.target)});`);
        if (!this.dirtyStates.has(pcIdx)) {
          lines.push(this.stateDirty(pcIdx));
          this.dirtyStates.add(pcIdx);
        }
        lines.push(`${this.exitDuration} = ${delay.value};`, `break ${this.exitLabel};`);
        exited = true;
      } else {
        this.operation(operation, lines, output);
      }
    }
    this.flushPendingBarriers(lines);
  }

  private operation(
    operation: OperationIR,
    lines: string[],
    output?: { slot: string; label: string },
  ): void {
    if (this.deadOps.has(operation)) return;
    if (
      'result' in operation &&
      !isValueUsed(this.usedValues, operation.result) &&
      isPureEliminableOp(operation)
    ) {
      if (operation.kind === 'read' && operation.resource === 'state') {
        this.state(operation.name, false);
      }
      this.foldedOperations++;
      return;
    }
    if (
      !BARRIER_DEFERRABLE_OPS.has(operation.kind) &&
      !(operation.kind === 'read' && operation.resource === 'state')
    ) {
      this.flushPendingBarriers(lines);
    }
    let result: string | undefined;
    if (hosted.has(operation.kind)) {
      this.requireHost();
      this.usesTime = true;
    }
    if ('result' in operation) {
      const kind = operation.type.kind;
      if (kind !== 'number' && kind !== 'bool') {
        const allowed =
          wideResults.has(operation.kind) ||
          (operation.kind === 'localRead' && supportedLocalKinds.has(kind)) ||
          (kind === 'enum' &&
            (operation.kind === 'callValue' ||
              operation.kind === 'parameter' ||
              (operation.kind === 'read' &&
                operation.resource === 'const' &&
                this.bindingConstant(operation.name) !== undefined))) ||
          (operation.kind === 'constant' &&
            (kind === 'string' || kind === 'enum' || kind === 'bytes'));
        if (!allowed) throw unsupported;
      }
      // A folded value needs no slot: folding is what removes host statements per IR op.
      if (this.foldResult(operation)) return;
      result = this.slot();
      this.values.set(operation.result, result);
      if (referenceResults.has(kind)) this.references.add(operation.result);
    }
    const assign = (expression: string): void => {
      lines.push(`${result!} = ${expression};`);
    };
    switch (operation.kind) {
      case 'parameter':
        if (!this.fn?.params[operation.index]) throw unsupported;
        assign(`a${operation.index}`);
        break;
      case 'return':
      case 'returnValue':
        if (!this.fn) throw unsupported;
        lines.push(
          operation.kind === 'returnValue' ? `return ${this.value(operation.value)};` : 'return;',
        );
        break;
      case 'call':
      case 'callValue': {
        const compiled = this.resolveFunction?.(operation.name);
        if (!compiled) throw unsupported;
        this.wasmResolvedFunctions?.set(operation.name, compiled);
        const args = operation.args.map((arg) => {
          if (arg.kind !== 'value') throw unsupported;
          return this.value(arg.value);
        });
        if (
          this.fn === undefined &&
          !compiled.body.callsHost &&
          compiled.fn !== undefined &&
          this.tryEmitGuardedCall(operation, compiled, args, result, lines)
        ) {
          break;
        }
        // The helper sees the same state/memory banks and dirty bits. Its effects must also
        // participate in the caller's observer barrier before any part of the instruction runs.
        for (const name of compiled.body.readStates) this.state(name, false);
        for (const name of compiled.body.writeStates) this.state(name, true);
        for (const name of compiled.body.readMemories)
          this.memory({ kind: 'load8', memory: { kind: 'memory', name } });
        for (const name of compiled.body.writeMemories)
          this.memory({ kind: 'store8', memory: { kind: 'memory', name } });
        this.usesTime ||= compiled.body.usesTime;
        if (!this.fn) {
          const existing = this.stateCalls.get(compiled.target);
          if (existing === undefined || existing.cold) {
            this.stateCalls.set(compiled.target, {
              slots:
                existing?.slots ??
                new Set(
                  [...compiled.body.readStates, ...compiled.body.writeStates].map((name) =>
                    this.binding.states.get(name)!,
                  ),
                ),
              usesTime: compiled.body.usesTime,
              cold: false,
            });
          }
        }
        if (compiled.body.callsHost) this.callsHost = true;
        const target = this.operand({
          kind: compiled.body.callsHost ? 'host' : 'helper',
          source: compiled.target,
        });
        if (compiled.body.callsHost) {
          this.dirtyStates.clear();
          this.checkedBarrierStates.clear();
        } else {
          for (const name of compiled.body.readStates)
            this.dirtyStates.delete(this.binding.states.get(name)!);
          for (const name of compiled.body.writeStates)
            this.dirtyStates.delete(this.binding.states.get(name)!);
        }
        const call = `${target}(F${args.map((arg) => `, ${arg}`).join('')})`;
        if (operation.kind === 'callValue') assign(call);
        else lines.push(`${call};`);
        break;
      }
      case 'constant': {
        // Numbers, booleans, strings and enum members folded above; only a byte literal still
        // materialises a fresh value at every evaluation.
        if (operation.constant.kind !== 'bytes') throw unsupported;
        // The generic host materialises the literal when it compiles the body, so an
        // out-of-range element declines compilation here and keeps that same error.
        let bytes: readonly number[];
        try {
          bytes = Object.freeze(Array.from(createBytes(operation.constant.value)));
        } catch {
          throw unsupported;
        }
        // Every evaluation still gets a fresh Uint8Array, exactly like `H.createBytes`.
        assign(`H.createBytes(${this.capture(bytes)})`);
        break;
      }
      case 'read':
        if (operation.resource !== 'state') {
          if (operation.resource === 'const') {
            const constant = this.bindingConstant(operation.name);
            if (constant !== undefined) {
              assign(this.literal(constant));
              break;
            }
          }
          this.requireHost();
          this.usesTime = true;
          assign(
            `${this.hostRef('F.host.read')}(${this.literal(operation.resource)}, ${this.literal(operation.name)})`,
          );
          break;
        }
        assign(`${this.stateRef(this.state(operation.name, false))}`);
        break;
      case 'write': {
        const index = this.state(operation.name, true);
        if (index === this.binding.pc.index && lines === this.prefix) {
          const target = this.folded.get(operation.value)?.value;
          if (typeof target === 'number' && Number.isSafeInteger(target)) this.targets.add(target);
        }
        const word = index >>> 5;
        const mask = (1 << (index & 31)) >>> 0;
        const stop = this.tracksEntryBlockedState(operation.name);
        lines.push(`${this.stateRef(index)} = ${this.value(operation.value)};`);
        if (!this.dirtyStates.has(index)) {
          lines.push(this.stateDirty(index));
          this.dirtyStates.add(index);
        }
        if (stop) {
          lines.push('F.publishPending = true;', 'F.stopAfterInstruction = true;');
        } else if (!this.omitStateBarriers && !this.checkedBarrierStates.has(index)) {
          this.pendingBarrierStates.set(
            word,
            ((this.pendingBarrierStates.get(word) ?? 0) | mask) >>> 0,
          );
          this.checkedBarrierStates.add(index);
        }
        break;
      }
      case 'unary': {
        const operator = unary[operation.operator];
        if (!operator) throw unsupported;
        assign(`(${operator}${this.value(operation.value)})`);
        if (operation.operator === 'not') this.booleanResults.add(operation.result);
        else {
          this.numberResults.add(operation.result);
          if (operation.operator === 'bitNot') {
            this.int32Results.add(operation.result);
          }
        }
        break;
      }
      case 'binary': {
        const operator = binary[operation.operator];
        if (!operator) throw unsupported;
        const left = this.value(operation.left);
        const right = this.value(operation.right);
        if (comparisons.has(operation.operator)) this.booleanResults.add(operation.result);
        else if (operation.operator !== 'concat') {
          this.numberResults.add(operation.result);
        }
        // Byte sequences and intents compare by content in the generic host; `===` would
        // compare identity and silently change the result.
        if (
          (operation.operator === 'equal' || operation.operator === 'notEqual') &&
          (this.references.has(operation.left) || this.references.has(operation.right))
        ) {
          assign(`${operation.operator === 'notEqual' ? '!' : ''}H.equalValues(${left},${right})`);
          break;
        }
        if (operation.operator === 'shiftRightUnsigned') {
          const rightFold = this.folded.get(operation.right)?.value;
          if (
            typeof rightFold === 'number' &&
            Number.isInteger(rightFold) &&
            rightFold >= 0 &&
            rightFold < 32
          ) {
            this.uint32Results.add(operation.result);
            if (rightFold >= 1) this.int32Results.add(operation.result);
          }
          assign(`H.shr(${left},${right})`);
          break;
        }
        if (operation.operator === 'bitAnd') {
          this.int32Results.add(operation.result);
          const leftFold = this.folded.get(operation.left)?.value;
          const rightFold = this.folded.get(operation.right)?.value;
          if (
            (typeof leftFold === 'number' &&
              Number.isInteger(leftFold) &&
              leftFold >= 0 &&
              leftFold <= 0x7fffffff) ||
            (typeof rightFold === 'number' &&
              Number.isInteger(rightFold) &&
              rightFold >= 0 &&
              rightFold <= 0x7fffffff) ||
            (this.uint32Results.has(operation.left) && this.int32Results.has(operation.left)) ||
            (this.uint32Results.has(operation.right) && this.int32Results.has(operation.right))
          ) {
            this.uint32Results.add(operation.result);
          }
        } else if (
          operation.operator === 'bitOr' ||
          operation.operator === 'bitXor' ||
          operation.operator === 'shiftLeft' ||
          operation.operator === 'shiftRight'
        ) {
          this.int32Results.add(operation.result);
        }
        if (operation.operator === 'bitAnd' && right === '255') {
          assign(`H.u8(${left})`);
          break;
        }
        assign(`(${left} ${operator} ${right})`);
        break;
      }
      case 'numeric':
        if (!numeric.has(operation.builtin)) throw unsupported;
        if (predicates.has(operation.builtin)) this.booleanResults.add(operation.result);
        assign(
          `${predicates.has(operation.builtin) ? 'Number' : 'Math'}.${operation.builtin}(${operation.args.map((id) => this.value(id)).join(',')})`,
        );
        break;
      case 'send':
        lines.push(
          `${this.hostRef('F.host.send')}(${this.capture(operation.channel)}, ${this.value(operation.value)});`,
        );
        break;
      case 'notify':
        lines.push(`${this.hostRef('F.host.notify')}(${this.capture(operation.notification)});`);
        break;
      case 'readSample': {
        if (operation.pin.kind !== 'pin') throw unsupported;
        const pinIndex = this.binding.pins?.get(operation.pin.name);
        if (validIndex(pinIndex) && !this.binding.deadPins?.has(operation.pin.name)) {
          assign(`P[${pinIndex}].sample`);
          break;
        }
        assign(`${this.hostRef('F.host.sample')}(${this.capture(operation.pin.name)})`);
        break;
      }
      case 'writeIntent': {
        if (operation.pin.kind !== 'pin') throw unsupported;
        const pinIndex = this.binding.pins?.get(operation.pin.name);
        if (validIndex(pinIndex)) {
          if (this.binding.deadPins?.has(operation.pin.name) && !this.deferPinPublish) {
            lines.push(`P[${pinIndex}].intent = ${this.value(operation.value)};`);
            break;
          }
          if (this.deferPinPublish) {
            lines.push(
              `${this.stateFreeHostRef('F.writePinIntent')}(${pinIndex}, ${this.value(operation.value)}, true);`,
            );
          } else {
            const val = this.value(operation.value);
            lines.push(`if (P[${pinIndex}].intent !== ${val} || F.customWriteIntent) {`);
            lines.push(
              this.singleWritePins.has(operation.pin.name) && this.fn === undefined
                ? `${this.stateFreeHostRef('F.writePinIntent')}(${pinIndex}, ${val}, undefined, true);`
                : `${this.stateFreeHostRef('F.writePinIntent')}(${pinIndex}, ${val});`,
            );
            lines.push('}');
          }
          break;
        }
        lines.push(
          `${this.hostRef('F.host.intent')}(${this.capture(operation.pin.name)}, ${this.value(operation.value)});`,
        );
        break;
      }
      case 'resistor': {
        if (operation.to.kind !== 'pin') throw unsupported;
        const pinIndex = this.binding.pins?.get(operation.to.name);
        const folded = this.folded.get(operation.resistance);
        this.intentResults.add(operation.result);
        if (
          validIndex(pinIndex) &&
          this.resistorSlot !== undefined &&
          folded !== undefined &&
          typeof folded.value === 'number' &&
          Number.isFinite(folded.value) &&
          folded.value >= 0.001 &&
          folded.value <= 1_000_000_000
        ) {
          const rSlot = this.resistorSlot(operation.to.name, folded.value);
          this.wasmResistorSites?.set(operation, {
            slot: rSlot,
            pin: operation.to.name,
            resistance: folded.value,
          });
          assign(
            `(R[${rSlot}] ?? (R[${rSlot}] = ${this.pureHostRef('F.host.resistor')}(${this.capture(operation.to.name)}, ${folded.text})))`,
          );
          break;
        }
        assign(
          `${this.stateFreeHostRef('F.host.resistor')}(${this.capture(operation.to.name)}, ${this.value(operation.resistance)})`,
        );
        break;
      }
      case 'combineIntents':
        this.intentResults.add(operation.result);
        if (operation.values.length === 0) {
          assign(this.capture(combineIntents([])));
        } else if (operation.values.length === 1 && this.intentResults.has(operation.values[0]!)) {
          assign(this.value(operation.values[0]!));
        } else {
          assign(`H.combineIntents([${operation.values.map((id) => this.value(id)).join(',')}])`);
        }
        break;
      case 'field':
        if (this.binding.pins !== undefined && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(operation.field)) {
          assign(`${this.value(operation.value)}.${operation.field}`);
          break;
        }
        assign(`${this.value(operation.value)}[${this.capture(operation.field)}]`);
        break;
      case 'bytes':
        assign(`H.createBytes([${operation.elements.map((id) => this.value(id)).join(',')}])`);
        break;
      case 'index':
        assign(`H.readIndex(${this.value(operation.value)},${this.value(operation.index)})`);
        break;
      case 'refEqual':
        if (operation.left.kind === 'parameter' || operation.right.kind === 'parameter')
          throw unsupported;
        this.booleanResults.add(operation.result);
        assign(operation.left.name === operation.right.name ? 'true' : 'false');
        break;
      case 'length':
        assign(`${this.value(operation.value)}.length`);
        break;
      case 'optional':
        assign(this.value(operation.value));
        break;
      case 'isNone':
        this.booleanResults.add(operation.result);
        assign(`(${this.value(operation.value)} === null)`);
        break;
      case 'nonNull':
        assign(`H.nonNull(${this.value(operation.value)})`);
        break;
      case 'now':
        // The frame clock already holds this board time; host.now() would lag it.
        this.usesTime = true;
        this.numberResults.add(operation.result);
        assign(this.timeRef());
        break;
      case 'random':
        assign(`${this.hostRef('F.host.random')}()`);
        break;
      case 'assert': {
        const message =
          operation.message === undefined ? 'undefined' : this.message(operation.message);
        if (this.folded.get(operation.condition)?.value === true) break;
        lines.push(
          `if (!${this.condition(operation.condition)}) ${this.hostRef('F.host.assert')}(false, ${message});`,
        );
        break;
      }
      case 'debugTrap': {
        // Inside a Direct JIT helper fn without an explicit pc operand, S[pc] already holds nextPc
        // so the original instruction PC is unknown; decline the helper cleanly to generic execution.
        if (operation.pc === undefined && this.fn !== undefined) throw unsupported;
        const pcExpr =
          operation.pc === undefined ? this.pc : `H.checkPc(${this.value(operation.pc)})`;
        const detailExpr =
          operation.detail === undefined ? 'undefined' : this.capture(operation.detail);
        lines.push(
          `${this.hostRef('F.host.debugTrap')}?.(${this.capture(operation.filter)}, ${this.capture(operation.reason)}, ${detailExpr}, ${pcExpr});`,
        );
        break;
      }
      case 'local': {
        if (!supportedLocalKinds.has(operation.type.kind)) throw unsupported;
        const slot = this.slot();
        this.locals.set(operation.local, slot);
        if (
          operation.type.kind === 'bool' &&
          this.isGuaranteedBoolean(operation.initial) &&
          !this.nonBooleanWrittenLocals.has(operation.local)
        ) {
          this.booleanLocals.add(operation.local);
        }
        lines.push(`${slot} = ${this.value(operation.initial)};`);
        break;
      }
      case 'localRead': {
        const slot = this.locals.get(operation.local);
        if (!slot) throw unsupported;
        if (this.booleanLocals.has(operation.local)) this.booleanResults.add(operation.result);
        if (referenceResults.has(operation.type.kind)) this.references.add(operation.result);
        if (operation.type.kind === 'intent') this.intentResults.add(operation.result);
        assign(slot);
        break;
      }
      case 'localWrite': {
        const slot = this.locals.get(operation.local);
        if (!slot) throw unsupported;
        if (!this.isGuaranteedBoolean(operation.value)) {
          this.booleanLocals.delete(operation.local);
        }
        lines.push(`${slot} = ${this.value(operation.value)};`);
        break;
      }
      case 'load8': {
        this.uint32Results.add(operation.result);
        this.int32Results.add(operation.result);
        this.numberResults.add(operation.result);
        const memory = `M[${this.memory(operation)}]`;
        const foldedOffset = this.folded.get(operation.offset);
        if (
          foldedOffset !== undefined &&
          typeof foldedOffset.value === 'number' &&
          Number.isSafeInteger(foldedOffset.value) &&
          foldedOffset.value >= 0
        ) {
          assign(
            `(${foldedOffset.text} < ${memory}.length ? ${memory}[${foldedOffset.text}] : H.offset(${memory},${foldedOffset.text}))`,
          );
          break;
        }
        assign(`${memory}[H.offset(${memory},${this.value(operation.offset)})]`);
        break;
      }
      case 'store8': {
        const index = this.memory(operation);
        if (operation.memory.kind === 'memory' && this.tracksCodeWrite(operation.memory.name)) {
          this.usesTime = true;
          lines.push(
            `${this.hostRef('F.writeCode')}(${index}, "store8", ${this.value(operation.offset)}, ${this.value(operation.value)});`,
          );
          break;
        }
        const memory = `M[${index}]`;
        // Check the address before the value, as the generic host does.
        lines.push(
          `${memory}[H.offset(${memory},${this.value(operation.offset)})] = H.byte(${this.value(operation.value)});`,
          dirty('MD', index),
          `if (BM[${index >>> 5}] & ${(1 << (index & 31)) >>> 0}) F.publishPending = true;`,
        );
        break;
      }
      case 'load16le':
      case 'load16be': {
        this.uint32Results.add(operation.result);
        this.int32Results.add(operation.result);
        this.numberResults.add(operation.result);
        const index = this.memory(operation);
        const memory = `M[${index}]`;
        const little = operation.kind.endsWith('le') ? 'true' : 'false';
        assign(`H.load16(${memory},MV[${index}],${this.value(operation.offset)},${little})`);
        break;
      }
      case 'load32le':
      case 'load32be': {
        this.uint32Results.add(operation.result);
        this.numberResults.add(operation.result);
        const index = this.memory(operation);
        const memory = `M[${index}]`;
        const little = operation.kind.endsWith('le') ? 'true' : 'false';
        assign(`H.load32(${memory},MV[${index}],${this.value(operation.offset)},${little})`);
        break;
      }
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be': {
        const index = this.memory(operation);
        if (operation.memory.kind === 'memory' && this.tracksCodeWrite(operation.memory.name)) {
          this.usesTime = true;
          lines.push(
            `${this.hostRef('F.writeCode')}(${index}, "${operation.kind}", ${this.value(operation.offset)}, ${this.value(operation.value)});`,
          );
          break;
        }
        const memory = `M[${index}]`;
        const store = operation.kind.startsWith('store16') ? 'store16' : 'store32';
        const little = operation.kind.endsWith('le') ? 'true' : 'false';
        // Address validation precedes the stored-value check inside the helper.
        lines.push(
          `H.${store}(${memory},MV[${index}],${this.value(operation.offset)},${this.value(operation.value)},${little});`,
          dirty('MD', index),
          `if (BM[${index >>> 5}] & ${(1 << (index & 31)) >>> 0}) F.publishPending = true;`,
        );
        break;
      }
      case 'and':
      case 'or': {
        const last = operation.right.body.operations.at(-1);
        if (last?.kind !== 'yield') throw unsupported;
        this.booleanResults.add(operation.result);
        if (this.binding.split === true) {
          const right = this.expression(operation.right);
          if (right !== undefined && this.isGuaranteedBoolean(last.value)) {
            const operator = operation.kind === 'and' ? '&&' : '||';
            lines.push(`${result} = (${this.condition(operation.left)} ${operator} ${right});`);
            break;
          }
        }
        const label = `${operation.kind}${this.labels++}`;
        lines.push(
          `${result} = ${this.condition(operation.left)};`,
          `${operation.kind === 'or' ? 'if (!' : 'if ('}${result}) {`,
          `${label}: {`,
        );
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        this.dirtyStates = new Set(baseDirty);
        this.checkedBarrierStates = new Set(baseChecked);
        this.region(operation.right.body, lines, { slot: result!, label });
        this.dirtyStates = intersectSets(baseDirty, this.dirtyStates);
        this.checkedBarrierStates = intersectSets(baseChecked, this.checkedBarrierStates);
        lines.push('}', `${result} = ${guard(result!)};`, '}');
        break;
      }
      case 'match': {
        const value = this.value(operation.value);
        if (!operation.arms.length && !operation.otherwise) throw unsupported;
        // Without an else arm a value-position match could leave its output unassigned.
        if (!operation.otherwise && output) throw unsupported;
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        let mergedDirty: Set<number> | undefined;
        let mergedChecked: Set<number> | undefined;
        operation.arms.forEach((arm, index) => {
          const pattern = this.pattern(arm.pattern);
          lines.push(`${index ? '} else if' : 'if'} (H.equalValues(${value}, ${pattern})) {`);
          this.dirtyStates = new Set(baseDirty);
          this.checkedBarrierStates = new Set(baseChecked);
          this.region(arm.body, lines, output);
          mergedDirty =
            mergedDirty === undefined
              ? this.dirtyStates
              : intersectSets(mergedDirty, this.dirtyStates);
          mergedChecked =
            mergedChecked === undefined
              ? this.checkedBarrierStates
              : intersectSets(mergedChecked, this.checkedBarrierStates);
        });
        if (operation.otherwise) {
          lines.push(operation.arms.length ? '} else {' : '{');
          this.dirtyStates = new Set(baseDirty);
          this.checkedBarrierStates = new Set(baseChecked);
          this.region(operation.otherwise, lines, output);
          mergedDirty =
            mergedDirty === undefined
              ? this.dirtyStates
              : intersectSets(mergedDirty, this.dirtyStates);
          mergedChecked =
            mergedChecked === undefined
              ? this.checkedBarrierStates
              : intersectSets(mergedChecked, this.checkedBarrierStates);
        } else {
          mergedDirty =
            mergedDirty === undefined ? baseDirty : intersectSets(mergedDirty, baseDirty);
          mergedChecked =
            mergedChecked === undefined ? baseChecked : intersectSets(mergedChecked, baseChecked);
        }
        this.dirtyStates = mergedDirty;
        this.checkedBarrierStates = mergedChecked;
        lines.push('}');
        break;
      }
      case 'if': {
        const foldedCondition = this.folded.get(operation.condition);
        if (foldedCondition !== undefined && typeof foldedCondition.value === 'boolean') {
          const live = foldedCondition.value ? operation.yes : operation.no;
          const dead = foldedCondition.value ? operation.no : operation.yes;
          if (!dead || this.canPruneDeadRegion(dead, output !== undefined)) {
            if (live) this.region(live, lines, output);
            break;
          }
        }
        lines.push(`if (${this.condition(operation.condition)}) {`);
        const yesStart = lines.length;
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        this.dirtyStates = new Set(baseDirty);
        this.checkedBarrierStates = new Set(baseChecked);
        this.region(operation.yes, lines, output);
        const yesDirty = this.dirtyStates;
        const yesChecked = this.checkedBarrierStates;
        if (operation.no) {
          const yesLength = lines.length - yesStart;
          lines.push('} else {');
          const noStart = lines.length;
          const trackElse = !output && lines === this.prefix;
          const branchesBefore = this.outlineBranches?.length ?? 0;
          if (trackElse) this.elseDepth++;
          this.dirtyStates = new Set(baseDirty);
          this.checkedBarrierStates = new Set(baseChecked);
          try {
            this.region(operation.no, lines, output);
          } finally {
            if (trackElse) this.elseDepth--;
          }
          let noDirty = this.dirtyStates;
          const noChecked = this.checkedBarrierStates;
          const noLength = lines.length - noStart;
          // Statement-position arms cannot yield to an enclosing label, and the
          // region emitter declines suspension and instruction-level exits.
          // Compaction rewrites each line in place, so these boundaries stay valid.
          let outlinedNo = false;
          if (trackElse && yesLength > 0) {
            if (
              this.elseDepth >= 1 &&
              noLength >= OUTLINE_CHAIN_MIN_LINES &&
              noLength >= yesLength * OUTLINE_CHAIN_MIN_RATIO
            ) {
              (this.outlineBranches ??= []).push({ start: noStart, end: lines.length });
              outlinedNo = true;
            } else if (
              this.elseDepth === 0 &&
              (this.outlineBranches?.length ?? 0) === branchesBefore &&
              noLength >= OUTLINE_MIN_LINES &&
              noLength >= yesLength * OUTLINE_MIN_RATIO
            ) {
              (this.outlineBranches ??= []).push({ start: noStart, end: lines.length });
              outlinedNo = true;
            }
          }
          // Outlined `else` branches run via `state.call`, which flushes and clears `localDirty`.
          if (outlinedNo) noDirty = new Set();
          this.dirtyStates = intersectSets(yesDirty, noDirty);
          this.checkedBarrierStates = intersectSets(yesChecked, noChecked);
        } else {
          this.dirtyStates = intersectSets(yesDirty, baseDirty);
          this.checkedBarrierStates = intersectSets(yesChecked, baseChecked);
        }
        lines.push('}');
        break;
      }
      case 'while': {
        // Initially keep loops in statement position. A body cannot suspend, yield a
        // value, or transfer control: the normal region emitter declines those shapes.
        if (output || operation.test.body.operations.at(-1)?.kind !== 'yield') throw unsupported;
        const head = lines.length;
        const condition = this.slot();
        const label = `loopTest${this.labels++}`;
        this.dirtyStates.clear();
        this.checkedBarrierStates.clear();
        lines.push('while (true) {', `${label}: {`);
        this.region(operation.test.body, lines, { slot: condition, label });
        lines.push('}', `if (!${guard(condition)}) break;`);
        this.region(operation.body, lines);
        this.flushPendingBarriers(lines);
        this.dirtyStates.clear();
        this.checkedBarrierStates.clear();
        (this.backedges ??= []).push({ lines, head, tail: lines.length });
        lines.push('}');
        break;
      }
      case 'select': {
        const foldedCond = this.folded.get(operation.condition);
        if (foldedCond !== undefined && typeof foldedCond.value === 'boolean') {
          const taken = foldedCond.value ? operation.yes : operation.no;
          const dead = foldedCond.value ? operation.no : operation.yes;
          if (this.canPruneDeadRegion(dead.body, true)) {
            const takenExpr = this.expression(taken);
            if (takenExpr !== undefined) {
              lines.push(`${result} = ${takenExpr};`);
              if (operation.type.kind === 'intent') this.intentResults.add(operation.result);
              else {
                const takenLast = taken.body.operations.at(-1);
                if (
                  operation.type.kind === 'bool' &&
                  takenLast?.kind === 'yield' &&
                  this.isGuaranteedBoolean(takenLast.value)
                ) {
                  this.booleanResults.add(operation.result);
                }
              }
              break;
            }
            const label = `select${this.labels++}`;
            lines.push(`${label}: {`);
            this.region(taken.body, lines, { slot: result!, label });
            lines.push('}');
            if (operation.type.kind === 'intent') this.intentResults.add(operation.result);
            else {
              const takenLast = taken.body.operations.at(-1);
              if (
                operation.type.kind === 'bool' &&
                takenLast?.kind === 'yield' &&
                this.isGuaranteedBoolean(takenLast.value)
              ) {
                this.booleanResults.add(operation.result);
              }
            }
            break;
          }
        }
        const condition = this.condition(operation.condition);
        const yes = this.expression(operation.yes);
        const no = yes === undefined ? undefined : this.expression(operation.no);
        const markType = (): void => {
          if (operation.type.kind === 'intent') {
            this.intentResults.add(operation.result);
            return;
          }
          const yesLast = operation.yes.body.operations.at(-1);
          const noLast = operation.no.body.operations.at(-1);
          if (yesLast?.kind === 'yield' && noLast?.kind === 'yield') {
            if (this.uint32Results.has(yesLast.value) && this.uint32Results.has(noLast.value)) {
              this.uint32Results.add(operation.result);
            }
            if (this.int32Results.has(yesLast.value) && this.int32Results.has(noLast.value)) {
              this.int32Results.add(operation.result);
            }
          }
          if (operation.type.kind !== 'bool') return;
          if (
            yesLast?.kind === 'yield' &&
            noLast?.kind === 'yield' &&
            this.isGuaranteedBoolean(yesLast.value) &&
            this.isGuaranteedBoolean(noLast.value)
          ) {
            this.booleanResults.add(operation.result);
          }
        };
        if (yes !== undefined && no !== undefined) {
          lines.push(`${result} = ${condition} ? ${yes} : ${no};`);
          markType();
          break;
        }
        const baseDirty = new Set(this.dirtyStates);
        const baseChecked = new Set(this.checkedBarrierStates);
        const label = `select${this.labels++}`;
        lines.push(`${label}: {`, `if (${condition}) {`);
        this.dirtyStates = new Set(baseDirty);
        this.checkedBarrierStates = new Set(baseChecked);
        this.region(operation.yes.body, lines, { slot: result!, label });
        const yesDirty = this.dirtyStates;
        const yesChecked = this.checkedBarrierStates;
        lines.push('} else {');
        this.dirtyStates = new Set(baseDirty);
        this.checkedBarrierStates = new Set(baseChecked);
        this.region(operation.no.body, lines, { slot: result!, label });
        this.dirtyStates = intersectSets(yesDirty, this.dirtyStates);
        this.checkedBarrierStates = intersectSets(yesChecked, this.checkedBarrierStates);
        lines.push('}', '}');
        markType();
        break;
      }
      default:
        throw unsupported;
    }
  }

  private tryEmitGuardedCall(
    operation: Extract<OperationIR, { kind: 'call' | 'callValue' }>,
    compiled: NonNullable<ReturnType<ResolveFunction>>,
    args: readonly string[],
    result: string | undefined,
    lines: string[],
  ): boolean {
    const fn = compiled.fn;
    if (fn === undefined) return false;
    const ops = fn.body.operations;
    if (ops.length < 2 || ops.length > 32) return false;
    const tail = ops[ops.length - 1]!;
    let retId: number | undefined;
    if (operation.kind === 'callValue') {
      if (tail.kind !== 'returnValue') return false;
      retId = tail.value;
    } else if (tail.kind !== 'return') {
      return false;
    }
    const guardOp = ops[ops.length - 2]!;
    if (guardOp.kind !== 'if' || guardOp.no !== undefined || guardOp.yes.operations.length < 4) {
      return false;
    }
    const condId = guardOp.condition;
    const preamble = ops.slice(0, ops.length - 2);

    const defined = new Set<number>();
    const useCount = new Map<number, number>();
    const addUse = (id: number): boolean => {
      if (!defined.has(id)) return false;
      useCount.set(id, (useCount.get(id) ?? 0) + 1);
      return true;
    };

    const validateValueRegion = (vr: ValueRegionIR): boolean => {
      if (vr.type.kind !== 'number' && vr.type.kind !== 'bool') return false;
      const bodyOps = vr.body.operations;
      const last = bodyOps[bodyOps.length - 1];
      if (last?.kind !== 'yield') return false;
      const localDefined = new Set<number>();
      for (let i = 0; i < bodyOps.length - 1; i++) {
        const op = bodyOps[i]!;
        if (!validatePreambleOp(op, false)) return false;
        if ('result' in op) localDefined.add(op.result);
      }
      if (!addUse(last.value)) return false;
      for (const id of localDefined) {
        if ((useCount.get(id) ?? 0) > 1) return false;
      }
      return true;
    };

    const validatePreambleOp = (op: OperationIR, allowParam: boolean): boolean => {
      switch (op.kind) {
        case 'parameter': {
          if (!allowParam) return false;
          const param = fn.params[op.index];
          const arg = operation.args[op.index];
          if (
            !param ||
            (param.type.kind !== 'number' && param.type.kind !== 'bool') ||
            arg?.kind !== 'value'
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        }
        case 'constant':
          if (
            op.constant.kind !== 'number' &&
            op.constant.kind !== 'bool' &&
            op.constant.kind !== 'string' &&
            op.constant.kind !== 'enum'
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        case 'read':
          if (
            op.resource !== 'state' ||
            (op.type.kind !== 'number' &&
              op.type.kind !== 'bool' &&
              op.type.kind !== 'string' &&
              op.type.kind !== 'enum') ||
            !validIndex(this.binding.states.get(op.name))
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        case 'unary':
          if (
            !unary[op.operator] ||
            (op.type.kind !== 'number' && op.type.kind !== 'bool') ||
            !addUse(op.value)
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        case 'binary':
          if (
            !binary[op.operator] ||
            (op.type.kind !== 'number' && op.type.kind !== 'bool') ||
            !addUse(op.left) ||
            !addUse(op.right)
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        case 'numeric':
          if (!numeric.has(op.builtin) || !op.args.every(addUse)) return false;
          defined.add(op.result);
          return true;
        case 'and':
        case 'or':
          if (!addUse(op.left) || !validateValueRegion(op.right)) return false;
          defined.add(op.result);
          return true;
        case 'select':
          if (
            (op.type.kind !== 'number' && op.type.kind !== 'bool') ||
            !addUse(op.condition) ||
            !validateValueRegion(op.yes) ||
            !validateValueRegion(op.no)
          ) {
            return false;
          }
          defined.add(op.result);
          return true;
        default:
          return false;
      }
    };

    for (const op of preamble) {
      if (!validatePreambleOp(op, true)) return false;
    }
    if (!addUse(condId)) return false;
    if (retId !== undefined && !addUse(retId)) return false;

    const localExprs = new Map<number, string>();
    const localBools = new Set<number>();
    const boolExpr = (id: number): string => {
      const expr = localExprs.get(id)!;
      return localBools.has(id) ? expr : guard(expr);
    };

    const emitExprOp = (op: OperationIR): string => {
      switch (op.kind) {
        case 'parameter': {
          const arg = operation.args[op.index]!;
          if (arg.kind === 'value' && this.isGuaranteedBoolean(arg.value)) {
            localBools.add(op.result);
          }
          return args[op.index]!;
        }
        case 'constant':
          if (op.constant.kind === 'bool') localBools.add(op.result);
          return this.literal(
            op.constant.kind === 'enum'
              ? op.constant.member
              : (op.constant as { readonly value: unknown }).value,
          );
        case 'read':
          return this.stateRef(
            this.state((op as Extract<OperationIR, { kind: 'read' }>).name, false),
          );
        case 'unary':
          if (op.operator === 'not') localBools.add(op.result);
          return `(${unary[op.operator]}${localExprs.get(op.value)!})`;
        case 'binary': {
          const left = localExprs.get(op.left)!;
          const right = localExprs.get(op.right)!;
          if (comparisons.has(op.operator)) localBools.add(op.result);
          if (op.operator === 'shiftRightUnsigned') return `H.shr(${left},${right})`;
          if (op.operator === 'bitAnd' && right === '255') return `H.u8(${left})`;
          return `(${left} ${binary[op.operator]} ${right})`;
        }
        case 'numeric':
          if (predicates.has(op.builtin)) localBools.add(op.result);
          return `${predicates.has(op.builtin) ? 'Number' : 'Math'}.${op.builtin}(${op.args
            .map((id) => localExprs.get(id)!)
            .join(',')})`;
        case 'and':
        case 'or': {
          const right = emitValueRegionExpr(op.right);
          const rightExpr = right.isBool ? right.expr : guard(right.expr);
          localBools.add(op.result);
          return `(${boolExpr(op.left)} ${op.kind === 'and' ? '&&' : '||'} ${rightExpr})`;
        }
        case 'select': {
          const yes = emitValueRegionExpr(op.yes);
          const no = emitValueRegionExpr(op.no);
          if (op.type.kind === 'bool') {
            if (no.expr === 'false') {
              localBools.add(op.result);
              return `(${boolExpr(op.condition)} && ${yes.isBool ? yes.expr : guard(yes.expr)})`;
            }
            if (yes.expr === 'true') {
              localBools.add(op.result);
              return `(${boolExpr(op.condition)} || ${no.isBool ? no.expr : guard(no.expr)})`;
            }
            if (yes.isBool && no.isBool) localBools.add(op.result);
          }
          return `(${boolExpr(op.condition)} ? ${yes.expr} : ${no.expr})`;
        }
        default:
          throw unsupported;
      }
    };

    const emitValueRegionExpr = (vr: ValueRegionIR): { expr: string; isBool: boolean } => {
      const bodyOps = vr.body.operations;
      for (let i = 0; i < bodyOps.length - 1; i++) {
        const op = bodyOps[i]!;
        if ('result' in op) localExprs.set(op.result, emitExprOp(op));
      }
      const last = bodyOps[bodyOps.length - 1];
      if (last?.kind !== 'yield') throw unsupported;
      return { expr: localExprs.get(last.value)!, isBool: localBools.has(last.value) };
    };

    for (const op of preamble) {
      if (!('result' in op)) continue;
      const expr = emitExprOp(op);
      if (operation.kind === 'callValue' && op.result === retId) {
        lines.push(`${result!} = ${expr};`);
        localExprs.set(op.result, result!);
        if (localBools.has(op.result)) this.booleanResults.add(operation.result);
      } else if (
        op.kind !== 'constant' &&
        op.kind !== 'parameter' &&
        (useCount.get(op.result) ?? 0) > 1
      ) {
        const slot = this.slot();
        lines.push(`${slot} = ${expr};`);
        localExprs.set(op.result, slot);
      } else {
        localExprs.set(op.result, expr);
      }
    }
    if (operation.kind === 'callValue' && retId !== undefined && localExprs.get(retId) !== result) {
      lines.push(`${result!} = ${localExprs.get(retId)!};`);
      if (localBools.has(retId)) this.booleanResults.add(operation.result);
    }

    for (const name of compiled.body.readStates) this.state(name, false);
    for (const name of compiled.body.writeStates) this.state(name, true);
    for (const name of compiled.body.readMemories)
      this.memory({ kind: 'load8', memory: { kind: 'memory', name } });
    for (const name of compiled.body.writeMemories)
      this.memory({ kind: 'store8', memory: { kind: 'memory', name } });
    this.usesTime ||= compiled.body.usesTime;
    if (!this.fn && !this.stateCalls.has(compiled.target)) {
      this.stateCalls.set(compiled.target, {
        slots: new Set(
          [...compiled.body.readStates, ...compiled.body.writeStates].map((name) =>
            this.binding.states.get(name)!,
          ),
        ),
        usesTime: compiled.body.usesTime,
        cold: true,
      });
    }
    const target = this.operand({ kind: 'helper', source: compiled.target });
    for (const name of compiled.body.readStates)
      this.dirtyStates.delete(this.binding.states.get(name)!);
    for (const name of compiled.body.writeStates)
      this.dirtyStates.delete(this.binding.states.get(name)!);

    lines.push(`if (${boolExpr(condId)}) {`);
    const call = `${target}(F${args.map((arg) => `, ${arg}`).join('')})`;
    if (operation.kind === 'callValue') lines.push(`${result!} = ${call};`);
    else lines.push(`${call};`);
    lines.push('}');
    return true;
  }

  /** Verify a statically dead branch introduces no unsupported ops or entry-blocked writes before pruning it. */
  private canPruneDeadRegion(region: RegionIR, allowYield: boolean): boolean {
    for (const op of region.operations) {
      if (hosted.has(op.kind)) this.requireHost();
      if ('result' in op) {
        const kind = op.type.kind;
        if (kind !== 'number' && kind !== 'bool') {
          const allowed =
            wideResults.has(op.kind) ||
            (op.kind === 'localRead' && supportedLocalKinds.has(kind)) ||
            (op.kind === 'constant' && (kind === 'string' || kind === 'enum' || kind === 'bytes'));
          if (!allowed) throw unsupported;
        }
      }
      switch (op.kind) {
        case 'constant':
          if (op.constant.kind === 'bytes') {
            try {
              createBytes(op.constant.value);
            } catch {
              throw unsupported;
            }
          }
          break;
        case 'unary':
          if (!unary[op.operator]) throw unsupported;
          break;
        case 'binary':
          if (!binary[op.operator]) throw unsupported;
          break;
        case 'numeric':
          if (!numeric.has(op.builtin)) throw unsupported;
          break;
        case 'nonNull':
        case 'isNone':
        case 'optional':
        case 'length':
        case 'field':
        case 'index':
        case 'bytes':
        case 'combineIntents':
          break;
        case 'resistor':
          if (op.to.kind !== 'pin') throw unsupported;
          break;
        case 'refEqual':
          if (op.left.kind === 'parameter' || op.right.kind === 'parameter') throw unsupported;
          break;
        case 'localRead':
        case 'localWrite':
          if (!this.locals.has(op.local)) throw unsupported;
          break;
        case 'read':
          if (op.resource !== 'state') {
            if (op.resource !== 'const' || this.bindingConstant(op.name) === undefined)
              this.requireHost();
          } else if (!validIndex(this.binding.states.get(op.name))) throw unsupported;
          break;
        case 'write': {
          const index = this.binding.states.get(op.name);
          if (
            !validIndex(index) ||
            (this.binding.entryBlockedStates?.has(op.name) &&
              !this.tracksEntryBlockedState(op.name))
          )
            throw unsupported;
          break;
        }
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be':
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be': {
          if (op.memory.kind !== 'memory') throw unsupported;
          const index = this.binding.memories.get(op.memory.name);
          const write = op.kind.startsWith('store');
          if (
            !validIndex(index) ||
            (write &&
              this.binding.entryBlockedMemories?.has(op.memory.name) &&
              !this.tracksCodeWrite(op.memory.name))
          )
            throw unsupported;
          break;
        }
        case 'assert':
          if (op.message !== undefined) this.message(op.message);
          break;
        case 'debugTrap':
          if (op.pc === undefined && this.fn !== undefined) throw unsupported;
          break;
        case 'yield':
          if (!allowYield) throw unsupported;
          break;
        case 'if':
          if (!this.canPruneDeadRegion(op.yes, allowYield)) return false;
          if (op.no && !this.canPruneDeadRegion(op.no, allowYield)) return false;
          break;
        case 'match':
          if (!op.arms.length && !op.otherwise) throw unsupported;
          if (!op.otherwise && allowYield) throw unsupported;
          for (const arm of op.arms) {
            if (!this.canPruneDeadRegion(arm.body, allowYield)) return false;
          }
          if (op.otherwise && !this.canPruneDeadRegion(op.otherwise, allowYield)) return false;
          break;
        case 'select':
          if (
            !this.canPruneDeadRegion(op.yes.body, true) ||
            !this.canPruneDeadRegion(op.no.body, true)
          )
            return false;
          break;
        case 'and':
        case 'or':
          if (op.right.body.operations.at(-1)?.kind !== 'yield') throw unsupported;
          if (!this.canPruneDeadRegion(op.right.body, true)) return false;
          break;
        case 'elapse':
        case 'stop':
        case 'loop':
          throw unsupported;
        default:
          return false;
      }
    }
    return true;
  }

  private extractGuardedFastPath(
    instruction: DirectJitInstruction,
    operations: readonly OperationIR[],
  ): void {
    if (this.fn !== undefined || this.binding.host !== true || this.omitStateBarriers) return;
    const liveOps: OperationIR[] = [];
    for (const op of operations) {
      if (!this.deadOps.has(op)) liveOps.push(op);
    }
    let k = 0;
    while (k < liveOps.length && liveOps[k]!.kind === 'constant') k++;
    const callOp = liveOps[k];
    const ifOp = liveOps[k + 1];
    if (
      callOp?.kind !== 'callValue' ||
      callOp.args.length !== 0 ||
      callOp.type.kind !== 'bool' ||
      ifOp?.kind !== 'if' ||
      ifOp.condition !== callOp.result ||
      ifOp.yes.operations.at(-1)?.kind !== 'redirect'
    ) {
      return;
    }
    const compiled = this.resolveFunction?.(callOp.name);
    if (
      compiled?.fn === undefined ||
      compiled.fn.params.length !== 0 ||
      compiled.fn.returns?.kind !== 'bool'
    ) {
      return;
    }
    let guardParts: FrameLine | undefined;
    let guardReadSlots: Set<number>;
    const inlined = this.compilePureBoolGuard(compiled.fn);
    if (inlined !== undefined) {
      guardParts = inlined.parts;
      guardReadSlots = inlined.readSlots;
    } else {
      const guardBody = compiled.body;
      if (
        guardBody.writeStates.size !== 0 ||
        guardBody.readMemories.size !== 0 ||
        guardBody.writeMemories.size !== 0 ||
        guardBody.hasHostCall ||
        guardBody.stateCalls.size !== 0 ||
        guardBody.usesTime
      ) {
        return;
      }
      guardReadSlots = new Set<number>();
      for (const name of guardBody.readStates) {
        const slot = this.binding.states.get(name);
        if (!validIndex(slot)) return;
        guardReadSlots.add(slot);
      }
      guardParts = undefined;
    }

    let fastInst: Instruction;
    try {
      fastInst = new Instruction(
        this.binding,
        this.capture,
        this.resistorSlot,
        this.resolveFunction,
        undefined,
        true,
      ).compile({
        pc: instruction.pc,
        nextPc: instruction.nextPc,
        body: { operations: [...liveOps.slice(0, k), ...ifOp.yes.operations] },
      });
    } catch (error) {
      if (error === unsupported) return;
      throw error;
    }

    if (
      fastInst.hasHostCall ||
      fastInst.stateCalls.size !== 0 ||
      fastInst.readMemories.size !== 0 ||
      fastInst.writeMemories.size !== 0 ||
      fastInst.isolated ||
      fastInst.stop ||
      fastInst.guard.length !== 0 ||
      fastInst.suffix.length !== 0 ||
      fastInst.exitLabel !== undefined ||
      regionReadsState(ifOp.yes, this.binding.pc.name)
    ) {
      return;
    }
    const blocked = this.binding.entryBlockedStates;
    if (blocked !== undefined && blocked.size > 0) {
      for (const name of fastInst.writeStates) {
        if (blocked.has(name)) return;
      }
    }

    this.guardedFastPath = Object.freeze({
      guardName: callOp.name,
      guardReadSlots,
      guardParts,
      guardTarget: compiled.target,
      fast: fastInst,
    });
  }

  private compilePureBoolGuard(
    fn: DirectFunctionIR,
    depth = 0,
    active = new Set<string>(),
  ): { parts: FrameLine; readSlots: Set<number> } | undefined {
    const MAX_GUARD_CHARS = 2_500;
    if (fn.params.length !== 0 || fn.returns?.kind !== 'bool' || depth > 3 || active.has(fn.name)) {
      return undefined;
    }
    const nextActive = new Set(active);
    nextActive.add(fn.name);

    type GuardPart = string | FrameOperand;
    const readSlots = new Set<number>();

    const partLen = (parts: readonly GuardPart[]): number => {
      let total = 0;
      for (const part of parts)
        total += typeof part === 'string' ? part.length : part.source.length;
      return total;
    };

    const mergeParts = (
      ...groups: (readonly GuardPart[] | GuardPart)[]
    ): GuardPart[] | undefined => {
      const out: GuardPart[] = [];
      let len = 0;
      const push = (part: GuardPart): boolean => {
        const l = typeof part === 'string' ? part.length : part.source.length;
        len += l;
        if (len > MAX_GUARD_CHARS) return false;
        if (typeof part === 'string' && out.length > 0 && typeof out[out.length - 1] === 'string') {
          out[out.length - 1] = (out[out.length - 1] as string) + part;
        } else {
          out.push(part);
        }
        return true;
      };
      for (const group of groups) {
        if (Array.isArray(group)) {
          for (const item of group) if (!push(item)) return undefined;
        } else {
          if (!push(group as GuardPart)) return undefined;
        }
      }
      return out;
    };

    const ensureBool = (
      parts: readonly GuardPart[],
      guaranteed: boolean,
    ): GuardPart[] | undefined => {
      if (guaranteed) return [...parts];
      if (parts.length === 1 && typeof parts[0] !== 'string') {
        const op = parts[0]!;
        return mergeParts('(typeof ', op, ' === "boolean" ? ', op, ' : H.checkBoolean(', op, '))');
      }
      return mergeParts('H.checkBoolean(', parts, ')');
    };

    const lowerPureOp = (
      op: OperationIR,
      values: Map<number, GuardPart[]>,
      boolValues: Set<number>,
    ): boolean => {
      if (!('result' in op)) return false;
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
          const lit = this.literal(c.kind === 'enum' ? c.member : c.value);
          if (lit.length > MAX_GUARD_CHARS) return false;
          if (c.kind === 'bool') boolValues.add(op.result);
          values.set(op.result, [lit]);
          return true;
        }
        case 'read': {
          if (op.resource === 'state') {
            const slot = this.binding.states.get(op.name);
            if (!validIndex(slot)) return false;
            readSlots.add(slot);
            values.set(op.result, [{ kind: 'state', slot, source: `S[${slot}]` }]);
            return true;
          }
          if (op.resource === 'const') {
            const constant = this.bindingConstant(op.name);
            if (
              constant === undefined ||
              (typeof constant !== 'number' &&
                typeof constant !== 'boolean' &&
                typeof constant !== 'string')
            ) {
              return false;
            }
            const lit = this.literal(constant);
            if (lit.length > MAX_GUARD_CHARS) return false;
            if (typeof constant === 'boolean') boolValues.add(op.result);
            values.set(op.result, [lit]);
            return true;
          }
          return false;
        }
        case 'unary': {
          const operator = unary[op.operator];
          const val = values.get(op.value);
          if (!operator || !val) return false;
          const expr = mergeParts(`(${operator}`, val, ')');
          if (!expr) return false;
          if (op.operator === 'not') boolValues.add(op.result);
          values.set(op.result, expr);
          return true;
        }
        case 'binary': {
          const operator = binary[op.operator];
          const left = values.get(op.left);
          const right = values.get(op.right);
          if (!operator || !left || !right) return false;
          let expr: GuardPart[] | undefined;
          if (op.operator === 'shiftRightUnsigned') {
            expr = mergeParts('H.shr(', left, ',', right, ')');
          } else if (op.operator === 'bitAnd' && right.length === 1 && right[0] === '255') {
            expr = mergeParts('H.u8(', left, ')');
          } else {
            expr = mergeParts('(', left, ` ${operator} `, right, ')');
          }
          if (!expr) return false;
          if (comparisons.has(op.operator)) boolValues.add(op.result);
          values.set(op.result, expr);
          return true;
        }
        case 'numeric': {
          if (!numeric.has(op.builtin)) return false;
          const groups: (readonly GuardPart[] | GuardPart)[] = [];
          const owner = predicates.has(op.builtin) ? 'Number' : 'Math';
          groups.push(`${owner}.${op.builtin}(`);
          for (let i = 0; i < op.args.length; i++) {
            const arg = values.get(op.args[i]!);
            if (!arg) return false;
            if (i > 0) groups.push(',');
            groups.push(arg);
          }
          groups.push(')');
          const expr = mergeParts(...groups);
          if (!expr) return false;
          if (predicates.has(op.builtin)) boolValues.add(op.result);
          values.set(op.result, expr);
          return true;
        }
        case 'and':
        case 'or': {
          const left = values.get(op.left);
          if (!left) return false;
          const checkedLeft = ensureBool(left, boolValues.has(op.left));
          if (!checkedLeft) return false;
          const right = lowerValueRegion(op.right, values, boolValues);
          if (!right) return false;
          const checkedRight = ensureBool(right.parts, right.isBool);
          if (!checkedRight) return false;
          const expr = mergeParts(
            '(',
            checkedLeft,
            op.kind === 'and' ? ' && ' : ' || ',
            checkedRight,
            ')',
          );
          if (!expr) return false;
          boolValues.add(op.result);
          values.set(op.result, expr);
          return true;
        }
        case 'select': {
          const cond = values.get(op.condition);
          if (!cond) return false;
          const checkedCond = ensureBool(cond, boolValues.has(op.condition));
          if (!checkedCond) return false;
          const yes = lowerValueRegion(op.yes, values, boolValues);
          const no = yes ? lowerValueRegion(op.no, values, boolValues) : undefined;
          if (!yes || !no) return false;
          if (op.type.kind === 'bool' && no.parts.length === 1 && no.parts[0] === 'false') {
            const checkedYes = ensureBool(yes.parts, yes.isBool);
            if (!checkedYes) return false;
            const expr = mergeParts('(', checkedCond, ' && ', checkedYes, ')');
            if (!expr) return false;
            boolValues.add(op.result);
            values.set(op.result, expr);
            return true;
          }
          if (op.type.kind === 'bool' && yes.parts.length === 1 && yes.parts[0] === 'true') {
            const checkedNo = ensureBool(no.parts, no.isBool);
            if (!checkedNo) return false;
            const expr = mergeParts('(', checkedCond, ' || ', checkedNo, ')');
            if (!expr) return false;
            boolValues.add(op.result);
            values.set(op.result, expr);
            return true;
          }
          const expr = mergeParts('(', checkedCond, ' ? ', yes.parts, ' : ', no.parts, ')');
          if (!expr) return false;
          if (op.type.kind === 'bool' && yes.isBool && no.isBool) boolValues.add(op.result);
          values.set(op.result, expr);
          return true;
        }
        case 'callValue': {
          if (op.args.length !== 0 || op.type.kind !== 'bool') return false;
          const sub = this.resolveFunction?.(op.name);
          if (
            sub?.fn === undefined ||
            sub.fn.params.length !== 0 ||
            sub.fn.returns?.kind !== 'bool'
          ) {
            return false;
          }
          const subRes = this.compilePureBoolGuard(sub.fn, depth + 1, nextActive);
          if (!subRes) return false;
          for (const s of subRes.readSlots) readSlots.add(s);
          boolValues.add(op.result);
          values.set(op.result, [...subRes.parts]);
          return partLen(subRes.parts) <= MAX_GUARD_CHARS;
        }
        default:
          return false;
      }
    };

    const lowerValueRegion = (
      vr: ValueRegionIR,
      outerValues: ReadonlyMap<number, GuardPart[]>,
      outerBools: ReadonlySet<number>,
    ): { parts: GuardPart[]; isBool: boolean } | undefined => {
      const k = vr.type.kind;
      if (k !== 'number' && k !== 'bool' && k !== 'string' && k !== 'enum') return undefined;
      const ops = vr.body.operations;
      const last = ops[ops.length - 1];
      if (last?.kind !== 'yield') return undefined;
      const values = new Map(outerValues);
      const boolValues = new Set(outerBools);
      for (let i = 0; i < ops.length - 1; i++) {
        if (!lowerPureOp(ops[i]!, values, boolValues)) return undefined;
      }
      const res = values.get(last.value);
      if (!res) return undefined;
      return { parts: res, isBool: boolValues.has(last.value) };
    };

    const lowerBlock = (
      ops: readonly OperationIR[],
      outerValues: ReadonlyMap<number, GuardPart[]>,
      outerBools: ReadonlySet<number>,
    ): GuardPart[] | undefined => {
      const values = new Map(outerValues);
      const boolValues = new Set(outerBools);
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        if (op.kind === 'returnValue') {
          const res = values.get(op.value);
          if (!res) return undefined;
          return ensureBool(res, boolValues.has(op.value));
        }
        if (op.kind === 'if') {
          const cond = values.get(op.condition);
          if (!cond) return undefined;
          const checkedCond = ensureBool(cond, boolValues.has(op.condition));
          if (!checkedCond) return undefined;
          const yesParts = lowerBlock(op.yes.operations, values, boolValues);
          if (!yesParts) return undefined;
          const noParts =
            op.no !== undefined
              ? lowerBlock(op.no.operations, values, boolValues)
              : lowerBlock(ops.slice(i + 1), values, boolValues);
          if (!noParts) return undefined;
          return mergeParts('(', checkedCond, ' ? ', yesParts, ' : ', noParts, ')');
        }
        if (!lowerPureOp(op, values, boolValues)) return undefined;
      }
      return undefined;
    };

    const parts = lowerBlock(fn.body.operations, new Map(), new Set());
    if (!parts || partLen(parts) > MAX_GUARD_CHARS) return undefined;
    return { parts: Object.freeze(parts), readSlots };
  }
}

function regionReadsState(region: RegionIR, name: string): boolean {
  for (const op of region.operations) {
    if (op.kind === 'read' && op.resource === 'state' && op.name === name) return true;
    if (op.kind === 'if') {
      if (regionReadsState(op.yes, name)) return true;
      if (op.no !== undefined && regionReadsState(op.no, name)) return true;
    } else if (op.kind === 'match') {
      for (const arm of op.arms) {
        if (regionReadsState(arm.body, name)) return true;
      }
      if (op.otherwise !== undefined && regionReadsState(op.otherwise, name)) return true;
    } else if (op.kind === 'loop') {
      if (regionReadsState(op.body, name)) return true;
    } else if (op.kind === 'select') {
      if (regionReadsState(op.yes.body, name) || regionReadsState(op.no.body, name)) return true;
    } else if (op.kind === 'and' || op.kind === 'or') {
      if (regionReadsState(op.right.body, name)) return true;
    }
  }
  return false;
}
