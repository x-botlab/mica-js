import type {
  InstructionIR,
  MemoryRefIR,
  OperationIR,
  RegionIR,
  ValueRegionIR,
} from '@mica-js/device-model';
import type { BodyAnalysis } from './analysis.js';

/** Nonnegative safe literal or a number-state name read at each loop test. */
export type BatchLimit =
  | { readonly kind: 'constant'; readonly value: number }
  | { readonly kind: 'state'; readonly name: string };

/** One round's observable effect. A process also waits; a JIT loop redirects to its head. */
export type BatchEffect =
  | { readonly kind: 'advance' }
  | {
      readonly kind: 'fill';
      readonly destination: string;
      readonly destinationBase: number;
      readonly word?: 'le' | 'be';
      /** Original safe integer literal, truncated by the store width. */
      readonly value: number;
    }
  | {
      readonly kind: 'copy';
      readonly source: string;
      readonly sourceBase: number;
      readonly destination: string;
      readonly destinationBase: number;
      readonly word?: 'le' | 'be';
    };

export type BatchScalar =
  number | boolean | { readonly cursorOffset: number; readonly subtractCursor?: true };
export interface BatchOutput {
  readonly channel: string;
  readonly value: BatchScalar;
}

/** Auxiliary write relative to the memory effect and the cursor write. */
export interface BatchStateWrite {
  readonly name: string;
  readonly value: BatchScalar;
  readonly position: 'beforeMemory' | 'beforeCursor' | 'afterCursor';
}

/**
 * Immutable compiler proof for one batch-capable loop. Names remain names: every plan is
 * resolved against the owning instance before use.
 */
export interface BatchPlan {
  readonly cursor: string;
  readonly limit: BatchLimit;
  readonly stepPs: number;
  readonly effect: BatchEffect;
  readonly stateWrites?: readonly BatchStateWrite[];
  readonly outputs?: readonly BatchOutput[];
  /** Effect-key form of the slots this loop reads, for instance admission. */
  readonly reads: readonly string[];
  /** Effect-key form of the slots this loop writes, for instance admission. */
  readonly writes: readonly string[];
}

/** Process plan plus the real `frame.pc` of the tail `ticks` continuation. */
export type ProcessBatchPlan = BatchPlan & { readonly resumeBlock: number };

/** Internal result needed by the resumable emitter to verify its generated blocks. */
export interface ProcessBatchProof {
  readonly plan: BatchPlan;
  readonly wait: Extract<OperationIR, { readonly kind: 'wait' }>;
}

/** One fixed-cadence `wait` phase inside a `BurstProcessPlan`. */
export interface BurstProcessPhase {
  /** Real `frame.pc` of this `wait` resume block in the compiled `ResumableProgram`. */
  readonly resumeBlock: number;
  /** Statically constant positive duration in ps, or 0 when loop-invariant dynamic. */
  readonly durationPs: number;
}

/**
 * Compiler proof for a generic fixed-cadence DDL `process` burst loop (serial/parallel
 * waveform generators, scanline drivers, and multi-phase `wait` loops).
 */
export interface BurstProcessPlan {
  /** Block id of the loop header (`test` for `while`, `head` for `loop`) in `ResumableProgram`. */
  readonly loopHeaderBlock: number;
  /** All `wait` resume blocks belonging to this burst loop body. */
  readonly phases: readonly BurstProcessPhase[];
  /** Sum of constant phase durations across one full loop iteration (0 if any phase is dynamic). */
  readonly cyclePs: number;
  /** Minimum constant phase duration across all phases (0 if all phases are dynamic). */
  readonly minPhasePs: number;
  /** Every `wait` inside the loop has a statically constant or loop-invariant positive cadence. */
  readonly fixedCadence: boolean;
  /** Pin names written via `writeIntent` inside this loop body. */
  readonly writtenPins: readonly string[];
  /** State names written inside this loop body. */
  readonly writtenStates: readonly string[];
  /** Memory names read inside this loop body. */
  readonly readMemories: readonly string[];
  /** Memory names written inside this loop body. */
  readonly writtenMemories: readonly string[];
  /** True when the loop reads any pin, sample, derived value, or calls a helper. */
  readonly readsPins: boolean;
}

