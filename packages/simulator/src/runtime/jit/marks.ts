import { type BoundBatch, bindBatch, bindFill16, captureFill16 } from '../batch';
import { type DirectJitInstruction, proveJitBatch } from '@mica-js/compiler';
import type { InstructionIR } from '@mica-js/device-model';
import type {
  DirectExecution,
  DirectJitLayout,
  Jit,
  JitInstruction,
  JitMetadataRegion,
  JitPollingBinding,
} from '../state';
import type {
  JitBatchMark,
  JitCodeChange,
  JitCodeMetadataInput,
  JitCodeRegion,
  JitCodeRegionView,
  JitDelay,
  JitLoopCandidate,
} from '../../types';
import { acceptSync } from '../errors';
import { borrowedBytesView, dataObject } from '../../values';
import { releaseDirectBatchLeases } from './direct-batch';
import {
  type JitRuntimeHost,
  type RuntimeDirectFrame,
  directBarriers,
  directJitStats,
  directSessionSnapshots,
  directStats,
  directTimingEligible,
  syncDirectSessionStats,
} from './stats';

/** Drop the active session and publish zero current counts; cumulative totals stay. */
export function releaseDirectSession(jit: Jit): void {
  const direct = jit.direct;
  if (direct !== undefined) {
    syncDirectSessionStats(jit, direct.session);
    jit.direct = undefined;
    direct.session.dispose();
    releaseDirectBatchLeases(jit);
    directSessionSnapshots.delete(jit);
    jit.directMemories.clear();
  }
  const stats = directJitStats(jit);
  if (stats !== undefined) {
    stats.directShards = 0;
    stats.directRoutes = 0;
    stats.directPromotedRoutes = 0;
    stats.directShareGroups = 0;
    stats.directSharedRoutes = 0;
  }
}

/** Mark the active session stale; an idle session is released immediately. */
export function staleDirectSession(jit: Jit, running: boolean): boolean {
  const direct = jit.direct;
  if (direct === undefined) {
    jit.directStale = false;
    return false;
  }
  jit.directStale = true;
  if (running || (direct.frame as RuntimeDirectFrame).running || direct.frame.resume !== 0) {
    // The generated function currently using the session must finish the old prefix/suffix
    // exactly once; the runtime releases the session when it returns `invalidated`.
    direct.frame.stopAfterInstruction = true;
    return true;
  }
  releaseDirectSession(jit);
  jit.directStale = false;
  return true;
}

/** Invalidate direct execution because its translation inputs changed. */
export function invalidateDirect(jit: Jit, cacheInvalid = false): void {
  if (cacheInvalid) jit.directCacheInvalid = true;
  jit.directSkip = undefined;
  staleDirectSession(jit, false);
}

/** Invalidate compiled direct sessions when board fusion dynamically promotes a dead net. */
export function invalidateJitForFusion(jit: Jit): void {
  jit.directCacheInvalid = true;
  if (jit.direct !== undefined) staleDirectSession(jit, false);
}

/** Release the session on explicit registration/board disposal. */
export function disposeDirect(jit: Jit): void {
  releaseDirectSession(jit);
  jit.directBatches?.candidates.clear();
  jit.directBatches?.cooling.clear();
  jit.directStale = false;
  jit.directSkip = undefined;
  jit.directMemories.clear();
  clearPromotions(jit, false);
}

/** Region that supplies bytes for a logical PC; undefined means the service-PC fallback. */
export function codeRegionFor(jit: Jit, pc: number): JitCodeRegion | undefined {
  const regions = jit.codeRegions;
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]!;
    if (pc >= region.base && pc < region.base + region.size) return region;
  }
  return undefined;
}

/** Additional regions stay on the interpreter; only the primary memory feeds direct programs. */
function directCodeInstruction(jit: Jit, instruction: JitInstruction): boolean {
  const region = instruction.codeRegion;
  return region === undefined || region.memory === jit.options.code;
}

/**
 * Baseline Direct timing admission. Direct timing marks are validated against this shape
 * first so an existing declaration keeps precedence over a batch mark on the same entry.
 */
function directTimingAdmitted(jit: Jit, instruction: JitInstruction): boolean {
  return (
    !instruction.polling &&
    !effectivePolling(jit).has(instruction.pc) &&
    directCodeInstruction(jit, instruction) &&
    !jit.debug.breakpoints.has(instruction.pc)
  );
}

/** One cache entry may join the direct session: primary code and no effective polling. */
export function directAdmitted(jit: Jit, instruction: JitInstruction): boolean {
  return directTimingAdmitted(jit, instruction);
}

