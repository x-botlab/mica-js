import type {
  BoardTrapEvent,
  CpuDebugController,
  DeviceDebugAccess,
  JitDebugController,
  JitDebugOptions,
} from '../../types';
import { externalValue } from '../../values';
import type { Instance, InstanceBoard } from '../instance';
import type { Jit, JitDebugState } from '../state';
import { clearPromotions, codeRegionFor, invalidateDirect } from './marks';
import type { JitRuntimeHost } from './stats';

export const MAX_DEBUG_MEMORY_READ = 1_048_576;

export class DebugTrapInterrupt extends Error {
  constructor(readonly trap: BoardTrapEvent) {
    super('Debug trap');
    this.name = 'DebugTrapInterrupt';
  }
}

export class DebugSkipInstruction extends Error {
  constructor(readonly pc: number) {
    super('Debug skip instruction');
    this.name = 'DebugSkipInstruction';
  }
}

export function createJitDebugState(options?: JitDebugOptions): JitDebugState {
  return {
    ...(options?.isGuestPc === undefined ? {} : { isGuestPc: options.isGuestPc }),
    breakpoints: new Set<number>(),
    trapFilters: new Set<string>(),
    stepMode: 'continue',
    bypass: undefined,
    stepArmed: false,
    halted: false,
    active: false,
  };
}

export function isJitGuestPc(jit: Jit, pc: number): boolean {
  if (jit.debug.isGuestPc !== undefined) return Boolean(jit.debug.isGuestPc(pc));
  return codeRegionFor(jit, pc) !== undefined;
}

export function recomputeJitDebugActive(debug: JitDebugState): void {
  debug.active =
    debug.breakpoints.size > 0 ||
    debug.trapFilters.size > 0 ||
    debug.stepMode === 'instruction' ||
    debug.bypass !== undefined;
}

export function hasActiveDebugTranslateHint(debug: JitDebugState): boolean {
  return (
    debug.stepMode === 'instruction' || debug.breakpoints.size > 0 || debug.trapFilters.size > 0
  );
}

export function beforeJitInstructionDebug(
  board: JitRuntimeHost,
  jit: Jit,
  pc: number,
): BoardTrapEvent | undefined {
  const debug = jit.debug;
  if (!debug.active) return undefined;
  if (!isJitGuestPc(jit, pc)) return undefined;

  if (debug.stepMode === 'instruction' && debug.stepArmed) {
    debug.stepArmed = false;
    debug.stepMode = 'continue';
    debug.halted = true;
    if (debug.breakpoints.has(pc)) {
      debug.bypass = { kind: 'breakpoint', pc };
    }
    recomputeJitDebugActive(debug);
    return {
      instanceId: jit.instance.id,
      entry: jit.options.entry,
      reason: 'step',
      pc,
      time: board.time,
    };
  }

  if (debug.breakpoints.has(pc)) {
    if (debug.bypass?.kind === 'breakpoint' && debug.bypass.pc === pc) {
      debug.bypass = undefined;
      recomputeJitDebugActive(debug);
    } else {
      debug.stepArmed = false;
      debug.stepMode = 'continue';
      debug.halted = true;
      debug.bypass = { kind: 'breakpoint', pc };
      recomputeJitDebugActive(debug);
      return {
        instanceId: jit.instance.id,
        entry: jit.options.entry,
        reason: 'breakpoint',
        pc,
        time: board.time,
      };
    }
  } else if (debug.bypass?.kind === 'breakpoint') {
    debug.bypass = undefined;
    recomputeJitDebugActive(debug);
  }

  if (debug.stepMode === 'instruction') {
    debug.stepArmed = true;
  }
  return undefined;
}

