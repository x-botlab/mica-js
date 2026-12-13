import type {
  DirectJitArtifactCache,
  DirectJitArtifactCacheStats,
  DirectJitBinding,
  DirectJitCache,
  DirectJitCacheStats,
  DirectJitDelay,
  DirectJitEmitStats,
  DirectJitFrame,
  DirectJitInstruction,
  DirectJitProgram,
  DirectJitReason,
  DirectJitRunResult,
  DirectJitSession,
  DirectJitSessionStats,
  DirectJitShareRejectedStats,
} from '../types.js';
import { analyzeBody } from '../analysis.js';
import {
  DIRECT_SHARD_SIZE,
  MONOLITH_CODE_LIMIT,
  SHARD_CODE_BUDGET,
  constantsOf,
  helpers,
  unsupported,
  validIndex,
} from './helpers.js';
import { type GuardedFastPath, Instruction, type ResolveFunction } from './instruction.js';
import {
  type ArtifactBindingContext,
  type ArtifactCacheState,
  type BindingFingerprint,
  type CachedInstruction,
  type DelayFingerprint,
  type DirectJitCacheState,
  type LoopStampResult,
  type ResidentResume,
  type ResidentShard,
  type ResidentStep,
  type SessionRoute,
  type ShareCandidateEntry,
  type ShareCategory,
  type ShareStamp,
  type SharedRoute,
  type SharedVariant,
  type SpanStampResult,
  type StatelessSessionDispatcher,
  artifactBindingContext,
  artifactCapture,
  artifactShardFactory,
  artifactState,
  artifactUsable,
  attachArtifact,
  bindingFingerprint,
  cacheState,
  clearCacheState,
  clearResistorSlots,
  createDirectJitArtifactCache,
  createDirectJitCache,
  defaultArtifactCache,
  delayFingerprint,
  directJitSessions,
  insertArtifactInstruction,
  isSharedRoute,
  privateArtifactKey,
  readLoop,
  readShare,
  readSpan,
  reuseArtifactInstruction,
  sameBinding,
  sameDelay,
  sameLoop,
  sameRegion,
  sameSessionRoute,
  sameShare,
  sameSpan,
  shareKeyText,
} from './artifacts.js';
import {
  buildEntryChains,
  chainOverflowsShard,
  compileResidentShard,
  emitStats,
  ensureWasmSession,
  monolithicProgram,
  refreshShard,
  residentProgram,
  residentShardProgram,
  resourceNames,
  sameInstructions,
  shardCanAccept,
  shardProgram,
  sharedBodyProgram,
  stagedEntryProgram,
  syncResidentShards,
} from './shards.js';
import { type WasmRegisteredShard, type WasmSessionRuntime } from './wasm/index.js';
import {
  DIRECT_FUSION_PROBE,
  type DirectFusionReport,
  EDGE_MIN_HITS,
  EDGE_PROBE_SAMPLES,
  type FusedCounters,
  type FusedRoute,
  MAX_FUSED_ROUTES,
  MAX_FUSION_CHAIN,
  MAX_FUSION_RING_WITH_FEEDER,
  type ResidentTraceAttempt,
  canFuseInstruction,
  compileFusedChain,
} from './fusion.js';
import {
  type InstalledWrapper,
  type LoopPlan,
  type OptimizedStepFactory,
  type PreparedTiming,
  type SpanMember,
  type SpanPlan,
  type TimingGuard,
  type TimingWrite,
  barrierWords,
  guardRegion,
  guardedTimingTail,
  loopProof,
  loopStepSource,
  sameOptimizationPlan,
  spanPrefixProof,
  spanStepSource,
} from './optimizations.js';

export interface DirectJitCompiler {
  (
    instructions: readonly DirectJitInstruction[],
    binding: DirectJitBinding,
    cache?: DirectJitCache,
  ): DirectJitProgram | undefined;
  createCache(): DirectJitCache;
  /** Create a bounded artifact cache shared by sessions and boards. */
  createArtifactCache(): DirectJitArtifactCache;
  /** Create or replace the single incremental session attached to a cache. */
  createSession(
    binding: DirectJitBinding,
    cache?: DirectJitCache,
    artifactCache?: DirectJitArtifactCache,
  ): DirectJitSession;
  clearCache(cache: DirectJitCache): void;
  cacheStats(cache: DirectJitCache): DirectJitCacheStats;
  /** Drop artifact reuse without touching live sessions or their compiled functions. */
  clearArtifactCache(cache: DirectJitArtifactCache): void;
  artifactCacheStats(cache: DirectJitArtifactCache): DirectJitArtifactCacheStats;
}

/** Inputs have already passed model validation and contextual binding. */
function compileDirectJitProgram(
  instructions: readonly DirectJitInstruction[],
  binding: DirectJitBinding,
  suppliedCache?: DirectJitCache,
): DirectJitProgram | undefined {
  if (!validIndex(binding.pc.index) || binding.states.get(binding.pc.name) !== binding.pc.index)
    return undefined;
  const cache = suppliedCache ?? createDirectJitCache();
  // A full-program build owns and reorders the same shard set, so an incremental session
  // must stop dispatching before the cache is reconciled.
  directJitSessions.get(cache)?.dispose();
  const state = cacheState(cache);
  const fingerprint = bindingFingerprint(binding);
  if (state.binding !== undefined && !sameBinding(state.binding, fingerprint)) {
    // Slot indices are embedded in every emitted body. A layout change invalidates all of
    // them, but old programs retain their own frozen constant table and stay self-contained.
    state.stats.invalidatedBlocks += state.entries.size;
    state.entries.clear();
    state.constants = [];
    clearResistorSlots(state);
    state.functions.clear();
    for (const shard of state.shards) {
      shard.wasmReg?.release();
      shard.wasmReg = undefined;
    }
    state.wasmSession = undefined;
    state.wasmBridgeRef = undefined;
    state.shards.length = 0;
    state.nextResume = 1;
    state.nextShard = 1;
  }
  state.binding = fingerprint;
  const capture = artifactCapture(state);
  const resistorSlot = (pin: string, resistance: number): number => {
    const key = `${pin}\0${resistance}`;
    let slot = state.resistorSlots.get(key);
    if (slot === undefined) {
      slot = state.resistorSlots.size;
      state.resistorSlots.set(key, slot);
    }
    return slot;
  };
  const resolveFunction: ResolveFunction = (name) => {
    const cached = state.functions.get(name);
    if (cached === null) throw unsupported;
    if (cached !== undefined) return cached;
    // A rejected or cyclic callee rejects its caller before any instruction executes.
    state.functions.set(name, null);
    const fn = binding.functions?.get(name);
    if (fn === undefined) throw unsupported;
    const constants: unknown[] = [];
    const captureLocal = (value: unknown): string => `C[${constants.push(value) - 1}]`;
    const body = new Instruction(
      binding,
      captureLocal,
      resistorSlot,
      (callee) => {
        const nested = resolveFunction(callee);
        return { ...nested, target: captureLocal(nested.run) };
      },
      fn,
    );
    const run = body.compileFunction(constants);
    state.helperBytes += body.functionSourceSize;
    const compiled = { target: capture(run), run, body, fn };
    state.functions.set(name, compiled);
    return compiled;
  };
  const entries: Instruction[] = [];
  const active = new Map<number, Instruction>();
  const seen = new Set<number>();
  for (const instruction of instructions) {
    if (!Number.isFinite(instruction.pc) || seen.has(instruction.pc)) continue;
    // Even an unsupported first occurrence owns this PC, matching runtime lookup.
    seen.add(instruction.pc);
    if (!Number.isFinite(instruction.nextPc)) {
      if (state.entries.delete(instruction.pc)) state.stats.invalidatedBlocks++;
      continue;
    }
    const delay = delayFingerprint(binding.delayLoops?.get(instruction.pc));
    const cached = state.entries.get(instruction.pc);
    let compiled: Instruction | undefined;
    let resumeId = cached?.resumeId;
    if (
      cached !== undefined &&
      cached.body === instruction.body &&
      cached.nextPc === instruction.nextPc &&
      sameDelay(cached.delay, delay)
    ) {
      compiled = cached.instruction;
      if (compiled !== undefined) compiled.resumeId = resumeId ?? 0;
      // A full build has no mark candidates: keep cached bodies but drop stale sharing and
      // span/loop metadata so a later session cannot route through a plan this build lacks.
      if (
        cached.share !== undefined ||
        cached.shareInvalid ||
        cached.span !== undefined ||
        cached.spanInvalid ||
        cached.loop !== undefined ||
        cached.loopInvalid
      )
        state.entries.set(instruction.pc, {
          ...cached,
          share: undefined,
          shareInvalid: false,
          span: undefined,
          spanInvalid: false,
          loop: undefined,
          loopInvalid: false,
        });
      state.stats.reusedBlocks++;
    } else {
      if (cached !== undefined) state.stats.invalidatedBlocks++;
      try {
        compiled = new Instruction(binding, capture, resistorSlot, resolveFunction).compile(
          instruction,
        );
      } catch (error) {
        if (error !== unsupported) throw error;
        compiled = undefined;
      }
      if (compiled?.duration !== undefined && resumeId === undefined) resumeId = state.nextResume++;
      if (compiled !== undefined) compiled.resumeId = resumeId ?? 0;
      state.entries.set(instruction.pc, {
        body: instruction.body,
        nextPc: instruction.nextPc,
        delay,
        instruction: compiled,
        artifactHit: false,
        resumeId,
        share: undefined,
        shareInvalid: false,
        span: undefined,
        spanInvalid: false,
        loop: undefined,
        loopInvalid: false,
      });
      state.stats.compiledBlocks++;
    }
    // A full build owns a private constant pool. Its instructions get unique identities so a
    // cached shard source can never bind constants from a different private pool.
    if (compiled !== undefined && compiled.artifactKey === '')
      compiled.artifactKey = privateArtifactKey(compiled);
    if (compiled !== undefined) {
      entries.push(compiled);
      active.set(compiled.pcValue, compiled);
    }
  }
  if (!entries.length) return undefined;
  let localCount = 0;
  for (const entry of entries) if (entry.slots.length > localCount) localCount = entry.slots.length;
  const registers = Array.from({ length: localCount }, (_, index) => `v${index}`);
  const options = binding as DirectJitBinding & {
    readonly split?: boolean;
    readonly shardSize?: number;
    readonly shardSlotLimit?: number;
  };
  const shardSize =
    validIndex(options.shardSize) && options.shardSize > 0 ? options.shardSize : DIRECT_SHARD_SIZE;
  // A supplied cache makes the split form resident: instruction bodies and shard functions stay
  // alive while each build only assembles a fresh dispatcher over the current shard set.
  if (options.split === true && suppliedCache !== undefined)
    return residentProgram(
      state,
      entries,
      binding,
      shardSize,
      state.artifact ?? artifactState(defaultArtifactCache),
      artifactBindingContext(binding, fingerprint),
    );
  // An explicit slot limit keeps the historical slot-based switch; otherwise the emitted
  // source size decides, because register reuse makes slot counts wildly optimistic.
  const slotLimit = validIndex(options.shardSlotLimit) ? options.shardSlotLimit : undefined;
  const split =
    options.split === true &&
    (slotLimit === undefined
      ? entries.reduce((sum, entry) => sum + entry.size, 0) > MONOLITH_CODE_LIMIT
      : entries.reduce((sum, entry) => sum + entry.slots.length, 0) > slotLimit);
  const lines = split
    ? shardProgram(entries, binding, shardSize)
    : monolithicProgram(entries, binding, registers);
  // Only compiler templates/indices and compiler-validated primitive number, boolean and
  // JSON-encoded string literals enter source; every other IR value stays closure data in C.
  const factory = new Function(
    'C',
    'H',
    split
      ? `"use strict";\n${lines.join('\n')}\nreturn run;`
      : `"use strict"; return (${lines.join('\n')});`,
  ) as (
    constants: readonly unknown[],
    runtimeHelpers: typeof helpers,
  ) => (frame: DirectJitFrame, deadline: number) => DirectJitReason;
  const shardCount = lines.filter((line) => line.startsWith('function stepShard')).length;
  const program = {
    // Indices captured by cached instructions remain stable for this cache. The program owns
    // a frozen snapshot so later incremental builds can keep appending without mutating it.
    run: factory(Object.freeze([...state.constants]), helpers),
    shards: split ? shardCount : 1,
    // Every PC this program can dispatch. The runtime keeps executing an older program
    // while it still contains the current PC: translation only ever adds cache entries, so
    // existing bodies never change and only the missing PCs justify a rebuild.
    pcs: Object.freeze(entries.map((entry) => entry.pcValue)),
    localCount,
    readStates: resourceNames(entries, 'readStates'),
    writeStates: resourceNames(entries, 'writeStates'),
    readMemories: resourceNames(entries, 'readMemories'),
    writeMemories: resourceNames(entries, 'writeMemories'),
  } satisfies DirectJitProgram;
  // Diagnostic only, and non-enumerable so the published shape of a program is unchanged.
  Object.defineProperty(program, 'emitStats', { value: emitStats(entries) });
  return Object.freeze(program);
}

export const compileDirectJit: DirectJitCompiler = Object.assign(compileDirectJitProgram, {
  createCache: createDirectJitCache,
  createArtifactCache: createDirectJitArtifactCache,
  createSession(
    binding: DirectJitBinding,
    cache?: DirectJitCache,
    artifactCache?: DirectJitArtifactCache,
  ): DirectJitSession {
    return createDirectJitSession(binding, cache, artifactCache);
  },
  clearCache(cache: DirectJitCache): void {
    directJitSessions.get(cache)?.dispose();
    clearCacheState(cacheState(cache));
  },
  cacheStats(cache: DirectJitCache): DirectJitCacheStats {
    const state = cacheState(cache);
    return Object.freeze({ ...state.stats, entries: state.entries.size });
  },
  clearArtifactCache(cache: DirectJitArtifactCache): void {
    const artifact = artifactState(cache);
    artifact.instructions.clear();
    artifact.instructionCount = 0;
    artifact.instructionSourceUnits = 0;
    artifact.shards.clear();
    artifact.shardSourceUnits = 0;
    artifact.wasmShards.clear();
    artifact.wasmShardBytes = 0;
    artifact.dispatchers.clear();
    artifact.stats.clears++;
  },
  artifactCacheStats(cache: DirectJitArtifactCache): DirectJitArtifactCacheStats {
    const artifact = artifactState(cache);
    return Object.freeze({
      ...artifact.stats,
      instructionEntries: artifact.instructionCount,
      shardEntries: artifact.shards.size,
      sourceUnits: artifact.shardSourceUnits,
    });
  },
});

/** One instruction record staged by an incremental commit. */
interface StagedChange {
  readonly pc: number;
  /** Non-finite `nextPc` removes the cache record instead of adding one. */
  readonly remove: boolean;
  readonly record: CachedInstruction | undefined;
  /** True when the instruction body was emitted or the cached record was rebuilt. */
  readonly changed: boolean;
  /** True when only the share marker changed and the compiled body was reused. */
  readonly metadataOnly: boolean;
}

interface SessionCounters {
  batches: number;
  routeInstalls: number;
  routeRemovals: number;
  compiledShards: number;
  reusedShards: number;
  compiledBlocks: number;
  reusedBlocks: number;
  artifactInstructionHits: number;
  artifactInstructionMisses: number;
  invalidatedBlocks: number;
  bodyBytes: number;
  shardBytes: number;
  dispatcherBytes: number;
  helperBytes: number;
  sharedBodies: number;
  sharedBytes: number;
  shareReusedBodies: number;
  shareReusedRoutes: number;
  spansInstalled: number;
  spansRejected: number;
  loopsInstalled: number;
  loopsRejected: number;
}

/** Delay maps are not part of the binding fingerprint: entries carry their own snapshots. */
function bindingWithDelays(
  binding: DirectJitBinding,
  delays: ReadonlyMap<number, DirectJitDelay> | undefined,
): DirectJitBinding {
  const rest = { ...binding };
  delete rest.delayLoops;
  return delays === undefined ? rest : { ...rest, delayLoops: delays };
}

function sessionShardSize(binding: DirectJitBinding): number {
  const size = binding.shardSize;
  return validIndex(size) && size > 0 ? size : DIRECT_SHARD_SIZE;
}

/**
 * Fixed dispatcher shared by every revision of one session. Routes, continuations and status
 * sets are mutable maps/sets captured by the generated function, so a new instruction only
 * changes lookups; the generated source and its shape never change after creation.
 */
function artifactSessionDispatcher(
  artifact: ArtifactCacheState,
  pcIndex: number,
): { readonly fn: StatelessSessionDispatcher; readonly bytes: number } {
  const cached = artifact.dispatchers.get(pcIndex);
  if (cached !== undefined) return cached;
  const source = [
    '"use strict";',
    'function run(ROUTES, RESUME, REJECTED, ISOLATED, STATE, F, deadline) {',
    'const S = F.states;',
    'const C = STATE.constants;',
    'if (F.time >= deadline) return "deadline";',
    'let pc;',
    'if (F.resume !== 0) {',
    'if (F.due >= deadline) { F.time = deadline; return "deadline"; }',
    'F.time = Math.max(F.time, F.due);',
    'const resume = F.resume;',
    'const resumed = RESUME.get(resume);',
    'if (resumed === undefined) throw new TypeError("Unknown direct JIT continuation");',
    'const next = resumed(F, resume, C);',
    'if (typeof next !== "number") return next;',
    'if (ISOLATED.has(next)) return "invalidated";',
    'pc = next;',
    '} else {',
    'if (F.stopAfterInstruction) return "invalidated";',
    `pc = S[${pcIndex}]; if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);`,
    '}',
    'while (true) {',
    'const route = ROUTES.get(pc);',
    'if (route === undefined) return REJECTED.has(pc) ? "fallback" : "untranslated";',
    'const next = typeof route === "function" ? route(F, deadline, pc, C) : route.step(F, deadline, route.nextPc, C);',
    'if (typeof next !== "number") return next;',
    'pc = next;',
    '}',
    '}',
    'return run;',
  ].join('\n');
  const factory = new Function('H', source) as (
    runtimeHelpers: typeof helpers,
  ) => StatelessSessionDispatcher;
  const entry = { fn: factory(helpers), bytes: source.length };
  artifact.dispatchers.set(pcIndex, entry);
  return entry;
}