export type BurstWaitOp = Extract<OperationIR, { readonly kind: 'wait' | 'elapse' }>;

/** Internal compiler proof returned before `resumeBlock` ids are assigned by the emitter. */
export interface BurstProcessProof {
  readonly waits: readonly {
    readonly wait: BurstWaitOp;
    readonly durationPs: number;
  }[];
  readonly fixedCadence: boolean;
  readonly writtenPins: readonly string[];
  readonly writtenStates: readonly string[];
  readonly readMemories: readonly string[];
  readonly writtenMemories: readonly string[];
  readonly readsPins: boolean;
}

interface Entry {
  readonly operation: OperationIR;
  readonly at: number;
}

const loadKinds = new Set<OperationIR['kind']>([
  'load8',
  'load16le',
  'load16be',
  'load32le',
  'load32be',
  'loadF32le',
  'loadF64le',
]);
const storeKinds = new Set<OperationIR['kind']>([
  'store8',
  'store16le',
  'store16be',
  'store32le',
  'store32be',
  'storeF32le',
  'storeF64le',
]);

/** Direct operations of one region with ordered result definitions. */
class Script {
  readonly entries: Entry[] = [];
  private readonly results = new Map<number, Entry>();
  private duplicate = false;

  addRegion(region: RegionIR, at: number): readonly Entry[] {
    const entries: Entry[] = [];
    for (const operation of region.operations) entries.push(this.add(operation, at++));
    return entries;
  }

  add(operation: OperationIR, at: number): Entry {
    const entry = { operation, at };
    this.entries.push(entry);
    if ('result' in operation) {
      if (this.results.has(operation.result)) this.duplicate = true;
      else this.results.set(operation.result, entry);
    }
    return entry;
  }

  result(id: number, at: number): Entry | undefined {
    const entry = this.results.get(id);
    return entry !== undefined && entry.at < at ? entry : undefined;
  }

  use(entry: Entry): void {
    this.consumed.add(entry);
  }

  private readonly consumed = new Set<Entry>();

  complete(): boolean {
    return (
      !this.duplicate &&
      this.entries.length > 0 &&
      this.entries.every((entry) => this.consumed.has(entry))
    );
  }
}

function numberConstant(script: Script, id: number, at: number): number | undefined {
  const entry = script.result(id, at);
  if (entry === undefined) return undefined;
  const operation = entry.operation;
  if (
    operation.kind === 'constant' &&
    operation.constant.kind === 'number' &&
    operation.type.kind === 'number' &&
    Number.isFinite(operation.constant.value)
  ) {
    script.use(entry);
    return operation.constant.value;
  }
  // DDL keeps a signed literal as one unary node over its unsigned literal.
  if (
    operation.kind === 'unary' &&
    (operation.operator === 'positive' || operation.operator === 'negate') &&
    operation.type.kind === 'number'
  ) {
    const inner = script.result(operation.value, entry.at);
    if (
      inner === undefined ||
      inner.operation.kind !== 'constant' ||
      inner.operation.constant.kind !== 'number' ||
      inner.operation.type.kind !== 'number' ||
      !Number.isFinite(inner.operation.constant.value)
    )
      return undefined;
    script.use(inner);
    script.use(entry);
    return operation.operator === 'negate'
      ? -inner.operation.constant.value
      : inner.operation.constant.value;
  }
  return undefined;
}

function integerConstant(script: Script, id: number, at: number): number | undefined {
  const value = numberConstant(script, id, at);
  return value !== undefined && Number.isSafeInteger(value) ? value : undefined;
}

function cursorRead(script: Script, id: number, at: number, cursor: string): boolean {
  const entry = script.result(id, at);
  if (entry === undefined) return false;
  const operation = entry.operation;
  if (
    operation.kind !== 'read' ||
    operation.resource !== 'state' ||
    operation.type.kind !== 'number' ||
    operation.name !== cursor
  )
    return false;
  script.use(entry);
  return true;
}