export function handleJitDebugTrap(
  board: { readonly time: number },
  jit: Jit,
  filter: string,
  reason: 'software-breakpoint' | 'exception',
  detail: string | undefined,
  pc: number | undefined,
): void {
  const debug = jit.debug;
  if (!debug.active || !debug.trapFilters.has(filter)) return;
  const trapPc = pc === undefined ? jit.currentPc : pc;
  if (trapPc === undefined || !Number.isFinite(trapPc)) return;
  if (!isJitGuestPc(jit, trapPc)) return;

  if (
    reason === 'software-breakpoint' &&
    debug.bypass?.kind === 'software-breakpoint' &&
    debug.bypass.pc === trapPc
  ) {
    debug.bypass = undefined;
    recomputeJitDebugActive(debug);
    throw new DebugSkipInstruction(trapPc);
  }

  if (
    reason === 'exception' &&
    debug.bypass?.kind === 'exception' &&
    debug.bypass.pc === trapPc &&
    debug.bypass.filter === filter
  ) {
    debug.bypass = undefined;
    recomputeJitDebugActive(debug);
    return;
  }

  debug.stepArmed = false;
  debug.stepMode = 'continue';
  debug.halted = true;
  debug.bypass =
    reason === 'software-breakpoint'
      ? { kind: 'software-breakpoint', pc: trapPc, filter }
      : { kind: 'exception', pc: trapPc, filter };
  recomputeJitDebugActive(debug);
  throw new DebugTrapInterrupt({
    instanceId: jit.instance.id,
    entry: jit.options.entry,
    reason,
    pc: trapPc,
    time: board.time,
    ...(detail === undefined ? {} : { detail }),
  });
}

function sameSet<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}

export function createJitDebugController(board: InstanceBoard, jit: Jit): JitDebugController {
  const cancelPollingForDebug = (requeue: boolean): void => {
    if (jit.pollingReservation !== undefined) {
      jit.pollingReservation.cancelled = true;
      jit.pollingReservation = undefined;
      delete jit.dependencies;
      board.unparkWaiter(jit);
      if (requeue && !jit.debug.halted) board.queueJit(jit);
    } else if (jit.pollingWait) {
      jit.pollingToken++;
      delete jit.dependencies;
      board.unparkWaiter(jit);
      jit.pollingWait = false;
      if (requeue && !jit.debug.halted) board.queueJit(jit);
    }
  };

  return Object.freeze({
    get halted(): boolean {
      board.assertAlive(jit.instance);
      return jit.debug.halted;
    },

    setBreakpoints(pcs: ReadonlySet<number>): void {
      board.assertCallAllowed(jit.instance);
      if (!(pcs instanceof Set)) throw new TypeError('Breakpoints must be a Set');
      const next = new Set<number>();
      for (const pc of pcs) {
        if (typeof pc !== 'number' || !Number.isSafeInteger(pc) || pc < 0)
          throw new TypeError('Breakpoint PC must be a non-negative safe integer');
        next.add(pc);
      }
      if (sameSet(jit.debug.breakpoints, next)) return;
      jit.debug.breakpoints = next;
      if (jit.debug.bypass?.kind === 'breakpoint' && !next.has(jit.debug.bypass.pc)) {
        jit.debug.bypass = undefined;
      }
      recomputeJitDebugActive(jit.debug);
      jit.cache.clear();
      jit.cacheMemories.clear();
      clearPromotions(jit, false);
      invalidateDirect(jit, true);
      if (next.size > 0) cancelPollingForDebug(true);
    },

    setTrapFilters(filters: ReadonlySet<string>): void {
      board.assertCallAllowed(jit.instance);
      if (!(filters instanceof Set)) throw new TypeError('Trap filters must be a Set');
      const next = new Set<string>();
      for (const filter of filters) {
        if (typeof filter !== 'string' || filter.length === 0)
          throw new TypeError('Trap filter must be a non-empty string');
        next.add(filter);
      }
      if (sameSet(jit.debug.trapFilters, next)) return;
      const wasActive = jit.debug.active;
      jit.debug.trapFilters = next;
      if (
        jit.debug.bypass !== undefined &&
        (jit.debug.bypass.kind === 'exception' ||
          jit.debug.bypass.kind === 'software-breakpoint') &&
        !next.has(jit.debug.bypass.filter)
      ) {
        jit.debug.bypass = undefined;
      }
      recomputeJitDebugActive(jit.debug);
      if (wasActive !== jit.debug.active) invalidateDirect(jit);
    },

    armStep(mode: 'continue' | 'instruction'): void {
      board.assertCallAllowed(jit.instance);
      if (mode !== 'continue' && mode !== 'instruction')
        throw new TypeError('Step mode must be "continue" or "instruction"');
      const wasSingle = jit.debug.stepMode === 'instruction';
      jit.debug.stepMode = mode;
      jit.debug.stepArmed = false;
      recomputeJitDebugActive(jit.debug);
      if (wasSingle !== (mode === 'instruction')) {
        jit.cache.clear();
        jit.cacheMemories.clear();
        clearPromotions(jit, false);
        invalidateDirect(jit, true);
      }
      if (mode === 'instruction') cancelPollingForDebug(true);
    },

    halt(): void {
      board.assertCallAllowed(jit.instance);
      if (jit.debug.halted) return;
      jit.debug.halted = true;
      jit.debug.stepMode = 'continue';
      jit.debug.stepArmed = false;
      recomputeJitDebugActive(jit.debug);
      jit.wakeToken++;
      cancelPollingForDebug(false);
    },

    resume(): void {
      board.assertCallAllowed(jit.instance);
      if (!jit.debug.halted) return;
      jit.debug.halted = false;
      if (!jit.active || jit.stopped) return;
      if (jit.predicate !== undefined) {
        jit.dependencyDirty = true;
        board.bumpWaiterEpoch();
        return;
      }
      if (jit.wakeDue !== undefined && jit.wakeDue > board.time) {
        board.scheduleJitWake(jit, jit.wakeDue);
        return;
      }
      jit.wakeDue = undefined;
      board.queueJit(jit);
    },
  });
}