const STAGING_HOT_THRESHOLD = 4;
const STAGING_HOT_MIN_HITS = 2;
const STAGING_HOT_SEAL_BYTES = 16_000;
const STAGING_FLUSH_COUNT = 24;
const STAGING_FLUSH_BYTES = 64_000;
const WASM_COLD_PROMOTE_HITS = 128;
const WASM_EDGE_INLINE_THRESHOLD = 64;
const WASM_EDGE_TRACK_BUDGET = 2048;
const WASM_EDGE_INLINE_MAX_ENTRIES = 96;
const WASM_EDGE_INLINE_MAX_WASM_BYTES = 64_000;
const WASM_EDGE_INLINE_MAX_ADDED_SOURCE = 48_000;

interface StagedEntryRecord {
  readonly instruction: Instruction;
  hits: number;
  readonly rawStep: ResidentStep;
  step: ResidentStep;
  readonly resume: ResidentResume | undefined;
}

interface ShardTraceGroup {
  readonly base: ResidentStep;
  readonly heads: Set<number>;
  fallback: ResidentStep;
  pending: boolean;
}

export class DirectJitSessionImpl implements DirectJitSession {
  private readonly routes = new Map<number, SessionRoute>();
  private readonly traces = new Map<number, () => void>();
  private readonly internalTraces = new Map<
    number,
    {
      readonly attempt: ResidentTraceAttempt;
      readonly group: ShardTraceGroup;
      readonly step: ResidentStep;
    }
  >();
  private readonly shardTraces = new Map<ResidentShard, ShardTraceGroup>();
  private readonly resumes = new Map<number, ResidentResume>();
  private readonly rejected = new Set<number>();
  private readonly isolated = new Set<number>();
  private readonly owners = new Map<number, ResidentShard>();
  private wasmSession: WasmSessionRuntime | undefined;
  private readonly wasmPcMap = new Map<number, WasmRegisteredShard>();
  private readonly wasmShardByTable = new Map<number, ResidentShard>();
  private readonly lookupWasmPc = (pc: number): WasmRegisteredShard | undefined =>
    this.wasmPcMap.get(pc);
  private readonly onWasmEdgeExit = (tableIndex: number, targetPc: number): boolean =>
    this.handleWasmEdgeExit(tableIndex, targetPc);
  private readonly onWasmHotEdge = (tableIndex: number, targetPc: number): void => {
    this.inlineHotWasmEdgeByTable(tableIndex, targetPc);
  };
  private readonly shadowOwners = new Map<number, Set<ResidentShard>>();
  private readonly stagedEntries = new Map<number, StagedEntryRecord>();
  private stagedBytes = 0;
  private nextStagedId = 1;
  /** Shared bodies and their live route membership, reclassified only on commits. */
  private readonly sharedVariants: SharedVariant[] = [];
  private readonly variantsByKey = new Map<string, SharedVariant[]>();
  private readonly sharedRoutes = new Map<number, SharedRoute>();
  private readonly shareStates = new Map<number, ShareCategory>();
  /** Current valid share marker index, used to recompute only affected physical keys. */
  private readonly candidateKeys = new Map<number, string>();
  private readonly candidatesByKey = new Map<string, Set<number>>();
  private readonly shareRejected: { -readonly [K in keyof DirectJitShareRejectedStats]: number } = {
    missing: 0,
    invalid: 0,
    single: 0,
    ir: 0,
    delay: 0,
    isolated: 0,
    context: 0,
  };
  private nextSharedVariant = 1;
  private readonly counters: SessionCounters = {
    batches: 0,
    routeInstalls: 0,
    routeRemovals: 0,
    compiledShards: 0,
    reusedShards: 0,
    compiledBlocks: 0,
    reusedBlocks: 0,
    artifactInstructionHits: 0,
    artifactInstructionMisses: 0,
    invalidatedBlocks: 0,
    bodyBytes: 0,
    shardBytes: 0,
    dispatcherBytes: 0,
    helperBytes: 0,
    sharedBodies: 0,
    sharedBytes: 0,
    shareReusedBodies: 0,
    shareReusedRoutes: 0,
    spansInstalled: 0,
    spansRejected: 0,
    loopsInstalled: 0,
    loopsRejected: 0,
  };
  /** Mutable execution counters shared with generated span/loop routes. */
  private readonly runtimeCounters = { spanRuns: 0, loopRounds: 0 };
  /** One installed optimized route per logical PC; the normal step stays callable. */
  private readonly wrappers = new Map<number, InstalledWrapper>();
  private readonly spanStates = new Map<number, 'installed' | 'rejected'>();
  private readonly loopStates = new Map<number, 'installed' | 'rejected'>();
  private readonly loopCandidates = new Set<number>();
  private readonly spanCandidates = new Set<number>();
  private nextOptimizedId = 1;
  private readonly fusedRoutes = new Map<number, FusedRoute>();
  private readonly fusedDeps = new Map<number, Set<FusedRoute>>();
  private readonly edgeProbes = new Map<
    number,
    { readonly cancel: () => void; readonly normal: ResidentStep; readonly step: ResidentStep }
  >();
  private readonly probedPcs = new Set<number>();
  private readonly dominantEdges = new Map<number, number>();
  private readonly hotEdges = new Map<number, readonly number[]>();
  private readonly fusedCodeCache = new Map<
    string,
    {
      readonly id: number;
      readonly step: ResidentStep;
      readonly normals: ResidentStep[];
      readonly traces: (ResidentTraceAttempt | undefined)[] | undefined;
      readonly fallbacks: (ResidentStep | undefined)[] | undefined;
      readonly entryPcs: readonly number[];
      readonly sourceSize: number;
    }
  >();
  private nextFusedId = 1;
  private readonly fusionCounters: FusedCounters = {
    probes: 0,
    installed: 0,
    detaches: 0,
    sourceBytes: 0,
  };
  private timing: PreparedTiming | undefined;
  private timingValid = true;
  private delays: ReadonlyMap<number, DirectJitDelay> | undefined;
  private compileBinding: DirectJitBinding;
  private localSlots = 0;
  private sessionPcs: readonly number[] | undefined = Object.freeze([]);
  private emitStatsValue: DirectJitEmitStats | undefined = undefined;
  private closed = false;
  private readonly runDispatcher: StatelessSessionDispatcher;

  constructor(
    private readonly cache: DirectJitCache,
    private readonly state: DirectJitCacheState,
    private readonly binding: DirectJitBinding,
    private readonly fingerprint: BindingFingerprint,
    private readonly artifactCache: DirectJitArtifactCache,
    private readonly artifact: ArtifactCacheState,
    private readonly artifactBinding: ArtifactBindingContext,
  ) {
    this.delays = binding.delayLoops;
    this.compileBinding = bindingWithDelays(binding, this.delays);
    const dispatcher = artifactSessionDispatcher(artifact, binding.pc.index);
    this.runDispatcher = dispatcher.fn;
    this.counters.dispatcherBytes = dispatcher.bytes;
    const helperBefore = this.state.helperBytes;
    this.prepareTiming();
    for (const pc of this.state.entries.keys()) this.indexOptimizationCandidate(pc);
    // A cache may have been populated by full builds under another delay map. Their bodies
    // carry a delay snapshot, so reconcile it before the first shard adopts the entries.
    const initial = this.reconcileDelays(this.delays);
    if (initial.size) this.applyEntryChanges(initial);
    this.counters.helperBytes += this.state.helperBytes - helperBefore;
    this.wasmSession = ensureWasmSession(state, this.compileBinding);
    this.rebuildAll();
    this.emitStatsValue = undefined;
  }

  get sessionFingerprint(): BindingFingerprint {
    return this.fingerprint;
  }

  get sessionArtifactCache(): DirectJitArtifactCache {
    return this.artifactCache;
  }

  get isDisposed(): boolean {
    return this.closed;
  }

  get localCount(): number {
    return this.localSlots;
  }

  get shardCount(): number {
    return this.closed ? 0 : this.state.shards.length;
  }

  get routeCount(): number {
    return this.routes.size;
  }

  get pcs(): readonly number[] {
    if (this.sessionPcs === undefined)
      this.sessionPcs = Object.freeze([...this.routes.keys()].sort((a, b) => a - b));
    return this.sessionPcs;
  }

  get emitStats(): DirectJitEmitStats {
    if (this.emitStatsValue === undefined) this.refreshEmitStats();
    return this.emitStatsValue!;
  }

  has(pc: number): boolean {
    return !this.closed && this.routes.has(pc);
  }

  private compileTraceFallbackShard(
    shard: ResidentShard,
    heads: ReadonlySet<number>,
  ): ResidentStep {
    const lines = residentShardProgram(shard, this.compileBinding, heads);
    const source = `"use strict";\n${lines.join('\n')}\nreturn stepShard${shard.id};`;
    const factory = new Function('H', source) as (runtime: typeof helpers) => ResidentStep;
    this.counters.compiledShards++;
    this.counters.shardBytes += source.length;
    return factory(helpers);
  }

  private setTraceFallback(shard: ResidentShard, group: ShardTraceGroup, step: ResidentStep): void {
    for (const { pcValue } of shard.entries) this.detachFusionsFor(pcValue);
    const previous = group.fallback;
    group.fallback = step;
    for (const { pcValue } of shard.entries) {
      if (this.routes.get(pcValue) === previous) this.routes.set(pcValue, step);
    }
    if (!group.pending) {
      this.armCrossShardProbes();
      for (const ring of new Set(this.fusedRoutes.values())) {
        if (ring.closed) this.tryExpandClosedRing(ring.headPc);
      }
    }
  }

  private deferTraceFallback(shard: ResidentShard, group: ShardTraceGroup): void {
    if (group.pending) return;
    group.pending = true;
    // Many leases can change before the ordinary shard is needed. Compile the current heads
    // once, then replace this temporary route so future dispatch calls the shard directly.
    const deferred: ResidentStep = (frame, deadline, at, constants) => {
      // An optimized route can retain this function across a later fallback change.
      if (group.fallback !== deferred) return group.fallback(frame, deadline, at, constants);
      const step = this.compileTraceFallbackShard(shard, group.heads);
      group.pending = false;
      this.setTraceFallback(shard, group, step);
      return step(frame, deadline, at, constants);
    };
    this.setTraceFallback(shard, group, deferred);
  }

  private syncWasmRoute(pc: number): void {
    if (this.wasmSession === undefined) return;
    const owner = this.owners.get(pc);
    const reg = owner?.wasmReg;
    if (
      reg !== undefined &&
      reg.wasmPcSet.has(pc) &&
      !this.traces.has(pc) &&
      !this.wrappers.has(pc) &&
      this.routes.get(pc) === owner?.installedStep
    ) {
      if (this.wasmPcMap.get(pc) !== reg) {
        this.wasmPcMap.set(pc, reg);
        this.wasmSession.invalidateDispatchCache();
      }
    } else if (this.wasmPcMap.delete(pc)) {
      this.wasmSession.invalidateDispatchCache();
    }
  }

  private releaseShardWasm(shard: ResidentShard): void {
    const reg = shard.wasmReg;
    if (reg === undefined) return;
    this.wasmShardByTable.delete(reg.tableIndex);
    reg.release();
    shard.wasmReg = undefined;
    shard.edgeHits = undefined;
    shard.edgeTrackRemaining = undefined;
  }

  private shouldEdgeTrack(shard: ResidentShard): boolean {
    return (
      this.useAdaptiveWasm &&
      shard.wasmCompiled === true &&
      (shard.wasmBytes ?? 0) < WASM_EDGE_INLINE_MAX_WASM_BYTES &&
      shard.entries.length + (shard.shadowEntries?.length ?? 0) < WASM_EDGE_INLINE_MAX_ENTRIES
    );
  }

  private handleWasmEdgeExit(tableIndex: number, targetPc: number): boolean {
    const shard = this.wasmShardByTable.get(tableIndex);
    if (shard === undefined || this.closed) return false;
    if (shard.edgeTrackRemaining !== undefined) {
      if (shard.edgeTrackRemaining <= 1) {
        shard.edgeTrackRemaining = 0;
        shard.wasmReg?.setEdgeTrack(false);
      } else {
        shard.edgeTrackRemaining--;
      }
    }
    const triedEdges = (shard.triedWasmEdges ??= new Set());
    if (triedEdges.has(targetPc)) return false;
    const edgeHits = (shard.edgeHits ??= new Map());
    const hits = (edgeHits.get(targetPc) ?? 0) + 1;
    if (hits >= WASM_EDGE_INLINE_THRESHOLD) {
      triedEdges.add(targetPc);
      return true;
    }
    edgeHits.set(targetPc, hits);
    return false;
  }

  private inlineHotWasmEdgeByTable(tableIndex: number, targetPc: number): void {
    const shard = this.wasmShardByTable.get(tableIndex);
    if (shard === undefined || this.closed) return;
    this.inlineHotWasmEdge(shard, targetPc, shard.edgeHits, shard.triedWasmEdges);
  }

  installTrace(
    pc: number,
    attempt: (frame: DirectJitFrame, deadline: number) => number | undefined,
    internalEntries = false,
  ): ReturnType<DirectJitSession['installTrace']> {
    if (
      this.closed ||
      !this.routes.has(pc) ||
      this.isolated.has(pc) ||
      this.wrappers.has(pc) ||
      this.traces.has(pc)
    ) {
      return undefined;
    }
    const ownerShard = this.owners.get(pc);
    const ownerGroup = ownerShard === undefined ? undefined : this.shardTraces.get(ownerShard);
    if (internalEntries && ownerShard !== undefined) {
      const preBase = this.baseRoute(pc);
      if (
        ownerGroup === undefined &&
        !(
          ownerShard.wasmReg !== undefined &&
          ownerShard.wasmReg.allEntriesCovered &&
          ownerShard.wasmReg.wasmPcSet.has(pc) &&
          ownerShard.installedStep === preBase
        ) &&
        typeof preBase === 'function' &&
        ownerShard.entries.length > 0 &&
        (ownerShard.functions?.step === preBase || ownerShard.installedStep === preBase) &&
        ownerShard.entries.some((entry) => this.traces.has(entry.pcValue))
      ) {
        return undefined;
      }
    }
    let suspendedClosedRings: (readonly number[])[] = [];
    if (internalEntries) this.detachFusionsFor(pc);
    else suspendedClosedRings = this.suspendFusionsFor(pc);
    const normal = this.routes.get(pc);
    if (!normal) return undefined;
    const shadowSet = this.shadowOwners.get(pc);
    const wasmShadows: WasmRegisteredShard[] = [];
    const nonWasmShadows: ResidentShard[] = [];
    if (shadowSet !== undefined && shadowSet.size > 0) {
      for (const shadow of shadowSet) {
        if (shadow.wasmReg !== undefined) {
          if (shadow.wasmReg.wasmPcSet.has(pc)) {
            wasmShadows.push(shadow.wasmReg);
            shadow.wasmReg.setTracePc(pc, true);
          }
        } else {
          nonWasmShadows.push(shadow);
        }
      }
    }
    if (nonWasmShadows.length > 0) {
      let refreshedAny = false;
      for (const other of nonWasmShadows) {
        if (other.shadowEntries !== undefined) {
          const kept = other.shadowEntries.filter((entry) => entry.pcValue !== pc);
          other.shadowEntries = kept.length > 0 ? kept : undefined;
          other.triedWasmEdges = undefined;
          other.dirty = true;
        }
        shadowSet?.delete(other);
        if (shadowSet !== undefined && shadowSet.size === 0) this.shadowOwners.delete(pc);
        if (other === ownerShard && internalEntries) continue;
        const otherGroup = this.shardTraces.get(other);
        if (otherGroup !== undefined) {
          this.deferTraceFallback(other, otherGroup);
        } else {
          this.releaseShardWasm(other);
          this.counters.shardBytes += compileResidentShard(
            this.state,
            other,
            this.compileBinding,
            this.artifact,
            this.artifactBinding,
            this.wasmSession,
            this.useAdaptiveWasm,
          );
          this.counters.compiledShards++;
          this.installShard(other);
          refreshedAny = true;
        }
      }
      if (refreshedAny && (this.loopCandidates.size > 0 || this.spanCandidates.size > 0)) {
        this.refreshOptimizations();
      }
    }
    const clearShadowTraces = (): void => {
      for (let i = 0; i < wasmShadows.length; i++) {
        wasmShadows[i]!.setTracePc(pc, false);
      }
      const curShadows = this.shadowOwners.get(pc);
      if (curShadows !== undefined) {
        for (const shadow of curShadows) shadow.wasmReg?.setTracePc(pc, false);
      }
    };
    const curGroup = ownerShard === undefined ? undefined : this.shardTraces.get(ownerShard);
    // Only a proven hot loop requests internal back edges. Wasm shards handle internal trace
    // heads dynamically via linear-memory bitmasks without recompiling; JS shards use ShardTraceGroup.
    if (internalEntries) {
      const shard = ownerShard;
      if (
        shard !== undefined &&
        shard.wasmReg !== undefined &&
        shard.wasmReg.allEntriesCovered &&
        shard.wasmReg.wasmPcSet.has(pc) &&
        shard.installedStep === normal &&
        curGroup === undefined &&
        this.wasmSession !== undefined
      ) {
        const reg = shard.wasmReg;
        const wasmSession = this.wasmSession;
        reg.setTracePc(pc, true);
        const step: ResidentStep = (frame, deadline, at, constants) =>
          attempt(frame, deadline) ??
          (shard.wasmReg === reg
            ? wasmSession.runChain(
                frame,
                deadline,
                at,
                reg,
                constants,
                this.lookupWasmPc,
                this.onWasmEdgeExit,
                this.onWasmHotEdge,
              )
            : (shard.installedStep ?? normal)(frame, deadline, at, constants));
        this.routes.set(pc, step);
        let active = true;
        const dispose = () => {
          if (!active) return;
          active = false;
          this.traces.delete(pc);
          reg.setTracePc(pc, false);
          shard.wasmReg?.setTracePc(pc, false);
          clearShadowTraces();
          if (this.routes.get(pc) === step) {
            this.routes.set(pc, shard.installedStep ?? normal);
          }
          this.syncWasmRoute(pc);
        };
        this.traces.set(pc, dispose);
        this.syncWasmRoute(pc);
        return {
          get active() {
            return active;
          },
          dispose,
        };
      }
      if (
        shard !== undefined &&
        typeof normal === 'function' &&
        shard.entries.length > 0 &&
        (curGroup !== undefined
          ? normal === curGroup.fallback
          : shard.functions?.step === normal || shard.installedStep === normal)
      ) {
        if (
          curGroup === undefined &&
          shard.entries.some((entry) => this.traces.has(entry.pcValue))
        ) {
          clearShadowTraces();
          return undefined;
        }
        const group: ShardTraceGroup = curGroup ?? {
          base: normal,
          heads: new Set(),
          fallback: normal,
          pending: false,
        };
        const step: ResidentStep = (frame, deadline, at, constants) =>
          attempt(frame, deadline) ?? group.fallback(frame, deadline, at, constants);
        group.heads.add(pc);
        if (curGroup === undefined) this.shardTraces.set(shard, group);
        this.routes.set(pc, step);
        this.internalTraces.set(pc, { attempt, group, step });
        this.deferTraceFallback(shard, group);
        let active = true;
        const dispose = () => {
          if (!active) return;
          active = false;
          this.internalTraces.delete(pc);
          this.detachFusionsFor(pc);
          this.traces.delete(pc);
          clearShadowTraces();
          group.heads.delete(pc);
          if (this.routes.get(pc) === step) this.routes.set(pc, group.fallback);
          if (group.heads.size === 0) {
            this.shardTraces.delete(shard);
            group.pending = false;
            this.setTraceFallback(shard, group, group.base);
          } else {
            this.deferTraceFallback(shard, group);
          }
          for (const entry of shard.entries) this.syncWasmRoute(entry.pcValue);
        };
        this.traces.set(pc, dispose);
        for (const entry of shard.entries) this.syncWasmRoute(entry.pcValue);
        return {
          get active() {
            return active;
          },
          dispose,
        };
      }
    }
    // An entry-only trace can temporarily cover a sibling route in an internal trace group.
    // Its miss and release must use the current fallback, not the one present at install time.
    const entryFallbackGroup = normal === curGroup?.fallback ? curGroup : undefined;
    const step: ResidentStep = (frame, deadline, at, constants) =>
      attempt(frame, deadline) ??
      (typeof normal === 'function'
        ? (entryFallbackGroup?.fallback ?? normal)(frame, deadline, at, constants)
        : normal.step(frame, deadline, normal.nextPc, constants));
    this.routes.set(pc, step);
    let active = true;
    const dispose = () => {
      if (!active) return;
      active = false;
      if (this.routes.get(pc) === step) this.routes.set(pc, entryFallbackGroup?.fallback ?? normal);
      this.traces.delete(pc);
      clearShadowTraces();
      this.syncWasmRoute(pc);
      if (!this.closed) {
        for (const ringPcs of suspendedClosedRings) {
          this.tryInstallClosedRingPcs(ringPcs);
        }
        if (!this.fusedRoutes.get(pc)?.closed) {
          this.tryAssembleFrom(pc);
        }
        if (!this.fusedRoutes.get(pc)?.closed) {
          for (const memberPc of this.dominantEdges.keys()) {
            if (
              this.dominantEdges.get(memberPc) === pc ||
              this.hotEdges.get(memberPc)?.includes(pc)
            ) {
              this.tryAssembleFrom(memberPc);
              if (this.fusedRoutes.get(pc)?.closed) break;
            }
          }
        }
        if (!this.fusedRoutes.get(pc)?.closed) {
          for (const ring of new Set(this.fusedRoutes.values())) {
            if (ring.closed) this.tryExpandClosedRing(ring.headPc);
          }
        }
      }
      this.armCrossShardProbes();
    };
    this.traces.set(pc, dispose);
    this.syncWasmRoute(pc);
    return {
      get active() {
        return active;
      },
      dispose,
    };
  }