/**
 * Two-tier admission. Without `directTier` every admitted entry keeps the immediate-Direct
 * policy; with a tier only a promoted entry whose exact translation identity still matches
 * may enter a session.
 */
export function directTierAdmitted(jit: Jit, instruction: JitInstruction | undefined): boolean {
  if (jit.options.directTier === undefined) return true;
  if (instruction === undefined) return false;
  const promotion = jit.promotions.get(instruction.pc);
  return (
    promotion !== undefined &&
    promotion.state === 'promoted' &&
    promotion.body === instruction.body &&
    promotion.nextPc === instruction.nextPc &&
    promotion.codeVersion === instruction.codeVersion
  );
}

/** Revoke one Direct route after its promotion identity changed; suspended suffixes finish. */
function revokeDirectRoute(jit: Jit, pc: number): void {
  const direct = jit.direct;
  if (direct === undefined || jit.directStale || direct.frame.resume !== 0) return;
  if (!direct.session.has(pc)) return;
  direct.session.remove([pc]);
  syncDirectSessionStats(jit, direct.session);
}

/**
 * Clear every promotion record of this instance. `reset` counts the records as invalidated by
 * primary code writes or IR replacement; explicit disposal clears them silently.
 */
export function clearPromotions(jit: Jit, reset = true): void {
  if (jit.promotions.size === 0) return;
  const stats = directJitStats(jit);
  if (stats !== undefined) {
    if (reset) stats.directPromotionResets += jit.promotions.size;
    stats.directPromotedRoutes = 0;
  }
  jit.promotions.clear();
}

/**
 * Count one successfully completed generic instruction. Only the shared generic body calls
 * this, after its final suffix and after re-checking that the executed translation is still
 * the cached one. Polling, rejected and stale paths never reach the threshold.
 */
export function recordDirectPromotion(jit: Jit, pc: number, instruction: JitInstruction): void {
  const tier = jit.options.directTier;
  if (tier === undefined) return;
  const current = jit.cache.get(pc);
  if (
    current === undefined ||
    current.body !== instruction.body ||
    current.nextPc !== instruction.nextPc ||
    current.codeVersion !== instruction.codeVersion ||
    !directAdmitted(jit, current)
  )
    return;
  let promotion = jit.promotions.get(pc);
  if (
    promotion !== undefined &&
    (promotion.body !== current.body ||
      promotion.nextPc !== current.nextPc ||
      promotion.codeVersion !== current.codeVersion)
  ) {
    // Defensive: translation-time reconciliation normally clears this before any completion.
    jit.promotions.delete(pc);
    revokeDirectRoute(jit, pc);
    promotion = undefined;
  }
  const stats = directStats(jit);
  if (promotion === undefined) {
    promotion = {
      count: 0,
      state: 'generic',
      body: current.body,
      nextPc: current.nextPc,
      codeVersion: current.codeVersion,
    };
    jit.promotions.set(pc, promotion);
  } else if (promotion.state === 'promoted') return;
  stats.directPromotionGenericRuns++;
  if (promotion.count < tier.promoteAfter) {
    promotion.count = Math.min(promotion.count + 1, Number.MAX_SAFE_INTEGER);
    if (promotion.count >= tier.promoteAfter) {
      promotion.state = 'promoted';
      stats.directPromotions++;
    }
  }
}

/**
 * Reconcile promotion state with an overlapping translation. Identical body/nextPc/version
 * keeps the counter; any other replacement clears that PC and revokes its old route.
 */
export function reconcilePromotions(
  jit: Jit,
  instructions: readonly JitInstruction[],
  oldEntries: ReadonlyMap<number, JitInstruction>,
): void {
  if (jit.options.directTier === undefined || jit.promotions.size === 0) return;
  const stats = directJitStats(jit);
  for (const instruction of instructions) {
    if (!oldEntries.has(instruction.pc)) continue;
    const promotion = jit.promotions.get(instruction.pc);
    if (promotion === undefined) continue;
    if (
      promotion.body === instruction.body &&
      promotion.nextPc === instruction.nextPc &&
      promotion.codeVersion === instruction.codeVersion
    )
      continue;
    jit.promotions.delete(instruction.pc);
    if (stats !== undefined) stats.directPromotionResets++;
    revokeDirectRoute(jit, instruction.pc);
  }
}

