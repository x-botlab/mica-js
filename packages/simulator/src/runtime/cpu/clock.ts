import { CCB_CYCLE_PS_OFF, type CpuArenaViews } from '@mica-js/compiler';
import {
  SimulationError,
  type CpuClockDomain,
  type CpuClockDomainOptions,
  type CpuTimer,
} from '../../types';
import type { Instance, InstanceBoard } from '../instance';
import { MAX_TIME, time } from '../execution';
import { dataObject, integer } from '../../values';

export interface ClockAttachedCore {
  readonly index: number;
  readonly ccbOffset: number;
  readonly isActive: () => boolean;
  readonly currentTimePs: () => number;
  readonly flagReschedule: () => void;
  readonly flagRescheduleIfBefore: (duePs: number) => void;
  readonly updateCyclePsInArena: (cyclePs: number) => void;
}

class CpuTimerImpl implements CpuTimer {
  token = 0;
  armedMode: 'none' | 'ps' | 'cycles' = 'none';
  targetPs = 0;
  originCyclePs = 0;
  disposed = false;

  constructor(
    private readonly domain: CpuClockDomainImpl,
    private readonly onExpire: () => void,
  ) {}

  private assertUsable(): void {
    this.domain.assertAlive();
    if (this.disposed) {
      throw this.domain.board.error('OBJECT_DISPOSED', 'CpuTimer is disposed', this.domain.owner);
    }
  }

  private scheduleAt(duePs: number, mode: 'ps' | 'cycles'): void {
    const token = ++this.token;
    this.armedMode = mode;
    this.targetPs = duePs;
    this.originCyclePs = this.domain.cyclePs;
    this.domain.activeTimers.add(this);
    this.domain.notifyTimerArmed(duePs);

    const domain = this.domain;
    const owner = domain.owner;
    const callback = (): void => {
      if (this.disposed || token !== this.token) return;
      this.armedMode = 'none';
      domain.activeTimers.delete(this);
      if (!owner.valid) return;
      domain.board.current = owner;
      try {
        this.onExpire();
      } catch (cause) {
        if (cause instanceof SimulationError) throw cause;
        throw domain.board.wrap(cause, 'DEVICE_CALLBACK_FAILED', 'execute', owner);
      }
      if (!domain.board.boundaryIsClean()) {
        domain.board.boundary('other');
      }
    };
    Object.defineProperty(callback, '_cpuOwner', { value: owner, enumerable: false });
    domain.board.events.push(duePs, callback);
  }

  armAtPs(targetTimePs: number): void {
    this.assertUsable();
    const due = time(targetTimePs);
    this.scheduleAt(due, 'ps');
  }

  armAfterCycles(cycles: number): void {
    this.assertUsable();
    let count: number;
    try {
      count = integer(cycles, 'cycles');
    } catch (cause) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'cycles must be a positive safe integer',
        this.domain.owner,
        cause,
      );
    }
    if (count <= 0) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'cycles must be a positive safe integer',
        this.domain.owner,
      );
    }
    const nowPs = this.domain.currentNowPs();
    const delta = count * this.domain.cyclePs;
    const due = nowPs + delta;
    if (!Number.isSafeInteger(due) || due > MAX_TIME) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'Timer target time exceeds MAX_TIME',
        this.domain.owner,
      );
    }
    this.scheduleAt(due, 'cycles');
  }

  rebase(nowPs: number, oldCyclePs: number, newCyclePs: number): void {
    if (this.disposed || this.armedMode !== 'cycles') return;
    const remainingPs = Math.max(1, this.targetPs - nowPs);
    const remCycles = Math.max(1, Math.ceil(remainingPs / oldCyclePs));
    const nextDue = nowPs + remCycles * newCyclePs;
    if (!Number.isSafeInteger(nextDue) || nextDue > MAX_TIME) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'Rebased timer target exceeds MAX_TIME',
        this.domain.owner,
      );
    }
    this.scheduleAt(nextDue, 'cycles');
  }

  cancel(): void {
    this.assertUsable();
    this.token++;
    this.armedMode = 'none';
    this.domain.activeTimers.delete(this);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.token++;
    this.armedMode = 'none';
    this.domain.activeTimers.delete(this);
  }
}

