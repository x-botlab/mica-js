import {
  type DirectBatchCodeRegion,
  type DirectBatchPathGuard,
  type DirectJitSession,
  compileDirectBatchSummary,
  createDirectBatchMemberAnalyzer,
} from '@mica-js/compiler';
import type {
  DirectBatchBindingDeclineReason,
  DirectBatchRuntimeDeclineReason,
  JitDirectBatchMark,
} from '../../types';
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
import type { DirectBatchCounters, JitRuntimeHost, RuntimeDirectFrame } from './stats';
import { createDirectBatchCounters, directBatchEntryCounters } from './stats';
import { hasJitTemplates } from './templates';

type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;
type Binding = Parameters<typeof compileDirectBatchSummary>[1];
type Summary = NonNullable<ReturnType<typeof compileDirectBatchSummary>>;
type AnalyzeMember = ReturnType<typeof createDirectBatchMemberAnalyzer>;
type EntryCounters = ReturnType<typeof directBatchEntryCounters>;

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
  readonly staticRejects: WeakSet<Candidate>;
  readonly summaries: WeakMap<Decl<'function'>, Summary | undefined>;
  readonly analyzeMember: AnalyzeMember;
  readonly effects: WeakMap<JitInstruction['body'], ReturnType<AnalyzeMember>>;
}

export interface DirectBatchRegistry {
  version: number;
  readonly codeVersionBox: { readonly value: number };
  readonly candidates: Map<number, Candidate>;
  readonly cooling: Set<Candidate>;
  readonly leases: Map<number, Lease>;
  readonly activeMembers: Set<number>;
  session: DirectJitSession | undefined;
  changed: boolean;
  needsIdle: boolean;
  bindingCache?: BindingCache;
  readonly diagnostics: DirectBatchCounters | undefined;
}

function bindingDecline(
  counters: DirectBatchCounters | undefined,
  entry: EntryCounters,
  reason: DirectBatchBindingDeclineReason,
): undefined {
  if (counters !== undefined) counters.binding[reason] = (counters.binding[reason] ?? 0) + 1;
  if (entry !== undefined) entry.binding[reason] = (entry.binding[reason] ?? 0) + 1;
  return undefined;
}

