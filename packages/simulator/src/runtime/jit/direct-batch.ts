import {
  type DirectJitFrame,
  type DirectJitSession,
  analyzeDirectBatchInstruction,
  compileDirectBatchSummary,
} from '@mica-js/compiler';
import type { JitDirectBatchMark } from '../../types';
import { dataObject } from '../../values';
import { MAX_TIME } from '../execution';
import type {
  Decl,
  DirectExecution,
  DirectJitLayout,
  Jit,
  JitInstruction,
  ResourceSlot,
} from '../state';
import type { mergedDirectFunctions } from './direct';
import { codeRegionFor, effectiveDelays, effectivePolling } from './marks';
import type { JitRuntimeHost } from './stats';
import { hasJitTemplates } from './templates';

type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;
type Binding = Parameters<typeof compileDirectBatchSummary>[1];
type Summary = NonNullable<ReturnType<typeof compileDirectBatchSummary>>;
type Decline =
  | 'invalidMark'
  | 'missingMember'
  | 'unsupportedMember'
  | 'unsupportedSummary'
  | 'writeSet'
  | 'conflict'
  | 'scheduler'
  | 'resource'
  | 'stale'
  | 'none'
  | 'result';

export interface DirectBatchStats {
  readonly attempts: number;
  readonly hits: number;
  readonly instructions: number;
  readonly advancedPs: number;
  readonly declined: Readonly<Partial<Record<Decline, number>>>;
}

interface Candidate {
  readonly mark: JitDirectBatchMark;
  /** A missing member may be filled once; a replaced member requires a new mark. */
  readonly members: (JitInstruction | undefined)[];
  stale: boolean;
  consecutiveMisses: number;
  retryAt: number;
  missedObserverRevision: number;
  retryInputs: readonly { readonly slot: ResourceSlot; readonly version: number }[] | undefined;
}

interface BindingCache {
  readonly binding: Binding;
  readonly summaries: WeakMap<Decl<'function'>, Summary | undefined>;
  readonly effects: WeakMap<
    JitInstruction['body'],
    ReturnType<typeof analyzeDirectBatchInstruction>
  >;
}

export interface DirectBatchRegistry {
  version: number;
  readonly candidates: Map<number, Candidate>;
  readonly cooling: Set<Candidate>;
  readonly leases: Map<number, Lease>;
  session: DirectJitSession | undefined;
  changed: boolean;
  needsIdle: boolean;
  bindingCache?: BindingCache;
  readonly stats: {
    attempts: number;
    hits: number;
    instructions: number;
    advancedPs: number;
    declined: Partial<Record<Decline, number>>;
  };
}

export function readDirectBatchStats(jit: Jit): DirectBatchStats | undefined {
  const stats = jit.directBatches?.stats;
  return stats === undefined
    ? undefined
    : Object.freeze({ ...stats, declined: Object.freeze({ ...stats.declined }) });
}

function decline(registry: DirectBatchRegistry, reason: Decline): undefined {
  const counts = registry.stats.declined;
  counts[reason] = (counts[reason] ?? 0) + 1;
  return undefined;
}

function isPc(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length !== 0;
}

function captureList<T>(value: unknown, valid: (item: unknown) => item is T): readonly T[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a Direct batch list');
  const entries = new Set<T>();
  for (let index = 0; index < value.length; index++) {
    const field = Object.getOwnPropertyDescriptor(value, index);
    if (
      field === undefined ||
      !('value' in field) ||
      !valid(field.value) ||
      entries.has(field.value)
    )
      throw new TypeError('Invalid Direct batch list');
    entries.add(field.value);
  }
  return Object.freeze([...entries]);
}

export interface CapturedDirectBatchMark {
  readonly pc: number | undefined;
  readonly mark?: JitDirectBatchMark;
}

export function captureDirectBatchMark(value: unknown): CapturedDirectBatchMark {
  let pc: number | undefined;
  try {
    if (value !== null && typeof value === 'object') {
      const field = Object.getOwnPropertyDescriptor(value, 'pc');
      if (field !== undefined && 'value' in field && isPc(field.value)) pc = field.value;
    }
    dataObject(value, ['pc', 'members', 'summarize', 'transientWrites']);
    if (pc === undefined || !isName(value.summarize)) return { pc };
    const members = captureList(value.members, isPc);
    if (!members.includes(pc)) return { pc };
    const transientWrites = Object.hasOwn(value, 'transientWrites')
      ? captureList(value.transientWrites, isName)
      : undefined;
    return {
      pc,
      mark: Object.freeze({
        pc,
        members,
        summarize: value.summarize,
        ...(transientWrites === undefined ? {} : { transientWrites }),
      }),
    };
  } catch {
    return { pc };
  }
}

