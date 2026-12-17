import { CCB_CYCLE_PS_OFF, type CpuArenaViews } from '@mica-js/compiler';
import {
  SimulationError,
  type CpuClockDomain,
  type CpuClockDomainOptions,
  type CpuLazyPeriodicTimer,
  type CpuLazyPeriodicTimerOptions,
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

class CpuLazyPeriodicTimerImpl implements CpuLazyPeriodicTimer {
  private _periodCycles: number;
  private _irqEnabled: boolean;
  private readonly onOverflow: (() => void) | undefined;
  private anchorPs: number;
  private anchorCount = 0;
  private remainderPs = 0;
  private pendingOverflows = 0;
  private backingTimer: CpuTimerImpl | undefined;
  disposed = false;

  constructor(
    private readonly domain: CpuClockDomainImpl,
    periodCycles: number,
    irqEnabled: boolean,
    onOverflow: (() => void) | undefined,
  ) {
    this._periodCycles = periodCycles;
    this._irqEnabled = irqEnabled;
    this.onOverflow = onOverflow;
    this.anchorPs = domain.currentNowPs();
    domain.lazyTimers.add(this);
    if (this._irqEnabled) {
      this.armNextEvent(this.domain.rawCyclePs);
    }
  }

  get periodCycles(): number {
    this.assertUsable();
    return this._periodCycles;
  }

  get irqEnabled(): boolean {
    this.assertUsable();
    return this._irqEnabled;
  }

  private assertUsable(): void {
    this.domain.assertAlive();
    if (this.disposed) {
      throw this.domain.board.error(
        'OBJECT_DISPOSED',
        'CpuLazyPeriodicTimer is disposed',
        this.domain.owner,
      );
    }
  }

  private advanceTo(nowPs: number, cyclePs: number): void {
    if (nowPs <= this.anchorPs) return;
    const dtPs = nowPs - this.anchorPs + this.remainderPs;
    const dtCycles = Math.floor(dtPs / cyclePs);
    this.remainderPs = dtPs - dtCycles * cyclePs;
    this.anchorPs = nowPs;
    if (dtCycles > 0) {
      const total = this.anchorCount + dtCycles;
      const ovf = Math.floor(total / this._periodCycles);
      this.anchorCount = total - ovf * this._periodCycles;
      this.pendingOverflows += ovf;
    }
  }

  private armNextEvent(cyclePs: number): void {
    if (this.disposed || !this._irqEnabled) return;
    const remCycles = Math.max(1, this._periodCycles - this.anchorCount);
    const delayPs = Math.max(1, remCycles * cyclePs - this.remainderPs);
    const duePs = this.anchorPs + delayPs;
    if (!Number.isSafeInteger(duePs) || duePs > MAX_TIME) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'Lazy periodic timer target exceeds MAX_TIME',
        this.domain.owner,
      );
    }
    this.backingTimer ??= new CpuTimerImpl(this.domain, () => {
      if (this.disposed || !this._irqEnabled) return;
      const nowPs = this.domain.currentNowPs();
      this.advanceTo(nowPs, this.domain.rawCyclePs);
      if (this.onOverflow !== undefined) {
        this.onOverflow();
      }
      if (!this.disposed && this._irqEnabled) {
        this.armNextEvent(this.domain.rawCyclePs);
      }
    });
    this.backingTimer.armAtPs(duePs);
  }

  readCount(): number {
    this.assertUsable();
    this.advanceTo(this.domain.currentNowPs(), this.domain.rawCyclePs);
    return this.anchorCount;
  }

  consumeOverflows(): number {
    this.assertUsable();
    this.advanceTo(this.domain.currentNowPs(), this.domain.rawCyclePs);
    const out = this.pendingOverflows;
    this.pendingOverflows = 0;
    return out;
  }

  setPeriodCycles(periodCycles: number): void {
    this.assertUsable();
    let next: number;
    try {
      next = integer(periodCycles, 'periodCycles');
    } catch (cause) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'periodCycles must be a positive safe integer',
        this.domain.owner,
        cause,
      );
    }
    if (next < 1) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'periodCycles must be >= 1',
        this.domain.owner,
      );
    }
    const nowPs = this.domain.currentNowPs();
    const cyclePs = this.domain.rawCyclePs;
    this.advanceTo(nowPs, cyclePs);
    this._periodCycles = next;
    if (this.anchorCount >= next) {
      this.anchorCount = this.anchorCount % next;
    }
    if (this._irqEnabled) {
      this.armNextEvent(cyclePs);
    }
  }

  setIrqEnabled(enabled: boolean): void {
    this.assertUsable();
    if (typeof enabled !== 'boolean') {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'irqEnabled must be a boolean',
        this.domain.owner,
      );
    }
    if (enabled === this._irqEnabled) return;
    const nowPs = this.domain.currentNowPs();
    const cyclePs = this.domain.rawCyclePs;
    this.advanceTo(nowPs, cyclePs);
    this._irqEnabled = enabled;
    if (enabled) {
      this.armNextEvent(cyclePs);
    } else if (this.backingTimer !== undefined) {
      this.backingTimer.cancel();
    }
  }

  reset(initialCount = 0): void {
    this.assertUsable();
    let init: number;
    try {
      init = integer(initialCount, 'initialCount');
    } catch (cause) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'initialCount must be a nonnegative safe integer',
        this.domain.owner,
        cause,
      );
    }
    if (init < 0) {
      throw this.domain.board.error(
        'INVALID_CONFIGURATION',
        'initialCount must be >= 0',
        this.domain.owner,
      );
    }
    this.anchorPs = this.domain.currentNowPs();
    this.anchorCount = init % this._periodCycles;
    this.remainderPs = 0;
    this.pendingOverflows = 0;
    if (this._irqEnabled) {
      this.armNextEvent(this.domain.rawCyclePs);
    }
  }

  rebase(nowPs: number, oldCyclePs: number, newCyclePs: number): void {
    if (this.disposed) return;
    this.advanceTo(nowPs, oldCyclePs);
    this.remainderPs = Math.floor((this.remainderPs * newCyclePs) / oldCyclePs);
    if (this._irqEnabled) {
      this.armNextEvent(newCyclePs);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this._irqEnabled = false;
    if (this.backingTimer !== undefined) {
      this.backingTimer.dispose();
      this.backingTimer = undefined;
    }
    this.domain.lazyTimers.delete(this);
  }
}

