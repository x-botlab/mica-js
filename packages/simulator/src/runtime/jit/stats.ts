import type { BatchKind, BoundBatch, PreparedBatch } from '../batch';
import {
  type DirectJitArtifactCache,
  type DirectJitArtifactCacheStats,
  type DirectJitFrame,
  type DirectJitSession,
  type DirectJitSessionStats,
  type DirectJitShareRejectedStats,
  compileDirectJit,
} from '@mica-js/compiler';
import type { ElectricalPin, PinSample, ResistorBranch } from '../../electrical';
import type { EventQueue } from '../../queue';
import type { Instance, InstanceBoard } from '../instance';
import type { Jit, ResourceSlot } from '../state';
import type {
  DirectBatchBindingDeclineReason,
  DirectBatchEntryStats,
  DirectBatchRuntimeDeclineReason,
  DirectBatchStats,
  RuntimeDiagnosticCode,
  RuntimePhase,
  SimulationError,
} from '../../types';
import type { BoardFusionPlan, SwitchedNet } from '../board-fusion';
import type { DigitalNetBank } from '../digital-net-bank';
import type { RuntimeProfiler } from '../profiler';

/** Large programs dispatch through shards; small ones stay on the faster monolithic form. */
export const DIRECT_SHARD_SIZE = 64;

/**
 * Process-wide compiler artifact cache for registrations that opt in with
 * `shareDirectArtifacts: true`. The default gives every registration its own cache.
 */
const sharedDirectArtifacts = compileDirectJit.createArtifactCache();

/** Last artifact counters observed by each JIT from its selected cache. */
export const directArtifactSnapshots = new WeakMap<Jit, DirectJitArtifactCacheStats>();

/** False when a declared quiet guard cannot be resolved; marked routes must not enroll. */
export const directTimingEligible = new WeakMap<Jit, boolean>();

export const aotRequests = new WeakMap<
  Jit,
  { readonly pcs: ReadonlySet<number>; readonly codeVersion: number }
>();

export function requestJitAot(jit: Jit, pcs: readonly number[]): void {
  if (!Array.isArray(pcs) || pcs.length > 256)
    throw new TypeError('Expected at most 256 AOT entry PCs');
  const entries = Array.from(pcs);
  for (const pc of entries)
    if (!Number.isSafeInteger(pc) || pc < 0) throw new TypeError('Invalid AOT entry PC');
  aotRequests.set(jit, {
    pcs: new Set(entries),
    codeVersion: jit.instance.codeVersion(jit.options.code),
  });
}

/** Resolve one registration's artifact cache; omission keeps the original private default. */
export function resolveDirectArtifactCache(
  shareDirectArtifacts: boolean | undefined,
): DirectJitArtifactCache {
  return shareDirectArtifacts === true
    ? sharedDirectArtifacts
    : compileDirectJit.createArtifactCache();
}

export function syncJitCall(jit: Jit, name: string): unknown {
  const step = jit.host.call(name, []).next();
  if (!step.done) throw new TypeError('Unexpected suspension in synchronous function');
  return step.value;
}

/** Call sites that settle a publication boundary; used only by opt-in diagnostics. */
export type BoundarySource =
  | 'checkpointPublish'
  | 'checkpointFinish'
  | 'jitSignal'
  | 'runJit'
  | 'runDirect'
  | 'polling'
  | 'process'
  | 'other';

/** Runtime-side classifications of a rejected `markDirectBodyShareable` call. */
export interface DirectShareMarkRejectedStats {
  /** The marked PC is not an instruction entry of the returned block. */
  unknownPc: number;
  /** The same block marked one instruction entry more than once. */
  duplicate: number;
  /** The PC is not a non-negative safe integer. */
  invalidPc: number;
  /** The byte length is not a positive safe integer. */
  invalidLength: number;
  /** The byte range leaves the start region or the borrowed view. */
  outsideRegion: number;
  /** The entry was fetched through a different logical window than the start PC. */
  crossView: number;
  /** The entry has no code region and would be fetched by the service-PC fallback. */
  service: number;
  /** The entry is polling or does not use the primary code memory. */
  notAdmitted: number;
}

