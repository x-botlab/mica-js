import type {
  DirectJitArtifactCache,
  DirectJitBinding,
  DirectJitCache,
  DirectJitDelay,
  DirectJitFrame,
  DirectJitInstruction,
  DirectJitLoopCandidate,
  DirectJitPinSample,
  DirectJitReason,
  DirectJitRunResult,
  DirectJitSession,
  DirectJitShareCandidate,
} from '../types.js';
import type { RegionIR } from '@mica-js/device-model';
import { structuralDigest, structuralDigestWithFrozen } from '../structure.js';
import { type DirectFunctionIR, helpers } from './helpers.js';
import { Instruction, type ResolveFunction } from './instruction.js';

export interface DelayFingerprint {
  readonly counter: number;
  readonly cycles: number;
  readonly pending?: {
    readonly state: number;
    readonly period: number;
    readonly active: number;
  };
}

/** Validated physical identity of a share candidate. */
interface ShareKey {
  readonly storage: string;
  readonly codeVersion: number;
  readonly offset: number;
  readonly byteLength: number;
}

export interface ShareStamp {
  readonly share: ShareKey | undefined;
  readonly invalid: boolean;
}

type ConstantSampleTuple = readonly [string, number | null, string, string];

type ConstantValueTuple = readonly [string, number | boolean | string];

export interface BindingFingerprint {
  readonly states: readonly (readonly [string, number])[];
  readonly memories: readonly (readonly [string, number])[];
  readonly pins: readonly (readonly [string, number])[] | undefined;
  readonly deadPins: readonly string[] | undefined;
  readonly constantPinSamples: readonly ConstantSampleTuple[] | undefined;
  readonly constants: readonly ConstantValueTuple[] | undefined;
  readonly pcName: string;
  readonly pcIndex: number;
  readonly host: boolean;
  readonly wasmShards: boolean;
  readonly trackCodeWrites: boolean;
  readonly trackEntryBlockedStates: boolean;
  readonly blockedStates: readonly string[] | undefined;
  readonly blockedMemories: readonly string[] | undefined;
  readonly entryBlockedStates: readonly string[] | undefined;
  readonly entryBlockedMemories: readonly string[] | undefined;
  readonly functions: readonly (readonly [string, DirectFunctionIR])[] | undefined;
  readonly directTiming:
    | {
        readonly elapsed: number;
        readonly deadline: number;
        readonly blocked: string | undefined;
      }
    | undefined;
  readonly memoryLengths: readonly (readonly [string, number])[] | undefined;
  readonly codeMemories: readonly string[] | undefined;
}

/**
 * Canonical artifact identity of a binding. Unlike `BindingFingerprint`, map-like tables are
 * sorted by name and the split options are included, so two structurally equal bindings with
 * different map insertion order share an artifact while a different shard policy does not.
 */
interface ArtifactBindingDescriptor {
  readonly states: readonly (readonly [string, number])[];
  readonly memories: readonly (readonly [string, number])[];
  readonly pins: readonly (readonly [string, number])[] | undefined;
  readonly deadPins: readonly string[] | undefined;
  readonly constantPinSamples: readonly ConstantSampleTuple[] | undefined;
  readonly constants: readonly ConstantValueTuple[] | undefined;
  readonly pcName: string;
  readonly pcIndex: number;
  readonly host: boolean;
  readonly wasmShards: boolean;
  readonly trackCodeWrites: boolean;
  readonly trackEntryBlockedStates: boolean;
  readonly blockedStates: readonly string[] | undefined;
  readonly blockedMemories: readonly string[] | undefined;
  readonly entryBlockedStates: readonly string[] | undefined;
  readonly entryBlockedMemories: readonly string[] | undefined;
  readonly functions: readonly (readonly [string, DirectFunctionIR])[] | undefined;
  readonly directTiming:
    | {
        readonly elapsed: number;
        readonly deadline: number;
        readonly blocked: string | undefined;
      }
    | undefined;
  readonly memoryLengths: readonly (readonly [string, number])[] | undefined;
  readonly codeMemories: readonly string[] | undefined;
  readonly split: boolean;
  readonly shardSize: number | undefined;
  readonly shardSlotLimit: number | undefined;
}

export interface ArtifactBindingContext {
  readonly descriptor: ArtifactBindingDescriptor;
  readonly digest: string;
}

interface ArtifactInstructionEntry {
  readonly key: string;
  readonly binding: ArtifactBindingDescriptor;
  readonly body: RegionIR;
  readonly pc: number;
  readonly nextPc: number;
  readonly delay: DelayFingerprint | undefined;
  readonly template: Instruction;
  /** Prefix length of the artifact constant pool this template may reference. */
  readonly constantCount: number;
  readonly sourceUnits: number;
}

interface ArtifactShardEntry {
  readonly source: string;
  readonly factory: ResidentShardFactory;
  readonly functions: readonly [ResidentStep, ResidentResume | undefined];
}

export interface ArtifactWasmShardEntry {
  readonly value: unknown;
  readonly bytes: number;
}

export interface ArtifactCacheState {
  /** Append-only values referenced by `C[index]`; replaced only when the cap is exceeded. */
  constants: unknown[];
  constantUnits: number;
  /** Stable per pin/resistance slots; never rewritten, so `R[slot]` stays valid. */
  readonly resistorSlots: Map<string, number>;
  /** Incremented when the constant pool is replaced; older local pools then stay private. */
  generation: number;
  /** Key → colliding candidates in LRU order. */
  readonly instructions: Map<string, ArtifactInstructionEntry[]>;
  instructionCount: number;
  instructionSourceUnits: number;
  /** Exact source key → unbound factory in LRU order. */
  readonly shards: Map<string, ArtifactShardEntry>;
  shardSourceUnits: number;
  /** Exact key → compiled Wasm shard module & plan in LRU order. */
  readonly wasmShards: Map<string, ArtifactWasmShardEntry>;
  wasmShardBytes: number;
  readonly dispatchers: Map<
    number,
    { readonly fn: StatelessSessionDispatcher; readonly bytes: number }
  >;
  stats: {
    compiledInstructions: number;
    reusedInstructions: number;
    reusedShardSources: number;
    createdFactories: number;
    reusedFactories: number;
    evictions: number;
    clears: number;
  };
}