  private detachTraces(): void {
    for (const dispose of [...this.traces.values()]) dispose();
    this.internalTraces.clear();
    this.shardTraces.clear();
  }

  run(frame: DirectJitFrame, deadline: number): DirectJitRunResult {
    if (this.closed) return 'untranslated';
    const wasm = this.wasmSession;
    if (wasm === undefined) {
      return this.runDispatcher(
        this.routes,
        this.resumes,
        this.rejected,
        this.isolated,
        this.state,
        frame,
        deadline,
      );
    }
    if (frame.time >= deadline) return 'deadline';
    frame.wasmStatesValid = false;
    frame.wasmMirrorsValid = false;
    const S = frame.states;
    const C = this.state.constants;
    const pcIndex = this.binding.pc.index;
    let pc: number;
    if (frame.resume !== 0) {
      if (frame.due >= deadline) {
        frame.time = deadline;
        return 'deadline';
      }
      frame.time = Math.max(frame.time, frame.due);
      const resume = frame.resume;
      const resumed = this.resumes.get(resume);
      if (resumed === undefined) throw new TypeError('Unknown direct JIT continuation');
      const next = resumed(frame, resume, C);
      if (typeof next !== 'number') return next;
      if (this.isolated.has(next)) return 'invalidated';
      pc = next;
    } else {
      if (frame.stopAfterInstruction) return 'invalidated';
      pc = S[pcIndex] as number;
      if (!(typeof pc === 'number' && pc < Infinity && pc > -Infinity)) helpers.checkPc(pc);
    }
    while (true) {
      const wasmReg = this.wasmPcMap.get(pc);
      if (wasmReg !== undefined) {
        const next = wasm.runChain(
          frame,
          deadline,
          pc,
          wasmReg,
          C,
          this.lookupWasmPc,
          this.onWasmEdgeExit,
          this.onWasmHotEdge,
        );
        if (typeof next !== 'number') return next;
        pc = next;
        continue;
      }
      const route = this.routes.get(pc);
      if (route === undefined) return this.rejected.has(pc) ? 'fallback' : 'untranslated';
      const next =
        typeof route === 'function'
          ? route(frame, deadline, pc, C)
          : route.step(frame, deadline, route.nextPc, C);
      if (typeof next !== 'number') return next;
      pc = next;
    }
  }

  add(instructions: readonly DirectJitInstruction[]): void {
    this.assertActive();
    const helperBefore = this.state.helperBytes;
    const seen = new Set<number>();
    const staged = new Map<number, StagedChange>();
    let sharingTouched = false;
    for (const instruction of instructions) {
      if (!Number.isFinite(instruction.pc) || seen.has(instruction.pc)) continue;
      seen.add(instruction.pc);
      const cached = this.state.entries.get(instruction.pc);
      if (cached !== undefined && (cached.share !== undefined || cached.shareInvalid))
        sharingTouched = true;
      if (!Number.isFinite(instruction.nextPc)) {
        // The first occurrence of a PC owns it even when that occurrence deletes the entry.
        staged.set(instruction.pc, {
          pc: instruction.pc,
          remove: true,
          record: undefined,
          changed: true,
          metadataOnly: false,
        });
        continue;
      }
      const delay = delayFingerprint(this.delays?.get(instruction.pc));
      const marker = readShare(instruction.share);
      const span = readSpan(instruction.span, instruction.pc);
      const loop = readLoop(instruction.loop);
      if (instruction.share !== undefined || marker.invalid) sharingTouched = true;
      if (
        cached !== undefined &&
        cached.body === instruction.body &&
        cached.nextPc === instruction.nextPc &&
        cached.requiresBatchFallback === instruction.requiresBatchFallback &&
        sameDelay(cached.delay, delay)
      ) {
        const compiled = cached.instruction;
        if (compiled !== undefined) compiled.resumeId = cached.resumeId ?? 0;
        const sameMarkers =
          sameSpan(cached.span, span.span) &&
          cached.spanInvalid === span.invalid &&
          sameLoop(cached.loop, loop.loop) &&
          cached.loopInvalid === loop.invalid;
        if (
          sameShare(cached.share, marker.share) &&
          cached.shareInvalid === marker.invalid &&
          sameMarkers
        ) {
          staged.set(instruction.pc, {
            pc: instruction.pc,
            remove: false,
            record: cached,
            changed: false,
            metadataOnly: false,
          });
        } else if (cached.share !== undefined) {
          // Leaving a shared group must not expose the old normal continuation id again:
          // a suspended frame keeps its old function, and the independent route gets a new id.
          staged.set(instruction.pc, {
            pc: instruction.pc,
            remove: false,
            record: this.compileRecord(instruction, delay, marker, span, loop),
            changed: true,
            metadataOnly: false,
          });
        } else {
          sharingTouched = true;
          staged.set(instruction.pc, {
            pc: instruction.pc,
            remove: false,
            record: {
              ...cached,
              share: marker.share,
              shareInvalid: marker.invalid,
              span: span.span,
              spanInvalid: span.invalid,
              loop: loop.loop,
              loopInvalid: loop.invalid,
            },
            changed: false,
            metadataOnly: true,
          });
        }
        continue;
      }
      staged.set(instruction.pc, {
        pc: instruction.pc,
        remove: false,
        record: this.compileRecord(instruction, delay, marker, span, loop),
        changed: true,
        metadataOnly: false,
      });
    }
    if (!staged.size) {
      this.counters.batches++;
      return;
    }
    // Entry and shard commits happen only after every body compiled; a non-`unsupported`
    // exception therefore leaves the previous route table intact.
    this.commitChanges(staged, sharingTouched);
    this.counters.helperBytes += this.state.helperBytes - helperBefore;
    this.counters.batches++;
  }

  remove(pcs: readonly number[]): void {
    this.assertActive();
    const seen = new Set<number>();
    const staged = new Map<number, StagedChange>();
    for (const pc of pcs) {
      if (!Number.isFinite(pc) || seen.has(pc)) continue;
      seen.add(pc);
      if (!this.state.entries.has(pc)) continue;
      staged.set(pc, {
        pc,
        remove: true,
        record: undefined,
        changed: true,
        metadataOnly: false,
      });
    }
    if (!staged.size) return;
    this.commitChanges(staged, false);
  }

  updateDelays(delays?: ReadonlyMap<number, DirectJitDelay>): void {
    this.assertActive();
    const effective = delays ?? this.binding.delayLoops;
    if (
      (this.delays === undefined || this.delays.size === 0) &&
      (effective === undefined || effective.size === 0)
    ) {
      this.delays = effective;
      return;
    }
    this.delays = effective;
    this.compileBinding = bindingWithDelays(this.binding, effective);
    const helperBefore = this.state.helperBytes;
    const staged = this.reconcileDelays(effective);
    if (!staged.size) return;
    this.commitChanges(staged, false);
    this.counters.helperBytes += this.state.helperBytes - helperBefore;
  }

  clear(): void {
    this.assertActive();
    this.detachTraces();
    this.detachAllFusions(true);
    this.counters.routeRemovals += this.routes.size;
    this.routes.clear();
    this.wasmPcMap.clear();
    this.wasmShardByTable.clear();
    this.wasmSession?.invalidateDispatchCache();
    this.resumes.clear();
    this.rejected.clear();
    this.isolated.clear();
    this.owners.clear();
    this.clearAllShadows();
    this.clearStagedEntries();
    this.sharedVariants.length = 0;
    this.variantsByKey.clear();
    this.sharedRoutes.clear();
    this.shareStates.clear();
    this.candidateKeys.clear();
    this.candidatesByKey.clear();
    this.wrappers.clear();
    this.spanStates.clear();
    this.loopStates.clear();
    this.loopCandidates.clear();
    this.spanCandidates.clear();
    this.nextSharedVariant = 1;
    this.state.entries.clear();
    this.state.constants = [];
    clearResistorSlots(this.state);
    this.state.functions.clear();
    for (const shard of this.state.shards) this.releaseShardWasm(shard);
    this.state.shards.length = 0;
    this.state.nextShard = 1;
    // Timing helpers also live in the cache's constant/function tables; resolve them again
    // against the cleared tables before the next commit can install an optimized route.
    this.timing = undefined;
    this.timingValid = true;
    const helperBefore = this.state.helperBytes;
    this.prepareTiming();
    this.counters.helperBytes += this.state.helperBytes - helperBefore;
    // `nextResume` intentionally keeps growing: a suspended frame must never observe a
    // reused identifier pointing at a different body after a clear.
    this.state.stats.clears++;
    this.refreshPcs();
    this.emitStatsValue = undefined;
  }

  stats(): DirectJitSessionStats {
    let candidates = 0;
    for (const pcs of this.candidatesByKey.values()) candidates += pcs.size;
    let groups = 0;
    for (const variant of this.sharedVariants)
      if (variant.functions !== undefined && variant.entries.size > 0) groups++;
    return Object.freeze({
      batches: this.counters.batches,
      routeInstalls: this.counters.routeInstalls,
      routeRemovals: this.counters.routeRemovals,
      compiledShards: this.counters.compiledShards,
      reusedShards: this.counters.reusedShards,
      compiledBlocks: this.counters.compiledBlocks,
      reusedBlocks: this.counters.reusedBlocks,
      artifactInstructionHits: this.counters.artifactInstructionHits,
      artifactInstructionMisses: this.counters.artifactInstructionMisses,
      invalidatedBlocks: this.counters.invalidatedBlocks,
      routes: this.routes.size,
      shards: this.closed ? 0 : this.state.shards.length,
      bodyBytes: this.counters.bodyBytes,
      shardBytes: this.counters.shardBytes,
      dispatcherBytes: this.counters.dispatcherBytes,
      helperBytes: this.counters.helperBytes,
      shareCandidates: this.closed ? 0 : candidates,
      shareGroups: groups,
      sharedRoutes: this.sharedRoutes.size,
      shareReusedBodies: this.counters.shareReusedBodies,
      shareReusedRoutes: this.counters.shareReusedRoutes,
      shareRejected: Object.freeze({ ...this.shareRejected }),
      sharedBodies: this.counters.sharedBodies,
      sharedBytes: this.counters.sharedBytes,
      spansInstalled: this.counters.spansInstalled,
      spansRejected: this.counters.spansRejected,
      spanRuns: this.runtimeCounters.spanRuns,
      loopsInstalled: this.counters.loopsInstalled,
      loopsRejected: this.counters.loopsRejected,
      loopRounds: this.runtimeCounters.loopRounds,
    });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.detachTraces();
    this.detachAllFusions(true);
    this.routes.clear();
    this.wasmPcMap.clear();
    this.wasmShardByTable.clear();
    this.wasmSession?.invalidateDispatchCache();
    this.resumes.clear();
    this.rejected.clear();
    this.isolated.clear();
    this.owners.clear();
    this.clearAllShadows();
    this.clearStagedEntries();
    this.sharedVariants.length = 0;
    this.variantsByKey.clear();
    this.sharedRoutes.clear();
    this.shareStates.clear();
    this.candidateKeys.clear();
    this.candidatesByKey.clear();
    this.wrappers.clear();
    this.spanStates.clear();
    this.loopStates.clear();
    this.loopCandidates.clear();
    this.spanCandidates.clear();
    this.refreshPcs();
    if (directJitSessions.get(this.cache) === this) directJitSessions.delete(this.cache);
  }

  private assertActive(): void {
    if (this.closed) throw new TypeError('Direct JIT session has been disposed');
  }

  /**
   * Resolve the device timing guard once. A malformed slot or an unprovable helper disables
   * every span/loop admission for this session instead of weakening the normal path.
   */
  private prepareTiming(): void {
    const timing = this.binding.directTiming;
    if (timing === undefined) return;
    if (!validIndex(timing.elapsed) || !validIndex(timing.deadline)) {
      this.timingValid = false;
      return;
    }
    let blocked: TimingGuard | undefined;
    if (timing.blocked !== undefined) {
      blocked = this.guardTarget(timing.blocked);
      if (blocked === undefined) {
        this.timingValid = false;
        return;
      }
    }
    this.timing = {
      elapsed: timing.elapsed,
      deadline: timing.deadline,
      blocked,
    };
  }

  private resistorSlotFor(pin: string, resistance: number): number {
    const key = `${pin}\0${resistance}`;
    let slot = this.state.resistorSlots.get(key);
    if (slot === undefined) {
      slot = this.state.resistorSlots.size;
      this.state.resistorSlots.set(key, slot);
    }
    return slot;
  }

  /** Compile a zero-argument pure bool function and return its captured call target. */
  private guardTarget(name: string): TimingGuard | undefined {
    const fn = this.binding.functions?.get(name);
    if (
      fn === undefined ||
      fn.pure !== true ||
      fn.params.length !== 0 ||
      fn.returns?.kind !== 'bool'
    )
      return undefined;
    let analysis;
    try {
      analysis = analyzeBody(fn.body, {}, false);
    } catch {
      return undefined;
    }
    const effects = analysis.effects;
    if (
      effects.writes.length ||
      effects.calls.length ||
      effects.maySuspend ||
      effects.mayStop ||
      effects.mayRedirect ||
      effects.timeDependent ||
      effects.random
    )
      return undefined;
    const states = new Set<number>();
    const memories = new Set<number>();
    for (const read of effects.reads) {
      if (read.startsWith('state:')) {
        const index = this.binding.states.get(read.slice('state:'.length));
        if (!validIndex(index)) return undefined;
        states.add(index);
      } else if (read.startsWith('memory:')) {
        const index = this.binding.memories.get(read.slice('memory:'.length));
        if (!validIndex(index)) return undefined;
        memories.add(index);
      } else return undefined;
    }
    if (!guardRegion(fn.body, this.binding, analysis.constants)) return undefined;
    try {
      const compiled = this.resolveFunction(name, this.resistorSlotFor.bind(this));
      if (
        compiled.body.writeStates.size ||
        compiled.body.writeMemories.size ||
        compiled.body.duration !== undefined ||
        compiled.body.stop ||
        compiled.body.isolated
      )
        return undefined;
      return { name, target: compiled.target, states, memories };
    } catch {
      return undefined;
    }
  }