export function directInstruction(jit: Jit, instruction: JitInstruction): DirectJitInstruction {
  const timingEligible = directTimingEligible.get(jit) !== false;
  return {
    pc: instruction.pc,
    nextPc: instruction.nextPc,
    body: instruction.body,
    ...(instruction.batch === undefined ? {} : { requiresBatchFallback: true }),
    // Sharing is opt-in per registration; a candidate collected in an earlier translation
    // of the same option state is only forwarded by a sharing session.
    ...(jit.options.shareDirectBodies === true && instruction.share !== undefined
      ? { share: instruction.share }
      : {}),
    ...(!timingEligible
      ? {}
      : {
          ...(instruction.span === undefined ? {} : { span: instruction.span }),
          ...(instruction.loop === undefined ? {} : { loop: instruction.loop }),
        }),
  };
}

/** One `markDirectBodyShareable` call collected during a synchronous translation. */
export interface DirectShareMark {
  readonly pc: number;
  readonly byteLength: number;
}

/**
 * Attach validated marks to their translated entries. The block itself is already committed
 * to the interpreter path, so every rejection only drops sharing for that entry; it never
 * rejects the translation. Runs once per translated block, never on the `run` hot path.
 */
export function applyDirectShareMarks(
  jit: Jit,
  startRegion: JitCodeRegion | undefined,
  codeLength: number,
  instructions: JitInstruction[],
  marks: readonly DirectShareMark[],
): void {
  if (marks.length === 0) return;
  const indexByPc = new Map<number, number>();
  for (let index = 0; index < instructions.length; index++) {
    const pc = instructions[index]!.pc;
    if (!indexByPc.has(pc)) indexByPc.set(pc, index);
  }
  const stats = directStats(jit);
  const rejected = stats.directShareMarkRejected;
  const seen = new Set<number>();
  for (const { pc, byteLength } of marks) {
    if (!Number.isSafeInteger(pc) || pc < 0) {
      rejected.invalidPc++;
      continue;
    }
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      rejected.invalidLength++;
      continue;
    }
    if (seen.has(pc)) {
      rejected.duplicate++;
      continue;
    }
    seen.add(pc);
    const index = indexByPc.get(pc);
    if (index === undefined) {
      rejected.unknownPc++;
      continue;
    }
    const instruction = instructions[index]!;
    const region = instruction.codeRegion;
    if (region === undefined) {
      rejected.service++;
      continue;
    }
    // The borrowed view was cut from the start region. An entry fetched through another
    // window is not physically comparable even when both windows name the same storage.
    if (startRegion === undefined || region !== startRegion) {
      rejected.crossView++;
      continue;
    }
    const offset = pc - region.base;
    if (
      offset < 0 ||
      !Number.isSafeInteger(offset + byteLength) ||
      offset + byteLength > region.size ||
      offset + byteLength > codeLength
    ) {
      rejected.outsideRegion++;
      continue;
    }
    if (instruction.batch !== undefined || !directAdmitted(jit, instruction)) {
      rejected.notAdmitted++;
      continue;
    }
    instructions[index] = {
      ...instruction,
      share: Object.freeze({
        storage: region.memory,
        codeVersion: instruction.codeVersion,
        offset,
        byteLength,
      }),
    };
    stats.directShareCandidates++;
  }
}

/** One `markDirectSpan` call collected during a synchronous translation. */
export interface DirectSpanMark {
  readonly pc: number;
  readonly instructionCount: number;
}

/** Normalised loop marker; address ranges are validated against the instance afterwards. */
type CapturedLoopCandidate =
  | { readonly kind: 'spin' }
  | {
      readonly kind: 'decrement8';
      readonly memory: unknown;
      readonly address:
        | { readonly kind: 'constant'; readonly offset: unknown }
        | {
            readonly kind: 'maskedByte';
            readonly memory: unknown;
            readonly offset: unknown;
            readonly mask: unknown;
            readonly bits: unknown;
          };
    };

/** One `markDirectLoop` call; `candidate` is undefined when its shape was rejected. */
export interface DirectLoopMark {
  readonly pc: number;
  readonly candidate: CapturedLoopCandidate | undefined;
}

/**
 * Copy a loop candidate while the translate callback is on the stack. Later mutation of the
 * caller's object cannot change what this translation validated.
 */