export interface CachedInstruction {
  readonly requiresBatchFallback?: boolean | undefined;
  readonly body: RegionIR;
  readonly nextPc: number;
  readonly delay: DelayFingerprint | undefined;
  readonly instruction: Instruction | undefined;
  /** True when the body came from the shared instruction-template artifact cache. */
  readonly artifactHit: boolean;
  /** Stable continuation ID once this body has ever emitted an elapse. */
  readonly resumeId: number | undefined;
  /** Explicit physical identity, or undefined when the entry never opted into sharing. */
  readonly share: ShareKey | undefined;
  readonly shareInvalid: boolean;
  /** Marked span and loop candidates; invalid markers leave the normal body untouched. */
  readonly span: SpanStamp | undefined;
  readonly spanInvalid: boolean;
  readonly loop: LoopStamp | undefined;
  readonly loopInvalid: boolean;
}

type ResidentStatus = DirectJitReason | number;

export type ResidentStep = (
  frame: DirectJitFrame,
  deadline: number,
  pc: number,
  constants: readonly unknown[],
) => ResidentStatus;

export type StatelessSessionDispatcher = (
  routes: ReadonlyMap<number, SessionRoute>,
  resumes: ReadonlyMap<number, ResidentResume>,
  rejected: ReadonlySet<number>,
  isolated: ReadonlySet<number>,
  state: DirectJitCacheState,
  frame: DirectJitFrame,
  deadline: number,
) => DirectJitRunResult;

type SharedStep = (
  frame: DirectJitFrame,
  deadline: number,
  nextPc: number,
  constants: readonly unknown[],
) => ResidentStatus;

export type ResidentResume = (
  frame: DirectJitFrame,
  resume: number,
  constants: readonly unknown[],
) => ResidentStatus;

interface ResidentFunctions {
  readonly step: ResidentStep;
  readonly resume: ResidentResume | undefined;
}

interface SharedFunctions {
  readonly step: SharedStep;
  readonly resume: ResidentResume | undefined;
}

/** One step/resume pair reused by every equivalent route of a physical identity. */
export interface SharedVariant {
  readonly id: number;
  readonly key: string;
  readonly share: ShareKey;
  readonly delay: DelayFingerprint | undefined;
  /** The validated body every route in this variant must match structurally. */
  readonly body: RegionIR;
  /** Representative compiled body; its emitted IR is shared by the whole variant. */
  readonly instruction: Instruction;
  functions: SharedFunctions | undefined;
  /** Continuation identifier owned by the shared function, never by an independent body. */
  resumeId: number;
  sourceSize: number;
  /** Current logical PC → route nextPc. */
  entries: Map<number, number>;
  /** PCs already attributed to this shared body for `shareReusedBodies`. */
  attributed: Set<number>;
}

export interface SharedRoute {
  readonly step: SharedStep;
  readonly nextPc: number;
  readonly variant: SharedVariant;
}

export type SessionRoute = ResidentStep | SharedRoute;

export function isSharedRoute(route: SessionRoute | undefined): route is SharedRoute {
  return route !== undefined && typeof route !== 'function';
}

export function sameSessionRoute(
  current: SessionRoute | undefined,
  desired: SessionRoute,
): boolean {
  if (current === desired) return true;
  if (current === undefined || typeof current === 'function') return false;
  if (typeof desired === 'function') return false;
  return current.step === desired.step && current.nextPc === desired.nextPc;
}

export interface ShareCandidateEntry {
  readonly pc: number;
  readonly nextPc: number;
  readonly record: CachedInstruction;
  readonly instruction: Instruction;
  readonly share: ShareKey;
}

export type ShareCategory =
  'shared' | 'missing' | 'invalid' | 'single' | 'ir' | 'delay' | 'isolated' | 'context';

export interface ResidentShard {
  readonly id: number;
  entries: Instruction[];
  sourceSize: number;
  maxSlots: number;
  resumable: boolean;
  hasDynamicDuration: boolean;
  functions: ResidentFunctions | undefined;
  /** Exact instruction sequence represented by `functions`; cache hits compare references. */
  signature: readonly Instruction[] | undefined;
  dirty: boolean;
  sealed?: boolean;
  hot?: boolean;
  promotedCold?: boolean | undefined;
  wasmCompiled?: boolean | undefined;
  wasmBytes?: number | undefined;
  wasmReg?: import('./wasm/runtime.js').WasmRegisteredShard | undefined;
  edgeTrackRemaining?: number | undefined;
  edgeHits?: Map<number, number> | undefined;
  shadowEntries?: Instruction[] | undefined;
  triedWasmEdges?: Set<number> | undefined;
  installedStep?: ResidentStep | undefined;
}

export interface DirectJitCacheState {
  readonly entries: Map<number, CachedInstruction>;
  constants: unknown[];
  resistorSlots: Map<string, number>;
  readonly functions: Map<string, ReturnType<ResolveFunction> | null>;
  readonly shards: ResidentShard[];
  nextResume: number;
  nextShard: number;
  /** Cumulative source characters of separately emitted synchronous helpers. */
  helperBytes: number;
  stats: {
    compiledBlocks: number;
    reusedBlocks: number;
    invalidatedBlocks: number;
    compiledShards: number;
    reusedShards: number;
    clears: number;
  };
  binding: BindingFingerprint | undefined;
  /** Explicit artifact binding chosen for this local cache, when one is attached. */
  artifact: ArtifactCacheState | undefined;
  /** Artifact generation whose constant indices this local pool mirrors; -1 when detached. */
  artifactGeneration: number;
  wasmSession?: import('./wasm/runtime.js').WasmSessionRuntime | undefined;
  wasmBridgeRef?: unknown;
}