/** Runtime-side classifications of a rejected `markDirectSpan` call. */
export interface DirectSpanMarkRejectedStats {
  /** The PC or instruction count is not a valid integer in range. */
  invalid: number;
  /** The marked PC is not an instruction entry of the returned block. */
  unknownPc: number;
  /** The same block marked one span head more than once. */
  duplicate: number;
  /** Members are missing, repeated or their `nextPc` does not join the next member. */
  discontinuous: number;
  /** A member is polling, belongs to another code memory or is a service fallback. */
  notAdmitted: number;
  /** A loop mark names the same entry, or the span covers an accepted batch head. */
  conflict: number;
}

/** Runtime-side classifications of a rejected `markDirectLoop` call. */
export interface DirectLoopMarkRejectedStats {
  /** The marker or candidate shape is not a plain supported object. */
  invalid: number;
  /** The marked PC is not an instruction entry of the returned block. */
  unknownPc: number;
  /** The same block marked one loop head more than once. */
  duplicate: number;
  /** The instruction is polling or belongs to another code memory. */
  notAdmitted: number;
  /** The loop head has an effective delay declaration. */
  delayConflict: number;
  /** A span mark names the same entry. */
  conflict: number;
  /** The counter memory or synthesized address is out of range. */
  address: number;
}

/** Runtime-side classifications of a rejected `markTranslationDependencies` call. */
export interface DirectDependencyMarkRejectedStats {
  /** A range is not a pair of non-negative safe integers. */
  invalidRange: number;
  /** `offset + length` leaves the borrowed translation view. */
  outsideView: number;
}

/** Mutable copy of the compiler's cumulative rejection counters. */
export type DirectShareRejectedStats = {
  -readonly [K in keyof DirectJitShareRejectedStats]: number;
};

/**
 * Deterministic direct-execution counters, kept on the `Jit` itself so `Board.jits` stays the
 * only diagnostic surface: the benchmark reads them instead of patching runtime internals.
 */
export interface DirectJitStats {
  /** Successful fixed-dispatcher installs; observer churn and batches must not move it. */
  directCompiles: number;
  /** Resident shard functions in the active session. */
  directShards: number;
  directCalls: number;
  directFallbacks: number;
  directDeadlines: number;
  directStopped: number;
  /** Fixed dispatchers installed; one per successful session creation. */
  directSessions: number;
  /** Shard functions emitted across all sessions. */
  directShardCompiles: number;
  /** Route entries installed after their body or shard changed. */
  directRouteInstalls: number;
  /** Route entries removed because their PC was replaced, rejected or disposed. */
  directRouteRemovals: number;
  /** Dispatchable PCs in the active session. */
  directRoutes: number;
  /** Dispatch attempts that hit an untranslated or pending PC. */
  directDispatchMisses: number;
  /** Instructions the interpreter actually started executing. */
  directGenericInstructions: number;
  /** Successfully completed generic instructions counted toward two-tier promotion. */
  directPromotionGenericRuns: number;
  /** PCs whose promotion counter reached `directTier.promoteAfter`. */
  directPromotions: number;
  /** Direct admission attempts that stayed generic because the PC was not promoted. */
  directTierFallbacks: number;
  templateExecutions: number;
  /** Promoted PCs that currently own a dispatchable route in the active session. */
  directPromotedRoutes: number;
  /** Promotion records cleared by primary code writes or overlapping IR replacement. */
  directPromotionResets: number;
  /** Cumulative generated characters of emitted instruction bodies. */
  directBodyBytes: number;
  /** Instruction templates reused from this JIT's artifact cache by its sessions. */
  directArtifactInstructionHits: number;
  /** Instruction templates this JIT's sessions had to emit after an artifact miss. */
  directArtifactInstructionMisses: number;
  /** Shard sources reused from this JIT's selected artifact cache, observed as JIT deltas. */
  directArtifactShardSourceHits: number;
  /** Shard factories compiled after an artifact miss, observed as JIT deltas. */
  directArtifactFactoryCompiles: number;
  /** Shard factories reused from this JIT's selected artifact cache, observed as JIT deltas. */
  directArtifactFactoryReuses: number;
  /** Current instruction + shard entries in this JIT's selected artifact cache. */
  directArtifactEntries: number;
  /** Cumulative generated characters of emitted shard functions. */
  directShardBytes: number;
  /** Cumulative generated characters of fixed dispatchers. */
  directDispatcherBytes: number;
  /** Cumulative generated characters of synchronous helper functions. */
  directHelperBytes: number;
  /** `markDirectBodyShareable` callbacks received while a translation is in progress. */
  directShareCallbacks: number;
  /** Marked entries that passed runtime validation across all translations. */
  directShareCandidates: number;
  /** Equivalence groups currently backed by a shared body in the active session. */
  directShareGroups: number;
  /** Current routes that point at a shared body. */
  directSharedRoutes: number;
  /** Cumulative shared step/resume bodies emitted across all sessions. */
  directSharedBodies: number;
  /** Cumulative generated characters of emitted shared bodies. */
  directSharedBytes: number;
  /** Cumulative marked routes that reused an already emitted shared body. */
  directShareReusedBodies: number;
  /** Cumulative route installs that selected a shared body. */
  directShareReusedRoutes: number;
  /** Compiler-side classifications for marked entries that stayed independent. */
  directShareRejected: DirectShareRejectedStats;
  /** Runtime-side classifications for rejected marks; the entry still executes normally. */
  directShareMarkRejected: DirectShareMarkRejectedStats;
  /** Cumulative span routes installed by the compiler. */
  directSpans: number;
  /** Fused span executions observed through per-frame metrics. */
  directSpanRuns: number;
  /** Cumulative span markers rejected by structural or timing proof. */
  directSpanRejected: number;
  /** Cumulative loop routes installed by the compiler. */
  directLoops: number;
  /** Rounds folded by installed loop routes, observed through per-frame metrics. */
  directLoopRounds: number;
  /** Cumulative loop markers rejected by structural or timing proof. */
  directLoopRejected: number;
  /** `markDirectSpan` callbacks received while a translation is in progress. */
  directSpanCallbacks: number;
  /** Span marks that passed runtime validation across all translations. */
  directSpanCandidates: number;
  /** `markDirectLoop` callbacks received while a translation is in progress. */
  directLoopCallbacks: number;
  /** Loop marks that passed runtime validation across all translations. */
  directLoopCandidates: number;
  /** Runtime-side classifications for rejected span marks. */
  directSpanMarkRejected: DirectSpanMarkRejectedStats;
  /** Runtime-side classifications for rejected loop marks. */
  directLoopMarkRejected: DirectLoopMarkRejectedStats;
  /** Runtime-side classifications for rejected dependency ranges. */
  directDependencyMarkRejected: DirectDependencyMarkRejectedStats;
}