export function captureLoopCandidate(value: unknown): CapturedLoopCandidate | undefined {
  try {
    dataObject(value);
    const kind = (value as { readonly kind?: unknown }).kind;
    if (kind === 'spin') return Object.freeze({ kind: 'spin' as const });
    if (kind !== 'decrement8') return undefined;
    dataObject(value, ['kind', 'memory', 'address']);
    const record = value as { readonly memory: unknown; readonly address: unknown };
    if (typeof record.memory !== 'string' || record.memory.length === 0) return undefined;
    dataObject(record.address);
    const address = record.address as { readonly kind?: unknown };
    if (address.kind === 'constant') {
      dataObject(address, ['kind', 'offset']);
      const offset = (address as { readonly offset: unknown }).offset;
      if (typeof offset !== 'number') return undefined;
      return Object.freeze({
        kind: 'decrement8' as const,
        memory: record.memory,
        address: Object.freeze({ kind: 'constant' as const, offset }),
      });
    }
    if (address.kind !== 'maskedByte') return undefined;
    dataObject(address, ['kind', 'memory', 'offset', 'mask', 'bits']);
    const masked = address as {
      readonly memory: unknown;
      readonly offset: unknown;
      readonly mask: unknown;
      readonly bits: unknown;
    };
    if (
      typeof masked.memory !== 'string' ||
      masked.memory.length === 0 ||
      typeof masked.offset !== 'number' ||
      typeof masked.mask !== 'number' ||
      typeof masked.bits !== 'number'
    )
      return undefined;
    return Object.freeze({
      kind: 'decrement8' as const,
      memory: record.memory,
      address: Object.freeze({
        kind: 'maskedByte' as const,
        memory: masked.memory,
        offset: masked.offset,
        mask: masked.mask,
        bits: masked.bits,
      }),
    });
  } catch {
    return undefined;
  }
}

/** Primary memory and the baseline Direct timing admission shared by span members. */
function directPrimaryAdmitted(jit: Jit, instruction: JitInstruction): boolean {
  const region = instruction.codeRegion;
  return (
    region !== undefined &&
    region.memory === jit.options.code &&
    directTimingAdmitted(jit, instruction)
  );
}

/** Validate a decrement8 address against the instance memories; undefined means rejected. */
function directLoopCandidate(
  jit: Jit,
  candidate: CapturedLoopCandidate,
): JitLoopCandidate | undefined {
  if (candidate.kind === 'spin') return Object.freeze({ kind: 'spin' });
  const memory = candidate.memory;
  if (typeof memory !== 'string' || memory.length === 0) return undefined;
  // A counter bank that is also executable would turn folding writes into code changes.
  if (jit.codeRegions.some((region) => region.memory === memory)) return undefined;
  const counter = jit.instance.memories.get(memory);
  if (counter === undefined) return undefined;
  const address = candidate.address;
  if (address.kind === 'constant') {
    const offset = address.offset;
    if (
      !Number.isSafeInteger(offset) ||
      (offset as number) < 0 ||
      (offset as number) >= counter.length
    )
      return undefined;
    return Object.freeze({
      kind: 'decrement8',
      memory,
      address: Object.freeze({ kind: 'constant', offset: offset as number }),
    });
  }
  const selectorMemory = address.memory;
  const offset = address.offset;
  const mask = address.mask;
  const bits = address.bits;
  if (typeof selectorMemory !== 'string' || selectorMemory.length === 0) return undefined;
  if (
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    !Number.isSafeInteger(mask) ||
    (mask as number) < 0 ||
    (mask as number) > 255 ||
    !Number.isSafeInteger(bits) ||
    (bits as number) < 0 ||
    (bits as number) > 255
  )
    return undefined;
  const selector = jit.instance.memories.get(selectorMemory);
  if (selector === undefined || (offset as number) >= selector.length) return undefined;
  // A selector that is also executable would make the synthesized address generation-dependent.
  if (jit.codeRegions.some((region) => region.memory === selectorMemory)) return undefined;
  if (((mask as number) | (bits as number)) >= counter.length) return undefined;
  for (let value = 0; value < 256; value++) {
    const target = ((value & (mask as number)) | (bits as number)) >>> 0;
    if (target >= counter.length) return undefined;
  }
  return Object.freeze({
    kind: 'decrement8',
    memory,
    address: Object.freeze({
      kind: 'maskedByte',
      memory: selectorMemory,
      offset: offset as number,
      mask: mask as number,
      bits: bits as number,
    }),
  });
}

/** One `markBatchLoop` call copied while the translate callback is on the stack. */
export interface CapturedBatchMark {
  /** Finite plain-data PC, retained even when another field makes the mark invalid. */
  readonly pc: number | undefined;
  readonly stopBefore: unknown;
  readonly hasStopBefore: boolean;
  readonly fill16?: JitBatchMark['fill16'];
  /** The complete mark has the exact plain-data shape and a finite PC. */
  readonly valid: boolean;
}