function limitValue(
  script: Script,
  id: number,
  at: number,
  cursor: string,
): BatchLimit | undefined {
  const entry = script.result(id, at);
  if (entry === undefined) return undefined;
  const operation = entry.operation;
  if (operation.kind === 'read') {
    if (
      operation.resource !== 'state' ||
      operation.type.kind !== 'number' ||
      operation.name.length === 0 ||
      operation.name === cursor
    )
      return undefined;
    script.use(entry);
    return Object.freeze({ kind: 'state', name: operation.name });
  }
  const value = integerConstant(script, id, at);
  return value !== undefined && value >= 0
    ? Object.freeze({ kind: 'constant', value: value === 0 ? 0 : value })
    : undefined;
}

function condition(
  script: Script,
  id: number,
  at: number,
): { readonly cursor: string; readonly limit: BatchLimit } | undefined {
  const entry = script.result(id, at);
  if (entry === undefined) return undefined;
  const operation = entry.operation;
  if (
    operation.kind !== 'binary' ||
    operation.operator !== 'lessThan' ||
    operation.type.kind !== 'bool'
  )
    return undefined;
  const cursorEntry = script.result(operation.left, entry.at);
  if (cursorEntry === undefined || cursorEntry.operation.kind !== 'read') return undefined;
  const left = cursorEntry.operation;
  if (left.resource !== 'state' || left.type.kind !== 'number' || left.name.length === 0)
    return undefined;
  script.use(cursorEntry);
  const limit = limitValue(script, operation.right, entry.at, left.name);
  if (limit === undefined) return undefined;
  script.use(entry);
  return { cursor: left.name, limit };
}

/** Offset is either `cursor` or `cursor + base`, with a nonnegative safe base. */
function offset(script: Script, id: number, at: number, cursor: string): number | undefined {
  const entry = script.result(id, at);
  if (entry === undefined) return undefined;
  if (cursorRead(script, id, at, cursor)) return 0;
  const operation = entry.operation;
  if (
    operation.kind !== 'binary' ||
    operation.operator !== 'add' ||
    operation.type.kind !== 'number'
  )
    return undefined;
  const fromRight = integerConstant(script, operation.right, entry.at);
  if (
    fromRight !== undefined &&
    fromRight >= 0 &&
    cursorRead(script, operation.left, entry.at, cursor)
  ) {
    script.use(entry);
    return fromRight === 0 ? 0 : fromRight;
  }
  const fromLeft = integerConstant(script, operation.left, entry.at);
  if (
    fromLeft !== undefined &&
    fromLeft >= 0 &&
    cursorRead(script, operation.right, entry.at, cursor)
  ) {
    script.use(entry);
    return fromLeft === 0 ? 0 : fromLeft;
  }
  return undefined;
}

/** A byte or halfword cursor advances by one item, with either operand order. */
function increment(
  script: Script,
  id: number,
  at: number,
  cursor: string,
  width: number,
): Entry | undefined {
  const entry = script.result(id, at);
  if (entry === undefined) return undefined;
  const operation = entry.operation;
  if (
    operation.kind !== 'binary' ||
    operation.operator !== 'add' ||
    operation.type.kind !== 'number'
  )
    return undefined;
  if (
    integerConstant(script, operation.right, entry.at) === width &&
    cursorRead(script, operation.left, entry.at, cursor)
  ) {
    script.use(entry);
    return entry;
  }
  if (
    integerConstant(script, operation.left, entry.at) === width &&
    cursorRead(script, operation.right, entry.at, cursor)
  ) {
    script.use(entry);
    return entry;
  }
  return undefined;
}

function memoryName(memory: MemoryRefIR): string | undefined {
  if (memory.kind !== 'memory' || memory.name.length === 0) return undefined;
  return memory.name;
}

function createPlan(
  cursor: string,
  limit: BatchLimit,
  stepPs: number,
  effect: BatchEffect,
  stateWrites: readonly BatchStateWrite[],
  outputs: readonly BatchOutput[],
): BatchPlan {
  const reads = [`state:${cursor}`];
  if (limit.kind === 'state') reads.push(`state:${limit.name}`);
  if (effect.kind === 'copy') reads.push(`memory:${effect.source}`);
  const writes = [`state:${cursor}`];
  if (effect.kind !== 'advance') writes.push(`memory:${effect.destination}`);
  for (const write of stateWrites) writes.push(`state:${write.name}`);
  for (const output of outputs) writes.push(`channel:${output.channel}`);
  return Object.freeze({
    cursor,
    limit,
    stepPs,
    effect,
    ...(stateWrites.length === 0 ? {} : { stateWrites }),
    ...(outputs.length === 0 ? {} : { outputs }),
    reads: Object.freeze(reads),
    writes: Object.freeze(writes),
  });
}