export function createDeviceDebugAccess(owner: Instance, board: InstanceBoard): DeviceDebugAccess {
  const controllers = new Map<Jit, JitDebugController>();

  return Object.freeze({
    readState(name: string): unknown {
      board.assertDebugInspectAllowed(owner);
      if (typeof name !== 'string' || owner.declarations.get(name)?.kind !== 'state')
        throw new TypeError(`Unknown state ${String(name)}`);
      return externalValue(owner.states.get(name));
    },

    readMemory(name: string, offset: number, length: number): Uint8Array {
      board.assertDebugInspectAllowed(owner);
      if (typeof name !== 'string' || !owner.memories.has(name))
        throw new TypeError(`Unknown memory ${String(name)}`);
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset))
        throw new TypeError('Debug memory offset must be a safe integer');
      if (typeof length !== 'number' || !Number.isSafeInteger(length))
        throw new TypeError('Debug memory length must be a safe integer');
      if (offset < 0 || length < 0)
        throw new RangeError('Debug memory offset and length must be non-negative');
      if (length > MAX_DEBUG_MEMORY_READ)
        throw new RangeError(`Debug memory read length exceeds ${MAX_DEBUG_MEMORY_READ}`);
      const memory = owner.memory(name);
      if (offset + length > memory.length)
        throw new RangeError('Debug memory range is out of bounds');
      return memory.slice(offset, offset + length);
    },

    getJitController(entry: string): JitDebugController {
      board.assertAlive(owner);
      if (typeof entry !== 'string')
        throw board.error('INVALID_BINDING', `Unknown JIT entry ${String(entry)}`, owner);
      const jit = owner.jits.find((item) => item.active && item.options.entry === entry);
      if (!jit) throw board.error('INVALID_BINDING', `Unknown JIT entry ${entry}`, owner);
      let controller = controllers.get(jit);
      if (!controller) {
        controller = createJitDebugController(board, jit);
        controllers.set(jit, controller);
      }
      return controller;
    },

    getCpuController(coreId: string): CpuDebugController {
      board.assertAlive(owner);
      if (typeof coreId !== 'string') {
        throw board.error('INVALID_BINDING', `Unknown CPU core ${String(coreId)}`, owner);
      }
      const core = owner.cpuRuntime?.coreById.get(coreId);
      if (core === undefined || !core.active || core.disposed) {
        throw board.error('INVALID_BINDING', `Unknown CPU core ${coreId}`, owner);
      }
      return core.getOrCreateDebugController();
    },
  });
}