export function captureBatchMark(value: unknown): CapturedBatchMark {
  let pc: number | undefined;
  let stopBefore: unknown;
  let hasStopBefore = false;
  try {
    if (value !== null && typeof value === 'object') {
      // Never invoke a getter: only a plain own data field can provide duplicate identity
      // when another field of the same mark is malformed.
      const descriptor = Object.getOwnPropertyDescriptor(value, 'pc');
      if (
        descriptor !== undefined &&
        'value' in descriptor &&
        typeof descriptor.value === 'number' &&
        Number.isFinite(descriptor.value)
      )
        pc = descriptor.value;
    }
    dataObject(value, ['pc', 'stopBefore', 'fill16']);
    if (pc === undefined)
      return { pc: undefined, stopBefore: undefined, hasStopBefore: false, valid: false };
    hasStopBefore = Object.hasOwn(value, 'stopBefore');
    stopBefore = hasStopBefore
      ? (value as { readonly stopBefore?: unknown }).stopBefore
      : undefined;
    const fill16 = Object.hasOwn(value, 'fill16') ? captureFill16(value.fill16) : undefined;
    return { pc, stopBefore, hasStopBefore, fill16, valid: true };
  } catch {
    return { pc, stopBefore, hasStopBefore, valid: false };
  }
}

/**
 * Prove and bind JIT batch marks after the canonical block has passed translation validation.
 * A rejected mark only leaves its entry on the ordinary path: it never fails the translation
 * and cannot attach to an entry whose identity or code generation is ambiguous.
 */
export function applyBatchMarks(
  board: JitRuntimeHost,
  jit: Jit,
  canonical: readonly InstructionIR[],
  instructions: JitInstruction[],
  marks: readonly CapturedBatchMark[],
  translationMemory: string,
): void {
  if (marks.length === 0) return;
  const indicesByPc = new Map<number, number[]>();
  for (let index = 0; index < canonical.length; index++) {
    const pc = canonical[index]!.pc;
    const indices = indicesByPc.get(pc);
    if (indices === undefined) indicesByPc.set(pc, [index]);
    else indices.push(index);
  }
  const validPcs = new Map<number, number>();
  for (const mark of marks) {
    // Duplicate identity is independent of the rest of the mark: one malformed copy still
    // cancels a valid mark for the same PC instead of leaving callback order significant.
    if (mark.pc !== undefined) validPcs.set(mark.pc, (validPcs.get(mark.pc) ?? 0) + 1);
  }
  for (const mark of marks) {
    const { pc } = mark;
    const indices = pc === undefined ? undefined : indicesByPc.get(pc);
    // Count duplicates even when one of the marks had an invalid descriptor.
    if (
      pc === undefined ||
      !mark.valid ||
      validPcs.get(pc) !== 1 ||
      indices?.length !== 1 ||
      (mark.hasStopBefore && (typeof mark.stopBefore !== 'string' || mark.stopBefore.length === 0))
    ) {
      board.declineBatch('jit', 'mark');
      continue;
    }
    const index = indices[0]!;
    const instruction = instructions[index]!;
    // A service PC uses the primary code generation. A block translated from another
    // bank cannot supply this batch proof, even if it includes this PC.
    if (
      (instruction.codeRegion?.memory ?? jit.options.code) !== translationMemory ||
      instruction.batch !== undefined ||
      instruction.polling ||
      effectivePolling(jit).has(pc) ||
      effectiveDelays(jit).has(pc)
    ) {
      board.declineBatch('jit', 'route');
      continue;
    }
    const plan = mark.fill16 === undefined ? proveJitBatch(canonical[index]!) : undefined;
    if (plan === undefined && mark.fill16 === undefined) {
      board.declineBatch('jit', 'proof');
      continue;
    }
    let bound: BoundBatch | undefined;
    try {
      const stopBefore = mark.hasStopBefore ? (mark.stopBefore as string) : undefined;
      bound =
        mark.fill16 === undefined
          ? bindBatch(jit.instance, plan!, stopBefore, jit.options.pc)
          : bindFill16(jit.instance, mark.fill16, stopBefore, jit.options.pc);
    } catch {
      bound = undefined;
    }
    // bindBatch already validates every name. These checks keep an accepted route bound
    // to this instance, this PC and a JIT plan even if a future implementation drifts.
    if (
      bound === undefined ||
      bound.instance !== jit.instance ||
      bound.pc !== jit.options.pc ||
      bound.resumeBlock !== undefined
    ) {
      board.declineBatch('jit', 'binding');
      continue;
    }
    instructions[index] = { ...instructions[index]!, batch: bound };
    board.recordBatch('jit', 'registered');
  }
}