/**
 * Opt-in checkpoint counters. They live beside `directStats` so diagnostic hosts that
 * pre-install the legacy `directStats` shape keep paying nothing for these measurements.
 */
export interface DirectCheckpointStats {
  /** `publishCheckpoint` entries. */
  publications: number;
  /** `finishCheckpoint` entries. */
  finishes: number;
  /** Finish entries whose suffix only advanced time. */
  emptySuffixes: number;
  /** Boundary settlements requested by either checkpoint. */
  boundaryCalls: number;
  /** Checkpoints that returned true and stayed in Direct execution. */
  continues: number;
  /** Checkpoints that returned false and handed control back to the scheduler. */
  exits: number;
}

const checkpointStatsByJit = new WeakMap<Jit, DirectCheckpointStats>();

/** Create the opt-in checkpoint counters once, on the first instrumented Direct frame. */
export function directCheckpointStats(jit: Jit): DirectCheckpointStats {
  let stats = checkpointStatsByJit.get(jit);
  if (stats === undefined) {
    stats = {
      publications: 0,
      finishes: 0,
      emptySuffixes: 0,
      boundaryCalls: 0,
      continues: 0,
      exits: 0,
    };
    checkpointStatsByJit.set(jit, stats);
  }
  return stats;
}

/** Read counters without creating them; undefined means diagnostics stayed off. */
export function readDirectCheckpointStats(jit: Jit): DirectCheckpointStats | undefined {
  return checkpointStatsByJit.get(jit);
}

type CountedJit = Jit & { directStats?: DirectJitStats };

interface DirectBatchCounts {
  attempts: number;
  hits: number;
  instructions: number;
  advancedPs: number;
  reentries: number;
  readonly binding: Partial<Record<DirectBatchBindingDeclineReason, number>>;
  readonly runtime: Partial<Record<DirectBatchRuntimeDeclineReason, number>>;
}

export interface DirectBatchCounters extends DirectBatchCounts {
  readonly entries: Map<number, DirectBatchCounts>;
  readonly checkpoint: DirectCheckpointStats;
  lastMatchedPublication: number;
}

