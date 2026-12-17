import type {
  Dependencies,
  Jit,
  JitInstruction,
  JitPollingReservation,
  ResourceSlot,
} from '../state';
import type { ExecutionSignal } from '@mica-js/compiler';
import type { JitDirectBatchMark, JitLoopCandidate, JitTranslationDependency } from '../../types';
import { MAX_TIME, time } from '../execution';
import { acceptSync } from '../errors';
import { borrowedBytesView, dataObject, finite } from '../../values';
import { createJitBlockBuilder, validateBoundBlockIR } from '@mica-js/device-model';
import { isPollingInstruction } from '../../polling';
import {
  type JitRuntimeHost,
  aotRequests,
  directStats,
  jitBatchStats,
  resolveDirectArtifactCache,
  syncJitCall,
} from './stats';
import {
  type CapturedBatchMark,
  type DirectLoopMark,
  type DirectShareMark,
  type DirectSpanMark,
  applyBatchMarks,
  applyDirectShareMarks,
  applyDirectTimingMarks,
  captureBatchMark,
  captureLoopCandidate,
  clearPromotions,
  codeRegionFor,
  directAdmitted,
  effectiveDelays,
  effectivePolling,
  ensureMetadataForPc,
  invalidateDirect,
  reconcilePromotions,
  resolveBatchDirectConflicts,
} from './marks';
import { hasActiveDebugTranslateHint } from './debug';
import {
  type CapturedDirectBatchMark,
  captureDirectBatchMark,
  commitDirectBatchMarks,
} from './direct-batch';
import {
  commitDirectTranslation,
  ensureDirectSession,
  promoteDeadPinsForInstructions,
  refreshDirectGuards,
} from './direct';

export function pollingDependencies(
  jit: Jit,
  dependencies: Dependencies,
  pc: number | undefined,
): Map<ResourceSlot, number> {
  const result = new Map(dependencies);
  const instance = jit.instance;
  const pcSlot = instance.stateResources.get(jit.options.pc)!;
  result.set(pcSlot, pcSlot.version);
  const region = pc === undefined ? undefined : codeRegionFor(jit, pc);
  const memory = region?.memory ?? jit.options.code;
  const slot = instance.memoryResources.get(memory)!;
  result.set(slot, slot.version);
  return result;
}

/** Keep the ordinary block ready time even when a dependency changes mid-block. */
export function cancelPollingReservation(board: JitRuntimeHost, jit: Jit): void {
  const reservation = jit.pollingReservation!;
  reservation.cancelled = true;
  delete jit.dependencies;
  board.unparkWaiter(jit);
  if (reservation.nextAt === board.time) board.queueJit(jit);
}

export function runPollingCheckpoint(
  board: JitRuntimeHost,
  jit: Jit,
  reservation: JitPollingReservation,
): void {
  const checkpoint = reservation.checkpoints[reservation.index++]!;
  jit.currentPc = finite(jit.instance.states.get(jit.options.pc), 'pc');
  jit.instance.host.write(jit.options.pc, checkpoint.nextPc);
  // The implicit PC write is part of the reservation. Writes from the body or its
  // publication still invalidate it, including writes to the PC itself.
  const pcSlot = jit.instance.stateResources.get(jit.options.pc)!;
  reservation.dependencies.set(pcSlot, pcSlot.version);
  if (checkpoint.call !== undefined) jit.instance.syncCall(checkpoint.call);
  const resumePc = checkpoint.resumePc;
  const transferred =
    resumePc !== undefined && Object.is(jit.instance.states.get(jit.options.pc), resumePc);
  if (transferred) reservation.dependencies.set(pcSlot, pcSlot.version);

  const next = reservation.checkpoints[reservation.index];
  reservation.nextAt = next === undefined ? reservation.due : reservation.start + next.at;
  if (resumePc !== undefined && !transferred) cancelPollingReservation(board, jit);
  board.events.push(reservation.nextAt, () => {
    if (jit.pollingReservation !== reservation) return;
    if (next === undefined) {
      const service =
        !reservation.cancelled && jit.instance.dependenciesCurrent(reservation.dependencies);
      jit.pollingReservation = undefined;
      delete jit.dependencies;
      board.unparkWaiter(jit);
      if (service) {
        board.current = jit.instance;
        jit.instance.syncCall(reservation.advance, [reservation.due - reservation.start]);
        board.boundary('polling');
      }
    }
    board.queueJit(jit);
  });
  board.boundary('polling');
}