/**
 * Resolve batch routes against baseline-valid Direct timing declarations. Instructions are
 * visited in reverse array order because a span only covers members at later indices:
 *
 * - a loop or span starting on a batch head wins, stripping that head's batch route;
 * - a span survives only when every interior member is still a batch-free entry after its
 *   own same-entry decision, so an interior head that loses to Direct cannot drop it;
 * - a rejected span increments the existing conflict diagnostic and is not counted as a
 *   candidate, while all interior accepted batch heads keep their routes.
 */
export function resolveBatchDirectConflicts(jit: Jit, instructions: JitInstruction[]): void {
  if (!instructions.some((instruction) => instruction.batch !== undefined)) return;
  const stats = directStats(jit);
  for (let index = instructions.length - 1; index >= 0; index--) {
    let instruction = instructions[index]!;
    if (instruction.span !== undefined) {
      const members = instructions.slice(index, index + instruction.span.pcs.length);
      if (members.some((member, offset) => offset !== 0 && member.batch !== undefined)) {
        const withoutSpan: JitInstruction = { ...instruction };
        delete (withoutSpan as { span?: JitInstruction['span'] }).span;
        instructions[index] = withoutSpan;
        instruction = withoutSpan;
        stats.directSpanCandidates--;
        stats.directSpanMarkRejected.conflict++;
      }
    }
    if (
      instruction.batch !== undefined &&
      (instruction.loop !== undefined || instruction.span !== undefined)
    ) {
      const withoutBatch: JitInstruction = { ...instruction };
      delete (withoutBatch as { batch?: JitInstruction['batch'] }).batch;
      instructions[index] = withoutBatch;
    }
  }
}

/**
 * Attach validated Direct timing marks to their translated entries. Rejections only drop the
 * optimization: the block itself is already committed to the ordinary interpreter path.
 */
export function applyDirectTimingMarks(
  jit: Jit,
  instructions: JitInstruction[],
  spanMarks: readonly DirectSpanMark[],
  loopMarks: readonly DirectLoopMark[],
): void {
  if (spanMarks.length === 0 && loopMarks.length === 0) return;
  const stats = directStats(jit);
  const indexByPc = new Map<number, number>();
  for (let index = 0; index < instructions.length; index++) {
    const pc = instructions[index]!.pc;
    if (!indexByPc.has(pc)) indexByPc.set(pc, index);
  }
  const spanPcs = new Set<number>();
  const loopPcs = new Set<number>();
  for (const mark of spanMarks)
    if (
      Number.isSafeInteger(mark.pc) &&
      mark.pc >= 0 &&
      Number.isInteger(mark.instructionCount) &&
      mark.instructionCount >= 2 &&
      mark.instructionCount <= 8
    )
      spanPcs.add(mark.pc);
  for (const mark of loopMarks)
    if (Number.isSafeInteger(mark.pc) && mark.pc >= 0) loopPcs.add(mark.pc);

  const spanRejected = stats.directSpanMarkRejected;
  const seenSpans = new Set<number>();
  for (const mark of spanMarks) {
    const { pc, instructionCount } = mark;
    if (
      !Number.isSafeInteger(pc) ||
      pc < 0 ||
      !Number.isInteger(instructionCount) ||
      instructionCount < 2 ||
      instructionCount > 8
    ) {
      spanRejected.invalid++;
      continue;
    }
    if (seenSpans.has(pc)) {
      spanRejected.duplicate++;
      continue;
    }
    seenSpans.add(pc);
    if (loopPcs.has(pc)) {
      spanRejected.conflict++;
      continue;
    }
    const index = indexByPc.get(pc);
    if (index === undefined) {
      spanRejected.unknownPc++;
      continue;
    }
    if (index + instructionCount > instructions.length) {
      spanRejected.discontinuous++;
      continue;
    }
    const members = instructions.slice(index, index + instructionCount);
    const memberPcs = new Set<number>();
    let continuous = true;
    for (let member = 0; member < members.length; member++) {
      const current = members[member]!;
      if (memberPcs.has(current.pc)) {
        continuous = false;
        break;
      }
      memberPcs.add(current.pc);
      const next = members[member + 1];
      if (next !== undefined && current.nextPc !== next.pc) {
        continuous = false;
        break;
      }
    }
    if (!continuous) {
      spanRejected.discontinuous++;
      continue;
    }
    if (members.some((member) => !directPrimaryAdmitted(jit, member))) {
      spanRejected.notAdmitted++;
      continue;
    }
    const pcs = Object.freeze(members.map((member) => member.pc));
    instructions[index] = {
      ...instructions[index]!,
      span: Object.freeze({ pcs }),
    };
    stats.directSpanCandidates++;
  }

  const loopRejected = stats.directLoopMarkRejected;
  const seenLoops = new Set<number>();
  for (const mark of loopMarks) {
    const { pc, candidate } = mark;
    if (!Number.isSafeInteger(pc) || pc < 0) {
      loopRejected.invalid++;
      continue;
    }
    if (seenLoops.has(pc)) {
      loopRejected.duplicate++;
      continue;
    }
    seenLoops.add(pc);
    if (spanPcs.has(pc)) {
      loopRejected.conflict++;
      continue;
    }
    const index = indexByPc.get(pc);
    if (index === undefined) {
      loopRejected.unknownPc++;
      continue;
    }
    const instruction = instructions[index]!;
    if (!directTimingAdmitted(jit, instruction)) {
      loopRejected.notAdmitted++;
      continue;
    }
    if (effectiveDelays(jit).has(pc)) {
      loopRejected.delayConflict++;
      continue;
    }
    if (candidate === undefined) {
      loopRejected.invalid++;
      continue;
    }
    const loop = directLoopCandidate(jit, candidate);
    if (loop === undefined) {
      loopRejected.address++;
      continue;
    }
    instructions[index] = {
      ...instruction,
      loop,
    };
    stats.directLoopCandidates++;
  }
}

