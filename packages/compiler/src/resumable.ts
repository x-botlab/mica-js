import type { InputPath, OperationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import { analyzeBody } from './analysis.js';
import type { BodyAnalysis } from './analysis.js';
import type { Node } from './analysis.js';
import { proveBurstProcessLoop, proveProcessBatchLoop } from './batch.js';
import type {
  BurstProcessPhase,
  BurstProcessPlan,
  BurstProcessProof,
  ProcessBatchPlan,
} from './batch.js';
import { Emitter, local, value } from './compiler.js';
import { compileSynchronousBody, type SynchronousProgram } from './synchronous.js';
import { createEnum, runtimeHelpers } from './values.js';
import { RESUMABLE_RECEIVE, RESUMABLE_TICKS } from './types.js';
import type {
  GeneratedPosition,
  InternalGraph,
  ResumableCompileOptions,
  ResumableProgram,
} from './types.js';

import { appendLines } from './direct-jit/helpers.js';

const unsupported = Symbol('unsupported resumable body');

/** Generated-block terminator. A suspended block records its own pc before returning. */
type Term =
  | { readonly kind: 'jump'; readonly to: number }
  | { readonly kind: 'branch'; readonly test: string; readonly yes: number; readonly no: number }
  | { readonly kind: 'suspend' }
  | { readonly kind: 'done' };

interface Block {
  readonly id: number;
  readonly code: string[];
  term?: Term;
}

interface LoopContext {
  readonly breakTo?: number;
  readonly continueTo?: number;
}

/** `const v3 = ...` becomes `v3 = ...`; every v/l slot is declared once per body. */
const declaredSlot = /^(\s*)(?:const|let) (v\d+|l\d+)( = |;)/;

/**
 * Compiles a process body into one plain function with an explicit pc and a reused
 * local frame. Every suspension returns a boolean instead of yielding a signal object.
 * The body is admitted only as a whole: a shape outside the supported set rejects the
 * program, so the caller keeps its generator body for that process.
 */
export function compileResumableBody(
  region: RegionIR,
  options: ResumableCompileOptions = {},
): ResumableProgram | undefined {
  const allowCalls = options.resolveFunction !== undefined;
  if (!pureValueRegions(region, allowCalls)) return undefined;
  try {
    return new ResumableEmitter(analyzeBody(region, options, false), options, false).compileMachine(
      region,
    );
  } catch {
    // Unsupported shapes and any internal gap fall back to the generator whole.
    return undefined;
  }
}

class ResumableEmitter extends Emitter {
  private readonly blocks: Block[] = [];
  private readonly slots = new Map<string, number>();
  /** Fixed resources in first-use order; the frame binds them once per instance. */
  private readonly resources: [string, string][] = [];
  private readonly resourceIndex = new Map<string, number>();
  private readonly calleePrograms: SynchronousProgram[] = [];
  private readonly calleeIndex = new Map<string, number>();
  private current: Block | undefined;
  private graph: InternalGraph | undefined;
  private batchOrdinals: Map<OperationIR, number> | undefined;
  private batchLoops: (ProcessBatchPlan | undefined)[] | undefined;
  private burstLoops: BurstProcessPlan[] | undefined;
  private resumeBlocks: Map<OperationIR, number> | undefined;
  private readonly batchEnabled: boolean;
  private readonly burstEnabled: boolean;
  private readonly bindResourcesEnabled: boolean;
  private readonly resolveFunction: ((name: string) => RegionIR | undefined) | undefined;
  private readonly allowCalls: boolean;

  constructor(analysis: BodyAnalysis, options: ResumableCompileOptions, captureMetadata: boolean) {
    super(analysis, options, captureMetadata);
    this.batchEnabled = options.batchLoops === true;
    this.burstEnabled = options.burstLoops === true;
    this.bindResourcesEnabled = options.bindResources === true;
    this.resolveFunction = options.resolveFunction;
    this.allowCalls = options.resolveFunction !== undefined;
    if (options.bindResources) {
      this.bindingFor = (kind, name) => this.bindResource(kind, name);
      if (options.directResources) {
        this.directBindingFor = (kind, name) =>
          kind === 'const' || kind === 'property' ? undefined : this.bindResourceIndex(kind, name);
      }
      this.hoistConstResistors = options.hoistConstResistors === true;
    }
  }

  private compileCallee(name: string): number {
    const existing = this.calleeIndex.get(name);
    if (existing !== undefined) return existing;
    const body = this.resolveFunction?.(name);
    if (body === undefined) throw unsupported;
    const program = compileSynchronousBody(body, {
      bindResources: this.bindResourcesEnabled,
      directResources: this.directBindingFor !== undefined,
      hoistConstResistors: this.hoistConstResistors,
      ...(this.resolveFunction !== undefined ? { resolveFunction: this.resolveFunction } : {}),
    });
    if (program === undefined) throw unsupported;
    const index = this.calleePrograms.push(program) - 1;
    this.calleeIndex.set(name, index);
    return index;
  }

  protected override emitOperation(
    operation: OperationIR,
    path: InputPath,
    position: GeneratedPosition | undefined,
    output?: { slot: string; label: string },
  ): void {
    if (operation.kind === 'call' || operation.kind === 'callValue') {
      const index = this.compileCallee(operation.name);
      const args = operation.args.map((argument) => this.argument(argument)).join(', ');
      const callExpr = args.length > 0 ? `FN[${index}]([${args}])` : `FN[${index}]()`;
      if (operation.kind === 'callValue')
        this.line(`const ${value(operation.result)} = ${callExpr};`);
      else this.line(`${callExpr};`);
      return;
    }
    super.emitOperation(operation, path, position, output);
  }

  private bindResourceIndex(kind: 'pin' | 'state' | 'memory', name: string): number {
    const key = `${kind}\0${name}`;
    let index = this.resourceIndex.get(key);
    if (index === undefined) {
      index = this.resources.push([kind, name]) - 1;
      this.resourceIndex.set(key, index);
    }
    return index;
  }

  private bindResource(kind: 'pin' | 'state' | 'memory', name: string): string {
    return `R[${this.bindResourceIndex(kind, name)}]`;
  }

  compileMachine(region: RegionIR): ResumableProgram {
    // The graph getter builds the control-flow graph and assigns every node's resume
    // block; the liveness of those resume blocks is the frame contract used below.
    this.graph = this.analysis.graph;
    if (this.batchEnabled) {
      this.batchOrdinals = new Map();
      for (const operation of region.operations)
        if (operation.kind === 'while') this.batchOrdinals.set(operation, this.batchOrdinals.size);
      this.batchLoops = new Array<ProcessBatchPlan | undefined>(this.batchOrdinals.size);
      this.resumeBlocks = new Map();
    }
    if (this.burstEnabled) {
      this.burstLoops = [];
      this.resumeBlocks ??= new Map();
    }
    for (const node of this.analysis.nodes)
      if ('result' in node.operation) this.types.set(node.operation.result, node.operation.type);
    const entry = this.reserve();
    const done = this.reserve();
    this.blocks[done]!.term = { kind: 'done' };
    const start = this.buildRegion(region, done, {}, []);
    this.blocks[entry]!.term = { kind: 'jump', to: start };
    const locals = [...this.locals()].sort();
    const specsCapture =
      this.resources.length > 0 ? this.capture(Object.freeze(this.resources.slice())) : undefined;
    const calleesCapture =
      this.calleePrograms.length > 0
        ? this.capture(Object.freeze(this.calleePrograms.slice()))
        : undefined;
    const directLines =
      specsCapture === undefined
        ? []
        : this.directBindingFor !== undefined
          ? [
              `const R = (F.resources ??= host.bind(${specsCapture}));`,
              `const D = F.direct === undefined ? (F.direct = host.bindDirect?.(${specsCapture}) ?? null) : F.direct;`,
              'const DS = D?.states, DSI = D?.stateIndices, DST = D?.stateSlots, SD = D?.stateDirty, SDP = D?.stateDirtyPending, VE = D?.versionEpoch, DP = D?.pins, DPS = D?.pinSlots, DM = D?.deferred, MB = D?.memoryBytes, MV = D?.memoryViews, ML = D?.memoryLengths, MS = D?.memorySlots, MC = D?.memoryCodeMask;',
            ]
          : [`const R = (F.resources ??= host.bind(${specsCapture}));`];
    const lines = [
      'function resumableBody(host, args = [], reaction, F) {',
      ...(locals.length ? [`let ${locals.join(', ')};`] : []),
      ...directLines,
      ...(calleesCapture !== undefined
        ? [`const FN = (F.callees ??= ${calleesCapture}.map((program) => program.bind(host)));`]
        : []),
      ...(this.constIntentCount > 0
        ? [`const CI = (F.constIntents ??= new Array(${this.constIntentCount}).fill(undefined));`]
        : []),
      'let pc = F.pc;',
      'for (;;) {',
      'switch (pc) {',
    ];
    for (const block of this.blocks) {
      lines.push(`case ${block.id}: {`);
      for (const line of block.code) lines.push(line);
      appendLines(lines, terminator(block));
      lines.push('}');
    }
    lines.push('default: throw new TypeError("Unknown resumable continuation");', '}', '}', '}');
    const source = lines.join('\n');
    const constants = Object.freeze(this.constants.slice());
    // Only compiler-owned templates enter Function; all IR constants are captured data.
    const factory = new Function('C', 'H', `"use strict"; return (${source});`) as (
      constants: readonly unknown[],
      helpers: typeof runtimeHelpers,
    ) => ResumableProgram['run'];
    return Object.freeze({
      run: factory(constants, runtimeHelpers),
      slotCount: this.slots.size,
      blocks: this.blocks.length,
      start: 0,
      ...(this.batchLoops !== undefined ? { batchLoops: Object.freeze([...this.batchLoops]) } : {}),
      ...(this.burstLoops !== undefined && this.burstLoops.length > 0
        ? { burstLoops: Object.freeze([...this.burstLoops]) }
        : {}),
    });
  }

  private locals(): Set<string> {
    const names = new Set<string>();
    for (const node of this.analysis.nodes) {
      const operation = node.operation;
      if ('result' in operation) names.add(value(operation.result));
      if (
        operation.kind === 'local' ||
        operation.kind === 'localRead' ||
        operation.kind === 'localWrite'
      )
        names.add(`l${operation.local}`);
    }
    return names;
  }

  private buildRegion(
    region: RegionIR,
    cont: number,
    context: LoopContext,
    path: InputPath,
    entry?: number,
  ): number {
    this.current = undefined;
    let next = cont;
    let chunks: string[][] = [];
    for (let index = region.operations.length - 1; index >= 0; index--) {
      const operation = region.operations[index]!;
      const operationPath: InputPath = [...path, 'operations', index];
      if (inlineable(operation, this.analysis, this.allowCalls)) {
        chunks.unshift(this.emitStraight(operation, operationPath));
        continue;
      }
      next = this.flush(chunks, next);
      chunks = [];
      next = this.buildControl(operation, next, context, operationPath);
    }
    if (entry !== undefined) {
      if (chunks.length) {
        const block = this.blocks[entry]!;
        for (const chunk of chunks) appendLines(block.code, chunk);
        block.term = { kind: 'jump', to: next };
      } else if (entry !== next) this.blocks[entry]!.term = { kind: 'jump', to: next };
      return entry;
    }
    return this.flush(chunks, next);
  }

  /** Straight-line IR keeps the generator emitter's own code generation. */
  private emitStraight(operation: OperationIR, path: InputPath): string[] {
    const lines = this.lines;
    const indent = this.indent;
    this.lines = [];
    this.indent = 0;
    let emitted: string[];
    try {
      super.operation(operation, path);
      emitted = this.lines;
    } finally {
      this.lines = lines;
      this.indent = indent;
    }
    return hoist(emitted);
  }

  private flush(chunks: string[][], next: number): number {
    if (!chunks.length) return next;
    const block = this.open();
    for (const chunk of chunks) appendLines(block.code, chunk);
    this.current = undefined;
    block.term = { kind: 'jump', to: next };
    return block.id;
  }

  private buildControl(
    operation: OperationIR,
    cont: number,
    context: LoopContext,
    path: InputPath,
  ): number {
    switch (operation.kind) {
      case 'if': {
        const yes = this.reserve();
        const no = operation.no ? this.reserve() : cont;
        const block = this.open();
        block.term = {
          kind: 'branch',
          test: this.boolTest(operation.condition),
          yes,
          no,
        };
        this.current = undefined;
        this.buildRegion(operation.yes, cont, context, [...path, 'yes'], yes);
        if (operation.no) this.buildRegion(operation.no, cont, context, [...path, 'no'], no);
        return block.id;
      }
      case 'match': {
        const otherwise = operation.otherwise ? this.reserve() : cont;
        let target = otherwise;
        for (let index = operation.arms.length - 1; index >= 0; index--) {
          const arm = operation.arms[index]!;
          const body = this.reserve();
          this.buildRegion(arm.body, cont, context, [...path, 'arms', index, 'body'], body);
          const pattern = arm.pattern;
          const constant =
            pattern.kind === 'none'
              ? null
              : pattern.kind === 'enum'
                ? createEnum(pattern.name, pattern.member)
                : pattern.value;
          const block = this.open();
          block.term = {
            kind: 'branch',
            test: `H.equalValues(${value(operation.value)}, ${this.capture(constant)})`,
            yes: body,
            no: target,
          };
          this.current = undefined;
          target = block.id;
        }
        if (operation.otherwise)
          this.buildRegion(operation.otherwise, cont, context, [...path, 'otherwise'], otherwise);
        return target;
      }
      case 'while': {
        const ordinal = this.batchOrdinals?.get(operation);
        const proof =
          ordinal === undefined ? undefined : proveProcessBatchLoop(this.analysis, operation);
        const burstProof = this.burstEnabled
          ? proveBurstProcessLoop(this.analysis, operation)
          : undefined;
        const test = this.reserve();
        const body = this.buildRegion(operation.body, test, { breakTo: cont, continueTo: test }, [
          ...path,
          'body',
        ]);
        this.fillTest(test, operation.test, [...path, 'test'], (slot) => ({
          kind: 'branch',
          test: this.valueRegionIsBoolean(operation.test)
            ? slot
            : `(typeof ${slot} === "boolean" ? ${slot} : H.checkBoolean(${slot}))`,
          yes: body,
          no: cont,
        }));
        if (ordinal !== undefined) {
          const resume = proof === undefined ? undefined : this.resumeBlocks?.get(proof.wait);
          const term = resume === undefined ? undefined : this.blocks[resume]?.term;
          this.batchLoops![ordinal] =
            proof !== undefined && resume !== undefined && term?.kind === 'jump' && term.to === test
              ? Object.freeze({ ...proof.plan, resumeBlock: resume })
              : undefined;
        }
        if (burstProof !== undefined && this.burstLoops !== undefined) {
          const plan = this.finalizeBurstPlan(test, burstProof);
          if (plan !== undefined) this.burstLoops.push(plan);
        }
        return test;
      }
      case 'loop': {
        const burstProof = this.burstEnabled
          ? proveBurstProcessLoop(this.analysis, operation)
          : undefined;
        const head = this.reserve();
        const body = this.buildRegion(operation.body, head, { breakTo: cont, continueTo: head }, [
          ...path,
          'body',
        ]);
        this.blocks[head]!.term = { kind: 'jump', to: body };
        if (burstProof !== undefined && this.burstLoops !== undefined) {
          const plan = this.finalizeBurstPlan(head, burstProof);
          if (plan !== undefined) this.burstLoops.push(plan);
        }
        return head;
      }
      case 'break':
      case 'continue': {
        const target = operation.kind === 'break' ? context.breakTo : context.continueTo;
        if (target === undefined) throw unsupported;
        const block = this.open();
        block.term = { kind: 'jump', to: target };
        this.current = undefined;
        return block.id;
      }
      case 'return':
      case 'returnValue': {
        const block = this.open();
        block.term = { kind: 'done' };
        this.current = undefined;
        return block.id;
      }
      case 'wait': {
        const constDuration = this.analysis.constants.get(operation.duration);
        const durationExpr =
          typeof constDuration === 'number' &&
          Number.isInteger(constDuration) &&
          constDuration >= 0 &&
          constDuration <= 7_200_000_000_000_000
            ? String(constDuration === 0 ? 0 : constDuration)
            : `(typeof ${value(operation.duration)} === "number" && Number.isInteger(${value(operation.duration)}) && ${value(operation.duration)} >= 0 && ${value(operation.duration)} <= 7200000000000000 ? ${value(operation.duration)} : H.checkDuration(${value(operation.duration)}))`;
        const block = this.open();
        const resume = this.resumeBlock(operation);
        block.code.push(
          ...this.save(operation),
          `F.pc = ${resume};`,
          `F.kind = ${RESUMABLE_TICKS};`,
          `F.duration = ${durationExpr};`,
        );
        block.term = { kind: 'suspend' };
        this.current = undefined;
        this.link(resume, cont);
        return block.id;
      }
      case 'receive': {
        const block = this.open();
        const resume = this.resumeBlock(operation);
        block.code.push(
          ...this.save(operation),
          `F.pc = ${resume};`,
          `F.kind = ${RESUMABLE_RECEIVE};`,
          `F.channel = ${this.capture(operation.channel)};`,
        );
        block.term = { kind: 'suspend' };
        this.current = undefined;
        this.link(resume, cont);
        return block.id;
      }
      default:
        throw unsupported;
    }
  }

  /** A while test stays in one block: value regions cannot suspend. */
  private fillTest(
    entry: number,
    region: ValueRegionIR,
    path: InputPath,
    term: (slot: string) => Term,
  ): void {
    const block = this.blocks[entry]!;
    const slot = `condition${this.serial++}`;
    const lines = this.lines;
    const indent = this.indent;
    this.lines = block.code;
    this.indent = 0;
    try {
      this.line(`let ${slot};`);
      this.valueRegion(region, slot, path);
    } finally {
      this.lines = lines;
      this.indent = indent;
    }
    this.current = undefined;
    block.term = term(slot);
  }

  private finalizeBurstPlan(
    loopHeaderBlock: number,
    proof: BurstProcessProof,
  ): BurstProcessPlan | undefined {
    const phases: BurstProcessPhase[] = [];
    let allConst = true;
    let cyclePs = 0;
    let minPhasePs = Infinity;
    for (const entry of proof.waits) {
      const resumeBlock = this.resumeBlocks?.get(entry.wait);
      if (resumeBlock === undefined) return undefined;
      phases.push(Object.freeze({ resumeBlock, durationPs: entry.durationPs }));
      if (entry.durationPs > 0) {
        cyclePs += entry.durationPs;
        if (entry.durationPs < minPhasePs) minPhasePs = entry.durationPs;
      } else {
        allConst = false;
      }
    }
    if (phases.length === 0) return undefined;
    return Object.freeze({
      loopHeaderBlock,
      phases: Object.freeze(phases),
      cyclePs: allConst ? cyclePs : 0,
      minPhasePs: minPhasePs === Infinity ? 0 : minPhasePs,
      fixedCadence: proof.fixedCadence,
      writtenPins: proof.writtenPins,
      writtenStates: proof.writtenStates,
      readMemories: proof.readMemories,
      writtenMemories: proof.writtenMemories,
      readsPins: proof.readsPins,
    });
  }

  /** First block after a suspension: restore live slots, then continue. */
  private resumeBlock(operation: OperationIR): number {
    const id = this.reserve();
    this.resumeBlocks?.set(operation, id);
    const block = this.blocks[id]!;
    const node = this.analysis.byOperation.get(operation)!;
    const result = 'result' in operation ? value(operation.result) : undefined;
    for (const key of this.liveIn(node)) {
      if (key === result) continue;
      block.code.push(`${this.slotName(key)} = F.slots[${this.slot(key)}];`);
    }
    if (result) block.code.push(`${result} = F.value;`);
    return id;
  }

  private link(resume: number, cont: number): void {
    this.blocks[resume]!.term = { kind: 'jump', to: cont };
  }

  private save(operation: OperationIR): string[] {
    const node = this.analysis.byOperation.get(operation)!;
    const result = 'result' in operation ? value(operation.result) : undefined;
    const lines: string[] = [];
    for (const key of this.liveIn(node)) {
      if (key === result) continue;
      lines.push(`F.slots[${this.slot(key)}] = ${this.slotName(key)};`);
    }
    return lines;
  }

  /** Slots crossing this suspension; arguments and reaction frames are re-supplied. */
  private liveIn(node: Node): string[] {
    if (node.resumeBlock === undefined) throw unsupported;
    const graph = (this.graph ??= this.analysis.graph);
    return graph.blocks[node.resumeBlock]!.liveIn.filter(
      (key) => key.startsWith('value:') || key.startsWith('local:'),
    );
  }

  private slotName(key: string): string {
    const separator = key.indexOf(':');
    const id = Number(key.slice(separator + 1));
    if (!Number.isSafeInteger(id) || id < 0) throw unsupported;
    return key.startsWith('value:') ? value(id) : local(id);
  }

  private slot(key: string): number {
    const existing = this.slots.get(key);
    if (existing !== undefined) return existing;
    const index = this.slots.size;
    this.slots.set(key, index);
    return index;
  }

  private reserve(): number {
    const block: Block = { id: this.blocks.length, code: [] };
    this.blocks.push(block);
    return block.id;
  }

  private open(): Block {
    if (this.current) return this.current;
    const block: Block = { id: this.blocks.length, code: [] };
    this.blocks.push(block);
    this.current = block;
    return block;
  }
}

function hoist(emitted: readonly string[]): string[] {
  const lines: string[] = [];
  for (const raw of emitted) {
    const match = declaredSlot.exec(raw);
    if (!match) {
      lines.push(raw);
      continue;
    }
    // The slot is declared once at function scope; keep only the assignment.
    if (match[3] === ';') continue;
    lines.push(`${match[1]}${match[2]}${match[3]}${raw.slice(match[0].length)}`);
  }
  return lines;
}

function terminator(block: Block): string[] {
  const term = block.term;
  if (!term) throw unsupported;
  switch (term.kind) {
    case 'jump':
      return [`pc = ${term.to};`, 'break;'];
    case 'branch':
      return [`if (${term.test}) pc = ${term.yes};`, `else pc = ${term.no};`, 'break;'];
    case 'suspend':
      // The suspending block already recorded its own resume pc in `F.pc`.
      return ['return true;'];
    case 'done':
      return ['F.pc = 0;', 'return false;'];
    default:
      throw unsupported;
  }
}

const control = new Set<OperationIR['kind']>([
  'if',
  'match',
  'while',
  'loop',
  'break',
  'continue',
  'return',
  'returnValue',
  'wait',
  'receive',
]);

/** Suspension and termination shapes this emitter does not model; they reject the body. */
const rejected = new Set<OperationIR['kind']>([
  'elapse',
  'waitUntil',
  'redirect',
  'debugTrap',
  'stop',
  'yield',
]);

function isRejected(kind: OperationIR['kind'], allowCalls: boolean): boolean {
  if (!allowCalls && (kind === 'call' || kind === 'callValue')) return true;
  return rejected.has(kind);
}

/**
 * Whether one machine block can carry this statement as plain JavaScript.
 *
 * Only control flow whose subtree has no suspension point fuses, because a suspension is
 * what actually ends an inline fragment; without one both forms are observably equal.
 */
function inlineable(operation: OperationIR, analysis: BodyAnalysis, allowCalls: boolean): boolean {
  switch (operation.kind) {
    case 'if':
    case 'match':
    case 'while':
    case 'loop':
      return fusable(operation, analysis, false, allowCalls);
    default:
      // `break`, `continue`, `return` and `returnValue` keep their own machine blocks.
      return !control.has(operation.kind) && !isRejected(operation.kind, allowCalls);
  }
}

/**
 * Fused control-flow shapes. `guarded` marks a position under a fused `if`/`match`,
 * where a source `break`/`continue` would leave the structured statement rather than the
 * machine switch, so it must stay in blocks.
 */
function fusable(
  operation: OperationIR,
  analysis: BodyAnalysis,
  guarded: boolean,
  allowCalls: boolean,
): boolean {
  if (!control.has(operation.kind)) return !isRejected(operation.kind, allowCalls);
  switch (operation.kind) {
    case 'if':
    case 'match':
    case 'while':
    case 'loop': {
      if (analysis.byOperation.get(operation)!.suspends) return false;
      switch (operation.kind) {
        case 'if':
          return (
            fusableRegion(operation.yes, analysis, true, allowCalls) &&
            (operation.no === undefined || fusableRegion(operation.no, analysis, true, allowCalls))
          );
        case 'match':
          return (
            operation.arms.every((arm) => fusableRegion(arm.body, analysis, true, allowCalls)) &&
            (operation.otherwise === undefined ||
              fusableRegion(operation.otherwise, analysis, true, allowCalls))
          );
        case 'while':
          return (
            fusableRegion(operation.test.body, analysis, true, allowCalls) &&
            fusableRegion(operation.body, analysis, guarded, allowCalls)
          );
        default:
          return fusableRegion(operation.body, analysis, guarded, allowCalls);
      }
    }
    case 'break':
    case 'continue':
      // The nearest enclosing fused loop is the generated `while (true)`.
      return !guarded;
    default:
      // `wait`/`receive` never fuse; `return`/`returnValue` end through the done block.
      return false;
  }
}

function fusableRegion(
  region: RegionIR,
  analysis: BodyAnalysis,
  guarded: boolean,
  allowCalls: boolean,
): boolean {
  return region.operations.every((operation) => fusable(operation, analysis, guarded, allowCalls));
}

/** Whole-body admission also requires suspension-free value regions. */
function pureValueRegions(region: RegionIR, allowCalls: boolean): boolean {
  for (const operation of region.operations) {
    switch (operation.kind) {
      case 'if':
        if (!pureValueRegions(operation.yes, allowCalls)) return false;
        if (operation.no && !pureValueRegions(operation.no, allowCalls)) return false;
        break;
      case 'match':
        for (const arm of operation.arms) if (!pureValueRegions(arm.body, allowCalls)) return false;
        if (operation.otherwise && !pureValueRegions(operation.otherwise, allowCalls)) return false;
        break;
      case 'while':
        if (!pureValueRegion(operation.test.body, allowCalls)) return false;
        if (!pureValueRegions(operation.body, allowCalls)) return false;
        break;
      case 'loop':
        if (!pureValueRegions(operation.body, allowCalls)) return false;
        break;
      case 'and':
      case 'or':
        if (!pureValueRegion(operation.right.body, allowCalls)) return false;
        break;
      case 'select':
        if (
          !pureValueRegion(operation.yes.body, allowCalls) ||
          !pureValueRegion(operation.no.body, allowCalls)
        )
          return false;
        break;
      case 'assert':
        if (operation.message && !pureValueRegion(operation.message.body, allowCalls)) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

function pureValueRegion(region: RegionIR, allowCalls: boolean): boolean {
  for (const operation of region.operations) {
    if (operation.kind === 'yield') continue;
    if (control.has(operation.kind) || isRejected(operation.kind, allowCalls)) return false;
    if (!pureValueRegions({ operations: [operation] }, allowCalls)) return false;
  }
  return true;
}