const directJitCaches = new WeakMap<DirectJitCache, DirectJitCacheState>();

/** At most one live incremental session owns a cache's mutable shard set. */
export const directJitSessions = new WeakMap<DirectJitCache, DirectJitSessionHandle>();

export function createDirectJitCache(): DirectJitCache {
  const cache = Object.freeze({}) as unknown as DirectJitCache;
  directJitCaches.set(cache, {
    entries: new Map(),
    constants: [],
    resistorSlots: new Map(),
    functions: new Map(),
    shards: [],
    nextResume: 1,
    nextShard: 1,
    helperBytes: 0,
    stats: {
      compiledBlocks: 0,
      reusedBlocks: 0,
      invalidatedBlocks: 0,
      compiledShards: 0,
      reusedShards: 0,
      clears: 0,
    },
    binding: undefined,
    artifact: undefined,
    artifactGeneration: -1,
    wasmSession: undefined,
    wasmBridgeRef: undefined,
  });
  return cache;
}

export function cacheState(cache: DirectJitCache): DirectJitCacheState {
  const state = directJitCaches.get(cache);
  if (state === undefined) throw new TypeError('Invalid direct JIT cache');
  return state;
}

/**
 * Artifact limits sized from a real CT107D cold boot: `national-3-access` exposes 615 distinct
 * direct instructions before the second board opens. The former 256-instruction cap evicted
 * most of them and every cross-instance template lookup missed. The instruction cache therefore
 * keeps 2048 templates / 16 Mi emitted source units, enough for that firmware plus its hot
 * variants.
 *
 * The shard cache keeps 512 sources / 16 Mi retained source characters / 64 Ki per source:
 * enough for the closed resident shards and the batch variants of a typical CT107D reopen,
 * while still bounding a long-lived process.
 *
 * Constants stay append-only but are capped at 64 Ki values / 4 Mi retained characters and
 * replaced wholesale when either cap would be exceeded. Replacing the pool advances a
 * generation so older local pools stay private and no template index is reused against a
 * different value.
 */
const MAX_ARTIFACT_INSTRUCTIONS = 2048;

const MAX_ARTIFACT_INSTRUCTION_SOURCE_UNITS = 16 * 1024 * 1024;

const MAX_ARTIFACT_CONSTANTS = 64 * 1024;

const MAX_ARTIFACT_CONSTANT_UNITS = 4 * 1024 * 1024;

const MAX_ARTIFACT_SHARDS = 512;

const MAX_ARTIFACT_SHARD_SOURCE_UNITS = 16 * 1024 * 1024;

const MAX_CACHED_SHARD_SOURCE_UNITS = 64 * 1024;

const directJitArtifacts = new WeakMap<DirectJitArtifactCache, ArtifactCacheState>();

function createArtifactCacheState(): ArtifactCacheState {
  return {
    constants: [],
    constantUnits: 0,
    resistorSlots: new Map(),
    generation: 0,
    instructions: new Map(),
    instructionCount: 0,
    instructionSourceUnits: 0,
    shards: new Map(),
    shardSourceUnits: 0,
    wasmShards: new Map(),
    wasmShardBytes: 0,
    dispatchers: new Map(),
    stats: {
      compiledInstructions: 0,
      reusedInstructions: 0,
      reusedShardSources: 0,
      createdFactories: 0,
      reusedFactories: 0,
      evictions: 0,
      clears: 0,
    },
  };
}

export function createDirectJitArtifactCache(): DirectJitArtifactCache {
  const cache = Object.freeze({}) as unknown as DirectJitArtifactCache;
  directJitArtifacts.set(cache, createArtifactCacheState());
  return cache;
}

export function artifactState(cache: DirectJitArtifactCache): ArtifactCacheState {
  const state = directJitArtifacts.get(cache);
  if (state === undefined) throw new TypeError('Invalid direct JIT artifact cache');
  return state;
}

/** Module default keeps the old cross-session factory reuse when no artifact is supplied. */
export const defaultArtifactCache = createDirectJitArtifactCache();

export function attachArtifact(state: DirectJitCacheState, artifact: ArtifactCacheState): void {
  if (state.artifact === artifact) return;
  if (
    state.artifact === undefined &&
    (state.entries.size !== 0 ||
      state.constants.length !== 0 ||
      state.functions.size !== 0 ||
      state.shards.length !== 0)
  ) {
    // A full build may have populated this cache before its first session. Keep that local
    // snapshot exactly as it was; the artifact still supplies shard-source reuse, while
    // instruction templates stay private until a fresh cache starts from the shared pool.
    state.artifact = artifact;
    state.artifactGeneration = -1;
    return;
  }
  // Constants and resistor slots from another pool are not interchangeable. Drop the local
  // records so this cache never mixes indices from two artifact owners.
  state.entries.clear();
  state.constants = [];
  state.functions.clear();
  state.shards.length = 0;
  state.nextShard = 1;
  state.artifact = artifact;
  state.artifactGeneration = artifact.generation;
  state.resistorSlots = artifact.resistorSlots;
}

/** Shared resistor slots must survive local clears; a private fallback map is cleared. */
export function clearResistorSlots(state: DirectJitCacheState): void {
  if (state.artifact === undefined || state.resistorSlots !== state.artifact.resistorSlots)
    state.resistorSlots.clear();
}

export function artifactUsable(state: DirectJitCacheState): ArtifactCacheState | undefined {
  const artifact = state.artifact;
  if (artifact === undefined || state.artifactGeneration !== artifact.generation) return undefined;
  return artifact;
}