export class CpuClockDomainImpl implements CpuClockDomain {
  private _cyclePs: number;
  disposed = false;
  readonly activeTimers = new Set<CpuTimerImpl>();
  readonly cores = new Set<ClockAttachedCore>();
  private activeCoreTimeReader: (() => number) | undefined;
  activeTimePs = -1;

  constructor(
    readonly owner: Instance,
    readonly board: InstanceBoard,
    options: CpuClockDomainOptions,
  ) {
    try {
      dataObject(options, ['cyclePs']);
    } catch (cause) {
      throw board.error('INVALID_CONFIGURATION', 'Invalid CpuClockDomainOptions', owner, cause);
    }
    let cyclePs: number;
    try {
      cyclePs = integer(options.cyclePs, 'cyclePs');
    } catch (cause) {
      throw board.error(
        'INVALID_CONFIGURATION',
        'cyclePs must be a positive safe integer',
        owner,
        cause,
      );
    }
    if (cyclePs < 1) {
      throw board.error('INVALID_CONFIGURATION', 'cyclePs must be >= 1', owner);
    }
    this._cyclePs = cyclePs;
  }

  get cyclePs(): number {
    this.assertAlive();
    return this._cyclePs;
  }

  get rawCyclePs(): number {
    return this._cyclePs;
  }

  assertAlive(): void {
    this.board.assertAlive(this.owner);
    if (this.disposed) {
      throw this.board.error('OBJECT_DISPOSED', 'CpuClockDomain is disposed', this.owner);
    }
  }

  attachCore(core: ClockAttachedCore): void {
    this.cores.add(core);
  }

  detachCore(core: ClockAttachedCore): void {
    this.cores.delete(core);
  }

  withCurrentTimeReader<T>(reader: () => number, fn: () => T): T {
    const prev = this.activeCoreTimeReader;
    this.activeCoreTimeReader = reader;
    try {
      return fn();
    } finally {
      this.activeCoreTimeReader = prev;
    }
  }

  currentNowPs(): number {
    if (this.activeTimePs >= 0) return this.activeTimePs;
    return this.activeCoreTimeReader !== undefined ? this.activeCoreTimeReader() : this.board.time;
  }

  notifyTimerArmed(duePs: number): void {
    for (const core of this.board.cpuCores) {
      if (core.isActive()) {
        core.flagRescheduleIfBefore(duePs);
      }
    }
  }

  setCyclePs(cyclePs: number): void {
    this.assertAlive();
    let next: number;
    try {
      next = integer(cyclePs, 'cyclePs');
    } catch (cause) {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        'cyclePs must be a positive safe integer',
        this.owner,
        cause,
      );
    }
    if (next < 1) {
      throw this.board.error('INVALID_CONFIGURATION', 'cyclePs must be >= 1', this.owner);
    }
    if (next === this._cyclePs) return;
    const oldCyclePs = this._cyclePs;
    const nowPs = this.currentNowPs();
    this._cyclePs = next;
    for (const core of this.cores) {
      core.updateCyclePsInArena(next);
      core.flagReschedule();
    }
    for (const timer of [...this.activeTimers]) {
      timer.rebase(nowPs, oldCyclePs, next);
    }
  }

  createTimer(onExpire: () => void): CpuTimer {
    this.assertAlive();
    if (typeof onExpire !== 'function') {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        'createTimer requires an onExpire function',
        this.owner,
      );
    }
    const timer = new CpuTimerImpl(this, onExpire);
    this.owner.resources.push(timer);
    return timer;
  }

  syncArena(views: CpuArenaViews): void {
    for (const core of this.cores) {
      views.u32[(core.ccbOffset + CCB_CYCLE_PS_OFF) >>> 2] = this._cyclePs >>> 0;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of [...this.activeTimers]) {
      timer.dispose();
    }
    this.activeTimers.clear();
  }
}

export function isCpuOwnerEvent(event: unknown, owner: Instance): boolean {
  return (
    typeof event === 'function' &&
    (event as unknown as { _cpuOwner?: Instance })._cpuOwner === owner
  );
}