interface StepShape {
  readonly effect: BatchEffect;
  readonly stepPs: number;
  readonly terminator: OperationIR;
  readonly local: number | undefined;
  readonly stateWrites: readonly BatchStateWrite[];
  readonly outputs: readonly BatchOutput[];
}

function scalar(
  script: Script,
  id: number,
  at: number,
  cursor: string,
  cursorWriteAt: number,
): BatchScalar | undefined {
  const input = script.result(id, at);
  if (input?.operation.kind === 'constant' && input.operation.constant.kind === 'bool') {
    script.use(input);
    return input.operation.constant.value;
  }
  const literal = numberConstant(script, id, at);
  if (literal !== undefined) return literal;
  const expression = input?.operation;
  if (
    input !== undefined &&
    input.at < cursorWriteAt &&
    expression?.kind === 'binary' &&
    expression.operator === 'subtract' &&
    expression.type.kind === 'number'
  ) {
    const base = integerConstant(script, expression.left, input.at);
    if (base !== undefined && cursorRead(script, expression.right, input.at, cursor)) {
      script.use(input);
      return Object.freeze({ cursorOffset: base, subtractCursor: true });
    }
  }
  const cursorOffset = offset(script, id, Math.min(at, cursorWriteAt), cursor);
  return cursorOffset === undefined ? undefined : Object.freeze({ cursorOffset });
}

/**
 * Prove the exact ordered round shared by process tails and JIT loop heads. The caller
 * owns the surrounding test and then checks that the whole script was consumed.
 */