/** Refresh identity from the cache when a block commits. */
export function commitDirectBatchMarks(
  jit: Jit,
  instructions: readonly JitInstruction[],
  marks: readonly CapturedDirectBatchMark[],
): void {
  const oldRegistry = jit.directBatches;
  if (oldRegistry === undefined && marks.length === 0) return;
  const version = jit.instance.codeVersion(jit.options.code);
  const registry = (jit.directBatches ??= {
    version,
    candidates: new Map(),
    cooling: new Set(),
    leases: new Map(),
    changed: true,
    needsIdle: false,
    session: undefined,
    stats: { attempts: 0, hits: 0, instructions: 0, advancedPs: 0, declined: {} },
  });
  if (registry.version !== version) {
    registry.candidates.clear();
    registry.cooling.clear();
    registry.version = version;
  }
  registry.changed = true;
  const { candidates } = registry;
  for (const { pc } of instructions) {
    const previous = candidates.get(pc);
    if (previous !== undefined) {
      candidates.delete(pc);
      registry.cooling.delete(previous);
    }
  }
  for (const candidate of candidates.values()) {
    if (candidate.stale) continue;
    for (let index = 0; index < candidate.mark.members.length; index++) {
      const current = jit.cache.get(candidate.mark.members[index]!);
      const prior = candidate.members[index];
      if (prior === undefined) candidate.members[index] = current;
      else if (prior !== current) candidate.stale = true;
    }
  }
  if (marks.length === 0) return;

  const occurrences = new Map<number, number>();
  for (const { pc } of instructions) occurrences.set(pc, (occurrences.get(pc) ?? 0) + 1);
  const marked = new Set<number>();
  for (const { pc, mark } of marks) {
    if (pc === undefined || marked.has(pc) || mark === undefined || occurrences.get(pc) !== 1) {
      if (pc !== undefined) {
        marked.add(pc);
        if (occurrences.has(pc)) candidates.delete(pc);
      }
      decline(registry, 'invalidMark');
      continue;
    }
    marked.add(pc);
    candidates.set(pc, {
      mark,
      members: mark.members.map((pc) => jit.cache.get(pc)),
      stale: false,
      consecutiveMisses: 0,
      retryAt: 0,
      missedObserverRevision: -1,
      retryInputs: undefined,
    });
  }
}

export function releaseDirectBatchLeases(jit: Jit): void {
  const registry = jit.directBatches;
  if (registry === undefined) return;
  for (const lease of registry.leases.values()) lease.dispose();
  registry.leases.clear();
  registry.session = undefined;
  registry.needsIdle = false;
}