  private baseRoute(pc: number): ResidentStep | undefined {
    const fused = this.fusedRoutes.get(pc);
    if (fused !== undefined && this.routes.get(pc) === fused.step) {
      return fused.normalHeads.get(pc);
    }
    const probe = this.edgeProbes.get(pc);
    if (probe !== undefined && this.routes.get(pc) === probe.step) {
      return probe.normal;
    }
    const wrapper = this.wrappers.get(pc);
    const current = this.routes.get(pc);
    if (wrapper !== undefined && current === wrapper.wrapper) return wrapper.normal;
    return typeof current === 'function' ? current : undefined;
  }

  private loopPlanFor(pc: number, record: CachedInstruction): LoopPlan | undefined {
    if (!this.timingValid || record.loop === undefined || record.loopInvalid) return undefined;
    if (record.span !== undefined || record.delay !== undefined) return undefined;
    const instruction = record.instruction;
    if (instruction === undefined || this.sharedRoutes.has(pc)) return undefined;
    if (this.timing !== undefined) {
      for (const [name, index] of this.binding.states) {
        if (index !== this.timing.elapsed) continue;
        if (this.binding.entryBlockedStates?.has(name) || this.binding.blockedStates?.has(name))
          return undefined;
      }
    }
    if (this.baseRoute(pc) === undefined) return undefined;
    return loopProof(pc, record.body, instruction, this.binding, record.loop, this.timing);
  }

  private spanPlanFor(
    pc: number,
    record: CachedInstruction,
    loops: ReadonlySet<number>,
  ): SpanPlan | undefined {
    if (!this.timingValid || record.span === undefined || record.spanInvalid) return undefined;
    const start = record.instruction;
    if (
      start === undefined ||
      record.loop !== undefined ||
      start.isolated ||
      record.delay !== undefined ||
      this.sharedRoutes.has(pc) ||
      loops.has(pc) ||
      this.baseRoute(pc) === undefined
    )
      return undefined;
    const pcs = record.span.pcs;
    const prefix: SpanMember[] = [];
    let terminal: Instruction | undefined;
    let duration = 0;
    for (let index = 0; index < pcs.length; index++) {
      const memberPc = pcs[index]!;
      const memberRecord = this.state.entries.get(memberPc);
      const instruction = memberRecord?.instruction;
      if (memberRecord === undefined || instruction === undefined) return undefined;
      if (this.sharedRoutes.has(memberPc) || loops.has(memberPc)) return undefined;
      if (this.baseRoute(memberPc) === undefined) return undefined;
      if (memberPc !== pc && memberRecord.span !== undefined) return undefined;
      if (index < pcs.length - 1) {
        if (memberRecord.nextPc !== pcs[index + 1]) return undefined;
        if (
          instruction.isolated ||
          instruction.stop ||
          instruction.guard.length !== 0 ||
          instruction.barrier.length !== 0 ||
          instruction.duration === undefined ||
          instruction.dynamicDuration
        )
          return undefined;
        const memberDuration = Number(instruction.duration);
        if (!Number.isSafeInteger(memberDuration) || memberDuration <= 0) return undefined;
        const { operations } = memberRecord.body;
        const constants = constantsOf(memberRecord.body);
        let tail: TimingWrite | undefined;
        if (!spanPrefixProof(operations, constants, this.binding, this.timing)) {
          const elapse = operations.findIndex((operation) => operation.kind === 'elapse');
          if (
            elapse < 0 ||
            !spanPrefixProof(operations.slice(0, elapse + 1), constants, this.binding, this.timing)
          )
            return undefined;
          tail = guardedTimingTail(
            operations.slice(elapse + 1),
            this.timing,
            this.binding,
            constants,
            memberDuration,
          );
          if (tail === undefined) return undefined;
          for (const [name, slot] of this.binding.states) {
            if (slot === tail.accumulator && this.binding.blockedStates?.has(name))
              return undefined;
          }
        }
        if (!Number.isSafeInteger(duration + memberDuration)) return undefined;
        duration += memberDuration;
        prefix.push({ instruction, tail });
      } else {
        const writesState = [...instruction.writeStates].some(
          (name) => name !== this.binding.pc.name,
        );
        if (
          instruction.isolated ||
          instruction.stop ||
          instruction.guard.length !== 0 ||
          (!writesState && instruction.writeMemories.size === 0)
        )
          return undefined;
        terminal = instruction;
      }
    }
    if (terminal === undefined) return undefined;
    const entries = prefix.map((member) => member.instruction);
    return {
      pcs,
      prefix,
      terminal,
      duration,
      timing: this.timing,
      barrier: [
        ...barrierWords(entries, 'writeStates', this.binding.states, 'BS'),
        ...barrierWords(entries, 'writeMemories', this.binding.memories, 'BM'),
      ],
    };
  }

  private dropWrapper(pc: number): void {
    this.detachFusionsFor(pc);
    const wrapper = this.wrappers.get(pc);
    if (wrapper === undefined) return;
    this.wrappers.delete(pc);
    if (this.routes.get(pc) === wrapper.wrapper) {
      this.routes.set(pc, wrapper.normal);
      this.syncWasmRoute(pc);
      this.counters.routeInstalls++;
    }
  }

  private installWrapper(
    pc: number,
    kind: 'loop' | 'span',
    plan: LoopPlan | SpanPlan,
    normal: ResidentStep,
    source: (id: number) => string,
  ): void {
    this.detachFusionsFor(pc);
    const previous = this.wrappers.get(pc);
    if (
      previous !== undefined &&
      previous.kind === kind &&
      sameOptimizationPlan(previous.plan, plan)
    ) {
      if (previous.normal === normal) {
        if (this.routes.get(pc) !== previous.wrapper) {
          this.routes.set(pc, previous.wrapper);
          this.syncWasmRoute(pc);
          this.counters.routeInstalls++;
        }
        return;
      }
      const wrapper = previous.factory(this.state.constants, helpers, normal, this.runtimeCounters);
      this.wrappers.set(pc, { ...previous, normal, wrapper });
      this.routes.set(pc, wrapper);
      this.syncWasmRoute(pc);
      this.counters.routeInstalls++;
      const affectedShadows = this.evictShadowPcs([pc]);
      if (affectedShadows.size > 0) {
        const compiled = this.compileShards();
        for (const s of compiled) this.installShard(s);
      }
      return;
    }
    if (previous !== undefined) this.dropWrapper(pc);
    const id = this.nextOptimizedId++;
    const body = source(id);
    const text = `"use strict"; return (${body});`;
    const factory = new Function('C', 'H', 'NORMAL', 'COUNT', text) as OptimizedStepFactory;
    const wrapper = factory(this.state.constants, helpers, normal, this.runtimeCounters);
    this.wrappers.set(pc, { kind, plan, id, source: text, factory, normal, wrapper });
    this.routes.set(pc, wrapper);
    this.syncWasmRoute(pc);
    this.counters.routeInstalls++;
    const affectedShadows = this.evictShadowPcs([pc]);
    if (affectedShadows.size > 0) {
      const compiled = this.compileShards();
      for (const s of compiled) this.installShard(s);
    }
  }

  private refreshOptimizations(): void {
    if (
      this.loopCandidates.size === 0 &&
      this.spanCandidates.size === 0 &&
      this.wrappers.size === 0 &&
      this.loopStates.size === 0 &&
      this.spanStates.size === 0
    ) {
      return;
    }
    const loops = new Map<number, LoopPlan>();
    const loopStates = new Map<number, 'installed' | 'rejected'>();
    for (const pc of this.loopCandidates) {
      const record = this.state.entries.get(pc);
      if (record === undefined || (record.loop === undefined && !record.loopInvalid)) continue;
      const plan = this.loopPlanFor(pc, record);
      if (plan === undefined) loopStates.set(pc, 'rejected');
      else {
        loops.set(pc, plan);
        loopStates.set(pc, 'installed');
      }
    }
    for (const [pc, wrapper] of [...this.wrappers])
      if (wrapper.kind === 'loop' && !loops.has(pc)) this.dropWrapper(pc);
    for (const [pc, plan] of loops) {
      const normal = this.baseRoute(pc);
      if (normal === undefined) continue;
      this.installWrapper(pc, 'loop', plan, normal, (id) =>
        loopStepSource(plan, id, plan.instruction.barrier),
      );
    }
    this.applyLoopStates(loopStates);

    const installedLoops = new Set(loops.keys());
    const spans = new Map<number, SpanPlan>();
    const spanStates = new Map<number, 'installed' | 'rejected'>();
    for (const pc of this.spanCandidates) {
      const record = this.state.entries.get(pc);
      if (record === undefined || (record.span === undefined && !record.spanInvalid)) continue;
      const plan = this.spanPlanFor(pc, record, installedLoops);
      if (plan === undefined) spanStates.set(pc, 'rejected');
      else {
        spans.set(pc, plan);
        spanStates.set(pc, 'installed');
      }
    }
    for (const [pc, wrapper] of [...this.wrappers])
      if (wrapper.kind === 'span' && !spans.has(pc)) this.dropWrapper(pc);
    for (const [pc, plan] of spans) {
      const normal = this.baseRoute(pc);
      if (normal === undefined) continue;
      this.installWrapper(pc, 'span', plan, normal, (id) =>
        spanStepSource(plan, id, this.binding, this.binding.host === true),
      );
    }
    this.applySpanStates(spanStates);
  }

  private applyLoopStates(next: ReadonlyMap<number, 'installed' | 'rejected'>): void {
    for (const pc of [...this.loopStates.keys()]) if (!next.has(pc)) this.loopStates.delete(pc);
    for (const [pc, state] of next) {
      if (this.loopStates.get(pc) === state) continue;
      if (state === 'installed') this.counters.loopsInstalled++;
      else this.counters.loopsRejected++;
      this.loopStates.set(pc, state);
    }
  }

  private applySpanStates(next: ReadonlyMap<number, 'installed' | 'rejected'>): void {
    for (const pc of [...this.spanStates.keys()]) if (!next.has(pc)) this.spanStates.delete(pc);
    for (const [pc, state] of next) {
      if (this.spanStates.get(pc) === state) continue;
      if (state === 'installed') this.counters.spansInstalled++;
      else this.counters.spansRejected++;
      this.spanStates.set(pc, state);
    }
  }

  /** Recompile only entries whose counter/cycles/pending snapshot changed. */
  private reconcileDelays(
    delays: ReadonlyMap<number, DirectJitDelay> | undefined,
  ): Map<number, StagedChange> {
    const staged = new Map<number, StagedChange>();
    for (const [pc, cached] of this.state.entries) {
      const delay = delayFingerprint(delays?.get(pc));
      if (sameDelay(cached.delay, delay)) continue;
      const record = this.compileRecord(
        {
          pc,
          nextPc: cached.nextPc,
          body: cached.body,
          requiresBatchFallback: cached.requiresBatchFallback,
        },
        delay,
        { share: cached.share, invalid: cached.shareInvalid },
        { span: cached.span, invalid: cached.spanInvalid },
        { loop: cached.loop, invalid: cached.loopInvalid },
      );
      staged.set(pc, {
        pc,
        remove: false,
        record,
        changed: true,
        metadataOnly: false,
      });
    }
    return staged;
  }

  private compileRecord(
    instruction: DirectJitInstruction,
    delay: DelayFingerprint | undefined,
    share: ShareStamp,
    span: SpanStampResult,
    loop: LoopStampResult,
  ): CachedInstruction {
    const compiled = this.compileInstruction(instruction, delay);
    // A recompiled body always receives a fresh continuation id. Reusing the previous id
    // would retarget frames suspended in the old body at the new suffix.
    let resumeId: number | undefined;
    if (compiled.instruction?.duration !== undefined) resumeId = this.state.nextResume++;
    if (compiled.instruction !== undefined) compiled.instruction.resumeId = resumeId ?? 0;
    return {
      body: instruction.body,
      nextPc: instruction.nextPc,
      requiresBatchFallback: instruction.requiresBatchFallback,
      delay,
      instruction: compiled.instruction,
      artifactHit: compiled.artifactHit,
      resumeId,
      share: share.share,
      shareInvalid: share.invalid,
      span: span.span,
      spanInvalid: span.invalid,
      loop: loop.loop,
      loopInvalid: loop.invalid,
    };
  }

  private compileInstruction(
    instruction: DirectJitInstruction,
    delay: DelayFingerprint | undefined,
  ): { instruction: Instruction | undefined; artifactHit: boolean } {
    // Enabling the artifact cache is an explicit compiler-side opt-in. A local cache hit is
    // handled before this point, so every lookup here is a genuine cross-session attempt.
    const gated = instruction.requiresBatchFallback === true;
    const reused = gated
      ? undefined
      : reuseArtifactInstruction(this.state, this.artifactBinding, instruction, delay);
    if (reused !== undefined) {
      this.counters.artifactInstructionHits++;
      return { instruction: reused, artifactHit: true };
    }
    if (!gated && artifactUsable(this.state) !== undefined)
      this.counters.artifactInstructionMisses++;
    const capture = artifactCapture(this.state);
    const resistorSlot = (pin: string, resistance: number): number => {
      const key = `${pin}\0${resistance}`;
      let slot = this.state.resistorSlots.get(key);
      if (slot === undefined) {
        slot = this.state.resistorSlots.size;
        this.state.resistorSlots.set(key, slot);
      }
      return slot;
    };
    const resolveFunction: ResolveFunction = (name) => this.resolveFunction(name, resistorSlot);
    try {
      const compiled = new Instruction(
        this.compileBinding,
        capture,
        resistorSlot,
        resolveFunction,
      ).compile(instruction);
      compiled.artifactKey =
        (gated
          ? undefined
          : insertArtifactInstruction(
              this.state,
              this.artifactBinding,
              instruction,
              delay,
              compiled,
            )) ?? privateArtifactKey(compiled);
      return { instruction: compiled, artifactHit: false };
    } catch (error) {
      if (error !== unsupported) throw error;
      return { instruction: undefined, artifactHit: false };
    }
  }

  private resolveFunction(
    name: string,
    resistorSlot: (pin: string, resistance: number) => number,
  ): ReturnType<ResolveFunction> {
    const cached = this.state.functions.get(name);
    if (cached === null) throw unsupported;
    if (cached !== undefined) return cached;
    // Reject cycles and missing callees before any caller body starts executing.
    this.state.functions.set(name, null);
    const fn = this.binding.functions?.get(name);
    if (fn === undefined) throw unsupported;
    const constants: unknown[] = [];
    const captureLocal = (value: unknown): string => `C[${constants.push(value) - 1}]`;
    const body = new Instruction(
      this.compileBinding,
      captureLocal,
      resistorSlot,
      (callee) => {
        const nested = this.resolveFunction(callee, resistorSlot);
        return { ...nested, target: captureLocal(nested.run) };
      },
      fn,
    );
    const run = body.compileFunction(constants);
    this.state.helperBytes += body.functionSourceSize;
    const capture = artifactCapture(this.state);
    const compiled = { target: capture(run), run, body, fn };
    this.state.functions.set(name, compiled);
    return compiled;
  }

  private indexOptimizationCandidate(pc: number): void {
    const record = this.state.entries.get(pc);
    if (record !== undefined && (record.loop !== undefined || record.loopInvalid)) {
      this.loopCandidates.add(pc);
    } else {
      this.loopCandidates.delete(pc);
    }
    if (record !== undefined && (record.span !== undefined || record.spanInvalid)) {
      this.spanCandidates.add(pc);
    } else {
      this.spanCandidates.delete(pc);
    }
  }

  private applyEntryChanges(staged: ReadonlyMap<number, StagedChange>): void {
    for (const change of staged.values()) {
      if (change.remove) {
        if (this.state.entries.delete(change.pc)) {
          this.state.stats.invalidatedBlocks++;
          this.counters.invalidatedBlocks++;
        }
        this.indexShareCandidate(change.pc);
        this.indexOptimizationCandidate(change.pc);
        continue;
      }
      const record = change.record!;
      if (change.changed) {
        if (this.state.entries.has(change.pc)) {
          this.state.stats.invalidatedBlocks++;
          this.counters.invalidatedBlocks++;
        }
        this.state.entries.set(change.pc, record);
        // A template hit installs a new local record but emits no body. Keep `compiledBlocks`
        // and `bodyBytes` emission-only so a cross-session reuse is not counted twice.
        if (record.artifactHit) {
          this.state.stats.reusedBlocks++;
          this.counters.reusedBlocks++;
        } else {
          this.state.stats.compiledBlocks++;
          this.counters.compiledBlocks++;
          if (record.instruction !== undefined) this.counters.bodyBytes += record.instruction.size;
        }
        this.indexShareCandidate(change.pc);
        this.indexOptimizationCandidate(change.pc);
      } else {
        this.state.stats.reusedBlocks++;
        this.counters.reusedBlocks++;
        if (change.metadataOnly) {
          this.state.entries.set(change.pc, record);
          this.indexShareCandidate(change.pc);
          this.indexOptimizationCandidate(change.pc);
        }
      }
    }
  }

  /** Keep the per-key candidate index in step with one cache record. */
  private indexShareCandidate(pc: number): void {
    const record = this.state.entries.get(pc);
    const key = record?.share === undefined ? undefined : shareKeyText(record.share);
    const previous = this.candidateKeys.get(pc);
    if (previous === key) return;
    if (previous !== undefined) {
      const candidates = this.candidatesByKey.get(previous);
      if (candidates !== undefined) {
        candidates.delete(pc);
        if (!candidates.size) this.candidatesByKey.delete(previous);
      }
      this.candidateKeys.delete(pc);
    }
    if (key !== undefined) {
      let candidates = this.candidatesByKey.get(key);
      if (candidates === undefined) {
        candidates = new Set();
        this.candidatesByKey.set(key, candidates);
      }
      candidates.add(pc);
      this.candidateKeys.set(pc, key);
    }
  }