export function parkWithCheckpoints(
  board: JitRuntimeHost,
  jit: Jit,
  dependencies: Map<ResourceSlot, number>,
  duration: number,
  advance: string,
  checkpoints: JitPollingReservation['checkpoints'],
): void {
  const start = board.time;
  const due = time(start + duration);
  // A prefix may cross code regions; keep its generation tied to every executable bank.
  for (const region of jit.codeRegions) {
    const slot = jit.instance.memoryResources.get(region.memory)!;
    dependencies.set(slot, slot.version);
  }
  const reservation: JitPollingReservation = {
    start,
    due,
    advance,
    checkpoints,
    dependencies,
    index: 0,
    nextAt: start,
    cancelled: false,
  };
  jit.pollingReservation = reservation;
  jit.dependencies = dependencies;
  jit.pollingWait = true;
  jit.pollingPeriod = 0;
  board.parkWaiter(jit);
  runPollingCheckpoint(board, jit, reservation);
}

/** Park a polling JIT and, when requested, schedule the next device time event. */
export function waitForPolling(
  board: JitRuntimeHost,
  jit: Jit,
  dependencies: Dependencies,
  duration: number,
  advance: string | undefined,
): void {
  jit.dependencies = dependencies;
  jit.pollingWait = true;
  jit.pollingPeriod = 0;
  board.parkWaiter(jit);
  const token = ++jit.pollingToken;

  board.boundary('polling');
  if (duration === 0 || advance === undefined) return;
  const due = time(board.time + duration);

  board.events.push(due, () => {
    if (token !== jit.pollingToken || !jit.active || jit.stopped || !board.waitingJits.has(jit))
      return;
    const pending = jit.dependencies;

    delete jit.dependencies;
    board.unparkWaiter(jit);
    jit.pollingToken++;
    board.current = jit.instance;
    // An external event won the race at the same timestamp. Re-evaluate the guest rather
    // than applying a device step against a configuration that has already changed.
    if (!jit.instance.dependenciesCurrent(pending)) {
      board.queueJit(jit);
      return;
    }
    jit.instance.syncCall(advance, [duration]);
    board.boundary('polling');
    board.queueJit(jit);
  });
}

export function jitSignal(board: JitRuntimeHost, jit: Jit, signal: ExecutionSignal): boolean {
  if (signal.kind === 'elapse') {
    const duration = time(signal.duration);
    if (duration === 0) return false;
    const due = time(board.time + duration);
    board.scheduleJitWake(jit, due);
    board.boundary('jitSignal');
    return true;
  }
  if (signal.kind === 'waitUntil') {
    const checked = jit.instance.evaluate(() => syncJitCall(jit, signal.predicate));
    if (checked.value === true) return false;
    jit.predicate = signal.predicate;
    jit.pollingWait = false;
    jit.dependencies = checked.dependencies;
    board.parkWaiter(jit);
    board.boundary('jitSignal');
    return true;
  }
  if (signal.kind === 'stop') {
    jit.stopped = true;
    jit.execution = undefined;
    if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
    board.boundary('jitSignal');
    return true;
  }
  if (signal.kind === 'redirect') {
    finite(signal.pc, 'redirect target');
    const duration = time(signal.delay);
    jit.instance.host.write(jit.options.pc, signal.pc);
    jit.execution = undefined;
    if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
    const polling =
      jit.automaticPolling && duration > 0 && signal.pc === jit.currentPc && jit.pollReads;
    const dependencies = polling ? pollingDependencies(jit, polling, jit.currentPc) : undefined;
    jit.automaticPolling = false;
    jit.pollReads = undefined;
    board.boundary('jitSignal');
    if (duration === 0) board.queueJit(jit);
    else {
      const token = ++jit.wakeToken;
      const due = time(board.time + duration);
      jit.wakeDue = due;
      board.events.push(due, () => {
        if (token !== jit.wakeToken || !jit.active || jit.stopped || jit.debug.halted) return;
        jit.wakeDue = undefined;
        if (dependencies && jit.instance.dependenciesCurrent(dependencies)) {
          jit.dependencies = dependencies;
          jit.pollingWait = true;
          jit.pollingPeriod = duration;
          jit.pollingOrigin = board.time;
          board.parkWaiter(jit);
        } else board.queueJit(jit);
      });
    }
    return true;
  }
  throw new TypeError('Invalid JIT suspension');
}