function proveStep(
  script: Script,
  entries: readonly Entry[],
  cursor: string,
  mode: 'process' | 'jit',
  limit: BatchLimit,
  pc?: number,
): StepShape | undefined {
  const last = entries.at(-1);
  if (last === undefined) return undefined;
  let stepPs: number | undefined;
  if (mode === 'process') {
    if (last.operation.kind !== 'wait') return undefined;
    stepPs = integerConstant(script, last.operation.duration, last.at);
  } else {
    if (last.operation.kind !== 'redirect' || pc === undefined) return undefined;
    const target = numberConstant(script, last.operation.target, last.at);
    if (target === undefined || !Object.is(target, pc)) return undefined;
    stepPs = integerConstant(script, last.operation.delay, last.at);
  }
  if (stepPs === undefined || stepPs <= 0) return undefined;
  script.use(last);

  const writes = entries.filter((entry) => entry.operation.kind === 'write');
  const cursorWrites = writes.filter(
    (entry) => entry.operation.kind === 'write' && entry.operation.name === cursor,
  );
  const write = cursorWrites[0];
  if (
    cursorWrites.length !== 1 ||
    write?.operation.kind !== 'write' ||
    write.operation.resource !== 'state'
  )
    return undefined;

  const loads: Entry[] = [];
  const stores: Entry[] = [];
  for (const entry of entries) {
    const kind = entry.operation.kind;
    if (loadKinds.has(kind)) loads.push(entry);
    else if (storeKinds.has(kind)) stores.push(entry);
    else if (kind === 'copyBytes') return undefined;
  }
  const storeKind = stores[0]?.operation.kind;
  const word = storeKind === 'store16le' ? 'le' : storeKind === 'store16be' ? 'be' : undefined;
  const width = word === undefined ? 1 : 2;
  const addition = increment(script, write.operation.value, write.at, cursor, width);
  if (addition === undefined) return undefined;
  script.use(write);

  let effect: BatchEffect;
  let local: number | undefined;
  let memoryAt: number | undefined;
  if (loads.length === 0) {
    if (stores.length === 0) effect = Object.freeze({ kind: 'advance' });
    else if (stores.length === 1) {
      const store = stores[0]!;
      if (
        store.operation.kind !== 'store8' &&
        store.operation.kind !== 'store16le' &&
        store.operation.kind !== 'store16be'
      )
        return undefined;
      const destination = memoryName(store.operation.memory);
      if (destination === undefined) return undefined;
      const destinationBase = offset(script, store.operation.offset, store.at, cursor);
      const value = integerConstant(script, store.operation.value, store.at);
      if (value === undefined || destinationBase === undefined) return undefined;
      script.use(store);
      effect = Object.freeze({
        kind: 'fill',
        destination,
        destinationBase,
        value,
        ...(word === undefined ? {} : { word }),
      });
      memoryAt = store.at;
    } else return undefined;
  } else {
    if (loads.length !== 1 || stores.length !== 1) return undefined;
    const load = loads[0]!;
    const store = stores[0]!;
    const loadOp = load.operation;
    const storeOp = store.operation;
    if (
      !(
        (loadOp.kind === 'load8' && storeOp.kind === 'store8') ||
        (loadOp.kind === 'load16le' && storeOp.kind === 'store16le') ||
        (loadOp.kind === 'load16be' && storeOp.kind === 'store16be')
      ) ||
      load.at >= store.at
    )
      return undefined;
    const source = memoryName(loadOp.memory);
    const destination = memoryName(storeOp.memory);
    if (source === undefined || destination === undefined) return undefined;
    const sourceBase = offset(script, loadOp.offset, load.at, cursor);
    const destinationBase = offset(script, storeOp.offset, store.at, cursor);
    if (sourceBase === undefined || destinationBase === undefined) return undefined;
    script.use(load);

    const valueEntry = script.result(storeOp.value, store.at);
    if (valueEntry === undefined) return undefined;
    if (valueEntry === load) {
      // Inline `store8(dst, ..., load8(src, ...))`; the load is the value.
    } else if (valueEntry.operation.kind === 'localRead') {
      // DDL's canonical `let byte = load8(...)` declares one loop-local initialized from
      // the load and only reads it for the store. No localWrite or outer capture is allowed.
      const localRead = valueEntry.operation;
      const localEntries = entries.filter(
        (entry) => entry.operation.kind === 'local' && entry.operation.local === localRead.local,
      );
      if (localEntries.length !== 1) return undefined;
      const localEntry = localEntries[0]!;
      if (
        localEntry.operation.kind !== 'local' ||
        localEntry.operation.initial !== loadOp.result ||
        localEntry.at <= load.at ||
        localEntry.at >= store.at
      )
        return undefined;
      script.use(localEntry);
      script.use(valueEntry);
      local = localRead.local;
    } else return undefined;
    script.use(store);
    effect = Object.freeze({
      kind: 'copy',
      source,
      sourceBase,
      destination,
      destinationBase,
      ...(word === undefined ? {} : { word }),
    });
    memoryAt = store.at;
  }

  if (memoryAt !== undefined && write.at <= memoryAt) return undefined;
  const stateWrites: BatchStateWrite[] = [];
  for (const entry of writes) {
    if (entry === write) continue;
    const operation = entry.operation;
    if (
      operation.kind !== 'write' ||
      operation.resource !== 'state' ||
      (limit.kind === 'state' && limit.name === operation.name)
    )
      return undefined;
    const value = scalar(script, operation.value, entry.at, cursor, write.at);
    if (value === undefined) return undefined;
    script.use(entry);
    const position =
      entry.at > write.at
        ? 'afterCursor'
        : memoryAt !== undefined && entry.at < memoryAt
          ? 'beforeMemory'
          : 'beforeCursor';
    stateWrites.push(Object.freeze({ name: operation.name, value, position }));
  }
  const outputs: BatchOutput[] = [];
  for (const entry of entries) {
    const operation = entry.operation;
    if (operation.kind !== 'send') continue;
    const value = scalar(script, operation.value, entry.at, cursor, write.at);
    if (value === undefined) return undefined;
    script.use(entry);
    outputs.push(Object.freeze({ channel: operation.channel, value }));
  }
  return Object.freeze({
    effect,
    stepPs,
    terminator: last.operation,
    local,
    stateWrites: Object.freeze(stateWrites),
    outputs: Object.freeze(outputs),
  });
}

function proveProcessTest(
  region: ValueRegionIR,
): { readonly cursor: string; readonly limit: BatchLimit } | undefined {
  if (region.type.kind !== 'bool') return undefined;
  const script = new Script();
  script.addRegion(region.body, 0);
  const last = script.entries.at(-1);
  if (last === undefined || last.operation.kind !== 'yield') return undefined;
  const test = condition(script, last.operation.value, last.at);
  if (test === undefined) return undefined;
  script.use(last);
  return script.complete() ? test : undefined;
}