  private rebuildCandidateIndex(): void {
    this.candidateKeys.clear();
    this.candidatesByKey.clear();
    for (const pc of this.state.entries.keys()) this.indexShareCandidate(pc);
  }

  private commitChanges(staged: ReadonlyMap<number, StagedChange>, sharingTouched: boolean): void {
    if (this.traces.size) this.detachTraces();
    this.detachAllFusions(true);
    const affectedKeys = new Set<string>();
    for (const pc of staged.keys()) {
      const key = this.candidateKeys.get(pc);
      if (key !== undefined) affectedKeys.add(key);
    }
    this.applyEntryChanges(staged);
    for (const pc of staged.keys()) {
      const key = this.candidateKeys.get(pc);
      if (key !== undefined) affectedKeys.add(key);
    }

    const sharing =
      sharingTouched ||
      affectedKeys.size > 0 ||
      this.shareStates.size > 0 ||
      this.sharedRoutes.size > 0;
    if (!sharing) {
      this.applyShardChanges(staged);
      this.refreshOptimizations();
      this.armCrossShardProbes();
      this.emitStatsValue = undefined;
      return;
    }

    const layoutPcs = new Set<number>(staged.keys());
    for (const key of affectedKeys) {
      const candidates = this.candidatesByKey.get(key);
      if (candidates === undefined) continue;
      for (const pc of candidates) layoutPcs.add(pc);
    }
    const previousRoutes = new Map<number, SessionRoute | undefined>();
    for (const pc of layoutPcs) previousRoutes.set(pc, this.routes.get(pc));

    this.reconcileSharedLayout(affectedKeys, new Set(staged.keys()));
    this.applyIncrementalSharedLayout(staged, layoutPcs, previousRoutes);
    this.refreshOptimizations();
    this.armCrossShardProbes();
    this.emitStatsValue = undefined;
  }

  /**
   * Recompute equivalence groups for affected physical keys only. The comparison runs on
   * `add`/`remove`/`updateDelays`, never in `run`. Unaffected variants keep their entries,
   * routes and rejection state; archived variants keep resume identifiers for old frames.
   */
  private reconcileSharedLayout(
    affectedKeys: ReadonlySet<string>,
    affectedPcs: ReadonlySet<number>,
  ): void {
    const assignment = new Map<
      number,
      { variant: SharedVariant | undefined; shared: boolean; category: ShareCategory }
    >();
    const touchedCandidates = new Set<number>();
    const emitted = new Set<SharedVariant>();
    const previousShared = new Set<number>();

    for (const key of affectedKeys) {
      const candidatePcs = this.candidatesByKey.get(key);
      const list: ShareCandidateEntry[] = [];
      if (candidatePcs !== undefined) {
        for (const pc of candidatePcs) {
          const record = this.state.entries.get(pc);
          if (record === undefined || record.share === undefined) continue;
          if (shareKeyText(record.share) !== key) continue;
          touchedCandidates.add(pc);
          const instruction = record.instruction;
          if (instruction === undefined) {
            assignment.set(pc, { variant: undefined, shared: false, category: 'context' });
            continue;
          }
          if (instruction.isolated) {
            assignment.set(pc, { variant: undefined, shared: false, category: 'isolated' });
            continue;
          }
          list.push({
            pc,
            nextPc: record.nextPc,
            record,
            instruction,
            share: record.share,
          });
        }
      }

      let variants = this.variantsByKey.get(key);
      if (variants !== undefined) {
        for (const variant of variants) {
          if (variant.functions !== undefined)
            for (const pc of variant.entries.keys()) previousShared.add(pc);
          variant.entries = new Map();
        }
      }

      list.sort((left, right) => left.pc - right.pc);
      const partitions: ShareCandidateEntry[][] = [];
      for (const candidate of list) {
        let partition: ShareCandidateEntry[] | undefined;
        for (const current of partitions) {
          const representative = current[0]!;
          if (
            sameDelay(representative.record.delay, candidate.record.delay) &&
            sameRegion(representative.record.body, candidate.record.body)
          ) {
            partition = current;
            break;
          }
        }
        if (partition === undefined) partitions.push([candidate]);
        else partition.push(candidate);
      }
      for (const partition of partitions) {
        const representative = partition[0]!;
        let variant =
          variants?.find(
            (existing) =>
              sameDelay(existing.delay, representative.record.delay) &&
              sameRegion(existing.body, representative.record.body),
          ) ?? undefined;
        if (variant === undefined) {
          if (variants === undefined) {
            variants = [];
            this.variantsByKey.set(key, variants);
          }
          variant = {
            id: this.nextSharedVariant++,
            key,
            share: representative.share,
            delay: representative.record.delay,
            body: representative.record.body,
            instruction: representative.instruction,
            functions: undefined,
            resumeId: 0,
            sourceSize: 0,
            entries: new Map(),
            attributed: new Set(),
          };
          this.sharedVariants.push(variant);
          variants.push(variant);
        }
        for (const candidate of partition) variant.entries.set(candidate.pc, candidate.nextPc);
        if (variant.functions === undefined && variant.entries.size >= 2) {
          this.compileSharedVariant(variant);
          emitted.add(variant);
        }
        for (const candidate of partition) {
          if (variant.functions !== undefined) {
            assignment.set(candidate.pc, { variant, shared: true, category: 'shared' });
            continue;
          }
          if (list.length === 1) {
            assignment.set(candidate.pc, {
              variant,
              shared: false,
              category: 'single',
            });
            continue;
          }
          const sameDelayElsewhere = partitions.some(
            (other) =>
              other !== partition && sameDelay(other[0]!.record.delay, representative.record.delay),
          );
          assignment.set(candidate.pc, {
            variant,
            shared: false,
            category: sameDelayElsewhere ? 'ir' : 'delay',
          });
        }
      }
    }

    // Only routes owned by the affected keys may change. Deleting every previous shared PC
    // first also handles a key move without leaving a stale route behind.
    for (const pc of previousShared) this.sharedRoutes.delete(pc);
    for (const key of affectedKeys) {
      const variants = this.variantsByKey.get(key);
      if (variants === undefined) continue;
      for (const variant of variants) {
        const functions = variant.functions;
        if (functions === undefined || !variant.entries.size) continue;
        if (variant.resumeId !== 0 && functions.resume !== undefined)
          this.resumes.set(variant.resumeId, functions.resume);
        for (const [pc, nextPc] of variant.entries)
          this.sharedRoutes.set(pc, { step: functions.step, nextPc, variant });
      }
    }

    for (const key of affectedKeys) {
      const variants = this.variantsByKey.get(key);
      if (variants === undefined) continue;
      for (const variant of variants) {
        if (variant.functions === undefined) {
          variant.attributed.clear();
          continue;
        }
        let reused = 0;
        for (const pc of variant.entries.keys()) if (!variant.attributed.has(pc)) reused++;
        if (emitted.has(variant)) reused = Math.max(0, reused - 1);
        this.counters.shareReusedBodies += reused;
        for (const pc of [...variant.attributed])
          if (!variant.entries.has(pc)) variant.attributed.delete(pc);
        for (const pc of variant.entries.keys()) variant.attributed.add(pc);
      }
    }

    // Reclassify only PCs whose records changed or whose key was recomputed.
    const statePcs = new Set<number>(affectedPcs);
    for (const pc of touchedCandidates) statePcs.add(pc);
    for (const pc of statePcs) {
      const record = this.state.entries.get(pc);
      let state: ShareCategory | undefined;
      if (record !== undefined) {
        if (record.share !== undefined) {
          if (record.instruction === undefined) state = 'context';
          else if (record.instruction.isolated) state = 'isolated';
          else {
            const info = assignment.get(pc);
            if (info !== undefined) state = info.shared ? 'shared' : info.category;
            else state = this.sharedRoutes.has(pc) ? 'shared' : 'single';
          }
        } else if (record.shareInvalid) state = 'invalid';
        else if (this.shareStates.has(pc)) state = 'missing';
      }
      const previous = this.shareStates.get(pc);
      if (state === undefined) {
        this.shareStates.delete(pc);
        continue;
      }
      if (state !== 'shared' && previous !== state) this.shareRejected[state]++;
      this.shareStates.set(pc, state);
    }
  }

  /**
   * Apply only the shard/route consequences of the affected sharing keys. Unchanged shared
   * variants and independent shards are left untouched, so a small batch never re-syncs all
   * resident entries.
   */
  private applyIncrementalSharedLayout(
    staged: ReadonlyMap<number, StagedChange>,
    layoutPcs: ReadonlySet<number>,
    previousRoutes: ReadonlyMap<number, SessionRoute | undefined>,
  ): void {
    const layout = new Map<number, StagedChange>();
    const detached = new Set<number>();
    const add = (pc: number): void => {
      const record = this.state.entries.get(pc);
      if (record === undefined) {
        layout.set(pc, {
          pc,
          remove: true,
          record: undefined,
          changed: true,
          metadataOnly: false,
        });
      } else {
        layout.set(pc, {
          pc,
          remove: false,
          record,
          changed: true,
          metadataOnly: false,
        });
      }
    };

    for (const pc of staged.keys()) {
      const desired = this.sharedRoutes.get(pc);
      const before = previousRoutes.get(pc);
      if (desired !== undefined) {
        if (!isSharedRoute(before)) detached.add(pc);
        continue;
      }
      add(pc);
    }
    for (const pc of layoutPcs) {
      if (staged.has(pc)) continue;
      const desired = this.sharedRoutes.get(pc);
      const before = previousRoutes.get(pc);
      if (desired !== undefined) {
        if (!isSharedRoute(before)) detached.add(pc);
      } else if (isSharedRoute(before)) {
        add(pc);
      }
    }

    // Movement into a shared body only changes shard ownership; its old independent route is
    // replaced below, so route-removal counters keep their "removed or rejected" meaning.
    if (detached.size) this.detachFromShards(detached);
    if (layout.size || detached.size) this.applyShardChanges(layout);

    for (const pc of layoutPcs) {
      const desired = this.sharedRoutes.get(pc);
      const current = this.routes.get(pc);
      if (desired !== undefined) {
        if (sameSessionRoute(current, desired)) continue;
        this.routes.set(pc, desired);
        this.syncWasmRoute(pc);
        this.counters.routeInstalls++;
        this.counters.shareReusedRoutes++;
      } else if (isSharedRoute(current)) {
        this.routes.delete(pc);
        this.syncWasmRoute(pc);
        this.counters.routeRemovals++;
      }
    }
    for (const pc of layoutPcs) {
      const instruction = this.state.entries.get(pc)?.instruction;
      if (instruction !== undefined && instruction.slots.length > this.localSlots)
        this.localSlots = instruction.slots.length;
    }
    this.refreshPcs();
  }

  /** Remove entries from independent shards without touching their current routes. */
  private detachFromShards(pcs: ReadonlySet<number>): void {
    const touched = this.evictShadowPcs(pcs);
    for (const pc of pcs) {
      const owner = this.owners.get(pc);
      this.owners.delete(pc);
      if (owner === undefined) continue;
      const index = owner.entries.findIndex((entry) => entry.pcValue === pc);
      if (index < 0) continue;
      owner.entries.splice(index, 1);
      owner.dirty = true;
      touched.add(owner);
    }
    for (const shard of touched) refreshShard(shard);
    for (let index = this.state.shards.length - 1; index >= 0; index--) {
      const candidate = this.state.shards[index]!;
      if (!candidate.entries.length) {
        this.releaseShardWasm(candidate);
        this.clearShardShadows(candidate);
        this.state.shards.splice(index, 1);
      }
    }
  }

  private compileSharedVariant(variant: SharedVariant): void {
    const instruction = variant.instruction;
    if (instruction.duration !== undefined) variant.resumeId = this.state.nextResume++;
    const key = [
      this.artifactBinding.digest,
      'shared',
      String(variant.id),
      String(variant.resumeId),
      this.binding.host === true ? 'h' : '-',
      instruction.artifactKey,
    ].join('|');
    const compiled = artifactShardFactory(this.artifact, key, () => {
      const lines = sharedBodyProgram(variant, this.compileBinding, this.binding.pc.index);
      const resume = instruction.duration === undefined ? 'undefined' : `resumeShared${variant.id}`;
      return `"use strict";\n${lines.join('\n')}\nreturn [stepShared${variant.id}, ${resume}];`;
    });
    const [step, resumeFunction] = compiled.functions;
    variant.functions = { step, resume: resumeFunction };
    variant.sourceSize = compiled.source.length;
    this.counters.sharedBodies++;
    if (!compiled.reused) this.counters.sharedBytes += compiled.source.length;
  }

  /**
   * Reconcile shard ownership with the shared routes, then rebuild the desired route table
   * in place. Shards keep only independent entries; shared entries never occupy a shard.
   */
  private reconcileResidentLayout(): void {
    this.clearAllShadows();
    const entries: Instruction[] = [];
    for (const [pc, record] of this.state.entries) {
      const instruction = record.instruction;
      if (instruction !== undefined && !this.sharedRoutes.has(pc)) entries.push(instruction);
    }
    syncResidentShards(this.state, entries, this.shardSize, this.binding);
    try {
      this.compileShards();
    } catch (error) {
      for (const shard of this.state.shards) shard.dirty = true;
      throw error;
    }

    const desired = new Map<number, SessionRoute>();
    const desiredIsolated = new Set<number>();
    const desiredRejected = new Set<number>();
    this.owners.clear();
    this.wasmPcMap.clear();
    this.wasmShardByTable.clear();
    this.clearStagedEntries();
    for (const shard of this.state.shards) {
      const functions = shard.functions;
      if (functions === undefined) continue;
      shard.installedStep = functions.step;
      if (shard.wasmCompiled === true && shard.wasmReg !== undefined) {
        const track = this.shouldEdgeTrack(shard);
        shard.wasmReg.setEdgeTrack(track);
        shard.edgeTrackRemaining = track ? WASM_EDGE_TRACK_BUDGET : 0;
        shard.edgeHits = track ? new Map() : undefined;
        this.wasmShardByTable.set(shard.wasmReg.tableIndex, shard);
      }
      for (const entry of shard.entries) {
        this.owners.set(entry.pcValue, shard);
        desired.set(entry.pcValue, functions.step);
        if (entry.isolated) desiredIsolated.add(entry.pcValue);
        if (entry.resumeId !== 0 && functions.resume !== undefined)
          this.resumes.set(entry.resumeId, functions.resume);
      }
    }
    for (const [pc, route] of this.sharedRoutes) {
      desired.set(pc, route);
      const functions = route.variant.functions!;
      if (route.variant.resumeId !== 0 && functions.resume !== undefined)
        this.resumes.set(route.variant.resumeId, functions.resume);
    }
    for (const [pc, record] of this.state.entries)
      if (record.instruction === undefined) desiredRejected.add(pc);

    for (const pc of [...this.routes.keys()]) {
      if (desired.has(pc)) continue;
      this.routes.delete(pc);
      this.counters.routeRemovals++;
    }
    for (const [pc, route] of desired) {
      if (sameSessionRoute(this.routes.get(pc), route)) continue;
      this.routes.set(pc, route);
      this.counters.routeInstalls++;
      if (isSharedRoute(route)) this.counters.shareReusedRoutes++;
    }
    for (const shard of this.state.shards) {
      if (shard.wasmReg !== undefined) {
        for (const entry of shard.entries) this.syncWasmRoute(entry.pcValue);
      }
    }
    this.wasmSession?.invalidateDispatchCache();

    this.isolated.clear();
    for (const pc of desiredIsolated) this.isolated.add(pc);
    this.rejected.clear();
    for (const pc of desiredRejected) this.rejected.add(pc);
    for (const record of this.state.entries.values()) {
      const instruction = record.instruction;
      if (instruction !== undefined && instruction.slots.length > this.localSlots)
        this.localSlots = instruction.slots.length;
    }
    this.refreshPcs();
  }

  private clearStagedEntries(): void {
    this.stagedEntries.clear();
    this.stagedBytes = 0;
  }

  private stagePendingEntry(instruction: Instruction): void {
    if (instruction.residentSize >= SHARD_CODE_BUDGET) {
      this.packPickedIntoShards([instruction], true, true);
      return;
    }
    if (
      this.stagedEntries.size + 1 >= STAGING_FLUSH_COUNT ||
      this.stagedBytes + instruction.residentSize >= STAGING_FLUSH_BYTES
    ) {
      const picked: Instruction[] = [];
      for (const [pc, entry] of this.stagedEntries) {
        if (this.traces.has(pc) || this.wrappers.has(pc)) continue;
        picked.push(entry.instruction);
      }
      for (const staged of picked) {
        const entry = this.stagedEntries.get(staged.pcValue);
        if (entry === undefined) continue;
        this.stagedBytes -= entry.instruction.residentSize;
        this.stagedEntries.delete(staged.pcValue);
      }
      picked.push(instruction);
      this.packPickedIntoShards(picked, false, true);
      return;
    }
    const id = this.nextStagedId++;
    const lines = stagedEntryProgram(instruction, id, this.compileBinding);
    const resumeName = instruction.duration === undefined ? 'undefined' : `resumeEntry${id}`;
    const source = `"use strict";\n${lines.join('\n')}\nreturn [stepEntry${id}, ${resumeName}];`;
    const factory = new Function('H', source) as (
      runtime: typeof helpers,
    ) => [ResidentStep, ResidentResume | undefined];
    const [rawStep, resume] = factory(helpers);
    const stagedEntry: StagedEntryRecord = {
      instruction,
      hits: 0,
      rawStep,
      step: undefined!,
      resume,
    };
    const step: ResidentStep = (frame, deadline, at, constants) => {
      if (++stagedEntry.hits === STAGING_HOT_THRESHOLD && !this.closed) {
        this.promoteStagedHot();
        if (this.wasmPcMap.has(at)) return at;
        const next = this.routes.get(at);
        if (typeof next === 'function' && next !== step)
          return next(frame, deadline, at, constants);
      }
      return rawStep(frame, deadline, at, constants);
    };
    stagedEntry.step = step;
    this.stagedEntries.set(instruction.pcValue, stagedEntry);
    this.stagedBytes += instruction.residentSize;
    if (this.routes.get(instruction.pcValue) !== step) {
      this.routes.set(instruction.pcValue, step);
      this.counters.routeInstalls++;
    }
    this.syncWasmRoute(instruction.pcValue);
    if (instruction.resumeId !== 0 && resume !== undefined) {
      this.resumes.set(instruction.resumeId, resume);
    }
    if (instruction.isolated) this.isolated.add(instruction.pcValue);
    else this.isolated.delete(instruction.pcValue);
    this.rejected.delete(instruction.pcValue);
    this.counters.shardBytes += source.length;
  }