const maxDirectBatchEntries = 64;

function newDirectBatchCounts(): DirectBatchCounts {
  return {
    attempts: 0,
    hits: 0,
    instructions: 0,
    advancedPs: 0,
    reentries: 0,
    binding: {},
    runtime: {},
  };
}

export function createDirectBatchCounters(jit: Jit): DirectBatchCounters {
  return {
    ...newDirectBatchCounts(),
    entries: new Map(),
    checkpoint: directCheckpointStats(jit),
    lastMatchedPublication: 0,
  };
}

export function directBatchEntryCounters(
  counters: DirectBatchCounters | undefined,
  pc: number | undefined,
): DirectBatchCounts | undefined {
  if (counters === undefined || pc === undefined) return undefined;
  const { entries } = counters;
  let entry = entries.get(pc);
  if (entry === undefined && entries.size < maxDirectBatchEntries) {
    entry = newDirectBatchCounts();
    entries.set(pc, entry);
  }
  return entry;
}

function copyDirectBatchCounts(counters?: DirectBatchCounts): Omit<DirectBatchEntryStats, 'pc'> {
  return {
    attempts: counters?.attempts ?? 0,
    hits: counters?.hits ?? 0,
    instructions: counters?.instructions ?? 0,
    advancedPs: counters?.advancedPs ?? 0,
    reentries: counters?.reentries ?? 0,
    declined: Object.freeze({
      binding: Object.freeze({ ...counters?.binding }),
      runtime: Object.freeze({ ...counters?.runtime }),
    }),
  };
}

/** Copy diagnostic counters without touching the Direct session or synchronizing compiler stats. */
export function snapshotDirectBatchStats(jit: Jit): DirectBatchStats {
  const counters = jit.directBatches?.diagnostics;
  const direct = (jit as CountedJit).directStats;
  return Object.freeze({
    instanceId: jit.instance.id,
    entry: jit.options.entry,
    ...copyDirectBatchCounts(counters),
    directCompiles: direct?.directCompiles ?? 0,
    directCalls: direct?.directCalls ?? 0,
    directFallbacks: direct?.directFallbacks ?? 0,
    directGenericInstructions: direct?.directGenericInstructions ?? 0,
    publications: readDirectCheckpointStats(jit)?.publications ?? 0,
    entries: Object.freeze(
      Array.from(counters?.entries ?? [], ([pc, entry]) =>
        Object.freeze({ pc, ...copyDirectBatchCounts(entry) }),
      ),
    ),
  });
}

/** Word masks written by compiled blocks to trigger instruction-boundary publication. */
export interface DirectBarriers {
  stateMask: Int32Array;
  memoryMask: Int32Array;
  /** Bank layout of the active session; absent until one has been compiled. */
  stateIndex?: ReadonlyMap<string, number>;
  memoryIndex?: ReadonlyMap<string, number>;
}

/** Frame fields `compileDirectJit` reads but `DirectJitFrame` does not declare. */
export interface BarrierFrame extends DirectJitFrame {
  blockedStates?: Int32Array;
  blockedMemories?: Int32Array;
}

const barriers = new WeakMap<Jit, DirectBarriers>();

export function directBarriers(jit: Jit): DirectBarriers {
  let entry = barriers.get(jit);
  if (entry === undefined) {
    entry = { stateMask: new Int32Array(0), memoryMask: new Int32Array(0) };
    barriers.set(jit, entry);
  }
  return entry;
}