export function effectivePolling(jit: Jit): ReadonlyMap<number, JitPollingBinding> {
  return jit.metadata?.polling ?? jit.polling;
}

export function effectiveDelays(jit: Jit): ReadonlyMap<number, JitDelay> {
  return jit.metadata?.delays ?? jit.delays;
}

/**
 * Lazily (re)build code-derived metadata for the requested regions. Provider calls never
 * happen from attach/store; this runs inside the translate phase immediately before the
 * polling/direct/translate decision that needs it.
 */
function ensureMetadata(board: JitRuntimeHost, jit: Jit, regions: readonly JitCodeRegion[]): void {
  const metadata = jit.metadata;
  const provider = jit.options.codeMetadata;
  if (metadata === undefined || provider === undefined) return;
  const needed: {
    readonly state: JitMetadataRegion;
    readonly changes: readonly JitCodeChange[];
    readonly version: number;
  }[] = [];
  const seen = new Set<JitMetadataRegion>();
  for (const region of regions) {
    const state = metadata.regions.get(region);
    if (state === undefined || seen.has(state)) continue;
    seen.add(state);
    const version = jit.instance.codeVersion(region.memory);
    if (state.appliedVersion === version && state.pending.length === 0 && !state.dirty) continue;
    const changes =
      state.appliedVersion === -1
        ? [
            Object.freeze({
              memory: region.memory,
              offset: 0,
              length: region.size,
            }),
          ]
        : state.pending.map((change) => Object.freeze({ ...change }));
    needed.push({ state, changes, version });
  }
  if (needed.length === 0) return;

  const prior = board.phase;
  board.phase = 'translate';
  const prepared: {
    readonly state: JitMetadataRegion;
    readonly version: number;
    readonly polling: Map<number, JitPollingBinding>;
    readonly delays: Map<number, JitDelay>;
  }[] = [];
  try {
    for (const item of needed) {
      const { region } = item.state;
      const memory = jit.instance.memory(region.memory);
      const bytes = region.size >= memory.length ? memory : memory.subarray(0, region.size);
      let valid = true;
      const borrowed = borrowedBytesView(bytes, () => {
        if (!valid) throw board.error('OBJECT_DISPOSED', 'Metadata view expired', jit.instance);
      });
      try {
        const code = borrowed.view;
        const view: JitCodeRegionView = Object.freeze({
          memory: region.memory,
          base: region.base,
          size: region.size,
          codeVersion: item.version,
          code,
        });
        const input: JitCodeMetadataInput = Object.freeze({
          region: view,
          changes: Object.freeze(item.changes.slice()),
        });
        const result = provider(input);
        acceptSync(result);
        const captured = jit.instance.captureCodeMetadata(region, result);
        prepared.push({
          state: item.state,
          version: item.version,
          polling: captured.polling,
          delays: captured.delays,
        });
      } finally {
        valid = false;
        borrowed.revoke();
      }
    }
    // Nothing from the provider is visible until every requested region validated.
    let primary = false;
    for (const item of prepared) {
      item.state.appliedVersion = item.version;
      item.state.dirty = false;
      item.state.pending.length = 0;
      item.state.polling.clear();
      for (const [pc, binding] of item.polling) item.state.polling.set(pc, binding);
      item.state.delays.clear();
      for (const [pc, delay] of item.delays) item.state.delays.set(pc, delay);
      if (item.state.region.memory === jit.options.code) primary = true;
    }
    metadata.polling.clear();
    metadata.delays.clear();
    for (const state of metadata.regions.values()) {
      for (const [pc, binding] of state.polling) metadata.polling.set(pc, binding);
      for (const [pc, delay] of state.delays) metadata.delays.set(pc, delay);
    }
    if (primary) {
      // Admission, polling and delay snapshots are compile-time facts of the session.
      invalidateDirect(jit, true);
    } else if (jit.direct !== undefined && !jit.directStale) {
      // A secondary provider can still revise aggregated delays. Keep the fixed dispatcher
      // and let the session recompile only entries whose descriptor changed.
      updateDirectDelays(jit);
    }
  } catch (cause) {
    throw board.wrap(cause, 'JIT_FAILED', 'translate', jit.instance);
  } finally {
    board.phase = prior;
  }
}