  private get useAdaptiveWasm(): boolean {
    return (
      this.compileBinding.wasmShards === true &&
      this.compileBinding.host === true &&
      this.compileBinding.deferShardPacking === true
    );
  }

  private evictShadowPcs(pcs: Iterable<number>): Set<ResidentShard> {
    const touched = new Set<ResidentShard>();
    const evicted = new Set<number>();
    for (const pc of pcs) {
      const owners = this.shadowOwners.get(pc);
      if (owners === undefined) continue;
      evicted.add(pc);
      this.shadowOwners.delete(pc);
      for (const shard of owners) touched.add(shard);
    }
    if (touched.size === 0) return touched;
    for (const shard of touched) {
      if (shard.shadowEntries === undefined) continue;
      const kept = shard.shadowEntries.filter((entry) => !evicted.has(entry.pcValue));
      shard.shadowEntries = kept.length > 0 ? kept : undefined;
      shard.triedWasmEdges = undefined;
      shard.dirty = true;
    }
    return touched;
  }

  private clearShardShadows(shard: ResidentShard): void {
    shard.triedWasmEdges = undefined;
    const shadows = shard.shadowEntries;
    if (shadows === undefined || shadows.length === 0) {
      shard.shadowEntries = undefined;
      return;
    }
    for (const entry of shadows) {
      const owners = this.shadowOwners.get(entry.pcValue);
      if (owners === undefined) continue;
      owners.delete(shard);
      if (owners.size === 0) this.shadowOwners.delete(entry.pcValue);
    }
    shard.shadowEntries = undefined;
  }

  private clearAllShadows(): void {
    this.shadowOwners.clear();
    for (const shard of this.state.shards) {
      shard.shadowEntries = undefined;
      shard.triedWasmEdges = undefined;
    }
  }

  private promoteColdShardStandalone(shard: ResidentShard): void {
    if (this.closed || shard.entries.length === 0 || shard.entries.some((e) => e.isolated)) return;
    shard.hot = true;
    shard.promotedCold = true;
    shard.dirty = true;
    this.releaseShardWasm(shard);
    this.counters.shardBytes += compileResidentShard(
      this.state,
      shard,
      this.compileBinding,
      this.artifact,
      this.artifactBinding,
      this.wasmSession,
      this.useAdaptiveWasm,
    );
    this.counters.compiledShards++;
    this.installShard(shard);
    if (this.loopCandidates.size > 0 || this.spanCandidates.size > 0) {
      this.refreshOptimizations();
    }
  }

  private inlineHotWasmEdge(
    shard: ResidentShard,
    targetPc: number,
    edgeHits?: ReadonlyMap<number, number>,
    triedEdges?: Set<number>,
  ): void {
    if (
      this.closed ||
      shard.wasmCompiled !== true ||
      shard.entries.some((entry) => this.traces.has(entry.pcValue))
    ) {
      return;
    }
    const currentCount = shard.entries.length + (shard.shadowEntries?.length ?? 0);
    if (
      currentCount >= WASM_EDGE_INLINE_MAX_ENTRIES ||
      (shard.wasmBytes ?? 0) >= WASM_EDGE_INLINE_MAX_WASM_BYTES
    ) {
      return;
    }
    const orderedTargets: number[] = [targetPc];
    if (edgeHits !== undefined) {
      const secondary: [number, number][] = [];
      for (const [pc, hits] of edgeHits) {
        if (pc !== targetPc && hits >= 16 && !(triedEdges?.has(pc) ?? false)) {
          secondary.push([pc, hits]);
        }
      }
      secondary.sort((a, b) => b[1] - a[1]);
      for (const [pc] of secondary) orderedTargets.push(pc);
    }
    const existingPcs = new Set<number>();
    for (const entry of shard.entries) existingPcs.add(entry.pcValue);
    if (shard.shadowEntries !== undefined) {
      for (const entry of shard.shadowEntries) existingPcs.add(entry.pcValue);
    }
    let runningCount = currentCount;
    let runningSource =
      shard.sourceSize +
      (shard.shadowEntries?.reduce((sum, entry) => sum + entry.residentSize, 0) ?? 0);
    const maxTotalSource = Math.floor(SHARD_CODE_BUDGET * 2.5);
    const toAdd: Instruction[] = [];
    for (const tPc of orderedTargets) {
      if (runningCount >= WASM_EDGE_INLINE_MAX_ENTRIES) break;
      const targetShard = this.owners.get(tPc);
      if (targetShard === shard) continue;
      let rawCandidates: readonly Instruction[];
      if (targetShard !== undefined) {
        rawCandidates = targetShard.entries;
      } else {
        const staged = this.stagedEntries.get(tPc);
        if (staged === undefined) continue;
        rawCandidates = [staged.instruction];
      }
      let candidates: readonly Instruction[] = rawCandidates.filter(
        (entry) =>
          !entry.isolated &&
          !existingPcs.has(entry.pcValue) &&
          !this.traces.has(entry.pcValue) &&
          !this.wrappers.has(entry.pcValue) &&
          !this.sharedRoutes.has(entry.pcValue),
      );
      if (candidates.length === 0) continue;
      const fitsBudget = (count: number, source: number): boolean =>
        runningCount + count <= WASM_EDGE_INLINE_MAX_ENTRIES &&
        source <= WASM_EDGE_INLINE_MAX_ADDED_SOURCE &&
        runningSource + source <= maxTotalSource;
      const sumSource = (entries: readonly Instruction[]): number => {
        let total = 0;
        for (const entry of entries) total += entry.residentSize;
        return total;
      };

      const entryByPc = new Map<number, Instruction>();
      for (const entry of candidates) {
        entryByPc.set(entry.pcValue, entry);
      }
      const startEntry = entryByPc.get(tPc);
      if (startEntry === undefined) {
        triedEdges?.add(tPc);
        continue;
      }

      const undirectedAdj = new Map<number, number[]>();
      const linkUndirected = (a: number, b: number): void => {
        if (a === b || !entryByPc.has(a) || !entryByPc.has(b)) return;
        let la = undirectedAdj.get(a);
        if (la === undefined) undirectedAdj.set(a, (la = []));
        la.push(b);
        let lb = undirectedAdj.get(b);
        if (lb === undefined) undirectedAdj.set(b, (lb = []));
        lb.push(a);
      };
      for (const entry of candidates) {
        for (const nextPc of entry.targets) linkUndirected(entry.pcValue, nextPc);
        if (!entry.unconditionalPcWrite) linkUndirected(entry.pcValue, entry.nextPcValue);
      }

      const collectBfs = (
        getNeighbors: (entry: Instruction) => Iterable<number>,
      ): Instruction[] => {
        const out: Instruction[] = [];
        const seen = new Set<number>([tPc]);
        const queue: Instruction[] = [startEntry];
        for (let head = 0; head < queue.length; head++) {
          const entry = queue[head]!;
          out.push(entry);
          for (const nextPc of getNeighbors(entry)) {
            if (seen.has(nextPc)) continue;
            const nextEntry = entryByPc.get(nextPc);
            if (nextEntry === undefined) continue;
            seen.add(nextPc);
            queue.push(nextEntry);
          }
        }
        return out;
      };

      // Tier 1: weakly connected CFG component inside candidates (preserves loop-header predecessors
      // while still excluding disconnected cold blocks in the same target shard).
      const component = collectBfs((entry) => undirectedAdj.get(entry.pcValue) ?? []);
      const componentSource = sumSource(component);
      let addedSource = componentSource;
      if (fitsBudget(component.length, componentSource)) {
        candidates = component;
      } else {
        // Tier 2: forward control-flow reachable subgraph from targetPc.
        const reachable = collectBfs((entry) =>
          !entry.unconditionalPcWrite && entry.nextPcValue !== entry.pcValue
            ? [...entry.targets, entry.nextPcValue]
            : entry.targets,
        );
        const reachableSource = sumSource(reachable);
        if (fitsBudget(reachable.length, reachableSource)) {
          candidates = reachable;
          addedSource = reachableSource;
        } else {
          // Tier 3: linear entry chain containing targetPc.
          const sorted = [...component].sort((left, right) => left.pcValue - right.pcValue);
          const chains = buildEntryChains(sorted);
          const targetChain = chains.find((chain) => chain.some((entry) => entry.pcValue === tPc));
          const chainSource = targetChain !== undefined ? sumSource(targetChain) : Infinity;
          if (targetChain !== undefined && fitsBudget(targetChain.length, chainSource)) {
            candidates = targetChain;
            addedSource = chainSource;
          } else {
            // Tier 4: direct nextPcValue slice from targetPc.
            const slice: Instruction[] = [];
            const sliceSeen = new Set<number>();
            let sliceSource = 0;
            let cursorPc: number | undefined = tPc;
            while (cursorPc !== undefined && !sliceSeen.has(cursorPc)) {
              const entry = entryByPc.get(cursorPc);
              if (entry === undefined) break;
              if (!fitsBudget(slice.length + 1, sliceSource + entry.residentSize)) break;
              slice.push(entry);
              sliceSeen.add(entry.pcValue);
              sliceSource += entry.residentSize;
              cursorPc = entry.unconditionalPcWrite ? undefined : entry.nextPcValue;
            }
            if (slice.length === 0) {
              triedEdges?.add(tPc);
              continue;
            }
            candidates = slice;
            addedSource = sliceSource;
          }
        }
      }
      if (
        addedSource > WASM_EDGE_INLINE_MAX_ADDED_SOURCE ||
        runningSource + addedSource > maxTotalSource
      ) {
        triedEdges?.add(tPc);
        continue;
      }
      triedEdges?.add(tPc);
      for (const entry of candidates) {
        toAdd.push(entry);
        existingPcs.add(entry.pcValue);
        runningCount++;
        runningSource += entry.residentSize;
      }
    }
    if (toAdd.length === 0) return;
    shard.shadowEntries ??= [];
    for (const entry of toAdd) {
      shard.shadowEntries.push(entry);
      let owners = this.shadowOwners.get(entry.pcValue);
      if (owners === undefined) {
        owners = new Set();
        this.shadowOwners.set(entry.pcValue, owners);
      }
      owners.add(shard);
    }
    shard.sealed = true;
    shard.dirty = true;
    this.releaseShardWasm(shard);
    this.counters.shardBytes += compileResidentShard(
      this.state,
      shard,
      this.compileBinding,
      this.artifact,
      this.artifactBinding,
      this.wasmSession,
      this.useAdaptiveWasm,
    );
    this.counters.compiledShards++;
    this.installShard(shard);
    if (this.loopCandidates.size > 0 || this.spanCandidates.size > 0) {
      this.refreshOptimizations();
    }
  }

  private packPickedIntoShards(picked: Instruction[], sealHot: boolean, sealCold = false): void {
    if (picked.length === 0) return;
    const totalSize = picked.reduce((sum, entry) => sum + entry.residentSize, 0);
    const tail = this.state.shards[this.state.shards.length - 1];
    if (
      tail !== undefined &&
      tail.entries.length > 0 &&
      (tail.sealed === true ||
        this.shardTraces.has(tail) ||
        tail.entries.some((entry) => this.traces.has(entry.pcValue)) ||
        totalSize >= SHARD_CODE_BUDGET ||
        (picked.length <= this.shardSize &&
          totalSize <= SHARD_CODE_BUDGET &&
          (tail.sourceSize + totalSize > SHARD_CODE_BUDGET ||
            (sealHot && totalSize >= STAGING_HOT_SEAL_BYTES))) ||
        (sealCold && tail.entries.length + picked.length > this.shardSize))
    ) {
      this.newShard();
    }
    this.appendPending(picked);
    const last = this.state.shards[this.state.shards.length - 1];
    if (last !== undefined) {
      if (sealHot) last.hot = true;
      if (sealHot && totalSize >= STAGING_HOT_SEAL_BYTES) last.sealed = true;
      else if (
        sealCold &&
        (last.sourceSize >= SHARD_CODE_BUDGET / 2 || last.entries.length >= STAGING_FLUSH_COUNT)
      ) {
        last.sealed = true;
      }
    }
    const compiled = this.compileShards();
    for (const shard of compiled) this.installShard(shard);
    if (this.loopCandidates.size > 0 || this.spanCandidates.size > 0) {
      this.refreshOptimizations();
    }
    this.armCrossShardProbes();
  }

  private packStagedPredicate(
    predicate: (pc: number, entry: StagedEntryRecord) => boolean,
    sealHot = false,
    sealCold = false,
  ): void {
    const picked: Instruction[] = [];
    for (const [pc, entry] of this.stagedEntries) {
      if (this.traces.has(pc) || this.wrappers.has(pc)) continue;
      if (!predicate(pc, entry)) continue;
      picked.push(entry.instruction);
    }
    if (picked.length === 0) return;
    for (const instruction of picked) {
      const entry = this.stagedEntries.get(instruction.pcValue);
      if (entry === undefined) continue;
      this.stagedBytes -= entry.instruction.residentSize;
      this.stagedEntries.delete(instruction.pcValue);
    }
    this.packPickedIntoShards(picked, sealHot, sealCold);
  }

  private promoteStagedHot(): void {
    this.packStagedPredicate((_pc, entry) => entry.hits >= STAGING_HOT_MIN_HITS, true);
  }

  private flushStagedToShards(): void {
    this.packStagedPredicate(() => true, false, true);
  }

  private applyShardChanges(staged: ReadonlyMap<number, StagedChange>): void {
    const pending: Instruction[] = [];
    const touched = this.evictShadowPcs(staged.keys());
    for (const change of staged.values()) {
      const instruction = change.remove ? undefined : change.record!.instruction;
      const stagedEntry = this.stagedEntries.get(change.pc);
      if (stagedEntry !== undefined) {
        if (instruction === stagedEntry.instruction) continue;
        this.stagedBytes -= stagedEntry.instruction.residentSize;
        this.stagedEntries.delete(change.pc);
        if (instruction !== undefined) pending.push(instruction);
        continue;
      }
      const owner = this.owners.get(change.pc);
      if (owner !== undefined) {
        const index = owner.entries.findIndex((entry) => entry.pcValue === change.pc);
        if (index >= 0) {
          if (instruction === undefined) {
            owner.entries.splice(index, 1);
            owner.dirty = true;
            touched.add(owner);
          } else if (owner.entries[index] !== instruction) {
            owner.entries[index] = instruction;
            owner.dirty = true;
            touched.add(owner);
          }
          continue;
        }
        // The ownership index and the shard content disagreed; rebuild from the new entry.
        this.owners.delete(change.pc);
      }
      if (instruction !== undefined) pending.push(instruction);
    }
    for (const shard of touched) refreshShard(shard);
    for (let index = this.state.shards.length - 1; index >= 0; index--) {
      const candidate = this.state.shards[index]!;
      if (!candidate.entries.length) {
        this.releaseShardWasm(candidate);
        this.clearShardShadows(candidate);
        this.state.shards.splice(index, 1);
      }
    }
    if (this.binding.deferShardPacking === true && pending.length === 1) {
      const single = pending[0]!;
      this.rejected.delete(single.pcValue);
      if (single.slots.length > this.localSlots) this.localSlots = single.slots.length;
      if (touched.size > 0) {
        const compiled = this.compileShards();
        for (const shard of compiled) this.installShard(shard);
      }
      for (const change of staged.values()) {
        const instruction = change.remove ? undefined : change.record!.instruction;
        if (instruction === undefined) {
          this.removeRoute(change.pc);
          if (change.remove) this.rejected.delete(change.pc);
          else this.rejected.add(change.pc);
          this.owners.delete(change.pc);
        }
      }
      this.stagePendingEntry(single);
      this.refreshPcs();
      return;
    }
    this.appendPending(pending);
    let compiled: Set<ResidentShard>;
    try {
      compiled = this.compileShards();
    } catch (error) {
      // A failed factory may have replaced earlier shard functions before the route table
      // was touched. Keep those shards dirty so a retry recompiles and installs them too.
      for (const shard of this.state.shards) shard.dirty = true;
      throw error;
    }
    for (const shard of compiled) this.installShard(shard);
    for (const change of staged.values()) {
      const instruction = change.remove ? undefined : change.record!.instruction;
      if (instruction === undefined) {
        this.removeRoute(change.pc);
        if (change.remove) this.rejected.delete(change.pc);
        else this.rejected.add(change.pc);
        this.owners.delete(change.pc);
        continue;
      }
      this.rejected.delete(change.pc);
      if (instruction.slots.length > this.localSlots) this.localSlots = instruction.slots.length;
    }
    this.refreshPcs();
  }

  private appendPending(pending: Instruction[]): void {
    if (!pending.length) return;
    pending.sort((left, right) => left.pcValue - right.pcValue);
    const shardSize = this.shardSize;
    const chains = buildEntryChains(pending);
    for (const chain of chains) {
      const tail = this.state.shards[this.state.shards.length - 1];
      if (
        tail !== undefined &&
        tail.entries.length > 0 &&
        (tail.sealed === true || chainOverflowsShard(tail, chain, shardSize, this.binding))
      ) {
        this.newShard();
      }
      for (const entry of chain) {
        let shard = this.state.shards[this.state.shards.length - 1];
        if (
          shard === undefined ||
          (shard.entries.length > 0 && !shardCanAccept(shard, entry, shardSize, this.binding))
        ) {
          shard = this.newShard();
        }
        shard.entries.push(entry);
        shard.triedWasmEdges = undefined;
        shard.dirty = true;
        refreshShard(shard);
        this.owners.set(entry.pcValue, shard);
      }
    }
  }