export class CpuClockDomainImpl implements CpuClockDomain {
  private _cyclePs: number;
  disposed = false;
  readonly activeTimers = new Set<CpuTimerImpl>();
  readonly lazyTimers = new Set<CpuLazyPeriodicTimerImpl>();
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
    for (const lazy of [...this.lazyTimers]) {
      lazy.rebase(nowPs, oldCyclePs, next);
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

  createLazyPeriodicTimer(options: CpuLazyPeriodicTimerOptions): CpuLazyPeriodicTimer {
    this.assertAlive();
    try {
      dataObject(options, ['periodCycles', 'irqEnabled', 'onOverflow']);
    } catch (cause) {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        'Invalid CpuLazyPeriodicTimerOptions',
        this.owner,
        cause,
      );
    }
    let periodCycles: number;
    try {
      periodCycles = integer(options.periodCycles, 'periodCycles');
    } catch (cause) {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        'periodCycles must be a positive safe integer',
        this.owner,
        cause,
      );
    }
    if (periodCycles < 1) {
      throw this.board.error('INVALID_CONFIGURATION', 'periodCycles must be >= 1', this.owner);
    }
    const irqEnabled = options.irqEnabled ?? false;
    if (typeof irqEnabled !== 'boolean') {
      throw this.board.error('INVALID_CONFIGURATION', 'irqEnabled must be a boolean', this.owner);
    }
    if (options.onOverflow !== undefined && typeof options.onOverflow !== 'function') {
      throw this.board.error('INVALID_CONFIGURATION', 'onOverflow must be a function', this.owner);
    }
    const lazy = new CpuLazyPeriodicTimerImpl(this, periodCycles, irqEnabled, options.onOverflow);
    this.owner.resources.push(lazy);
    return lazy;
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
    for (const lazy of [...this.lazyTimers]) {
      lazy.dispose();
    }
    this.lazyTimers.clear();
  }
}

export function isCpuOwnerEvent(event: unknown, owner: Instance): boolean {
  return (
    typeof event === 'function' &&
    (event as unknown as { _cpuOwner?: Instance })._cpuOwner === owner
  );
}
