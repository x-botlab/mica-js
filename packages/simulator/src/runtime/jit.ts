import type { CompiledBody } from '@mica-js/compiler';
import type { Dependencies, Jit } from './state';
import { MAX_TIME, body, time } from './execution';
import { finite } from '../values';
import { type JitRuntimeHost, directStats } from './jit/stats';
import { ProfilerBucket } from './profiler';
import {
  directTierAdmitted,
  effectivePolling,
  ensureMetadataForPc,
  recordDirectPromotion,
} from './jit/marks';
import { addDirectInstructions, directPcAdmitted, runDirect } from './jit/direct';
import {
  jitSignal,
  parkWithCheckpoints,
  pollingDependencies,
  runPollingCheckpoint,
  translateBlock,
  tryJitBatch,
  waitForPolling,
} from './jit/polling';
import { runTemplateSequence } from './jit/templates';
import { DebugSkipInstruction, DebugTrapInterrupt, beforeJitInstructionDebug } from './jit/debug';
export {
  type BoundarySource,
  type DirectCheckpointStats,
  type DirectDependencyMarkRejectedStats,
  type DirectJitStats,
  type DirectLoopMarkRejectedStats,
  type DirectShareMarkRejectedStats,
  type DirectShareRejectedStats,
  type DirectSpanMarkRejectedStats,
  type JitBatchStats,
  type JitRuntimeHost,
  directCheckpointStats,
  directJitStats,
  readDirectCheckpointStats,
  readJitBatchStats,
  snapshotDirectBatchStats,
  requestJitAot,
  resolveDirectArtifactCache,
  syncJitCall,
} from './jit/stats';
export {
  clearPromotions,
  disposeDirect,
  invalidateDirect,
  invalidateJitForFusion,
} from './jit/marks';
export { cancelPollingReservation, prepareJitStartup } from './jit/polling';
export { installJitTemplates } from './jit/templates';
export {
  DebugTrapInterrupt,
  createDeviceDebugAccess,
  createJitDebugState,
  handleJitDebugTrap,
} from './jit/debug';

/**
 * Satisfy one assembly request without replaying the boundary that asked for it. A missing
 * cache entry uses the same translation path as the interpreter; an existing entry is simply
 * added because it may have been translated while an old suffix was still suspended.
 */
function assembleDirect(board: JitRuntimeHost, jit: Jit, pc: number): boolean {
  // The dispatcher can hand back an alias/service PC after executing a prefix. Refresh that
  // region before deciding admission or translating it.
  if (jit.metadata !== undefined) ensureMetadataForPc(board, jit, pc);
  const direct = jit.direct;
  if (direct === undefined || jit.directStale || direct.frame.resume !== 0) return false;
  if (!directPcAdmitted(jit, pc)) return false;
  let instruction = jit.cache.get(pc);
  if (instruction === undefined) {
    translateBlock(board, jit, pc);
    instruction = jit.cache.get(pc);
    return instruction !== undefined;
  }
  if (jit.options.directTier !== undefined && !directTierAdmitted(jit, instruction)) return false;
  if (!direct.session.has(pc)) addDirectInstructions(jit, [instruction]);
  return true;
}

/**
 * Handle `untranslated` from the dispatcher. Hooks and polling `consume` already ran for this
 * boundary, so they are never repeated here. At most one retry keeps a rejected body from
 * looping; a progressed prefix that still cannot continue direct yields to the scheduler so
 * the next instruction gets its own boundary.
 */
function retryDirectAfterAssembly(board: JitRuntimeHost, jit: Jit, progressed: boolean): boolean {
  if (progressed) {
    // The prefix already settled a boundary and may have queued reactions, ready JITs or
    // events. Never execute the flushed successor before the scheduler observes them:
    // translation and admission belong to the next turn, which reruns hook and polling.
    board.queueJit(jit);
    return true;
  }
  if (jit.direct === undefined || jit.directStale) return false;
  const pc = finite(jit.instance.states.get(jit.options.pc), 'pc');
  if (!assembleDirect(board, jit, pc)) return false;
  const retried = runDirect(board, jit);
  if (retried === 'ran') return true;
  // The retry may have completed this instruction and landed on another miss. The
  // interpreter's `pc` is stale, so the scheduler owns the next boundary.
  if (retried === 'assembly-progressed') {
    board.queueJit(jit);
    return true;
  }
  return false;
}