  private newShard(): ResidentShard {
    const shard: ResidentShard = {
      id: this.state.nextShard++,
      entries: [],
      sourceSize: 0,
      maxSlots: 0,
      resumable: false,
      hasDynamicDuration: false,
      functions: undefined,
      signature: undefined,
      dirty: true,
      sealed: false,
    };
    this.state.shards.push(shard);
    return shard;
  }

  private compileShards(): Set<ResidentShard> {
    const compiled = new Set<ResidentShard>();
    for (const shard of this.state.shards) {
      if (
        shard.functions !== undefined &&
        !shard.dirty &&
        sameInstructions(shard.signature ?? [], shard.entries)
      ) {
        this.state.stats.reusedShards++;
        this.counters.reusedShards++;
        continue;
      }
      this.releaseShardWasm(shard);
      this.counters.shardBytes += compileResidentShard(
        this.state,
        shard,
        this.compileBinding,
        this.artifact,
        this.artifactBinding,
        this.wasmSession,
        this.useAdaptiveWasm,
      );
      this.counters.compiledShards++;
      compiled.add(shard);
    }
    return compiled;
  }

  private installShard(shard: ResidentShard): void {
    const functions = shard.functions;
    if (functions === undefined) return;
    if (shard.wasmCompiled === true && (shard.wasmBytes ?? 0) >= 24_000) {
      shard.sealed = true;
    }
    let stepFn = functions.step;
    if (
      this.useAdaptiveWasm &&
      shard.promotedCold !== true &&
      shard.wasmCompiled !== true &&
      !shard.entries.some((entry) => entry.isolated)
    ) {
      const rawStep = functions.step;
      let hits = 0;
      let promoted = false;
      const wrappedStep: ResidentStep = (frame, deadline, at, constants) => {
        if (!promoted && ++hits === WASM_COLD_PROMOTE_HITS && !this.closed && !shard.promotedCold) {
          promoted = true;
          this.promoteColdShardStandalone(shard);
          if (this.wasmPcMap.has(at)) return at;
          const next = this.routes.get(at);
          if (typeof next === 'function' && next !== wrappedStep) {
            return next(frame, deadline, at, constants);
          }
        }
        return rawStep(frame, deadline, at, constants);
      };
      stepFn = wrappedStep;
    }
    if (shard.wasmCompiled === true && shard.wasmReg !== undefined) {
      const track = this.shouldEdgeTrack(shard);
      shard.wasmReg.setEdgeTrack(track);
      shard.edgeTrackRemaining = track ? WASM_EDGE_TRACK_BUDGET : 0;
      shard.edgeHits = track ? new Map() : undefined;
      this.wasmShardByTable.set(shard.wasmReg.tableIndex, shard);
      if (this.traces.size > 0 && shard.shadowEntries !== undefined) {
        for (const entry of shard.shadowEntries) {
          if (this.traces.has(entry.pcValue)) {
            shard.wasmReg.setTracePc(entry.pcValue, true);
          }
        }
      }
    }
    shard.installedStep = stepFn;
    for (const entry of shard.entries) {
      this.traces.get(entry.pcValue)?.();
      this.detachFusionsFor(entry.pcValue);
      this.owners.set(entry.pcValue, shard);
      if (this.routes.get(entry.pcValue) !== stepFn) {
        this.routes.set(entry.pcValue, stepFn);
        this.counters.routeInstalls++;
      }
      this.syncWasmRoute(entry.pcValue);
      if (entry.resumeId !== 0 && functions.resume !== undefined)
        this.resumes.set(entry.resumeId, functions.resume);
      if (entry.isolated) this.isolated.add(entry.pcValue);
      else this.isolated.delete(entry.pcValue);
      this.rejected.delete(entry.pcValue);
    }
  }

  private removeRoute(pc: number): void {
    if (this.routes.delete(pc)) this.counters.routeRemovals++;
    if (this.wasmPcMap.delete(pc)) this.wasmSession?.invalidateDispatchCache();
    this.isolated.delete(pc);
  }

  private rebuildAll(): void {
    this.detachAllFusions(true);
    this.rebuildCandidateIndex();
    let sharing =
      this.candidatesByKey.size > 0 || this.shareStates.size > 0 || this.sharedRoutes.size > 0;
    for (const record of this.state.entries.values()) {
      if (record.shareInvalid) {
        sharing = true;
        break;
      }
    }
    if (sharing) {
      this.reconcileSharedLayout(
        new Set(this.candidatesByKey.keys()),
        new Set(this.state.entries.keys()),
      );
      this.reconcileResidentLayout();
      this.refreshOptimizations();
      this.armCrossShardProbes();
      return;
    }
    const entries: Instruction[] = [];
    for (const record of this.state.entries.values())
      if (record.instruction !== undefined) entries.push(record.instruction);
    syncResidentShards(this.state, entries, this.shardSize, this.binding);
    this.compileShards();
    this.routes.clear();
    this.wasmPcMap.clear();
    this.wasmShardByTable.clear();
    this.wasmSession?.invalidateDispatchCache();
    this.resumes.clear();
    this.rejected.clear();
    this.isolated.clear();
    this.owners.clear();
    this.clearAllShadows();
    this.clearStagedEntries();
    this.wrappers.clear();
    for (const shard of this.state.shards) this.installShard(shard);
    for (const [pc, record] of this.state.entries)
      if (record.instruction === undefined) this.rejected.add(pc);
    this.localSlots = 0;
    for (const record of this.state.entries.values())
      if (record.instruction !== undefined && record.instruction.slots.length > this.localSlots)
        this.localSlots = record.instruction.slots.length;
    this.refreshOptimizations();
    this.armCrossShardProbes();
    this.refreshPcs();
  }

  [DIRECT_FUSION_PROBE](): DirectFusionReport {
    const unique = [...new Set(this.fusedRoutes.values())];
    return Object.freeze({
      probes: this.fusionCounters.probes,
      installed: this.fusionCounters.installed,
      active: unique.length,
      detaches: this.fusionCounters.detaches,
      sourceBytes: this.fusionCounters.sourceBytes,
      routes: Object.freeze(
        unique.map((route) =>
          Object.freeze({
            id: route.id,
            headPc: route.headPc,
            entryPcs: route.entryPcs,
            memberPcs: route.memberPcs,
            closed: route.closed,
            sourceSize: route.sourceSize,
          }),
        ),
      ),
    });
  }

  private detachFusion(route: FusedRoute): void {
    let attached = false;
    for (const epc of route.entryPcs) {
      if (this.fusedRoutes.get(epc) === route) {
        attached = true;
        this.fusedRoutes.delete(epc);
        this.probedPcs.delete(epc);
        if (this.routes.get(epc) === route.step) {
          const normal = route.normalHeads.get(epc);
          if (normal !== undefined) this.routes.set(epc, normal);
        }
      }
    }
    if (!attached) return;
    for (const memberPc of route.memberPcs) {
      const deps = this.fusedDeps.get(memberPc);
      if (deps === undefined) continue;
      deps.delete(route);
      if (deps.size === 0) this.fusedDeps.delete(memberPc);
    }
    this.fusionCounters.detaches++;
  }

  private suspendFusionsFor(pc: number): (readonly number[])[] {
    this.edgeProbes.get(pc)?.cancel();
    const suspendedClosed: (readonly number[])[] = [];
    const seen = new Set<FusedRoute>();
    const suspendRoute = (route: FusedRoute): void => {
      if (seen.has(route)) return;
      seen.add(route);
      if (route.closed) suspendedClosed.push(route.memberPcs);
      this.detachFusion(route);
    };
    const entryRoute = this.fusedRoutes.get(pc);
    if (entryRoute !== undefined) suspendRoute(entryRoute);
    const deps = this.fusedDeps.get(pc);
    if (deps !== undefined) {
      for (const route of [...deps]) suspendRoute(route);
    }
    return suspendedClosed;
  }

  private tryInstallClosedRingPcs(pcs: readonly number[]): boolean {
    if (pcs.length < 2 || this.activeFusionCount() >= MAX_FUSED_ROUTES) return false;
    const entries: Instruction[] = [];
    const normalHeads: ResidentStep[] = [];
    for (let i = 0; i < pcs.length; i++) {
      const p = pcs[i]!;
      if (this.fusedRoutes.get(p)?.closed) return false;
      if (this.dominantEdges.get(p) !== pcs[(i + 1) % pcs.length]) return false;
      const entry = this.canMemberParticipate(p);
      const normal = this.baseRoute(p);
      if (entry === undefined || normal === undefined) return false;
      entries.push(entry);
      normalHeads.push(normal);
    }
    const compiled = this.compileOrReuseFusedChain(entries, normalHeads, true);
    if (compiled === undefined) return false;
    const normalByPc = new Map<number, ResidentStep>(pcs.map((p, idx) => [p, normalHeads[idx]!]));
    for (const p of pcs) {
      this.edgeProbes.get(p)?.cancel();
      const prev = this.fusedRoutes.get(p);
      if (prev !== undefined) this.detachFusion(prev);
    }
    if (this.activeFusionCount() >= MAX_FUSED_ROUTES) return false;
    const memberPcs = compiled.entryPcs;
    const normalMap = new Map<number, ResidentStep>(memberPcs.map((p) => [p, normalByPc.get(p)!]));
    this.installFusedRoute(
      {
        id: compiled.id,
        headPc: memberPcs[0]!,
        entryPcs: memberPcs,
        memberPcs,
        closed: true,
        normalHeads: normalMap,
        step: compiled.step,
        sourceSize: compiled.sourceSize,
      },
      compiled.reused,
    );
    this.tryExpandClosedRing(memberPcs[0]!);
    return true;
  }

  private detachFusionsFor(pc: number): void {
    this.edgeProbes.get(pc)?.cancel();
    this.probedPcs.delete(pc);
    this.dominantEdges.delete(pc);
    this.hotEdges.delete(pc);
    for (const [src, list] of [...this.hotEdges]) {
      if (list.includes(pc)) {
        const next = list.filter((p) => p !== pc);
        if (next.length > 0) this.hotEdges.set(src, next);
        else this.hotEdges.delete(src);
      }
    }
    for (const [pred, tgt] of [...this.dominantEdges]) {
      if (tgt === pc) {
        this.dominantEdges.delete(pred);
        this.probedPcs.delete(pred);
      }
    }
    const entryRoute = this.fusedRoutes.get(pc);
    if (entryRoute !== undefined) this.detachFusion(entryRoute);
    const deps = this.fusedDeps.get(pc);
    if (deps === undefined) return;
    for (const route of [...deps]) this.detachFusion(route);
  }

  private detachAllFusions(clearProbed: boolean): void {
    for (const { cancel } of [...this.edgeProbes.values()]) cancel();
    this.edgeProbes.clear();
    for (const route of new Set(this.fusedRoutes.values())) this.detachFusion(route);
    this.fusedDeps.clear();
    this.dominantEdges.clear();
    this.hotEdges.clear();
    if (clearProbed) {
      this.probedPcs.clear();
      this.fusedCodeCache.clear();
    }
  }

  private activeFusionCount(): number {
    return new Set(this.fusedRoutes.values()).size;
  }

  private isEligibleTracedPc(pc: number): boolean {
    const info = this.internalTraces.get(pc);
    if (info === undefined || info.group.pending) return false;
    return this.state.entries.get(pc)?.instruction?.guardedFastPath !== undefined;
  }

  private armCrossShardProbes(): void {
    if (
      this.closed ||
      this.binding.host !== true ||
      this.binding.wasmShards === true ||
      this.state.shards.length < 2 ||
      this.activeFusionCount() >= MAX_FUSED_ROUTES
    ) {
      return;
    }
    for (const [pc, owner] of this.owners) {
      if (
        (this.traces.has(pc) && !this.isEligibleTracedPc(pc)) ||
        this.wrappers.has(pc) ||
        this.sharedRoutes.has(pc) ||
        this.stagedEntries.has(pc) ||
        this.fusedRoutes.has(pc) ||
        this.edgeProbes.has(pc) ||
        this.probedPcs.has(pc)
      ) {
        continue;
      }
      const route = this.routes.get(pc);
      if (typeof route !== 'function') continue;
      const ownerGroup = this.shardTraces.get(owner);
      if (ownerGroup !== undefined && ownerGroup.pending) continue;
      const entry = this.state.entries.get(pc)?.instruction;
      if (entry === undefined || !canFuseInstruction(entry)) continue;

      let samples = 0;
      const targets = new Map<number, number>();
      const normal = route;
      const probeStep: ResidentStep = (frame, deadline, at, constants) => {
        const next = normal(frame, deadline, at, constants);
        if (typeof next === 'number') {
          targets.set(next, (targets.get(next) ?? 0) + 1);
        }
        if (++samples >= EDGE_PROBE_SAMPLES) {
          if (this.routes.get(pc) === probeStep) this.routes.set(pc, normal);
          this.edgeProbes.delete(pc);
          this.probedPcs.add(pc);
          if (!this.closed) {
            this.onProbeComplete(pc, targets, samples);
          }
        }
        return next;
      };
      const cancel = (): void => {
        if (this.routes.get(pc) === probeStep) this.routes.set(pc, normal);
        this.edgeProbes.delete(pc);
      };
      this.edgeProbes.set(pc, { cancel, normal, step: probeStep });
      this.routes.set(pc, probeStep);
      this.fusionCounters.probes++;
    }
  }

  private canMemberParticipate(pc: number): Instruction | undefined {
    if (
      (this.traces.has(pc) && !this.isEligibleTracedPc(pc)) ||
      this.wrappers.has(pc) ||
      this.sharedRoutes.has(pc) ||
      this.stagedEntries.has(pc) ||
      this.edgeProbes.has(pc)
    ) {
      return undefined;
    }
    const owner = this.owners.get(pc);
    if (owner !== undefined && this.shardTraces.get(owner)?.pending) return undefined;
    const entry = this.state.entries.get(pc)?.instruction;
    if (entry === undefined || !canFuseInstruction(entry)) return undefined;
    if (entry.duration !== undefined && !this.resumes.has(entry.resumeId)) return undefined;
    return entry;
  }