function runtimeDecline(
  counters: DirectBatchCounters | undefined,
  entry: EntryCounters,
  reason: DirectBatchRuntimeDeclineReason,
): undefined {
  if (counters !== undefined) counters.runtime[reason] = (counters.runtime[reason] ?? 0) + 1;
  if (entry !== undefined) entry.runtime[reason] = (entry.runtime[reason] ?? 0) + 1;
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
  diagnostics: boolean,
): void {
  const oldRegistry = jit.directBatches;
  if (oldRegistry === undefined && marks.length === 0) return;
  const codeVersionBox = jit.instance.codeVersionBox(jit.options.code);
  const version = codeVersionBox.value;
  const registry = (jit.directBatches ??= {
    version,
    codeVersionBox,
    candidates: new Map(),
    cooling: new Set(),
    leases: new Map(),
    activeMembers: new Set(),
    changed: true,
    needsIdle: false,
    session: undefined,
    diagnostics: diagnostics ? createDirectBatchCounters(jit) : undefined,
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
    const entry =
      pc === undefined || !occurrences.has(pc)
        ? undefined
        : directBatchEntryCounters(registry.diagnostics, pc);
    if (pc === undefined || marked.has(pc) || mark === undefined || occurrences.get(pc) !== 1) {
      if (pc !== undefined) {
        marked.add(pc);
        if (occurrences.has(pc)) candidates.delete(pc);
      }
      bindingDecline(registry.diagnostics, entry, 'invalidMark');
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

function syncActiveMembers(registry: DirectBatchRegistry): void {
  const active = registry.activeMembers;
  active.clear();
  for (const pc of registry.leases.keys()) {
    const candidate = registry.candidates.get(pc);
    if (candidate === undefined) continue;
    const members = candidate.mark.members;
    for (let i = 0; i < members.length; i++) active.add(members[i]!);
  }
}

export function hasActiveDirectBatchMember(jit: Jit, pc: number): boolean {
  return jit.directBatches?.activeMembers.has(pc) === true;
}

export function releaseDirectBatchLeases(jit: Jit): void {
  const registry = jit.directBatches;
  if (registry === undefined) return;
  for (const lease of registry.leases.values()) lease.dispose();
  registry.leases.clear();
  registry.activeMembers.clear();
  registry.session = undefined;
  registry.needsIdle = false;
}

interface BoundBatchEffects {
  readonly summary: Summary;
  readonly memberPcs: readonly number[] | undefined;
  readonly guards: ReadonlySet<DirectBatchPathGuard> | undefined;
  readonly pcIndex: number;
  readonly guardedWrites: readonly ResourceSlot[];
  readonly externalInputs: readonly ResourceSlot[];
  readonly writesOscillator: boolean;
  readonly readsOscillator: boolean;
}

/** Resolve the translated members and all state slots the summary may affect. */
function bindCandidateEffects(
  jit: Jit,
  session: DirectJitSession,
  layout: DirectJitLayout,
  cache: BindingCache,
  candidate: Candidate,
  version: number,
): BoundBatchEffects | DirectBatchBindingDeclineReason {
  if (candidate.stale) return 'stale';
  const { mark, members } = candidate;
  const { binding, effects, summaries } = cache;
  const pcName = jit.options.pc;
  const reads = new Set<string>();
  const writes = new Set([pcName]);
  let guards: Set<DirectBatchPathGuard> | undefined;
  for (const member of members) {
    if (member === undefined) return 'missingMember';
    if (jit.cache.get(member.pc) !== member || member.codeVersion !== version) return 'stale';
    if (member.directBatchPrimary !== true) return 'unsupportedMember';
    if (
      member.batch !== undefined ||
      member.loop !== undefined ||
      member.span !== undefined ||
      member.share !== undefined ||
      member.polling ||
      effectivePolling(jit).has(member.pc) ||
      effectiveDelays(jit).has(member.pc)
    )
      return 'conflict';
    if (!session.has(member.pc)) return 'unsupportedMember';
    const body = member.body;
    if (!effects.has(body)) effects.set(body, cache.analyzeMember(body));
    const effect = effects.get(body);
    if (effect === undefined) return 'unsupportedMember';
    for (const name of effect.reads) reads.add(name);
    for (const name of effect.writes) writes.add(name);
    if (effect.guard !== undefined) (guards ??= new Set()).add(effect.guard);
  }
  const declaration = binding.functions?.get(mark.summarize);
  if (declaration === undefined) return 'unsupportedSummary';
  if (!summaries.has(declaration))
    summaries.set(declaration, compileDirectBatchSummary(declaration, binding));
  const summary = summaries.get(declaration);
  if (
    summary === undefined ||
    (summary.memberPcCount !== 0 && summary.memberPcCount !== mark.members.length)
  )
    return 'unsupportedSummary';

  for (const { name } of summary.reads) reads.add(name);
  const guardedWrites = [...writes].map((name) => layout.stateSlots[layout.states.get(name)!]!);
  const externalInputs = summary.reads
    .filter(({ name }) => !writes.has(name))
    .map(({ index }) => layout.stateSlots[index]!);
  if (guards !== undefined) {
    const externalSlots = new Set(externalInputs);
    for (const guard of guards)
      for (const { name, index } of guard.reads) {
        // A guard must stay true throughout the batch, including between members
        // that write and then restore a transient or advance the implicit PC.
        if (writes.has(name)) return 'unsupportedMember';
        reads.add(name);
        const slot = layout.stateSlots[index]!;
        if (!externalSlots.has(slot)) {
          externalSlots.add(slot);
          externalInputs.push(slot);
        }
      }
  }
  writes.delete(pcName);
  for (const { name } of summary.writes) if (!writes.delete(name)) return 'writeSet';
  for (const name of mark.transientWrites ?? []) if (!writes.delete(name)) return 'writeSet';
  if (writes.size !== 0) return 'writeSet';
  // Oscillator resources are fixed before Direct runs. Only whether they are parked can change.
  return {
    summary,
    memberPcs: summary.memberPcCount === 0 ? undefined : mark.members,
    guards,
    pcIndex: layout.states.get(pcName)!,
    guardedWrites,
    externalInputs,
    writesOscillator: guardedWrites.some((slot) => slot.oscillatorState),
    readsOscillator: [...reads].some(
      (name) => layout.stateSlots[layout.states.get(name)!]!.oscillatorState,
    ),
  };
}

type SummaryRunner = ReturnType<Summary['createRunner']>;
type BatchAttempt = Parameters<DirectJitSession['installTrace']>[1];

function mergeCodeRegions(
  regions: readonly { readonly base: number; readonly size: number }[],
): readonly DirectBatchCodeRegion[] {
  const sorted = regions
    .filter((region) => region.size > 0)
    .map((region) => ({ base: region.base, end: region.base + region.size }))
    .sort((a, b) => a.base - b.base);
  const merged: { base: number; end: number }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const region = sorted[i]!;
    const prev = merged[merged.length - 1];
    if (prev !== undefined && region.base <= prev.end) {
      if (region.end > prev.end) prev.end = region.end;
    } else {
      merged.push(region);
    }
  }
  return merged;
}

function createBatchRunner(
  { summary, memberPcs, guards }: BoundBatchEffects,
  stateValues: readonly unknown[],
  pcIndex: number,
  dirtyWords: readonly number[],
  dirtyMasks: readonly number[],
  codeRegions: readonly DirectBatchCodeRegion[],
  trackStats: boolean,
): {
  runner: SummaryRunner;
  guardReads: readonly { readonly index: number; readonly type: 'number' | 'bool' }[];
} {
  let kept: DirectBatchPathGuard[] | undefined;
  const guardReads: { index: number; type: 'number' | 'bool' }[] = [];
  if (guards !== undefined && guards.size > 0) {
    const raw = [...guards];
    kept = [];
    for (let i = 0; i < raw.length; i++) {
      const candidate = raw[i]!;
      let subsumed = false;
      for (let j = 0; j < raw.length; j++) {
        if (i === j) continue;
        const other = raw[j]!;
        if (other.subsumes?.(candidate)) {
          if (!candidate.subsumes?.(other) || j < i) {
            subsumed = true;
            break;
          }
        }
      }
      if (!subsumed) {
        kept.push(candidate);
        for (const r of candidate.reads) guardReads.push({ index: r.index, type: r.type });
      }
    }
  }
  let trustedStates = true;
  for (const r of summary.reads) {
    const actual = stateValues[r.index];
    if (typeof actual !== (r.type === 'bool' ? 'boolean' : 'number')) {
      trustedStates = false;
      break;
    }
  }
  if (trustedStates) {
    for (const r of guardReads) {
      const actual = stateValues[r.index];
      if (typeof actual !== (r.type === 'bool' ? 'boolean' : 'number')) {
        trustedStates = false;
        break;
      }
    }
  }
  const runner = summary.createRunner(memberPcs, {
    ...(kept === undefined ? {} : { guards: kept }),
    trustedStates,
    commit: {
      pcIndex,
      dirtyWords,
      dirtyMasks,
      ...(codeRegions.length > 0 ? { codeRegions } : {}),
      trackStats,
    },
  });
  return { runner, guardReads };
}

function startCooldown(
  registry: DirectBatchRegistry,
  candidate: Candidate,
  now: number,
  delay: number,
  observerRevision: number,
): void {
  candidate.retryAt = Math.min(MAX_TIME, now + delay);
  candidate.missedObserverRevision = observerRevision;
  registry.cooling.add(candidate);
}

function clearCooldown(registry: DirectBatchRegistry, candidate: Candidate): void {
  candidate.retryAt = 0;
  candidate.retryInputs = undefined;
  registry.cooling.delete(candidate);
}

function recordBatchHit(
  counters: DirectBatchCounters,
  entry: EntryCounters,
  instructions: number,
  advancedPs: number,
): void {
  counters.hits++;
  counters.instructions += instructions;
  counters.advancedPs += advancedPs;
  if (entry !== undefined) {
    entry.hits++;
    entry.instructions += instructions;
    entry.advancedPs += advancedPs;
  }
  const published = counters.checkpoint.publications;
  if (published !== counters.lastMatchedPublication) {
    counters.lastMatchedPublication = published;
    counters.reentries++;
    if (entry !== undefined) entry.reentries++;
  }
}

function createBatchAttempt(
  board: JitRuntimeHost,
  jit: Jit,
  direct: DirectExecution,
  registry: DirectBatchRegistry,
  candidate: Candidate,
  bound: BoundBatchEffects,
  entry: EntryCounters,
): BatchAttempt {
  const { summary, pcIndex, guardedWrites, externalInputs, writesOscillator, readsOscillator } =
    bound;
  const counters = registry.diagnostics;
  const instance = jit.instance;
  const primaryCode = jit.options.code;
  const primaryCodeVersion = instance.codeVersionBox(primaryCode);
  const pc = candidate.mark.pc;
  const revision = jit.revision;
  const version = registry.version;
  const outputs = summary.writes;
  const dirtyWordsMap = new Map<number, number>();
  const addDirtyWord = (slot: number): void => {
    const word = slot >>> 5;
    dirtyWordsMap.set(word, ((dirtyWordsMap.get(word) ?? 0) | (1 << (slot & 31))) >>> 0);
  };
  for (let index = 0; index < outputs.length; index++) addDirtyWord(outputs[index]!.index);
  addDirtyWord(pcIndex);
  const dirtyEntries = [...dirtyWordsMap].sort(([a], [b]) => a - b);
  const dirtyWords = dirtyEntries.map(([word]) => word);
  const dirtyMasks = dirtyEntries.map(([, mask]) => mask);
  const codeRegions = mergeCodeRegions(jit.codeRegions);
  const { runner } = createBatchRunner(
    bound,
    instance.directStateBank().stateValues,
    pcIndex,
    dirtyWords,
    dirtyMasks,
    codeRegions,
    counters !== undefined,
  );
  const runCommitFrame = runner.runCommitFrame;
  const runCommit = runner.runCommit!;
  const commitPending = runner.commitPending!;
  let lastRegionBase = -1;
  let lastRegionEnd = -1;
  const { missLimit, retryPs } = board.directTracePolicy;
  let observerRevision = -1;
  let writesObserved = false;
  const miss = (now: number, reason: 'none' | 'resource' | 'result'): undefined => {
    if (++candidate.consecutiveMisses >= missLimit) {
      startCooldown(registry, candidate, now, retryPs, instance.observerRevision);
      // Changes outside the folded write set may make a previously declined summary useful.
      candidate.retryInputs = externalInputs.map((slot) => ({ slot, version: slot.version }));
      candidate.consecutiveMisses = 0;
      registry.needsIdle = true;
    }
    return runtimeDecline(counters, entry, reason);
  };
  return (frame, deadline) => {
    const now = frame.time;
    const runtimeFrame = frame as RuntimeDirectFrame;
    const fastLimit = runtimeFrame.batchFastLimit;
    if (
      runCommitFrame !== undefined &&
      counters === undefined &&
      candidate.retryAt === 0 &&
      fastLimit > now &&
      now >= runtimeFrame.batchFastMinTime &&
      revision === jit.revision &&
      frame.states[pcIndex] === pc &&
      frame.resume === 0 &&
      !frame.stopAfterInstruction &&
      !frame.publishPending &&
      !frame.fusedPending &&
      observerRevision === instance.observerRevision &&
      !writesObserved &&
      !writesOscillator &&
      !(readsOscillator && board.hasParkedOscillators)
    ) {
      const end = deadline < fastLimit ? deadline : fastLimit;
      if (Number.isSafeInteger(now) && Number.isSafeInteger(end) && end > now) {
        const nextPc = runCommitFrame(runtimeFrame, now, end, pc);
        if (nextPc >= 0) {
          if (candidate.consecutiveMisses !== 0) candidate.consecutiveMisses = 0;
          return nextPc;
        }
        return miss(now, nextPc === -1 ? 'none' : 'result');
      }
    }
    if (candidate.retryAt > now && candidate.missedObserverRevision === instance.observerRevision)
      return undefined;
    if (counters !== undefined) counters.attempts++;
    if (entry !== undefined) entry.attempts++;
    if (
      jit.direct !== direct ||
      jit.directStale ||
      revision !== jit.revision ||
      version !== primaryCodeVersion.value ||
      frame.states[pcIndex] !== pc
    )
      return runtimeDecline(counters, entry, 'stale');
    if (
      jit.debug.active ||
      jit.execution !== undefined ||
      jit.pollingReservation !== undefined ||
      frame.resume !== 0 ||
      frame.stopAfterInstruction ||
      frame.publishPending ||
      frame.fusedPending
    )
      return runtimeDecline(counters, entry, 'scheduler');
    let end: number | undefined;
    if (fastLimit > now && now >= runtimeFrame.batchFastMinTime) {
      const candidateEnd = deadline < fastLimit ? deadline : fastLimit;
      if (Number.isSafeInteger(now) && Number.isSafeInteger(candidateEnd) && candidateEnd > now) {
        end = candidateEnd;
      }
    } else {
      end = board.directBatchLimit(jit, now, deadline);
    }
    if (end === undefined) return runtimeDecline(counters, entry, 'scheduler');
    // The scheduler has excluded parked JITs. A previous checkpoint may still have changed
    // state subscribers, so compare the live observer revision before using the cached result.
    if (observerRevision !== instance.observerRevision) {
      observerRevision = instance.observerRevision;
      writesObserved = guardedWrites.some((slot) => slot.subscribers.size !== 0);
    }
    if (writesObserved || writesOscillator || (readsOscillator && board.hasParkedOscillators))
      return miss(now, 'resource');
    if (runCommitFrame !== undefined) {
      let nextPc: number;
      try {
        nextPc = runCommitFrame(runtimeFrame, now, end, pc);
      } catch {
        return miss(now, 'result');
      }
      if (nextPc === -1) return miss(now, 'none');
      if (nextPc < -1) return miss(now, 'result');
      candidate.consecutiveMisses = 0;
      if (candidate.retryAt !== 0) clearCooldown(registry, candidate);
      if (counters !== undefined)
        recordBatchHit(counters, entry, runner.instructions, runtimeFrame.time - now);
      return nextPc;
    }
    let rc: number;
    try {
      rc = runCommit(frame.states, frame.stateDirty, now, end, pc, lastRegionBase, lastRegionEnd);
    } catch {
      return miss(now, 'result');
    }
    if (rc === 0) return miss(now, 'none');
    if (rc < -1) {
      const nextPc = runner.nextPc;
      const region = codeRegionFor(jit, nextPc);
      if (region === undefined) return miss(now, 'result');
      lastRegionBase = region.base;
      lastRegionEnd = region.base + region.size;
      commitPending(frame.states, frame.stateDirty);
    } else if (rc !== 1) {
      return miss(now, 'result');
    }
    frame.time = runner.nextAtPs;
    candidate.consecutiveMisses = 0;
    if (candidate.retryAt !== 0) clearCooldown(registry, candidate);
    if (counters !== undefined)
      recordBatchHit(counters, entry, runner.instructions, frame.time - now);
    return runner.nextPc;
  };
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
  // The bound helper table and member IR cannot change within this candidate. A stale
  // replacement still goes through binding so it cannot be confused with a summary rejection.
  if (!candidate.stale && cache.staticRejects.has(candidate)) return undefined;
  const pc = candidate.mark.pc;
  const counters = registry.diagnostics;
  const entry = directBatchEntryCounters(counters, pc);
  const { session } = direct;
  const bound = bindCandidateEffects(jit, session, layout, cache, candidate, registry.version);
  if (typeof bound === 'string') {
    // These reasons are reached only after all members resolved. Route and timing conflicts,
    // missing members, and all other admission failures can change on the next binding.
    if (bound === 'unsupportedSummary' || bound === 'writeSet') cache.staticRejects.add(candidate);
    return bindingDecline(counters, entry, bound);
  }
  const attempt = createBatchAttempt(board, jit, direct, registry, candidate, bound, entry);
  const lease = session.installTrace(pc, attempt, true);
  if (lease !== undefined) return lease;
  // Give an existing trace priority and revisit the entry once its cooldown expires.
  startCooldown(
    registry,
    candidate,
    board.time,
    board.directTracePolicy.retryPs,
    jit.instance.observerRevision,
  );
  return bindingDecline(counters, entry, 'conflict');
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
  const binding: Binding = {
    states: layout.states,
    stateTypes,
    records,
    ...(functions === undefined ? {} : { functions }),
    constants: jit.instance.constants,
  };
  return (registry.bindingCache = {
    binding,
    staticRejects: new WeakSet(),
    summaries: new WeakMap(),
    analyzeMember: createDirectBatchMemberAnalyzer(binding),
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
  if (candidates.size === 0 || registry.version !== registry.codeVersionBox.value) {
    releaseDirectBatchLeases(jit);
    return Infinity;
  }
  let needBinding = registry.changed || registry.session !== direct.session;
  let activeChanged = false;
  for (const candidate of registry.cooling) {
    const pc = candidate.mark.pc;
    if (
      candidate.retryAt > board.time &&
      candidate.missedObserverRevision === jit.instance.observerRevision &&
      !candidate.retryInputs?.some(({ slot, version }) => slot.version !== version)
    ) {
      const lease = leases.get(pc);
      if (lease !== undefined) {
        lease.dispose();
        leases.delete(pc);
        activeChanged = true;
      }
    } else {
      clearCooldown(registry, candidate);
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
      const counters = registry.diagnostics;
      if (counters !== undefined)
        for (const pc of candidates.keys())
          bindingDecline(counters, directBatchEntryCounters(counters, pc), 'conflict');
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
    syncActiveMembers(registry);
  } else if (activeChanged) {
    syncActiveMembers(registry);
  }
  if (leases.size === 0) return Infinity;
  return batchTurnEnd(board);
}

/** The dispatcher takes this cap once and passes the resulting deadline to every attempt. */
function batchTurnEnd(board: JitRuntimeHost): number {
  return Math.min(MAX_TIME, board.time + board.cpuQuantum);
}