/**
 * Try the marked JIT batch head before the ordinary instruction writes its implicit next PC.
 * The board owns scheduler gates and the bound resource slots; this function revalidates the
 * route that the current local cache entry still owns, commits once and schedules one wake.
 */
export function tryJitBatch(
  board: JitRuntimeHost,
  jit: Jit,
  pc: number,
  instruction: JitInstruction,
  hookPending: boolean,
): boolean {
  const batch = instruction.batch!;
  board.recordBatch('jit', 'attempts');
  const hook = jit.options.beforeInstruction;
  if (hook !== undefined) {
    const slot = jit.instance.stateResources.get(hook.when);
    if (hookPending || slot === undefined || batch.writes.has(slot)) {
      board.declineBatch('jit', 'hook');
      return false;
    }
  }
  const memory = instruction.codeRegion?.memory ?? jit.options.code;
  if (
    !jit.active ||
    jit.stopped ||
    jit.execution !== undefined ||
    jit.genericInstruction !== undefined ||
    (jit.direct !== undefined && jit.direct.frame.resume !== 0) ||
    jit.cache.get(pc) !== instruction ||
    instruction.codeVersion !== jit.instance.codeVersion(memory) ||
    instruction.polling ||
    effectivePolling(jit).has(pc) ||
    effectiveDelays(jit).has(pc)
  ) {
    board.declineBatch('jit', 'route');
    return false;
  }
  let yieldAt = Math.min(MAX_TIME, board.time + board.cpuQuantum);
  const service = jit.options.directTiming?.service;
  if (service !== undefined) {
    const instance = jit.instance;
    const elapsed = instance.states.get(service.elapsed);
    const deadline = instance.states.get(service.deadline);
    if (
      typeof elapsed !== 'number' ||
      !Number.isSafeInteger(elapsed) ||
      elapsed < 0 ||
      typeof deadline !== 'number' ||
      !Number.isSafeInteger(deadline) ||
      deadline < 0 ||
      batch.writes.has(instance.stateResources.get(service.elapsed)!) ||
      batch.writes.has(instance.stateResources.get(service.deadline)!)
    ) {
      board.declineBatch('jit', 'route');
      return false;
    }
    const blocked = jit.options.directTiming?.blocked;
    if (blocked !== undefined) {
      try {
        const checked = instance.evaluate(() => syncJitCall(jit, blocked));
        if (checked.value !== false) {
          board.declineBatch('jit', 'route');
          return false;
        }
        for (const slot of checked.dependencies.keys()) {
          if (batch.writes.has(slot)) {
            board.declineBatch('jit', 'route');
            return false;
          }
        }
      } catch {
        board.declineBatch('jit', 'route');
        return false;
      }
    }
    if (deadline !== 0) yieldAt = Math.min(yieldAt, board.time + Math.max(0, deadline - elapsed));
  }
  const stats = board.checkpointDiagnostics ? jitBatchStats(jit) : undefined;
  if (stats !== undefined) stats.attempts++;
  const prepared = board.prepareBatch(batch, yieldAt);
  if (prepared === undefined) {
    if (stats !== undefined) stats.declines++;
    return false;
  }
  const { due, lastAt, rounds } = prepared;
  // Allocate the one-shot wake before the commit: no callback may observe a committed
  // batch whose timer entry still needs to allocate.
  const token = ++jit.wakeToken;
  jit.wakeDue = due;
  const wake = () => {
    if (token !== jit.wakeToken || !jit.active || jit.stopped || jit.debug.halted) return;
    jit.wakeDue = undefined;
    board.queueJit(jit);
  };
  board.time = lastAt;
  board.recordBatch('jit', 'executed');
  prepared.apply();
  // The redirect target is the canonical instruction PC. It may be signed zero while the
  // dispatch value used for the cache lookup is +0; numeric state observes the canonical
  // value, and `currentPc` records the value that actually reached this dispatch.
  jit.instance.host.write(jit.options.pc, instruction.pc);
  jit.currentPc = pc;
  // Mirrors the redirect signal: the batch consumes the instruction and leaves no
  // continuation or polling scratch behind.
  jit.execution = undefined;
  jit.automaticPolling = false;
  jit.pollReads = undefined;
  if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
  if (stats !== undefined) {
    stats.commits++;
    stats.foldedRounds += rounds;
  }
  board.recordBatch('jit', 'committed');
  board.boundary('runJit');
  board.stageBatchPublication(jit.instance, 'jit');
  board.events.push(due, wake);
  return true;
}