export function runJit(board: JitRuntimeHost, jit: Jit): void {
  const prof = board.profiler;
  const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.CpuJit) : -1;
  try {
    jit.queued = false;
    if (!jit.active || jit.stopped || jit.debug.halted) return;
    jit.wakeDue = undefined;
    board.current = jit.instance;
    const reservation = jit.pollingReservation;
    if (reservation !== undefined) {
      if (board.time < reservation.nextAt) return;
      if (!reservation.cancelled) {
        runPollingCheckpoint(board, jit, reservation);
        return;
      }
      jit.pollingReservation = undefined;
    }
    if (jit.direct?.frame.resume) {
      const outcome = runDirect(board, jit);
      // A completed suffix can land on an untranslated PC. Its old boundary is already
      // settled, so re-queue: the next turn owns hook/polling admission and translation.
      if (outcome === 'assembly' || outcome === 'assembly-progressed')
        retryDirectAfterAssembly(board, jit, true);
      return;
    }
    if (!jit.execution) {
      if (jit.metadata !== undefined) {
        const pc = finite(jit.instance.states.get(jit.options.pc), 'pc');
        ensureMetadataForPc(board, jit, pc);
      }
      jit.automaticPolling = false;
      jit.pollReads = undefined;
      if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
      let hookReads: Dependencies | undefined;
      let hookPending = false;
      const hook = jit.options.beforeInstruction;
      if (hook) {
        const kind = jit.instance.declarations.get(hook.when)!.kind;
        const priorPc = jit.instance.states.get(jit.options.pc) as number;
        const collect =
          board.execution === 'throughput' &&
          ((board.jits.length === 1 && board.cpuCores.length === 0) ||
            effectivePolling(jit).has(priorPc));
        const checked = collect
          ? jit.instance.evaluate(() => jit.instance.read(kind, hook.when))
          : undefined;
        const handled = (checked ? checked.value : jit.instance.read(kind, hook.when)) === true;
        if (handled) {
          const execution = jit.instance.invoke(hook.call);
          const step = execution.next();
          if (!step.done) {
            jit.execution = execution;
            if (jitSignal(board, jit, step.value)) return;
            throw new TypeError('Invalid hook suspension');
          }
        }
        hookReads = checked?.dependencies;
        hookPending = handled;
      }
      const pc = finite(jit.instance.states.get(jit.options.pc), 'pc');
      if (jit.metadata !== undefined && hook !== undefined) {
        // `beforeInstruction` may redirect the PC or replace code. The translate/polling/Direct
        // decision below is for the final location, so its region must be refreshed after the
        // hook even though the entry metadata was already checked at the top of this turn.
        ensureMetadataForPc(board, jit, pc);
      }
      if (jit.debug.active) {
        const trap = beforeJitInstructionDebug(board, jit, pc);
        if (trap !== undefined) {
          board.boundary('runJit');
          board.recordTrap(trap);
          return;
        }
      }
      if (board.execution === 'throughput') {
        const declaration = effectivePolling(jit).get(pc);
        const checkpoints = declaration?.wait?.checkpoints;
        if (
          !jit.debug.active &&
          declaration &&
          (checkpoints === undefined ||
            (board.batchExecution &&
              !hookPending &&
              !hookReads?.has(jit.instance.stateResources.get(jit.options.pc)!)))
        ) {
          const checked = jit.instance.evaluate(() => jit.instance.syncCall(declaration.predicate));
          if (checked.value !== true) {
            const dependencies = new Map([...(hookReads ?? []), ...checked.dependencies]);
            let duration = 0;
            const wait = declaration.wait;
            if (wait) {
              const delayed = jit.instance.evaluate(
                () => jit.instance.syncCall(wait.delay),
                dependencies,
              );
              duration = time(delayed.value);
            }
            if (checkpoints === undefined) {
              waitForPolling(
                board,
                jit,
                pollingDependencies(jit, dependencies, pc),
                duration,
                wait?.advance,
              );
              return;
            }
            if (duration > checkpoints.at(-1)!.at && duration <= MAX_TIME - board.time) {
              parkWithCheckpoints(
                board,
                jit,
                pollingDependencies(jit, dependencies, pc),
                duration,
                wait!.advance,
                checkpoints,
              );
              return;
            }
            // The translated instruction is the reference path for checkpointed waits.
          } else if (declaration.consume) jit.instance.syncCall(declaration.consume);
        }
        if (!jit.debug.active && !hookPending && runTemplateSequence(board, jit, pc)) return;
        if (
          !hookPending &&
          board.jits.length === 1 &&
          board.cpuCores.length === 0 &&
          (!board.batchExecution || jit.cache.get(pc)?.batch === undefined)
        ) {
          const outcome = runDirect(board, jit, hookReads);
          if (outcome === 'ran') return;
          if (outcome === 'assembly' || outcome === 'assembly-progressed') {
            if (retryDirectAfterAssembly(board, jit, outcome === 'assembly-progressed')) return;
          }
        }
      }
      let instruction = jit.cache.get(pc);
      if (!instruction) {
        const instructions = translateBlock(board, jit, pc);
        instruction = instructions[0]!;
      }
      // Attempt a batch before any guest write. A decline grants its Direct body one entry.
      if (!jit.debug.active && instruction.batch !== undefined) {
        if (tryJitBatch(board, jit, pc, instruction, hookPending)) return;
        if (
          !hookPending &&
          board.execution === 'throughput' &&
          board.jits.length === 1 &&
          board.cpuCores.length === 0
        ) {
          const outcome = runDirect(board, jit, hookReads, pc);

          if (outcome === 'ran') return;
          if (outcome === 'assembly-progressed') {
            board.queueJit(jit);
            return;
          }
        }
      }
      jit.currentPc = pc;
      const singleThroughput =
        board.execution === 'throughput' && board.jits.length === 1 && board.cpuCores.length === 0;
      jit.automaticPolling =
        singleThroughput &&
        instruction.polling &&
        !hookPending &&
        (!hook || hookReads !== undefined);
      jit.pollReads = hookReads;
      // Compile a generic body only when this instruction actually falls back to it. The
      // compiled body is cached on the translated entry so repeated generic executions pay
      // only the generator call, not another cache lookup/statistic. The compile happens
      // before the PC write or any resource effect, so a failure leaves the original
      // PC/state intact and keeps the translate-phase diagnostic.
      let execute: CompiledBody;
      try {
        execute = instruction.execute ??= body(instruction.body);
      } catch (cause) {
        throw board.wrap(cause, 'JIT_FAILED', 'translate', jit.instance);
      }
      jit.instance.host.write(jit.options.pc, instruction.nextPc);
      if (jit.options.directTier !== undefined) jit.genericInstruction = instruction;
      jit.execution = execute(jit.host);
      if (singleThroughput || board.directBatchDiagnostics)
        directStats(jit).directGenericInstructions++;
    }
    try {
      for (;;) {
        const step = jit.automaticPolling
          ? (() => {
              const checked = jit.instance.evaluate(() => jit.execution!.next());
              jit.pollReads = new Map([...(jit.pollReads ?? []), ...checked.dependencies]);
              return checked.value;
            })()
          : jit.execution.next();
        if (step.done) {
          jit.execution = undefined;
          if (jit.options.directTier !== undefined) {
            const instruction = jit.genericInstruction;
            jit.genericInstruction = undefined;
            if (
              instruction !== undefined &&
              !jit.automaticPolling &&
              board.execution === 'throughput' &&
              board.jits.length === 1 &&
              board.cpuCores.length === 0
            )
              recordDirectPromotion(jit, instruction.pc, instruction);
          }
          board.boundary('runJit');
          board.queueJit(jit);
          return;
        }
        if (jitSignal(board, jit, step.value)) return;
      }
    } catch (cause) {
      if (cause instanceof DebugTrapInterrupt) {
        jit.execution = undefined;
        jit.automaticPolling = false;
        jit.pollReads = undefined;
        if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
        jit.instance.host.write(jit.options.pc, cause.trap.pc);
        board.boundary('runJit');
        board.recordTrap(cause.trap);
        return;
      }
      if (cause instanceof DebugSkipInstruction) {
        jit.execution = undefined;
        jit.automaticPolling = false;
        jit.pollReads = undefined;
        if (jit.options.directTier !== undefined) jit.genericInstruction = undefined;
        board.boundary('runJit');
        board.queueJit(jit);
        return;
      }
      throw cause;
    }
  } finally {
    if (prof !== undefined) prof.leave(prevBucket);
  }
}