/**
 * Mirror the artifact constant prefix into this local pool. A local pool may be shorter after
 * a session clear; it is never longer than the artifact pool while the generation matches.
 */
function syncConstants(
  state: DirectJitCacheState,
  artifact: ArtifactCacheState,
  limit = artifact.constants.length,
): boolean {
  if (state.constants.length > artifact.constants.length) return false;
  const end = Math.min(limit, artifact.constants.length);
  while (state.constants.length < end)
    state.constants.push(artifact.constants[state.constants.length]);
  return true;
}

function constantUnits(value: unknown): number {
  switch (typeof value) {
    case 'string':
      return value.length;
    case 'number':
    case 'bigint':
      return 8;
    case 'boolean':
    case 'undefined':
      return 4;
    case 'function':
      return 128;
    default:
      break;
  }
  if (value === null) return 4;
  try {
    return JSON.stringify(value)?.length ?? 32;
  } catch {
    return 32;
  }
}

function resetArtifactConstants(artifact: ArtifactCacheState): void {
  artifact.stats.evictions += artifact.instructionCount + artifact.shards.size;
  artifact.constants = [];
  artifact.constantUnits = 0;
  artifact.generation++;
  artifact.instructions.clear();
  artifact.instructionCount = 0;
  artifact.instructionSourceUnits = 0;
  // A shard source embeds the constant indices of the pool that produced it. Replacing the
  // pool makes every cached source stale even though its key describes the same instruction
  // emission, so drop the source/factory cache with the generation that produced it.
  artifact.shards.clear();
  artifact.shardSourceUnits = 0;
  artifact.wasmShards.clear();
  artifact.wasmShardBytes = 0;
}

/**
 * Capture one emitted constant index. Artifact-bound sessions append to their local prefix and
 * the shared pool together, so a template's `C[index]` stays valid for every session. When the
 * pool cap would be exceeded the whole pool is replaced and this local cache detaches.
 */
export function artifactCapture(state: DirectJitCacheState): (value: unknown) => string {
  return (value: unknown): string => {
    const artifact = artifactUsable(state);
    if (artifact !== undefined) {
      if (!syncConstants(state, artifact) || state.constants.length !== artifact.constants.length) {
        state.artifactGeneration = -1;
      } else {
        const units = constantUnits(value);
        if (
          artifact.constants.length >= MAX_ARTIFACT_CONSTANTS ||
          artifact.constantUnits + units > MAX_ARTIFACT_CONSTANT_UNITS
        ) {
          resetArtifactConstants(artifact);
          state.artifactGeneration = -1;
        } else {
          const index = state.constants.push(value) - 1;
          artifact.constants.push(value);
          artifact.constantUnits += units;
          return `C[${index}]`;
        }
      }
    }
    return `C[${state.constants.push(value) - 1}]`;
  };
}

interface ArtifactBindingCache {
  readonly context: ArtifactBindingContext;
}

const artifactBindings = new WeakMap<DirectJitBinding, ArtifactBindingCache>();

let nextStructuralIdentity = 1;

const structuralIdentities = new WeakMap<object, number>();

function structuralIdentity(value: object): number {
  let identity = structuralIdentities.get(value);
  if (identity === undefined) {
    identity = nextStructuralIdentity++;
    structuralIdentities.set(value, identity);
  }
  return identity;
}

function comparePairs(left: readonly [string, unknown], right: readonly [string, unknown]): number {
  return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
}

function sortedPairs<T>(
  values: readonly (readonly [string, T])[] | undefined,
): readonly (readonly [string, T])[] | undefined {
  if (values === undefined) return undefined;
  return [...values].sort(comparePairs) as readonly (readonly [string, T])[];
}

function sortedNames(values: readonly string[] | undefined): readonly string[] | undefined {
  return values === undefined ? undefined : [...values].sort();
}

const frozenFunctionDigests = new WeakMap<DirectFunctionIR, string>();

function functionStructuralDigest(fn: DirectFunctionIR): string | undefined {
  const cached = frozenFunctionDigests.get(fn);
  if (cached !== undefined) return cached;
  const result = structuralDigestWithFrozen(fn);
  if (result === undefined) return undefined;
  if (result.deepFrozen) frozenFunctionDigests.set(fn, result.digest);
  return result.digest;
}

function bindingStructuralDigest(descriptor: ArtifactBindingDescriptor): string | undefined {
  if (descriptor.functions === undefined) return structuralDigest(descriptor);
  const functionDigests: [string, string][] = [];
  for (const [name, fn] of descriptor.functions) {
    const fnDigest = functionStructuralDigest(fn);
    if (fnDigest === undefined) return undefined;
    functionDigests.push([name, fnDigest]);
  }
  return structuralDigest({ ...descriptor, functions: functionDigests });
}

export function artifactBindingContext(
  binding: DirectJitBinding,
  fingerprint: BindingFingerprint,
): ArtifactBindingContext {
  const cached = artifactBindings.get(binding);
  if (cached !== undefined) return cached.context;
  const descriptor: ArtifactBindingDescriptor = {
    states: sortedPairs(fingerprint.states)!,
    memories: sortedPairs(fingerprint.memories)!,
    pins: sortedPairs(fingerprint.pins),
    deadPins: sortedNames(fingerprint.deadPins),
    constantPinSamples: fingerprint.constantPinSamples,
    constants: fingerprint.constants,
    pcName: fingerprint.pcName,
    pcIndex: fingerprint.pcIndex,
    host: fingerprint.host,
    wasmShards: fingerprint.wasmShards,
    trackCodeWrites: fingerprint.trackCodeWrites,
    trackEntryBlockedStates: fingerprint.trackEntryBlockedStates,
    blockedStates: sortedNames(fingerprint.blockedStates),
    blockedMemories: sortedNames(fingerprint.blockedMemories),
    entryBlockedStates: sortedNames(fingerprint.entryBlockedStates),
    entryBlockedMemories: sortedNames(fingerprint.entryBlockedMemories),
    functions: sortedPairs(fingerprint.functions),
    directTiming: fingerprint.directTiming,
    memoryLengths: sortedPairs(fingerprint.memoryLengths),
    codeMemories: sortedNames(fingerprint.codeMemories),
    split: binding.split === true,
    shardSize: binding.shardSize,
    shardSlotLimit: binding.shardSlotLimit,
  };
  const digest =
    bindingStructuralDigest(descriptor) ??
    `identity:${structuralIdentity(binding)}:${descriptor.split ? 1 : 0}:${descriptor.shardSize ?? '-'}:${descriptor.shardSlotLimit ?? '-'}`;
  const context = { descriptor, digest };
  artifactBindings.set(binding, { context });
  return context;
}