/**
 * Prove one top-level `while cursor < limit` whose body ends in `await ticks(d)` and is
 * followed by a direct back edge. Rejections leave the existing resumable machine intact.
 */
export function proveProcessBatchLoop(
  analysis: BodyAnalysis,
  operation: Extract<OperationIR, { readonly kind: 'while' }>,
): ProcessBatchProof | undefined {
  try {
    const node = analysis.byOperation.get(operation);
    if (node === undefined) return undefined;
    const testNode = node.children.get('test');
    const bodyNode = node.children.get('body');
    if (testNode === undefined || bodyNode === undefined) return undefined;
    const test = proveProcessTest(operation.test);
    if (test === undefined) return undefined;

    const script = new Script();
    const entries = script.addRegion(operation.body, 0);
    const step = proveStep(script, entries, test.cursor, 'process', test.limit);
    if (step === undefined || !script.complete()) return undefined;
    const wait = step.terminator as Extract<OperationIR, { readonly kind: 'wait' }>;
    const waitNode = analysis.byOperation.get(wait);
    if (waitNode === undefined || waitNode.resumeBlock === undefined) return undefined;

    const graph = analysis.graph;
    const resume = waitNode.resumeBlock;
    const outgoing = graph.edges.filter((edge) => edge.from === resume);
    if (
      outgoing.length !== 1 ||
      outgoing[0]!.kind !== 'resume' ||
      outgoing[0]!.to !== bodyNode.exit
    )
      return undefined;
    const exits = graph.edges.filter((edge) => edge.from === bodyNode.exit);
    if (exits.length !== 1 || exits[0]!.kind !== 'backedge' || exits[0]!.to !== testNode.entry)
      return undefined;

    // A loop-body temporary must be recomputed after the suspension, not restored from
    // the frame. Outer locals remain legitimate live-in slots.
    const bodyResults = new Set<number>();
    const bodyLocals = new Set<number>();
    for (const entry of entries) {
      const value = entry.operation;
      if ('result' in value) bodyResults.add(value.result);
      if (value.kind === 'local' || value.kind === 'localWrite') bodyLocals.add(value.local);
    }
    const live = graph.blocks[resume]!.liveIn;
    for (const key of live) {
      const separator = key.indexOf(':');
      if (separator < 0) continue;
      const id = Number(key.slice(separator + 1));
      if (!Number.isSafeInteger(id)) return undefined;
      if (key.startsWith('value:') && bodyResults.has(id)) return undefined;
      if (key.startsWith('local:') && bodyLocals.has(id)) return undefined;
    }

    // A loop-local or a value defined by the folded body must not escape the region.
    const bodyOperations = new Set(operation.body.operations);
    if (step.local !== undefined) {
      for (const nested of analysis.nodes) {
        const value = nested.operation;
        if (
          (value.kind === 'local' || value.kind === 'localRead' || value.kind === 'localWrite') &&
          value.local === step.local &&
          !bodyOperations.has(value)
        )
          return undefined;
      }
    }
    for (const value of graph.values) {
      if (!bodyResults.has(value.result)) continue;
      for (const position of value.users) {
        const user = analysis.nodes[position];
        if (user === undefined || !bodyOperations.has(user.operation)) return undefined;
      }
    }

    const plan = createPlan(
      test.cursor,
      test.limit,
      step.stepPs,
      step.effect,
      step.stateWrites,
      step.outputs,
    );
    return Object.freeze({ plan, wait });
  } catch {
    return undefined;
  }
}

interface InvariantDurationResult {
  readonly invariant: boolean;
  readonly isConstant: boolean;
  readonly constantPs: number;
}