function installCandidate(
  board: JitRuntimeHost,
  jit: Jit,
  direct: DirectExecution,
  layout: DirectJitLayout,
  cache: BindingCache,
  registry: DirectBatchRegistry,
  candidate: Candidate,
): Lease | undefined {
  const { mark, members } = candidate;
  const { session } = direct;
  const instance = jit.instance;
  const { binding, effects, summaries } = cache;
  const primaryCode = jit.options.code;
  const pcName = jit.options.pc;
  const pcIndex = layout.states.get(pcName)!;
  const reads = new Set<string>();
  const writes = new Set([pcName]);
  if (candidate.stale) return decline(registry, 'stale');
  for (const member of members) {
    if (member === undefined) return decline(registry, 'missingMember');
    if (jit.cache.get(member.pc) !== member || member.codeVersion !== registry.version)
      return decline(registry, 'stale');
    if (member.directBatchPrimary !== true) return decline(registry, 'unsupportedMember');
    if (
      member.batch !== undefined ||
      member.loop !== undefined ||
      member.span !== undefined ||
      member.share !== undefined ||
      member.polling ||
      effectivePolling(jit).has(member.pc) ||
      effectiveDelays(jit).has(member.pc)
    )
      return decline(registry, 'conflict');
    if (!session.has(member.pc)) return decline(registry, 'unsupportedMember');
    const body = member.body;
    if (!effects.has(body)) effects.set(body, analyzeDirectBatchInstruction(body, binding));
    const effect = effects.get(body);
    if (effect === undefined) return decline(registry, 'unsupportedMember');
    for (const name of effect.reads) reads.add(name);
    for (const name of effect.writes) writes.add(name);
  }
  const declaration = binding.functions?.get(mark.summarize);
  if (declaration === undefined) return decline(registry, 'unsupportedSummary');
  if (!summaries.has(declaration))
    summaries.set(declaration, compileDirectBatchSummary(declaration, binding));
  const summary = summaries.get(declaration);
  if (summary === undefined) return decline(registry, 'unsupportedSummary');
  for (const { name } of summary.reads) reads.add(name);
  const guardedWrites = [...writes].map((name) => layout.stateSlots[layout.states.get(name)!]!);
  const externalInputs = summary.reads
    .filter(({ name }) => !writes.has(name))
    .map(({ index }) => layout.stateSlots[index]!);
  writes.delete(pcName);
  for (const { name } of summary.writes)
    if (!writes.delete(name)) return decline(registry, 'writeSet');
  for (const name of mark.transientWrites ?? [])
    if (!writes.delete(name)) return decline(registry, 'writeSet');
  if (writes.size !== 0) return decline(registry, 'writeSet');
  // The board marks oscillator resources before registering any Direct routes. Their
  // identities are fixed; only whether an oscillator is currently parked can change.
  const writesOscillator = guardedWrites.some((slot) => slot.oscillatorState);
  const readsOscillator = [...reads].some(
    (name) => layout.stateSlots[layout.states.get(name)!]!.oscillatorState,
  );
  let observerRevision = -1;
  let writesObserved = false;
  const runner = summary.createRunner();
  const version = registry.version;
  const revision = jit.revision;
  const outputs = summary.writes;
  const missLimit = board.directTracePolicy.missLimit;
  const retryDelay = board.directTracePolicy.retryPs;
  const miss = (now: number, reason: 'none' | 'resource' | 'result'): undefined => {
    if (++candidate.consecutiveMisses >= missLimit) {
      candidate.retryAt = Math.min(MAX_TIME, now + retryDelay);
      candidate.missedObserverRevision = instance.observerRevision;
      // Changes outside the folded write set may make a previously declined summary useful.
      candidate.retryInputs = externalInputs.map((slot) => ({ slot, version: slot.version }));
      candidate.consecutiveMisses = 0;
      registry.cooling.add(candidate);
      registry.needsIdle = true;
    }
    return decline(registry, reason);
  };
  const attempt = (frame: DirectJitFrame, deadline: number): number | undefined => {
    const now = frame.time;
    if (candidate.retryAt > now && candidate.missedObserverRevision === instance.observerRevision)
      return undefined;
    const stats = registry.stats;
    stats.attempts++;
    if (
      jit.direct !== direct ||
      jit.directStale ||
      revision !== jit.revision ||
      version !== instance.codeVersion(primaryCode) ||
      frame.states[pcIndex] !== mark.pc
    )
      return decline(registry, 'stale');
    if (
      jit.debug.active ||
      jit.execution !== undefined ||
      jit.pollingReservation !== undefined ||
      frame.resume !== 0 ||
      frame.stopAfterInstruction ||
      frame.publishPending ||
      frame.fusedPending
    )
      return decline(registry, 'scheduler');
    const end = board.directBatchLimit(jit, now, deadline);
    if (end === undefined) return decline(registry, 'scheduler');
    // Admission excludes every parked JIT, so none of these slots can have a JIT waiter.
    // Read the live revision: observations can change while settling an earlier boundary.
    if (observerRevision !== instance.observerRevision) {
      observerRevision = instance.observerRevision;
      writesObserved = guardedWrites.some((slot) => slot.subscribers.size !== 0);
    }
    if (writesObserved || writesOscillator || (readsOscillator && board.hasParkedOscillators))
      return miss(now, 'resource');
    try {
      if (!runner.run(frame.states, now, end, mark.pc)) return miss(now, 'none');
    } catch {
      // Invalid arithmetic or a result the compiler could not represent. Trial output is
      // scratch owned by this runner, so ordinary execution still starts at the same PC.
      return miss(now, 'result');
    }
    const { nextAtPs, nextPc, instructions, values } = runner;
    if (
      !Number.isSafeInteger(nextAtPs) ||
      nextAtPs <= now ||
      nextAtPs >= end ||
      !isPc(nextPc) ||
      codeRegionFor(jit, nextPc) === undefined ||
      !Number.isSafeInteger(instructions) ||
      instructions <= 0
    )
      return miss(now, 'result');
    for (let index = 0; index < outputs.length; index++) {
      const value = values[index];
      if (
        outputs[index]!.type === 'bool'
          ? typeof value !== 'boolean'
          : typeof value !== 'number' || !Number.isFinite(value)
      )
        return miss(now, 'result');
    }

    // Publish this bank and PC through the usual Direct boundary after advancing the frame.
    for (let index = 0; index < outputs.length; index++) {
      const slot = outputs[index]!.index;
      frame.states[slot] = values[index];
      frame.stateDirty[slot >>> 5]! |= 1 << (slot & 31);
    }
    frame.states[pcIndex] = nextPc;
    frame.stateDirty[pcIndex >>> 5]! |= 1 << (pcIndex & 31);
    frame.time = nextAtPs;
    candidate.consecutiveMisses = 0;
    if (candidate.retryAt !== 0) {
      candidate.retryAt = 0;
      candidate.retryInputs = undefined;
      registry.cooling.delete(candidate);
    }
    stats.hits++;
    stats.instructions += instructions;
    stats.advancedPs += nextAtPs - now;
    return nextPc;
  };
  const lease = session.installTrace(mark.pc, attempt, true);
  if (lease !== undefined) return lease;
  // An automatic trace already owns this head, or its shard cannot support an
  // internal trace yet. Give the existing route priority and revisit it later.
  candidate.retryAt = Math.min(MAX_TIME, board.time + retryDelay);
  candidate.missedObserverRevision = instance.observerRevision;
  registry.cooling.add(candidate);
  return decline(registry, 'conflict');
}