function numberText(value: number): string {
  return Object.is(value, -0) ? '-0' : String(value);
}

function delayText(delay: DelayFingerprint | undefined): string {
  if (delay === undefined) return '-';
  const pending =
    delay.pending === undefined
      ? '-'
      : `${numberText(delay.pending.state)}/${numberText(delay.pending.period)}/${numberText(delay.pending.active)}`;
  return `${numberText(delay.counter)}/${numberText(delay.cycles)}/${pending}`;
}

function instructionArtifactKey(
  context: ArtifactBindingContext,
  instruction: DirectJitInstruction,
  delay: DelayFingerprint | undefined,
): string {
  return [
    context.digest,
    numberText(instruction.pc),
    numberText(instruction.nextPc),
    delayText(delay),
  ].join('|');
}

/** Private compilations get unique identities because their constant pools are not shared. */
export function privateArtifactKey(instruction: Instruction): string {
  return `identity:${structuralIdentity(instruction)}`;
}

function sameFunctionIR(left: DirectFunctionIR, right: DirectFunctionIR): boolean {
  return left === right || sameIrValue(left, right, new WeakMap());
}

function sameFunctionPairs(
  left: readonly (readonly [string, DirectFunctionIR])[] | undefined,
  right: readonly (readonly [string, DirectFunctionIR])[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a[0] !== b[0] || !sameFunctionIR(a[1], b[1])) return false;
  }
  return true;
}

function sameArtifactBinding(
  left: ArtifactBindingDescriptor,
  right: ArtifactBindingDescriptor,
): boolean {
  return (
    left === right ||
    (left.pcName === right.pcName &&
      Object.is(left.pcIndex, right.pcIndex) &&
      left.host === right.host &&
      left.wasmShards === right.wasmShards &&
      left.trackCodeWrites === right.trackCodeWrites &&
      left.trackEntryBlockedStates === right.trackEntryBlockedStates &&
      left.split === right.split &&
      Object.is(left.shardSize, right.shardSize) &&
      Object.is(left.shardSlotLimit, right.shardSlotLimit) &&
      samePairs(left.states, right.states) &&
      samePairs(left.memories, right.memories) &&
      sameOptionalPairs(left.pins, right.pins) &&
      sameNames(left.blockedStates, right.blockedStates) &&
      sameNames(left.blockedMemories, right.blockedMemories) &&
      sameNames(left.entryBlockedStates, right.entryBlockedStates) &&
      sameNames(left.entryBlockedMemories, right.entryBlockedMemories) &&
      sameFunctionPairs(left.functions, right.functions) &&
      sameTiming(left.directTiming, right.directTiming) &&
      sameOptionalPairs(left.memoryLengths, right.memoryLengths) &&
      sameNames(left.codeMemories, right.codeMemories))
  );
}

/**
 * Return a fresh clone for an instruction emission cached under an equal binding and body.
 * The stored template is never mutated; arrays and sets are shared, while `resumeId` starts
 * at zero so the session can assign its own continuation id.
 */
export function reuseArtifactInstruction(
  state: DirectJitCacheState,
  context: ArtifactBindingContext,
  instruction: DirectJitInstruction,
  delay: DelayFingerprint | undefined,
): Instruction | undefined {
  const artifact = artifactUsable(state);
  if (artifact === undefined || artifact.instructionCount === 0) return undefined;
  const key = instructionArtifactKey(context, instruction, delay);
  const candidates = artifact.instructions.get(key);
  if (candidates === undefined) return undefined;
  // Refresh the whole key on a lookup, matching a simple insertion-order LRU.
  artifact.instructions.delete(key);
  artifact.instructions.set(key, candidates);
  for (const entry of candidates) {
    if (
      !Object.is(entry.pc, instruction.pc) ||
      !Object.is(entry.nextPc, instruction.nextPc) ||
      !sameDelay(entry.delay, delay) ||
      !sameArtifactBinding(entry.binding, context.descriptor) ||
      (entry.body !== instruction.body && !sameRegion(entry.body, instruction.body))
    )
      continue;
    if (!syncConstants(state, artifact, entry.constantCount)) return undefined;
    const clone = entry.template.emissionClone();
    artifact.stats.reusedInstructions++;
    return clone;
  }
  return undefined;
}