export function directStats(jit: Jit): DirectJitStats {
  const counted = jit as CountedJit;
  return (counted.directStats ??= {
    directCompiles: 0,
    directShards: 0,
    directCalls: 0,
    directFallbacks: 0,
    directDeadlines: 0,
    directStopped: 0,
    directSessions: 0,
    directShardCompiles: 0,
    directRouteInstalls: 0,
    directRouteRemovals: 0,
    directRoutes: 0,
    directDispatchMisses: 0,
    directGenericInstructions: 0,
    directPromotionGenericRuns: 0,
    directPromotions: 0,
    directTierFallbacks: 0,
    templateExecutions: 0,
    directPromotedRoutes: 0,
    directPromotionResets: 0,
    directBodyBytes: 0,
    directArtifactInstructionHits: 0,
    directArtifactInstructionMisses: 0,
    directArtifactShardSourceHits: 0,
    directArtifactFactoryCompiles: 0,
    directArtifactFactoryReuses: 0,
    directArtifactEntries: 0,
    directShardBytes: 0,
    directDispatcherBytes: 0,
    directHelperBytes: 0,
    directShareCallbacks: 0,
    directShareCandidates: 0,
    directShareGroups: 0,
    directSharedRoutes: 0,
    directSharedBodies: 0,
    directSharedBytes: 0,
    directShareReusedBodies: 0,
    directShareReusedRoutes: 0,
    directShareRejected: {
      missing: 0,
      invalid: 0,
      single: 0,
      ir: 0,
      delay: 0,
      isolated: 0,
      context: 0,
    },
    directShareMarkRejected: {
      unknownPc: 0,
      duplicate: 0,
      invalidPc: 0,
      invalidLength: 0,
      outsideRegion: 0,
      crossView: 0,
      service: 0,
      notAdmitted: 0,
    },
    directSpans: 0,
    directSpanRuns: 0,
    directSpanRejected: 0,
    directLoops: 0,
    directLoopRounds: 0,
    directLoopRejected: 0,
    directSpanCallbacks: 0,
    directSpanCandidates: 0,
    directLoopCallbacks: 0,
    directLoopCandidates: 0,
    directSpanMarkRejected: {
      invalid: 0,
      unknownPc: 0,
      duplicate: 0,
      discontinuous: 0,
      notAdmitted: 0,
      conflict: 0,
    },
    directLoopMarkRejected: {
      invalid: 0,
      unknownPc: 0,
      duplicate: 0,
      notAdmitted: 0,
      delayConflict: 0,
      conflict: 0,
      address: 0,
    },
    directDependencyMarkRejected: {
      invalidRange: 0,
      outsideView: 0,
    },
  });
}

/** Direct execution counters of one JIT; absent until it first attempted an instruction. */
export function directJitStats(jit: Jit): DirectJitStats | undefined {
  if (jit.direct !== undefined && !jit.directStale) syncDirectSessionStats(jit, jit.direct.session);
  return (jit as CountedJit).directStats;
}

/**
 * Internal JIT batch counters. They are allocated only with checkpoint diagnostics, so
 * formal runs keep the dispatch and commit paths free of counter bookkeeping.
 */
export interface JitBatchStats {
  /** Marked entries reached by `runJit`, before the scheduler window is known. */
  attempts: number;
  /** Attempts that committed folded rounds. */
  commits: number;
  /** Rounds represented by committed batches. */
  foldedRounds: number;
  /** Attempts that stayed on the ordinary instruction path. */
  declines: number;
}

const jitBatchStatsByJit = new WeakMap<Jit, JitBatchStats>();

/** Read counters without creating them; `undefined` means no marked attempt happened. */
export function readJitBatchStats(jit: Jit): JitBatchStats | undefined {
  return jitBatchStatsByJit.get(jit);
}

export function jitBatchStats(jit: Jit): JitBatchStats {
  let stats = jitBatchStatsByJit.get(jit);
  if (stats === undefined) {
    stats = { attempts: 0, commits: 0, foldedRounds: 0, declines: 0 };
    jitBatchStatsByJit.set(jit, stats);
  }
  return stats;
}

interface DirectSessionSnapshot {
  readonly session: DirectJitSession;
  readonly stats: DirectJitSessionStats;
}

export const directSessionSnapshots = new WeakMap<Jit, DirectSessionSnapshot>();

/**
 * Fold monotonic session counters into the per-JIT totals and publish the current route and
 * shard counts. Called after every commit so the benchmark never inspects session internals.
 */