function analyzeLoopInvariantDuration(
  id: number,
  resultsById: ReadonlyMap<number, OperationIR>,
  bodyDeclaredLocals: ReadonlySet<number>,
  writtenStates: ReadonlySet<string>,
  writtenLocals: ReadonlySet<number>,
  visiting: Set<number>,
): InvariantDurationResult {
  if (visiting.has(id)) return { invariant: false, isConstant: false, constantPs: 0 };
  const op = resultsById.get(id);
  if (op === undefined) return { invariant: false, isConstant: false, constantPs: 0 };
  visiting.add(id);
  try {
    switch (op.kind) {
      case 'constant':
        if (
          op.constant.kind === 'number' &&
          op.type.kind === 'number' &&
          Number.isSafeInteger(op.constant.value)
        ) {
          return { invariant: true, isConstant: true, constantPs: op.constant.value };
        }
        return { invariant: false, isConstant: false, constantPs: 0 };
      case 'unary': {
        const inner = analyzeLoopInvariantDuration(
          op.value,
          resultsById,
          bodyDeclaredLocals,
          writtenStates,
          writtenLocals,
          visiting,
        );
        if (!inner.invariant) return inner;
        if (inner.isConstant) {
          if (op.operator === 'positive') return inner;
          if (op.operator === 'negate') {
            return { invariant: true, isConstant: true, constantPs: -inner.constantPs };
          }
        }
        return { invariant: true, isConstant: false, constantPs: 0 };
      }
      case 'binary': {
        const left = analyzeLoopInvariantDuration(
          op.left,
          resultsById,
          bodyDeclaredLocals,
          writtenStates,
          writtenLocals,
          visiting,
        );
        if (!left.invariant) return left;
        const right = analyzeLoopInvariantDuration(
          op.right,
          resultsById,
          bodyDeclaredLocals,
          writtenStates,
          writtenLocals,
          visiting,
        );
        if (!right.invariant) return right;
        if (left.isConstant && right.isConstant) {
          let folded: number | undefined;
          if (op.operator === 'add') folded = left.constantPs + right.constantPs;
          else if (op.operator === 'subtract') folded = left.constantPs - right.constantPs;
          else if (op.operator === 'multiply') folded = left.constantPs * right.constantPs;
          else if (op.operator === 'divide' && right.constantPs !== 0)
            folded = Math.trunc(left.constantPs / right.constantPs);
          if (folded !== undefined && Number.isSafeInteger(folded)) {
            return { invariant: true, isConstant: true, constantPs: folded };
          }
        }
        return { invariant: true, isConstant: false, constantPs: 0 };
      }
      case 'read':
        if (op.resource === 'property') {
          return { invariant: true, isConstant: false, constantPs: 0 };
        }
        if (op.resource === 'state' && !writtenStates.has(op.name)) {
          return { invariant: true, isConstant: false, constantPs: 0 };
        }
        return { invariant: false, isConstant: false, constantPs: 0 };
      case 'localRead':
        if (!bodyDeclaredLocals.has(op.local) && !writtenLocals.has(op.local)) {
          return { invariant: true, isConstant: false, constantPs: 0 };
        }
        return { invariant: false, isConstant: false, constantPs: 0 };
      default:
        return { invariant: false, isConstant: false, constantPs: 0 };
    }
  } finally {
    visiting.delete(id);
  }
}

/**
 * Prove an innermost fixed-cadence `while` or `loop` inside a DDL process body (including
 * nested scanline / serial / parallel waveform generators with 1..16 `wait` phases).
 */