export function insertArtifactInstruction(
  state: DirectJitCacheState,
  context: ArtifactBindingContext,
  instruction: DirectJitInstruction,
  delay: DelayFingerprint | undefined,
  compiled: Instruction,
): string | undefined {
  const artifact = artifactUsable(state);
  if (artifact === undefined) return undefined;
  if (!syncConstants(state, artifact) || state.constants.length !== artifact.constants.length) {
    state.artifactGeneration = -1;
    return undefined;
  }
  const key = instructionArtifactKey(context, instruction, delay);
  let candidates = artifact.instructions.get(key);
  if (candidates === undefined) {
    candidates = [];
    artifact.instructions.set(key, candidates);
  } else {
    artifact.instructions.delete(key);
    artifact.instructions.set(key, candidates);
  }
  const artifactKey = `${key}#${candidates.length}`;
  compiled.artifactKey = artifactKey;
  const template = Object.freeze(compiled.emissionClone()) as Instruction;
  const entry: ArtifactInstructionEntry = {
    key: artifactKey,
    binding: context.descriptor,
    body: instruction.body,
    pc: instruction.pc,
    nextPc: instruction.nextPc,
    delay,
    template,
    constantCount: state.constants.length,
    sourceUnits: template.size + key.length,
  };
  candidates.push(entry);
  artifact.instructionCount++;
  artifact.instructionSourceUnits += entry.sourceUnits;
  artifact.stats.compiledInstructions++;
  while (
    artifact.instructionCount > MAX_ARTIFACT_INSTRUCTIONS ||
    artifact.instructionSourceUnits > MAX_ARTIFACT_INSTRUCTION_SOURCE_UNITS
  ) {
    const oldestKey = artifact.instructions.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = artifact.instructions.get(oldestKey)!;
    artifact.instructions.delete(oldestKey);
    for (const candidate of evicted) {
      artifact.instructionCount--;
      artifact.instructionSourceUnits -= candidate.sourceUnits;
      artifact.stats.evictions++;
    }
  }
  return artifactKey;
}

export function shardSourceKey(
  context: ArtifactBindingContext,
  kind: 'shard' | 'shared',
  id: number,
  entries: readonly Instruction[],
  extra = '',
): string {
  const parts = [context.digest, kind, String(id), extra];
  for (const entry of entries) parts.push(entry.artifactKey, String(entry.resumeId));
  return parts.join('|');
}

interface ArtifactShardFactoryResult {
  readonly source: string;
  readonly factory: ResidentShardFactory;
  readonly functions: readonly [ResidentStep, ResidentResume | undefined];
  readonly reused: boolean;
}

export function artifactShardFactory(
  artifact: ArtifactCacheState,
  key: string,
  generateSource: () => string,
): ArtifactShardFactoryResult {
  const previous = artifact.shards.get(key);
  if (previous !== undefined) {
    artifact.shards.delete(key);
    artifact.shards.set(key, previous);
    artifact.stats.reusedShardSources++;
    artifact.stats.reusedFactories++;
    return {
      source: previous.source,
      factory: previous.factory,
      functions: previous.functions,
      reused: true,
    };
  }
  const source = generateSource();
  const factory = new Function('H', source) as ResidentShardFactory;
  const functions = factory(helpers);
  artifact.stats.createdFactories++;
  if (source.length <= MAX_CACHED_SHARD_SOURCE_UNITS) {
    while (
      artifact.shards.size >= MAX_ARTIFACT_SHARDS ||
      artifact.shardSourceUnits + source.length > MAX_ARTIFACT_SHARD_SOURCE_UNITS
    ) {
      const oldestKey = artifact.shards.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = artifact.shards.get(oldestKey)!;
      artifact.shards.delete(oldestKey);
      artifact.shardSourceUnits -= evicted.source.length;
      artifact.stats.evictions++;
    }
    artifact.shards.set(key, { source, factory, functions });
    artifact.shardSourceUnits += source.length;
  }
  return { source, factory, functions, reused: false };
}

function sortedConstantSamples(
  samples: ReadonlyMap<string, DirectJitPinSample> | undefined,
): readonly ConstantSampleTuple[] | undefined {
  if (samples === undefined || samples.size === 0) return undefined;
  return [...samples]
    .sort(comparePairs)
    .map(([pin, sample]) => [pin, sample.voltage, sample.level, sample.status]);
}

function sameConstantSamples(
  left: readonly ConstantSampleTuple[] | undefined,
  right: readonly ConstantSampleTuple[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a[0] !== b[0] || !Object.is(a[1], b[1]) || a[2] !== b[2] || a[3] !== b[3]) return false;
  }
  return true;
}

function primitiveConstants(
  values: ReadonlyMap<string, unknown> | undefined,
): readonly ConstantValueTuple[] | undefined {
  if (values === undefined || values.size === 0) return undefined;
  const entries: ConstantValueTuple[] = [];
  for (const [name, value] of values) {
    if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
      entries.push([name, value]);
    }
  }
  if (entries.length === 0) return undefined;
  return entries.sort(comparePairs);
}

function samePrimitiveConstants(
  left: readonly ConstantValueTuple[] | undefined,
  right: readonly ConstantValueTuple[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a[0] !== b[0] || !Object.is(a[1], b[1])) return false;
  }
  return true;
}

export function bindingFingerprint(binding: DirectJitBinding): BindingFingerprint {
  return {
    states: [...binding.states],
    memories: [...binding.memories],
    pins: binding.pins === undefined ? undefined : [...binding.pins],
    deadPins:
      binding.deadPins === undefined || binding.deadPins.size === 0
        ? undefined
        : [...binding.deadPins].sort(),
    constantPinSamples: sortedConstantSamples(binding.constantPinSamples),
    constants: primitiveConstants(binding.constants),
    pcName: binding.pc.name,
    pcIndex: binding.pc.index,
    host: binding.host === true,
    wasmShards: binding.wasmShards === true,
    trackCodeWrites: binding.trackCodeWrites === true,
    trackEntryBlockedStates: binding.trackEntryBlockedStates === true,
    functions: binding.functions === undefined ? undefined : [...binding.functions],
    blockedStates:
      binding.blockedStates === undefined ? undefined : [...binding.blockedStates].sort(),
    blockedMemories:
      binding.blockedMemories === undefined ? undefined : [...binding.blockedMemories].sort(),
    entryBlockedStates:
      binding.entryBlockedStates === undefined ? undefined : [...binding.entryBlockedStates].sort(),
    entryBlockedMemories:
      binding.entryBlockedMemories === undefined
        ? undefined
        : [...binding.entryBlockedMemories].sort(),
    directTiming:
      binding.directTiming === undefined
        ? undefined
        : {
            elapsed: binding.directTiming.elapsed,
            deadline: binding.directTiming.deadline,
            blocked: binding.directTiming.blocked,
          },
    memoryLengths: binding.memoryLengths === undefined ? undefined : [...binding.memoryLengths],
    codeMemories: binding.codeMemories === undefined ? undefined : [...binding.codeMemories].sort(),
  };
}