/**
 * Translate one PC, atomically publish the block's cache entries, and commit its admitted
 * entries to the active session. Reused by both the interpreter path and assembly retries.
 */
export function translateBlock(
  board: JitRuntimeHost,
  jit: Jit,
  pc: number,
): readonly JitInstruction[] {
  const prior = board.phase;
  board.phase = 'translate';
  let valid = true;
  let marking = false;
  let borrowed: ReturnType<typeof borrowedBytesView> | undefined;
  try {
    const codeRegion = codeRegionFor(jit, pc);
    const codeMemory = codeRegion?.memory ?? jit.options.code;
    const memory = jit.instance.memory(codeMemory);
    const bytes =
      codeRegion === undefined || codeRegion.size >= memory.length
        ? memory
        : memory.subarray(0, codeRegion.size);
    borrowed = borrowedBytesView(bytes, () => {
      if (!valid) throw board.error('OBJECT_DISPOSED', 'Translation view expired', jit.instance);
    });
    const code = borrowed.view;
    // Marks are only collected while the synchronous translate callback is on the stack.
    // A later call through a retained reference sees `marking === false` and is ignored.
    const shareMarks: DirectShareMark[] | undefined =
      jit.options.shareDirectBodies === true ? [] : undefined;
    const spanMarks: DirectSpanMark[] | undefined =
      jit.options.directTiming !== undefined ? [] : undefined;
    const loopMarks: DirectLoopMark[] | undefined =
      jit.options.directTiming !== undefined ? [] : undefined;
    const batchMarks: CapturedBatchMark[] | undefined =
      board.batchExecution && board.execution === 'throughput' ? [] : undefined;
    const directBatchEnabled =
      batchMarks !== undefined && board.jits.length === 1 && board.cpuCores.length === 0;
    let directBatchMarks: CapturedDirectBatchMark[] | undefined;
    const dependencyMarks = jit.options.translationIdentity !== undefined;
    const loadFunctionGroups = jit.loadFunctionGroups;
    marking =
      shareMarks !== undefined ||
      spanMarks !== undefined ||
      loopMarks !== undefined ||
      batchMarks !== undefined ||
      dependencyMarks;
    const result = jit.options.translate(
      Object.freeze({
        pc,
        code,
        codeBase: codeRegion?.base ?? 0,
        codeVersion: jit.instance.codeVersion(codeMemory),
        ...(hasActiveDebugTranslateHint(jit.debug)
          ? {
              debug: Object.freeze({
                singleInstruction: jit.debug.stepMode === 'instruction',
                breakpoints: jit.debug.breakpoints,
              }),
            }
          : {}),
        ...(loadFunctionGroups === undefined
          ? {}
          : {
              withFunctions: (...groups: string[]) => {
                if (!valid) throw new TypeError('Translation function loader expired');
                loadFunctionGroups(groups);
                return createJitBlockBuilder({ device: jit.model });
              },
            }),
        ...(shareMarks === undefined
          ? {}
          : {
              markDirectBodyShareable: (markPc: number, byteLength: number): void => {
                if (!marking) return;
                directStats(jit).directShareCallbacks++;
                shareMarks.push({ pc: markPc, byteLength });
              },
            }),
        ...(spanMarks === undefined
          ? {}
          : {
              markDirectSpan: (markPc: number, instructionCount: number): void => {
                if (!marking) return;
                directStats(jit).directSpanCallbacks++;
                spanMarks.push({ pc: markPc, instructionCount });
              },
            }),
        ...(loopMarks === undefined
          ? {}
          : {
              markDirectLoop: (markPc: number, candidate: JitLoopCandidate): void => {
                if (!marking) return;
                directStats(jit).directLoopCallbacks++;
                loopMarks.push({ pc: markPc, candidate: captureLoopCandidate(candidate) });
              },
            }),
        ...(batchMarks === undefined
          ? {}
          : {
              markBatchLoop: (mark: import('../../types').JitBatchMark): void => {
                if (!marking) return;
                board.recordBatch('jit', 'candidates');
                batchMarks.push(captureBatchMark(mark));
              },
            }),
        ...(!directBatchEnabled
          ? {}
          : {
              markDirectBatch: (mark: JitDirectBatchMark): void => {
                if (!marking) return;
                (directBatchMarks ??= []).push(captureDirectBatchMark(mark));
              },
            }),
        ...(!dependencyMarks
          ? {}
          : {
              markTranslationDependencies: (ranges: readonly JitTranslationDependency[]): void => {
                if (!marking) return;
                const rejected = directStats(jit).directDependencyMarkRejected;
                if (!Array.isArray(ranges)) {
                  rejected.invalidRange++;
                  return;
                }
                for (const range of ranges) {
                  try {
                    dataObject(range, ['offset', 'length']);
                  } catch {
                    rejected.invalidRange++;
                    continue;
                  }
                  const { offset, length } = range as {
                    readonly offset: unknown;
                    readonly length: unknown;
                  };
                  if (
                    typeof offset !== 'number' ||
                    !Number.isSafeInteger(offset) ||
                    offset < 0 ||
                    typeof length !== 'number' ||
                    !Number.isSafeInteger(length) ||
                    length < 0 ||
                    !Number.isSafeInteger(offset + length)
                  ) {
                    rejected.invalidRange++;
                    continue;
                  }
                  if (offset + length > code.length) rejected.outsideView++;
                }
              },
            }),
      }),
      createJitBlockBuilder({ device: jit.model }),
    );
    valid = false;
    borrowed.revoke();
    acceptSync(result);
    marking = false;
    const block = validateBoundBlockIR(result, jit.model);
    if (block.instructions[0]?.pc !== pc) throw new TypeError('Translated first pc does not match');
    const primaryView = directBatchEnabled && codeRegion?.memory === jit.options.code;
    const instructions: JitInstruction[] = block.instructions.map((instruction) => {
      const region = codeRegionFor(jit, instruction.pc);
      return {
        pc: instruction.pc,
        nextPc: instruction.nextPc,
        body: instruction.body,
        polling: isPollingInstruction(instruction.body, instruction.pc, jit.options.pc),
        codeRegion: region,
        codeVersion: jit.instance.codeVersion(region?.memory ?? jit.options.code),
        ...(primaryView && region === codeRegion ? { directBatchPrimary: true as const } : {}),
      };
    });
    // Batch routes are attached first so the Direct timing pass can distinguish a span
    // that starts on a head (Direct wins) from one that would cover a different head.
    if (batchMarks !== undefined)
      applyBatchMarks(board, jit, block.instructions, instructions, batchMarks, codeMemory);
    if (spanMarks !== undefined || loopMarks !== undefined) {
      applyDirectTimingMarks(jit, instructions, spanMarks ?? [], loopMarks ?? []);
      if (batchMarks !== undefined) resolveBatchDirectConflicts(jit, instructions);
    }
    if (shareMarks !== undefined)
      applyDirectShareMarks(jit, codeRegion, bytes.length, instructions, shareMarks);
    // Check the old cache before publishing: an overlapping block can replace a routed body
    // instead of only adding PCs. Promotion identity is reconciled from the same snapshot.
    const oldEntries = new Map<number, JitInstruction>();
    for (const entry of instructions) {
      const previous = jit.cache.get(entry.pc);
      if (previous !== undefined) oldEntries.set(entry.pc, previous);
    }
    const replaced = oldEntries.size !== 0;
    // Match the first instruction when a block contains a repeated PC.
    for (let index = instructions.length - 1; index >= 0; index--) {
      const entry = instructions[index]!;
      jit.cache.set(entry.pc, entry);
      const mem = entry.codeRegion?.memory ?? jit.options.code;
      jit.cacheMemories.add(mem);
      if (mem !== jit.options.code) jit.hasSecondaryCodeCache = true;
      if (entry.batch !== undefined) jit.hasInstructionBatch = true;
    }
    if (directBatchMarks !== undefined || jit.directBatches !== undefined)
      commitDirectBatchMarks(
        jit,
        instructions,
        directBatchMarks ?? [],
        board.directBatchDiagnostics,
      );
    if (jit.options.directTier !== undefined) reconcilePromotions(jit, instructions, oldEntries);
    // A block may legally span multiple PCs. Every entry gets its own logical region; direct
    // sessions only admit primary/fallback entries. The start region only supplies the
    // translate-time byte view and codeVersion.
    if (
      instructions.some(
        (entry) => entry.codeRegion === undefined || entry.codeRegion.memory === jit.options.code,
      )
    )
      jit.revision++;
    jit.directSkip = undefined;
    promoteDeadPinsForInstructions(board, jit, instructions);
    commitDirectTranslation(jit, instructions, replaced);
    return instructions;
  } catch (cause) {
    throw board.wrap(cause, 'JIT_FAILED', 'translate', jit.instance);
  } finally {
    valid = false;
    borrowed?.revoke();
    marking = false;
    board.phase = prior;
  }
}