  private onProbeComplete(
    headPc: number,
    targets: ReadonlyMap<number, number>,
    samples: number,
  ): void {
    const headOwner = this.owners.get(headPc);
    if (headOwner === undefined) return;
    if (this.canMemberParticipate(headPc) === undefined) return;
    const headTraced = this.isEligibleTracedPc(headPc);

    const eligibleTargets: {
      readonly pc: number;
      readonly count: number;
      readonly traced: boolean;
      readonly pending: boolean;
    }[] = [];
    const candidates = [...targets.entries()].sort((left, right) => right[1] - left[1]);
    for (const [targetPc, count] of candidates) {
      if (count < 4 || count * 6 < samples) break;
      if (targetPc === headPc) continue;
      const targetOwner = this.owners.get(targetPc);
      if (targetOwner === undefined) continue;
      const targetInternal = this.internalTraces.has(targetPc);
      const targetEntry = this.state.entries.get(targetPc)?.instruction;
      if (targetEntry === undefined || !canFuseInstruction(targetEntry)) continue;
      if (targetEntry.duration !== undefined && !this.resumes.has(targetEntry.resumeId)) continue;
      const targetEligibleTraced = targetInternal && targetEntry.guardedFastPath !== undefined;
      if (targetOwner === headOwner && !headTraced && !targetEligibleTraced) continue;
      if (
        (this.traces.has(targetPc) && !targetInternal) ||
        (targetInternal && targetEntry.guardedFastPath === undefined) ||
        this.wrappers.has(targetPc) ||
        this.sharedRoutes.has(targetPc) ||
        this.stagedEntries.has(targetPc)
      ) {
        continue;
      }
      const pending = this.shardTraces.get(targetOwner)?.pending === true;
      eligibleTargets.push({ pc: targetPc, count, traced: targetInternal, pending });
    }
    if (eligibleTargets.length > 0) {
      this.hotEdges.set(
        headPc,
        eligibleTargets.slice(0, 3).map((t) => t.pc),
      );
      const nonTraced = eligibleTargets.find((t) => !t.traced && !t.pending);
      if (nonTraced !== undefined) {
        this.dominantEdges.set(headPc, nonTraced.pc);
      } else {
        const tracedBest = eligibleTargets.find(
          (t) => t.traced && !t.pending && t.count >= EDGE_MIN_HITS && t.count * 4 >= samples,
        );
        if (tracedBest !== undefined) {
          this.dominantEdges.set(headPc, tracedBest.pc);
        }
      }
    }

    this.tryAssembleFrom(headPc);

    // Also re-check predecessors whose chain walks through headPc within MAX_FUSION_RING_WITH_FEEDER hops.
    const reverse = new Map<number, number[]>();
    for (const [src, dst] of this.dominantEdges) {
      let list = reverse.get(dst);
      if (list === undefined) {
        list = [];
        reverse.set(dst, list);
      }
      list.push(src);
    }
    const visited = new Set<number>([headPc]);
    const queue: { pc: number; depth: number }[] = [{ pc: headPc, depth: 0 }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.depth >= MAX_FUSION_RING_WITH_FEEDER) continue;
      for (const pred of reverse.get(cur.pc) ?? []) {
        if (visited.has(pred)) continue;
        visited.add(pred);
        if (!this.edgeProbes.has(pred)) this.tryAssembleFrom(pred);
        queue.push({ pc: pred, depth: cur.depth + 1 });
      }
    }
  }

  private compileOrReuseFusedChain(
    entries: readonly Instruction[],
    normalHeads: readonly ResidentStep[],
    closed: boolean,
  ):
    | {
        readonly id: number;
        readonly step: ResidentStep;
        readonly entryPcs: readonly number[];
        readonly sourceSize: number;
        readonly reused: boolean;
      }
    | undefined {
    const tracedPcs = closed ? entries.map((entry) => this.internalTraces.get(entry.pcValue)) : [];
    const hasTraced = tracedPcs.some((info) => info !== undefined);
    const keyPart = (entry: Instruction): string =>
      `${entry.pcValue}@${entry.artifactKey}:${entry.resumeId}${
        closed && this.internalTraces.has(entry.pcValue) ? ':T' : ''
      }`;
    const key = closed
      ? `RS:${[...entries]
          .sort((left, right) => left.pcValue - right.pcValue)
          .map(keyPart)
          .join(',')}`
      : `O:${entries.map(keyPart).join(',')}`;
    const cached = this.fusedCodeCache.get(key);
    if (cached !== undefined) {
      const idxByPc = new Map<number, number>(entries.map((entry, idx) => [entry.pcValue, idx]));
      for (let i = 0; i < cached.entryPcs.length; i++) {
        const srcIdx = idxByPc.get(cached.entryPcs[i]!)!;
        cached.normals[i] = normalHeads[srcIdx]!;
        if (cached.traces !== undefined && cached.fallbacks !== undefined) {
          const info = tracedPcs[srcIdx];
          cached.traces[i] = info?.attempt;
          cached.fallbacks[i] = info?.group.fallback;
        }
      }
      return {
        id: cached.id,
        step: cached.step,
        entryPcs: cached.entryPcs,
        sourceSize: cached.sourceSize,
        reused: true,
      };
    }
    const id = this.nextFusedId++;
    const normals = [...normalHeads];
    const traces = hasTraced ? tracedPcs.map((info) => info?.attempt) : undefined;
    const fallbacks = hasTraced ? tracedPcs.map((info) => info?.group.fallback) : undefined;
    const entryPcs = Object.freeze(entries.map((entry) => entry.pcValue));
    const capture = artifactCapture(this.state);
    const resistorSlot = (pin: string, resistance: number): number => {
      const slotKey = `${pin}\0${resistance}`;
      let slot = this.state.resistorSlots.get(slotKey);
      if (slot === undefined) {
        slot = this.state.resistorSlots.size;
        this.state.resistorSlots.set(slotKey, slot);
      }
      return slot;
    };
    const resolveFn: ResolveFunction = (name) => this.resolveFunction(name, resistorSlot);
    const compiled = compileFusedChain(id, entries, normals, closed, this.compileBinding, {
      traceAttempts: traces,
      traceFallbacks: fallbacks,
      specializeFastPath: (
        gfp: GuardedFastPath,
        assumed: ReadonlyMap<string, number | boolean>,
      ) => {
        try {
          return new Instruction(
            this.compileBinding,
            capture,
            resistorSlot,
            resolveFn,
            undefined,
            true,
            assumed,
          ).compile(gfp.fastInstruction);
        } catch (error) {
          if (error === unsupported) return undefined;
          throw error;
        }
      },
    });
    if (compiled === undefined) return undefined;
    if (this.fusedCodeCache.size >= 64) {
      const oldest = this.fusedCodeCache.keys().next().value;
      if (oldest !== undefined) this.fusedCodeCache.delete(oldest);
    }
    this.fusedCodeCache.set(key, {
      id,
      step: compiled.step,
      normals,
      traces,
      fallbacks,
      entryPcs,
      sourceSize: compiled.sourceSize,
    });
    return { id, step: compiled.step, entryPcs, sourceSize: compiled.sourceSize, reused: false };
  }

  private installFusedRoute(route: FusedRoute, reused = false): void {
    const normals = route.normalHeads;
    for (const epc of route.entryPcs) {
      if (this.routes.get(epc) !== normals.get(epc)) return;
    }
    this.fusedRoutes.set(route.headPc, route);
    for (const epc of route.entryPcs) {
      this.fusedRoutes.set(epc, route);
      this.routes.set(epc, route.step);
    }
    for (const memberPc of route.memberPcs) {
      let deps = this.fusedDeps.get(memberPc);
      if (deps === undefined) {
        deps = new Set();
        this.fusedDeps.set(memberPc, deps);
      }
      deps.add(route);
    }
    this.fusionCounters.installed++;
    if (!reused) this.fusionCounters.sourceBytes += route.sourceSize;
  }

  private tryAssembleFrom(startPc: number): void {
    if (this.closed || this.edgeProbes.has(startPc)) return;
    if (this.fusedRoutes.get(startPc)?.closed) return;
    if (this.canMemberParticipate(startPc) === undefined) return;

    const chain: number[] = [startPc];
    let cur = startPc;
    let isClosed = false;
    while (true) {
      const next = this.dominantEdges.get(cur);
      if (next === undefined) break;
      if (next === startPc && chain.length >= 2) {
        isClosed = true;
        break;
      }
      if (chain.includes(next)) break;
      if (this.edgeProbes.has(next)) return;
      if (chain.length >= MAX_FUSION_RING_WITH_FEEDER) break;
      if (this.canMemberParticipate(next) === undefined) break;
      chain.push(next);
      cur = next;
      if (this.fusedRoutes.get(next)?.closed) break;
    }

    if (isClosed) {
      if (chain.some((p) => this.fusedRoutes.get(p)?.closed)) return;
      const ordered = canonicalizeRing(chain);
      const expansions = this.collectRingExpansions(ordered);
      const tryInstallClosed = (pcs: readonly number[]): boolean => {
        const entries: Instruction[] = [];
        const normalHeads: ResidentStep[] = [];
        for (const p of pcs) {
          const entry = this.state.entries.get(p)?.instruction;
          const normal = this.baseRoute(p);
          if (entry === undefined || normal === undefined) return false;
          entries.push(entry);
          normalHeads.push(normal);
        }
        const compiled = this.compileOrReuseFusedChain(entries, normalHeads, true);
        if (compiled === undefined) return false;
        const normalByPc = new Map<number, ResidentStep>(
          pcs.map((p, idx) => [p, normalHeads[idx]!]),
        );
        for (const p of pcs) {
          this.edgeProbes.get(p)?.cancel();
          const prev = this.fusedRoutes.get(p);
          if (prev !== undefined) this.detachFusion(prev);
        }
        if (this.activeFusionCount() >= MAX_FUSED_ROUTES) return false;
        const memberPcs = compiled.entryPcs;
        const normalMap = new Map<number, ResidentStep>(
          memberPcs.map((p) => [p, normalByPc.get(p)!]),
        );
        this.installFusedRoute(
          {
            id: compiled.id,
            headPc: memberPcs[0]!,
            entryPcs: memberPcs,
            memberPcs,
            closed: true,
            normalHeads: normalMap,
            step: compiled.step,
            sourceSize: compiled.sourceSize,
          },
          compiled.reused,
        );
        this.tryExpandClosedRing(memberPcs[0]!);
        return true;
      };
      if (expansions.length > 0 && tryInstallClosed([...expansions, ...ordered])) return;
      if (tryInstallClosed(ordered)) return;
    }

    // Try upgrading an immediate predecessor feeder into an existing closed ring.
    const existingStart = this.fusedRoutes.get(startPc);
    if (existingStart === undefined || !existingStart.closed) {
      const feederTarget = this.dominantEdges.get(startPc);
      const targetRing =
        feederTarget !== undefined ? this.fusedRoutes.get(feederTarget) : undefined;
      if (
        feederTarget !== undefined &&
        targetRing !== undefined &&
        targetRing.closed &&
        targetRing.memberPcs.length < MAX_FUSION_RING_WITH_FEEDER &&
        !targetRing.memberPcs.includes(startPc)
      ) {
        const upgraded = [startPc, ...canonicalizeRing(targetRing.memberPcs)];
        const entries: Instruction[] = [];
        const normalHeads: ResidentStep[] = [];
        let ok = true;
        for (const p of upgraded) {
          const entry = this.canMemberParticipate(p);
          const normal = this.baseRoute(p);
          if (entry === undefined || normal === undefined) {
            ok = false;
            break;
          }
          entries.push(entry);
          normalHeads.push(normal);
        }
        if (ok) {
          const compiled = this.compileOrReuseFusedChain(entries, normalHeads, true);
          if (compiled !== undefined) {
            const normalByPc = new Map<number, ResidentStep>(
              upgraded.map((p, idx) => [p, normalHeads[idx]!]),
            );
            if (existingStart !== undefined) this.detachFusion(existingStart);
            this.detachFusion(targetRing);
            if (this.activeFusionCount() < MAX_FUSED_ROUTES) {
              const memberPcs = compiled.entryPcs;
              const normalMap = new Map<number, ResidentStep>(
                memberPcs.map((p) => [p, normalByPc.get(p)!]),
              );
              this.installFusedRoute(
                {
                  id: compiled.id,
                  headPc: memberPcs[0]!,
                  entryPcs: memberPcs,
                  memberPcs,
                  closed: true,
                  normalHeads: normalMap,
                  step: compiled.step,
                  sourceSize: compiled.sourceSize,
                },
                compiled.reused,
              );
              this.tryExpandClosedRing(memberPcs[0]!);
              return;
            }
          }
        }
      }
    }

    if (this.fusedRoutes.has(startPc)) return;
    if (this.activeFusionCount() >= MAX_FUSED_ROUTES) return;
    const normalHead = this.baseRoute(startPc);
    if (normalHead === undefined || this.routes.get(startPc) !== normalHead) return;
    for (let len = Math.min(chain.length, MAX_FUSION_CHAIN); len >= 2; len--) {
      const slicePcs = chain.slice(0, len);
      if (slicePcs.some((p) => this.internalTraces.has(p))) continue;
      const sliceEntries = slicePcs.map((p) => this.state.entries.get(p)!.instruction!);
      const sliceNormals: ResidentStep[] = [normalHead];
      for (let i = 1; i < len; i++) {
        const n = this.baseRoute(slicePcs[i]!);
        if (n === undefined) return;
        sliceNormals.push(n);
      }
      const compiled = this.compileOrReuseFusedChain(sliceEntries, sliceNormals, false);
      if (compiled !== undefined) {
        const normalMap = new Map<number, ResidentStep>([[startPc, normalHead]]);
        this.installFusedRoute(
          {
            id: compiled.id,
            headPc: startPc,
            entryPcs: Object.freeze([startPc]),
            memberPcs: Object.freeze(slicePcs),
            closed: false,
            normalHeads: normalMap,
            step: compiled.step,
            sourceSize: compiled.sourceSize,
          },
          compiled.reused,
        );
        return;
      }
    }
  }

  private canParticipateIgnoreProbe(pc: number): Instruction | undefined {
    if (
      (this.traces.has(pc) && !this.isEligibleTracedPc(pc)) ||
      this.wrappers.has(pc) ||
      this.sharedRoutes.has(pc) ||
      this.stagedEntries.has(pc)
    ) {
      return undefined;
    }
    const owner = this.owners.get(pc);
    if (owner !== undefined && this.shardTraces.get(owner)?.pending) return undefined;
    const entry = this.state.entries.get(pc)?.instruction;
    if (entry === undefined || !canFuseInstruction(entry)) return undefined;
    if (entry.duration !== undefined && !this.resumes.has(entry.resumeId)) return undefined;
    return entry;
  }

  private collectRingExpansions(basePcs: readonly number[]): number[] {
    const memberSet = new Set(basePcs);
    const extras: number[] = [];
    while (memberSet.size < MAX_FUSION_RING_WITH_FEEDER) {
      let added: number | undefined;
      for (const [pred, tgt] of this.dominantEdges) {
        if (
          !memberSet.has(pred) &&
          memberSet.has(tgt) &&
          !this.edgeProbes.has(pred) &&
          !this.fusedRoutes.get(pred)?.closed &&
          this.canMemberParticipate(pred) !== undefined
        ) {
          added = pred;
          break;
        }
      }
      if (added === undefined) {
        const counts = new Map<number, number>();
        for (const memberPc of memberSet) {
          for (const succ of this.hotEdges.get(memberPc) ?? []) {
            if (
              memberSet.has(succ) ||
              !this.isEligibleTracedPc(succ) ||
              this.fusedRoutes.get(succ)?.closed ||
              this.canParticipateIgnoreProbe(succ) === undefined
            ) {
              continue;
            }
            counts.set(succ, (counts.get(succ) ?? 0) + 1);
          }
        }
        let bestCount = 0;
        for (const [succ, count] of counts) {
          if (count > bestCount || (count === bestCount && added !== undefined && succ < added)) {
            added = succ;
            bestCount = count;
          }
        }
      }
      if (added === undefined) break;
      extras.unshift(added);
      memberSet.add(added);
    }
    return extras;
  }

  private tryExpandClosedRing(seedPc: number): void {
    while (!this.closed) {
      const ring = this.fusedRoutes.get(seedPc);
      if (
        ring === undefined ||
        !ring.closed ||
        ring.memberPcs.length >= MAX_FUSION_RING_WITH_FEEDER
      ) {
        return;
      }
      const memberSet = new Set(ring.memberPcs);
      let candidate: number | undefined;
      for (const [pred, tgt] of this.dominantEdges) {
        if (
          !memberSet.has(pred) &&
          memberSet.has(tgt) &&
          !this.edgeProbes.has(pred) &&
          !this.fusedRoutes.get(pred)?.closed &&
          this.canMemberParticipate(pred) !== undefined
        ) {
          candidate = pred;
          break;
        }
      }
      if (candidate === undefined) {
        const counts = new Map<number, number>();
        for (const memberPc of ring.memberPcs) {
          for (const succ of this.hotEdges.get(memberPc) ?? []) {
            if (
              memberSet.has(succ) ||
              !this.isEligibleTracedPc(succ) ||
              this.fusedRoutes.get(succ)?.closed
            ) {
              continue;
            }
            counts.set(succ, (counts.get(succ) ?? 0) + 1);
          }
        }
        let bestCount = 0;
        for (const [succ, count] of counts) {
          if (
            count > bestCount ||
            (count === bestCount && candidate !== undefined && succ < candidate)
          ) {
            candidate = succ;
            bestCount = count;
          }
        }
        if (candidate !== undefined) {
          this.edgeProbes.get(candidate)?.cancel();
          if (this.canMemberParticipate(candidate) === undefined) return;
        }
      }
      if (candidate === undefined) return;
      const existingCand = this.fusedRoutes.get(candidate);
      if (existingCand !== undefined && existingCand.closed) return;
      const upgraded = [candidate, ...canonicalizeRing(ring.memberPcs)];
      const entries: Instruction[] = [];
      const normalHeads: ResidentStep[] = [];
      for (const p of upgraded) {
        const entry = this.canMemberParticipate(p);
        const normal = this.baseRoute(p);
        if (entry === undefined || normal === undefined) return;
        entries.push(entry);
        normalHeads.push(normal);
      }
      const compiled = this.compileOrReuseFusedChain(entries, normalHeads, true);
      if (compiled === undefined) return;
      const normalByPc = new Map<number, ResidentStep>(
        upgraded.map((p, idx) => [p, normalHeads[idx]!]),
      );
      if (existingCand !== undefined) this.detachFusion(existingCand);
      this.detachFusion(ring);
      if (this.activeFusionCount() >= MAX_FUSED_ROUTES) return;
      const memberPcs = compiled.entryPcs;
      const normalMap = new Map<number, ResidentStep>(
        memberPcs.map((p) => [p, normalByPc.get(p)!]),
      );
      this.installFusedRoute(
        {
          id: compiled.id,
          headPc: memberPcs[0]!,
          entryPcs: memberPcs,
          memberPcs,
          closed: true,
          normalHeads: normalMap,
          step: compiled.step,
          sourceSize: compiled.sourceSize,
        },
        compiled.reused,
      );
    }
  }

  private refreshPcs(): void {
    this.sessionPcs = undefined;
  }

  /** One aggregate pass over valid bodies; shared entries count once, rejected entries not. */
  private refreshEmitStats(): void {
    const entries: Instruction[] = [];
    for (const record of this.state.entries.values())
      if (record.instruction !== undefined) entries.push(record.instruction);
    this.emitStatsValue = emitStats(entries);
  }

  private get shardSize(): number {
    return sessionShardSize(this.binding);
  }
}

function createDirectJitSession(
  binding: DirectJitBinding,
  suppliedCache?: DirectJitCache,
  suppliedArtifactCache?: DirectJitArtifactCache,
): DirectJitSession {
  if (!validIndex(binding.pc.index) || binding.states.get(binding.pc.name) !== binding.pc.index)
    throw new TypeError('Invalid direct JIT binding');
  const cache = suppliedCache ?? createDirectJitCache();
  const artifactCache = suppliedArtifactCache ?? defaultArtifactCache;
  const artifact = artifactState(artifactCache);
  const state = cacheState(cache);
  const fingerprint = bindingFingerprint(binding);
  const existing = directJitSessions.get(cache);
  if (existing !== undefined) {
    if (
      !existing.isDisposed &&
      existing.sessionArtifactCache === artifactCache &&
      sameBinding(existing.sessionFingerprint, fingerprint)
    )
      return existing;
    existing.dispose();
  }
  attachArtifact(state, artifact);
  if (state.binding !== undefined && !sameBinding(state.binding, fingerprint)) {
    // Slot indices are embedded in every emitted body; a layout change invalidates all of
    // them. Programs and disposed sessions keep their own frozen constant snapshots.
    state.stats.invalidatedBlocks += state.entries.size;
    state.entries.clear();
    state.constants = [];
    clearResistorSlots(state);
    state.functions.clear();
    for (const shard of state.shards) {
      shard.wasmReg?.release();
      shard.wasmReg = undefined;
    }
    state.wasmSession = undefined;
    state.wasmBridgeRef = undefined;
    state.shards.length = 0;
    state.nextResume = 1;
    state.nextShard = 1;
  }
  state.binding = fingerprint;
  const session = new DirectJitSessionImpl(
    cache,
    state,
    binding,
    fingerprint,
    artifactCache,
    artifact,
    artifactBindingContext(binding, fingerprint),
  );
  directJitSessions.set(cache, session);
  return session;
}

function canonicalizeRing(chain: readonly number[]): number[] {
  if (chain.length <= 1) return [...chain];
  let bestIdx = 0;
  let bestPc = chain[0]!;
  for (let i = 1; i < chain.length; i++) {
    const pc = chain[i]!;
    if (pc < bestPc) {
      bestPc = pc;
      bestIdx = i;
    }
  }
  return bestIdx === 0 ? [...chain] : [...chain.slice(bestIdx), ...chain.slice(0, bestIdx)];
}