function samePairs<T>(
  left: readonly (readonly [string, T])[],
  right: readonly (readonly [string, T])[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a[0] !== b[0] || a[1] !== b[1]) return false;
  }
  return true;
}

function sameOptionalPairs<T>(
  left: readonly (readonly [string, T])[] | undefined,
  right: readonly (readonly [string, T])[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return samePairs(left, right);
}

function sameNames(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((name, index) => name === right[index]);
}

function sameTiming(
  left: BindingFingerprint['directTiming'],
  right: BindingFingerprint['directTiming'],
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    Object.is(left.elapsed, right.elapsed) &&
    Object.is(left.deadline, right.deadline) &&
    left.blocked === right.blocked
  );
}

export function sameBinding(left: BindingFingerprint, right: BindingFingerprint): boolean {
  return (
    left.pcName === right.pcName &&
    left.pcIndex === right.pcIndex &&
    left.host === right.host &&
    left.wasmShards === right.wasmShards &&
    left.trackCodeWrites === right.trackCodeWrites &&
    left.trackEntryBlockedStates === right.trackEntryBlockedStates &&
    sameOptionalPairs(left.functions, right.functions) &&
    samePairs(left.states, right.states) &&
    samePairs(left.memories, right.memories) &&
    sameOptionalPairs(left.pins, right.pins) &&
    sameNames(left.deadPins, right.deadPins) &&
    sameConstantSamples(left.constantPinSamples, right.constantPinSamples) &&
    samePrimitiveConstants(left.constants, right.constants) &&
    sameNames(left.blockedStates, right.blockedStates) &&
    sameNames(left.blockedMemories, right.blockedMemories) &&
    sameNames(left.entryBlockedStates, right.entryBlockedStates) &&
    sameNames(left.entryBlockedMemories, right.entryBlockedMemories) &&
    sameTiming(left.directTiming, right.directTiming) &&
    sameOptionalPairs(left.memoryLengths, right.memoryLengths) &&
    sameNames(left.codeMemories, right.codeMemories)
  );
}

export function delayFingerprint(delay: DirectJitDelay | undefined): DelayFingerprint | undefined {
  if (delay === undefined) return undefined;
  return {
    counter: delay.counter,
    cycles: delay.cycles,
    ...(delay.pending === undefined ? {} : { pending: { ...delay.pending } }),
  };
}

export function sameDelay(
  left: DelayFingerprint | undefined,
  right: DelayFingerprint | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.counter === right.counter &&
    left.cycles === right.cycles &&
    left.pending?.state === right.pending?.state &&
    left.pending?.period === right.pending?.period &&
    left.pending?.active === right.pending?.active
  );
}

/**
 * Structural equality of validated IR. Object.is keeps `-0`, `NaN`, `Infinity` and boolean
 * identity exact; array order is execution order, and source positions compare as data.
 * The checked pair set only defends against an unexpected cyclic object graph: validation
 * treats the input as immutable, so an equal DAG remains equal without memoisation.
 */
export function sameRegion(left: RegionIR, right: RegionIR): boolean {
  return sameIrValue(left, right, new WeakMap());
}

function sameIrValue(
  left: unknown,
  right: unknown,
  seen: WeakMap<object, WeakSet<object>>,
): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false;
  const leftArray = Array.isArray(left);
  const rightArray = Array.isArray(right);
  if (leftArray !== rightArray) return false;
  if (leftArray && (left as readonly unknown[]).length !== (right as readonly unknown[]).length)
    return false;
  let pairs = seen.get(left);
  if (pairs?.has(right)) return true;
  if (pairs === undefined) {
    pairs = new WeakSet();
    seen.set(left, pairs);
  }
  pairs.add(right);
  if (leftArray) {
    const a = left as readonly unknown[];
    const b = right as readonly unknown[];
    for (let index = 0; index < a.length; index++)
      if (!sameIrValue(a[index], b[index], seen)) return false;
    return true;
  }
  const a = left as Readonly<Record<string, unknown>>;
  const b = right as Readonly<Record<string, unknown>>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] === undefined && b[key] === undefined) continue;
    if (!sameIrValue(a[key], b[key], seen)) return false;
  }
  return true;
}

export function shareKeyText(share: ShareKey): string {
  return JSON.stringify([share.storage, share.codeVersion, share.offset, share.byteLength]);
}

/** Validate the explicit marker. An invalid marker still lets the entry run independently. */
export function readShare(candidate: DirectJitShareCandidate | undefined): ShareStamp {
  if (candidate === undefined) return { share: undefined, invalid: false };
  if (typeof candidate !== 'object' || candidate === null)
    return { share: undefined, invalid: true };
  const { storage, codeVersion, offset, byteLength } = candidate;
  if (
    typeof storage !== 'string' ||
    storage.length === 0 ||
    !Number.isSafeInteger(codeVersion) ||
    codeVersion < 0 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    !Number.isSafeInteger(offset + byteLength)
  )
    return { share: undefined, invalid: true };
  return {
    share: { storage, codeVersion, offset, byteLength },
    invalid: false,
  };
}

export function sameShare(left: ShareKey | undefined, right: ShareKey | undefined): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.storage === right.storage &&
      left.codeVersion === right.codeVersion &&
      left.offset === right.offset &&
      left.byteLength === right.byteLength)
  );
}