export function ensureMetadataForPc(board: JitRuntimeHost, jit: Jit, pc: number): void {
  const metadata = jit.metadata;
  if (metadata === undefined) return;
  const region = codeRegionFor(jit, pc) ?? jit.codeRegions[0]!;
  // Direct programs may include every primary alias; refresh all of their delays together.
  if (
    board.execution === 'throughput' &&
    board.jits.length === 1 &&
    board.cpuCores.length === 0 &&
    region.memory === jit.options.code
  ) {
    const version = jit.instance.codeVersion(jit.options.code);
    if (metadata.primaryVersion !== version) {
      ensureMetadata(board, jit, [region, ...metadata.primaryRegions]);
      metadata.primaryVersion = version;
    }
    return;
  }
  ensureMetadata(board, jit, [region]);
}

/** Publish the current subscriber sets into the masks the compiled blocks test on writes. */
export function syncDirectBarriers(jit: Jit): void {
  const entry = directBarriers(jit);
  const { stateIndex, memoryIndex } = entry;
  if (stateIndex === undefined || memoryIndex === undefined) return;
  const fill = (
    mask: Int32Array,
    index: ReadonlyMap<string, number>,
    guards: ReadonlySet<string>,
  ): void => {
    mask.fill(0);
    for (const name of guards) {
      const slot = index.get(name);
      if (slot === undefined) continue;
      mask[slot >>> 5] = (mask[slot >>> 5] ?? 0) | (1 << (slot & 31));
    }
  };
  fill(entry.stateMask, stateIndex, jit.directStateGuards);
  fill(entry.memoryMask, memoryIndex, jit.directMemoryGuards);
}

/** Declared busy-wait heads fold their remaining rounds inside the emitted body. */
export function directDelayLoops(
  jit: Jit,
  layout: DirectJitLayout,
): ReadonlyMap<
  number,
  {
    readonly counter: number;
    readonly cycles: number;
    readonly pending?: { readonly state: number; readonly period: number; readonly active: number };
  }
> {
  const delayLoops = new Map<
    number,
    {
      counter: number;
      cycles: number;
      pending?: { state: number; period: number; active: number };
    }
  >();
  if (jit.debug.breakpoints.size > 0 || jit.debug.stepMode === 'instruction') return delayLoops;
  for (const [headPc, delay] of effectiveDelays(jit)) {
    const counter = layout.states.get(delay.counter);
    if (counter === undefined) continue;
    const pending =
      delay.pending === undefined
        ? undefined
        : {
            state: layout.states.get(delay.pending.state),
            period: layout.states.get(delay.pending.period),
            active: layout.states.get(delay.pending.active),
          };
    delayLoops.set(
      headPc,
      pending !== undefined &&
        pending.state !== undefined &&
        pending.period !== undefined &&
        pending.active !== undefined
        ? { counter, cycles: delay.cycles, pending: pending as never }
        : { counter, cycles: delay.cycles },
    );
  }
  return delayLoops;
}

/** Grow the frame's local bank only between runs, never while a suffix is suspended. */
export function growDirectLocals(direct: DirectExecution): void {
  if (direct.frame.resume === 0 && direct.frame.locals.length < direct.session.localCount)
    direct.frame.locals.length = direct.session.localCount;
}

/** Reconcile busy-wait descriptors; the session recompiles only affected entries. */
export function updateDirectDelays(jit: Jit): void {
  const direct = jit.direct;
  if (direct === undefined || jit.directStale) return;
  // A suspended suffix keeps its old function and locals; only the route table may change.
  direct.session.updateDelays(directDelayLoops(jit, jit.directLayout!));
  if (jit.directBatches !== undefined) jit.directBatches.changed = true;
  growDirectLocals(direct);
  syncDirectSessionStats(jit, direct.session);
}