function bindingFor(
  registry: DirectBatchRegistry,
  jit: Jit,
  layout: DirectJitLayout,
  functions: ReadonlyMap<string, Decl<'function'>> | undefined,
): BindingCache {
  const previous = registry.bindingCache;
  if (previous !== undefined && previous.binding.functions === functions) return previous;
  const stateTypes = new Map<string, 'number' | 'bool'>();
  const records = new Map<string, Decl<'record'>>();
  for (const declaration of jit.instance.declarations.values()) {
    if (declaration.kind === 'record') records.set(declaration.name, declaration);
    else if (
      declaration.kind === 'state' &&
      (declaration.type.kind === 'number' || declaration.type.kind === 'bool')
    )
      stateTypes.set(declaration.name, declaration.type.kind);
  }
  return (registry.bindingCache = {
    binding: {
      states: layout.states,
      stateTypes,
      records,
      ...(functions === undefined ? {} : { functions }),
      constants: jit.instance.constants,
    },
    summaries: new WeakMap(),
    effects: new WeakMap(),
  });
}

/** Reconcile leases with resident routes and authorize one fixed window for this dispatch. */
export function prepareDirectBatches(
  board: JitRuntimeHost,
  jit: Jit,
  direct: DirectExecution,
  layout: DirectJitLayout,
  mergeFunctions: typeof mergedDirectFunctions,
): number {
  const registry = jit.directBatches;
  if (registry === undefined) return Infinity;
  if (direct.frame.resume !== 0) {
    // A suspended suffix keeps its original compiled route.
    for (const lease of registry.leases.values()) if (lease.active) return batchTurnEnd(board);
    return Infinity;
  }
  const { candidates, leases } = registry;
  registry.needsIdle = false;
  if (candidates.size === 0 || registry.version !== jit.instance.codeVersion(jit.options.code)) {
    releaseDirectBatchLeases(jit);
    return Infinity;
  }
  let needBinding = registry.changed || registry.session !== direct.session;
  for (const candidate of registry.cooling) {
    const pc = candidate.mark.pc;
    if (
      candidate.retryAt > board.time &&
      candidate.missedObserverRevision === jit.instance.observerRevision &&
      !candidate.retryInputs?.some(({ slot, version }) => slot.version !== version)
    ) {
      leases.get(pc)?.dispose();
      leases.delete(pc);
    } else {
      candidate.retryAt = 0;
      candidate.retryInputs = undefined;
      registry.cooling.delete(candidate);
      if (!leases.has(pc)) needBinding = true;
    }
  }
  if (!needBinding)
    for (const lease of leases.values())
      if (!lease.active) {
        needBinding = true;
        break;
      }
  if (needBinding) {
    releaseDirectBatchLeases(jit);
    registry.session = direct.session;
    registry.changed = false;
    if (
      !board.batchExecution ||
      board.wasmShards ||
      jit.options.beforeInstruction !== undefined ||
      jit.options.directTiming?.service !== undefined ||
      jit.options.directTier !== undefined ||
      jit.traceHints !== undefined ||
      hasJitTemplates(jit) ||
      jit.debug.active
    ) {
      decline(registry, 'conflict');
      return Infinity;
    }
    const cache = bindingFor(
      registry,
      jit,
      layout,
      mergeFunctions(jit.instance.declarations, jit.functions),
    );
    for (const [pc, candidate] of candidates) {
      if (candidate.retryAt !== 0) continue;
      const lease = installCandidate(board, jit, direct, layout, cache, registry, candidate);
      if (lease !== undefined) leases.set(pc, lease);
    }
  }
  if (leases.size === 0) return Infinity;
  return batchTurnEnd(board);
}

/** The dispatcher takes this cap once and passes the resulting deadline to every attempt. */
function batchTurnEnd(board: JitRuntimeHost): number {
  return Math.min(MAX_TIME, board.time + board.cpuQuantum);
}