export function proveBurstProcessLoop(
  analysis: BodyAnalysis,
  operation: Extract<OperationIR, { readonly kind: 'while' | 'loop' }>,
): BurstProcessProof | undefined {
  try {
    const waits: BurstWaitOp[] = [];
    const writtenPins = new Set<string>();
    const writtenStates = new Set<string>();
    const writtenLocals = new Set<number>();
    const bodyDeclaredLocals = new Set<number>();
    const readMemories = new Set<string>();
    const writtenMemories = new Set<string>();
    let readsPins = false;
    let rejected = false;

    const scanRegion = (region: RegionIR): void => {
      for (const op of region.operations) {
        if (rejected) return;
        switch (op.kind) {
          case 'receive':
          case 'while':
          case 'loop':
          case 'stop':
          case 'redirect':
            rejected = true;
            return;
          case 'wait':
          case 'elapse':
            waits.push(op);
            if (waits.length > 16) {
              rejected = true;
              return;
            }
            break;
          case 'writeIntent':
            if (op.pin.kind === 'pin' && op.pin.name.length > 0) writtenPins.add(op.pin.name);
            break;
          case 'write':
            if (op.resource === 'state' && op.name.length > 0) writtenStates.add(op.name);
            break;
          case 'local':
            bodyDeclaredLocals.add(op.local);
            break;
          case 'localWrite':
            writtenLocals.add(op.local);
            break;
          case 'read':
            if (op.resource === 'derived') readsPins = true;
            break;
          case 'readSample':
          case 'call':
          case 'callValue':
            readsPins = true;
            break;
          case 'if':
            scanRegion(op.yes);
            if (op.no !== undefined) scanRegion(op.no);
            break;
          case 'match':
            for (const arm of op.arms) scanRegion(arm.body);
            if (op.otherwise !== undefined) scanRegion(op.otherwise);
            break;
          case 'select':
            scanRegion(op.yes.body);
            scanRegion(op.no.body);
            break;
          case 'and':
          case 'or':
            scanRegion(op.right.body);
            break;
          case 'copyBytes': {
            const mem = memoryName(op.memory);
            if (mem !== undefined) readMemories.add(mem);
            break;
          }
          default:
            if (loadKinds.has(op.kind) && 'memory' in op) {
              const name = memoryName(op.memory);
              if (name !== undefined) readMemories.add(name);
            } else if (storeKinds.has(op.kind) && 'memory' in op) {
              const name = memoryName(op.memory);
              if (name !== undefined) writtenMemories.add(name);
            }
            break;
        }
      }
    };

    if (operation.kind === 'while') {
      scanRegion(operation.test.body);
      if (rejected) return undefined;
    }
    scanRegion(operation.body);
    if (rejected || waits.length === 0) return undefined;

    const resultsById = new Map<number, OperationIR>();
    for (const node of analysis.nodes) {
      if ('result' in node.operation) {
        resultsById.set(node.operation.result, node.operation);
      }
    }

    const phases: { readonly wait: BurstWaitOp; readonly durationPs: number }[] = [];
    for (const wait of waits) {
      const dur = analyzeLoopInvariantDuration(
        wait.duration,
        resultsById,
        bodyDeclaredLocals,
        writtenStates,
        writtenLocals,
        new Set(),
      );
      if (!dur.invariant) return undefined;
      if (dur.isConstant && dur.constantPs <= 0) return undefined;
      phases.push(
        Object.freeze({
          wait,
          durationPs: dur.isConstant ? dur.constantPs : 0,
        }),
      );
    }

    return Object.freeze({
      waits: Object.freeze(phases),
      fixedCadence: true,
      writtenPins: Object.freeze([...writtenPins]),
      writtenStates: Object.freeze([...writtenStates]),
      readMemories: Object.freeze([...readMemories]),
      writtenMemories: Object.freeze([...writtenMemories]),
      readsPins,
    });
  } catch {
    return undefined;
  }
}

/**
 * Prove one self-jumping JIT instruction. `nextPc` is the distinct fall-through exit;
 * the true branch performs one round and redirects to the exact head PC.
 */
export function proveJitBatch(instruction: InstructionIR): BatchPlan | undefined {
  try {
    if (instruction === null || typeof instruction !== 'object') return undefined;
    const { pc, nextPc, body } = instruction;
    if (!Number.isFinite(pc) || !Number.isFinite(nextPc) || pc === nextPc) return undefined;
    const operations = body.operations;
    const ifIndex = operations.length - 1;
    const branch = operations[ifIndex];
    if (ifIndex < 0 || branch === undefined || branch.kind !== 'if' || branch.no !== undefined)
      return undefined;

    const script = new Script();
    for (let index = 0; index < ifIndex; index++) script.add(operations[index]!, index);
    const branchEntry = script.add(branch, ifIndex);
    const entries = script.addRegion(branch.yes, ifIndex + 1);
    const test = condition(script, branch.condition, branchEntry.at);
    if (test === undefined) return undefined;
    script.use(branchEntry);
    const step = proveStep(script, entries, test.cursor, 'jit', test.limit, pc);
    if (step === undefined || !script.complete()) return undefined;
    return createPlan(
      test.cursor,
      test.limit,
      step.stepPs,
      step.effect,
      step.stateWrites,
      step.outputs,
    );
  } catch {
    return undefined;
  }
}