/** Assemble requested routes through normal validation before any guest execution. */
export function prepareJitStartup(board: JitRuntimeHost, jit: Jit): void {
  const request = aotRequests.get(jit);
  if (request === undefined) return;
  aotRequests.delete(jit);
  if (!jit.active || jit.instance.codeVersion(jit.options.code) !== request.codeVersion) return;

  board.current = jit.instance;
  jit.artifactCache = resolveDirectArtifactCache(true);
  for (const pc of request.pcs) {
    const region = codeRegionFor(jit, pc);
    if (region !== undefined && region.memory !== jit.options.code) continue;
    try {
      ensureMetadataForPc(board, jit, pc);
      if (!jit.cache.has(pc)) translateBlock(board, jit, pc);
    } catch {
      // The normal path retries a failed speculative translation if execution reaches its PC.
      continue;
    }

    const instruction = jit.cache.get(pc);
    if (
      instruction !== undefined &&
      jit.options.directTier !== undefined &&
      directAdmitted(jit, instruction)
    ) {
      jit.promotions.set(pc, {
        count: 0,
        state: 'promoted',
        body: instruction.body,
        nextPc: instruction.nextPc,
        codeVersion: instruction.codeVersion,
      });
    }
  }

  if (jit.cache.size === 0) return;
  try {
    refreshDirectGuards(jit);
    ensureDirectSession(board, jit);
  } catch {
    // A speculative compiler failure must not leave entries that can poison normal assembly.
    jit.cache.clear();
    jit.cacheMemories.clear();
    jit.hasInstructionBatch = false;
    jit.hasSecondaryCodeCache = false;
    clearPromotions(jit, false);
    invalidateDirect(jit, true);
  }
}