export function syncDirectSessionStats(jit: Jit, session: DirectJitSession): void {
  const next = session.stats();
  const stats = directStats(jit);
  const previous = directSessionSnapshots.get(jit);
  const base = previous?.session === session ? previous.stats : undefined;
  stats.directShardCompiles += next.compiledShards - (base?.compiledShards ?? 0);
  stats.directRouteInstalls += next.routeInstalls - (base?.routeInstalls ?? 0);
  stats.directRouteRemovals += next.routeRemovals - (base?.routeRemovals ?? 0);
  stats.directBodyBytes += next.bodyBytes - (base?.bodyBytes ?? 0);
  stats.directArtifactInstructionHits +=
    next.artifactInstructionHits - (base?.artifactInstructionHits ?? 0);
  stats.directArtifactInstructionMisses +=
    next.artifactInstructionMisses - (base?.artifactInstructionMisses ?? 0);
  stats.directShardBytes += next.shardBytes - (base?.shardBytes ?? 0);
  stats.directDispatcherBytes += next.dispatcherBytes - (base?.dispatcherBytes ?? 0);
  stats.directHelperBytes += next.helperBytes - (base?.helperBytes ?? 0);
  stats.directShareGroups = next.shareGroups;
  stats.directSharedRoutes = next.sharedRoutes;
  stats.directSharedBodies += next.sharedBodies - (base?.sharedBodies ?? 0);
  stats.directSharedBytes += next.sharedBytes - (base?.sharedBytes ?? 0);
  stats.directShareReusedBodies += next.shareReusedBodies - (base?.shareReusedBodies ?? 0);
  stats.directShareReusedRoutes += next.shareReusedRoutes - (base?.shareReusedRoutes ?? 0);
  stats.directShareRejected.missing +=
    next.shareRejected.missing - (base?.shareRejected.missing ?? 0);
  stats.directShareRejected.invalid +=
    next.shareRejected.invalid - (base?.shareRejected.invalid ?? 0);
  stats.directShareRejected.single += next.shareRejected.single - (base?.shareRejected.single ?? 0);
  stats.directShareRejected.ir += next.shareRejected.ir - (base?.shareRejected.ir ?? 0);
  stats.directShareRejected.delay += next.shareRejected.delay - (base?.shareRejected.delay ?? 0);
  stats.directShareRejected.isolated +=
    next.shareRejected.isolated - (base?.shareRejected.isolated ?? 0);
  stats.directShareRejected.context +=
    next.shareRejected.context - (base?.shareRejected.context ?? 0);
  stats.directSpans += next.spansInstalled - (base?.spansInstalled ?? 0);
  stats.directSpanRejected += next.spansRejected - (base?.spansRejected ?? 0);
  stats.directLoops += next.loopsInstalled - (base?.loopsInstalled ?? 0);
  stats.directLoopRejected += next.loopsRejected - (base?.loopsRejected ?? 0);
  // Shard/factory counters cover one artifact cache. Attribute the delta since this JIT
  // last observed its selected cache; `directArtifactEntries` publishes the current gauge.
  const artifacts = compileDirectJit.artifactCacheStats(jit.artifactCache);
  const artifactsBase = directArtifactSnapshots.get(jit);
  stats.directArtifactShardSourceHits +=
    artifacts.reusedShardSources - (artifactsBase?.reusedShardSources ?? 0);
  stats.directArtifactFactoryCompiles +=
    artifacts.createdFactories - (artifactsBase?.createdFactories ?? 0);
  stats.directArtifactFactoryReuses +=
    artifacts.reusedFactories - (artifactsBase?.reusedFactories ?? 0);
  stats.directArtifactEntries = artifacts.instructionEntries + artifacts.shardEntries;
  directArtifactSnapshots.set(jit, artifacts);
  stats.directShards = next.shards;
  stats.directRoutes = next.routes;
  let promotedRoutes = 0;
  for (const [pc, promotion] of jit.promotions)
    if (promotion.state === 'promoted' && session.has(pc)) promotedRoutes++;
  stats.directPromotedRoutes = promotedRoutes;
  directSessionSnapshots.set(jit, { session, stats: next });
}

/** Scheduling capabilities needed by JIT execution; all queues remain board-owned. */
export interface JitRuntimeHost extends Pick<
  InstanceBoard,
  | 'error'
  | 'cpuCores'
  | 'recordBatch'
  | 'declineBatch'
  | 'electricalSlot'
  | 'deadElectricalSlots'
  | 'promoteDeadPin'
  | 'parkedPinMask'
  | 'hasParkedOscillators'
  | 'touchPinIntent'
  | 'wakeAllParkedOscillators'
  | 'deferredSampleMask'
  | 'ensurePinFresh'