/** Normalised marked span; an invalid marker still keeps the normal instruction executable. */
interface SpanStamp {
  readonly pcs: readonly number[];
}

export type LoopAddressStamp =
  | { readonly kind: 'constant'; readonly offset: number }
  | {
      readonly kind: 'maskedByte';
      readonly memory: string;
      readonly offset: number;
      readonly mask: number;
      readonly bits: number;
    };

/** Normalised loop marker. */
export interface LoopStamp {
  readonly kind: 'spin' | 'decrement8';
  readonly memory: string | undefined;
  readonly address: LoopAddressStamp | undefined;
}

export interface SpanStampResult {
  readonly span: SpanStamp | undefined;
  readonly invalid: boolean;
}

export interface LoopStampResult {
  readonly loop: LoopStamp | undefined;
  readonly invalid: boolean;
}

export function readSpan(candidate: unknown, pc: number): SpanStampResult {
  if (candidate === undefined) return { span: undefined, invalid: false };
  if (typeof candidate !== 'object' || candidate === null)
    return { span: undefined, invalid: true };
  const pcs = (candidate as { readonly pcs?: unknown }).pcs;
  if (!Array.isArray(pcs) || pcs.length < 2 || pcs.length > 8)
    return { span: undefined, invalid: true };
  const seen = new Set<number>();
  for (const entry of pcs) {
    if (!Number.isSafeInteger(entry) || entry < 0 || seen.has(entry))
      return { span: undefined, invalid: true };
    seen.add(entry);
  }
  if (pcs[0] !== pc) return { span: undefined, invalid: true };
  return { span: Object.freeze({ pcs: Object.freeze([...pcs]) }), invalid: false };
}

export function readLoop(candidate: DirectJitLoopCandidate | undefined): LoopStampResult {
  if (candidate === undefined) return { loop: undefined, invalid: false };
  if (typeof candidate !== 'object' || candidate === null)
    return { loop: undefined, invalid: true };
  const kind = (candidate as { readonly kind?: unknown }).kind;
  if (kind === 'spin')
    return { loop: Object.freeze({ kind, memory: undefined, address: undefined }), invalid: false };
  if (kind !== 'decrement8') return { loop: undefined, invalid: true };
  const memory = (candidate as { readonly memory?: unknown }).memory;
  const address = (candidate as { readonly address?: unknown }).address;
  if (
    typeof memory !== 'string' ||
    memory.length === 0 ||
    typeof address !== 'object' ||
    address === null
  )
    return { loop: undefined, invalid: true };
  const addressKind = (address as { readonly kind?: unknown }).kind;
  if (addressKind === 'constant') {
    const offset = (address as { readonly offset?: unknown }).offset;
    if (!Number.isSafeInteger(offset) || (offset as number) < 0)
      return { loop: undefined, invalid: true };
    return {
      loop: Object.freeze({
        kind,
        memory,
        address: Object.freeze({ kind: 'constant', offset: offset as number }),
      }),
      invalid: false,
    };
  }
  if (addressKind !== 'maskedByte') return { loop: undefined, invalid: true };
  const masked = address as {
    readonly memory?: unknown;
    readonly offset?: unknown;
    readonly mask?: unknown;
    readonly bits?: unknown;
  };
  if (
    typeof masked.memory !== 'string' ||
    masked.memory.length === 0 ||
    !Number.isSafeInteger(masked.offset) ||
    (masked.offset as number) < 0 ||
    !Number.isSafeInteger(masked.mask) ||
    (masked.mask as number) < 0 ||
    (masked.mask as number) > 255 ||
    !Number.isSafeInteger(masked.bits) ||
    (masked.bits as number) < 0 ||
    (masked.bits as number) > 255
  )
    return { loop: undefined, invalid: true };
  return {
    loop: Object.freeze({
      kind,
      memory,
      address: Object.freeze({
        kind: 'maskedByte',
        memory: masked.memory,
        offset: masked.offset as number,
        mask: masked.mask as number,
        bits: masked.bits as number,
      }),
    }),
    invalid: false,
  };
}

export function sameSpan(left: SpanStamp | undefined, right: SpanStamp | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.pcs.length !== right.pcs.length)
    return false;
  return left.pcs.every((pc, index) => pc === right.pcs[index]);
}

export function sameLoop(left: LoopStamp | undefined, right: LoopStamp | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.kind !== right.kind) return false;
  if (left.address === undefined || right.address === undefined)
    return left.address === right.address && left.memory === right.memory;
  if (left.memory !== right.memory || left.address.kind !== right.address.kind) return false;
  if (left.address.kind === 'constant')
    return right.address.kind === 'constant' && left.address.offset === right.address.offset;
  return (
    right.address.kind === 'maskedByte' &&
    left.address.memory === right.address.memory &&
    left.address.offset === right.address.offset &&
    left.address.mask === right.address.mask &&
    left.address.bits === right.address.bits
  );
}

export function clearCacheState(state: DirectJitCacheState): void {
  for (const shard of state.shards) {
    shard.wasmReg?.release();
    shard.wasmReg = undefined;
  }
  state.wasmSession = undefined;
  state.wasmBridgeRef = undefined;
  state.entries.clear();
  state.constants = [];
  clearResistorSlots(state);
  state.functions.clear();
  state.shards.length = 0;
  state.nextResume = 1;
  state.nextShard = 1;
  state.binding = undefined;
  state.stats.clears++;
}

type ResidentShardFactory = (
  runtimeHelpers: typeof helpers,
) => readonly [ResidentStep, ResidentResume | undefined];

export interface DirectJitSessionHandle extends DirectJitSession {
  readonly isDisposed: boolean;
  readonly sessionArtifactCache: DirectJitArtifactCache;
  readonly sessionFingerprint: BindingFingerprint;
  dispose(): void;
}