> {
  time: number;
  phase: string;
  current: Instance | undefined;
  readonly execution: 'throughput' | 'precise';
  readonly boardFusion: boolean;
  readonly wasmShards: boolean;
  readonly constantPinSamples: readonly (ElectricalPin['sample'] | undefined)[];
  readonly constantPinSwitchedNets: readonly (readonly SwitchedNet[] | undefined)[];
  readonly switchedNetBySlot: readonly (SwitchedNet | undefined)[];
  readonly fusionSlotNet: Int32Array;
  readonly sampleSlotsBySlot: readonly ResourceSlot[];
  readonly electricalSlots: ReadonlyMap<ElectricalPin, number>;
  readonly bridgeStructuralEpoch: number;
  readonly versionEpochBox: Float64Array;
  readonly directNonTargetVersionBumps: number;
  readonly fusionPlan: BoardFusionPlan;
  readonly digitalNetBank?: DigitalNetBank | undefined;
  readonly profiler?: RuntimeProfiler | undefined;
  invalidate(slot: ResourceSlot): void;
  isWasmBridgeClean(): boolean;
  stagePendingFromWasmBridge(
    net: SwitchedNet,
    samples: readonly PinSample[],
    preVal: unknown,
  ): void;
  bumpVersionEpoch(): void;
  noteSwitchedSolve(): void;
  noteFastSwitchedCommit(changed: boolean): void;
  settleSwitchedNetInPlace(net: SwitchedNet): boolean;
  trySkipSingleWriteFusedEdge(
    net: SwitchedNet,
    writtenPin: ElectricalPin,
    writtenIntent: readonly ResistorBranch[],
    cachedSamples?: readonly ElectricalPin['sample'][],
  ): 0 | 1 | 2;
  stageFusedSwitched(net: SwitchedNet): boolean;
  settleFusedSwitched(time: number, callerInstance?: Instance): boolean;
  demoteConstantPinSwitchedNets(slot: number, syncImmediate: boolean): void;
  demoteSwitchedNet(netIdx: number, coupledNetIdx?: number, syncImmediate?: boolean): void;
  stageDeferredDeadWrite(pin: ElectricalPin, slot: number, value: readonly ResistorBranch[]): void;
  readonly executionEnd: number;
  /** Effective batch admission; already false in precise mode. */
  readonly batchExecution: boolean;
  readonly directBatchDiagnostics: boolean;
  /** Per-entry CPU budget for one JIT dispatch, in integer picoseconds. */
  readonly directTracePolicy: import('../trace-policy').TracePolicy;
  readonly cpuQuantum: number;
  readonly jits: readonly Jit[];
  readonly waitingJits: Set<Jit>;
  /** Parks a JIT on its recorded dependency versions; the next round scans it once. */
  parkWaiter(jit: Jit): void;
  /** Wakes or drops a parked JIT and removes its dependency registrations. */
  unparkWaiter(jit: Jit): void;
  readonly events: Pick<EventQueue<() => void>, 'time' | 'push'>;
  readonly checkpointDiagnostics: boolean;
  readonly hasBoundaryStats?: boolean;
  boundary(source?: BoundarySource): void;
  boundaryIsClean(): boolean;
  flushDeferredElectrical(): void;
  flushDeferredElectricalForSlots(slots: readonly number[] | undefined, unknown: boolean): void;
  canContinueDirect(jit: Jit, horizon: number): boolean;
  /** Read-only admission for a private Direct batch starting at frame time. */
  directBatchLimit(jit: Jit, now: number, deadline: number): number | undefined;
  /** Validate the scheduler window and reserve one one-shot batch commit. */
  prepareBatch(batch: BoundBatch, schedulerYieldAt?: number): PreparedBatch | undefined;
  stageBatchPublication(instance: Instance, kind: BatchKind): void;
  queueJit(jit: Jit): void;
  scheduleJitWake(jit: Jit, due: number): void;
  bumpWaiterEpoch(): void;
  recordTrap(trap: import('../../types').BoardTrapEvent): void;
  wrap(
    cause: unknown,
    code: RuntimeDiagnosticCode,
    phase: RuntimePhase,
    instance?: Instance,
  ): SimulationError;
}

export interface RuntimeDirectFrame extends DirectJitFrame {
  /** The active instruction may still need its old program after a guest code write. */
  running: boolean;
  /** The checkpoint already published the exit boundary before returning to the scheduler. */
  boundarySettled: boolean;
  /** Cached per-run check for instance-level `writeIntent` hook overrides. */
  customWriteIntent: boolean;
  /** Validated direct-batch ceiling for the active `session.run` turn; `-1` when dirty/stale. */
  batchFastLimit: number;
  /** Minimum timestamp where `batchFastLimit` applies (the `board.time` at turn start). */
  batchFastMinTime: number;
}
