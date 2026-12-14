/**
 * Host-only pause, resume and restart of the fused workbench run session.
 *
 * The workbench owns the runtime and serializes mode transitions; this control only mirrors the
 * status of the attached session and forwards the commands. Pausing keeps the session mounted:
 * models, views and subscriptions stay as they are, and only simulated time stops advancing.
 * Restarting rebuilds the models from the same captured bytes before advancing again.
 */
import { Emitter } from '@mica-js/core/lifecycle';
import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type { VirtualTimeLimitProps } from '../workbench/parts/virtual-time-limit';
import type { FusedSessionStatus, IFusedSessionState } from './runtime/protocol';

/** 采样窗口与刷新间隔：窗口决定平滑度，间隔限制宿主收到的更新频率。 */
const SPEED_WINDOW_MS = 1000;
const SPEED_INTERVAL_MS = 500;
const PS_PER_MS = 1e9;

/** Runtime surface one host control drives; the full runtime bridge satisfies it. */
export interface ISimulationRuntime {
  getState(): IFusedSessionState;
  readonly onDidChangeState: Event<IFusedSessionState>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Rebuilds the models and presentation of the run session from the same captured bytes, then advances. */
  reset(): Promise<void>;
}

/** Commands and state a host observes while a run session is mounted. */
export interface IFusedSimulationControl {
  /** Status of the attached run session; `undefined` when no session is mounted. */
  readonly status: FusedSessionStatus | undefined;
  readonly timeLimit: VirtualTimeLimitProps | undefined;
  /** 最近一秒仿真时间相对现实时间的速度百分比；未运行或数据不足时为 `undefined`。 */
  readonly speed: number | undefined;
  readonly onDidChangeSpeed: Event<number | undefined>;
  /** Attaches the run session this control drives, replacing any previous session. */
  attach(runtime: ISimulationRuntime): void;
  /** Detaches the session; later state changes of it are ignored. */
  detach(): void;
  /** Stops advancement once the session acknowledged it; a no-op while already paused. */
  pause(): Promise<void>;
  /** Restarts advancement once the session acknowledged it; a no-op while already running. */
  resume(): Promise<void>;
  /** Rebuilds the run session from its captured bytes and advances from the start. */
  restart(): Promise<void>;
  dispose(): void;
}

/**
 * Creates the host control of one workbench run session.
 *
 * Only status transitions reach `onDidChangeStatus`; simulated time changes are ignored, so a host
 * is never asked to update once per simulated tick.
 */
export function createSimulationControl(
  onDidChangeStatus: (status: FusedSessionStatus | undefined) => void,
): IFusedSimulationControl {
  let runtime: ISimulationRuntime | undefined;
  let subscription: Disposable | undefined;
  let status: FusedSessionStatus | undefined;
  let closed = false;
  const speedChanged = new Emitter<number | undefined>();
  let speed: number | undefined;
  let samples: { readonly wallMs: number; readonly simTimePs: number }[] = [];
  let sampledAt = 0;
  let timeLimit: VirtualTimeLimitProps | undefined;
  function publish(next: FusedSessionStatus | undefined): void {
    const current = runtime?.getState();
    const maxVirtualTimePs = current?.maxVirtualTimePs;
    const now = current?.simTime ?? 0;
    const phase =
      maxVirtualTimePs === undefined
        ? undefined
        : now >= maxVirtualTimePs
          ? 'reached'
          : now >= maxVirtualTimePs * 0.9
            ? 'near'
            : 'normal';
    if (
      next === status &&
      timeLimit?.maxVirtualTimePs === maxVirtualTimePs &&
      timeLimit?.phase === phase
    )
      return;
    timeLimit =
      maxVirtualTimePs === undefined || phase === undefined
        ? undefined
        : { maxVirtualTimePs, phase };
    status = next;
    if (!closed) onDidChangeStatus(next);
  }
  function publishSpeed(next: number | undefined): void {
    if (next === speed) return;
    speed = next;
    if (!closed) speedChanged.fire(next);
  }
  /**
   * 用调用时刻与最近一秒的采样换算实时率；模拟时间推进得比现实快就大于 100%。
   * 停止、暂停与重载都会清空采样，恢复运行时不会把暂停时长算进速度。
   */
  function sample(state: IFusedSessionState): void {
    if (state.status !== 'running') {
      samples = [];
      sampledAt = 0;
      publishSpeed(undefined);
      return;
    }
    const now = performance.now();
    samples.push({ wallMs: now, simTimePs: state.simTime });
    while (samples.length > 2 && now - samples[0]!.wallMs > SPEED_WINDOW_MS) samples.shift();
    if (now - sampledAt < SPEED_INTERVAL_MS) return;
    const first = samples[0]!;
    const elapsed = now - first.wallMs;
    if (elapsed < SPEED_INTERVAL_MS) return;
    sampledAt = now;
    const ratio = (state.simTime - first.simTimePs) / (elapsed * PS_PER_MS);
    publishSpeed(Math.max(0, Math.round(ratio * 100)));
  }
  function detach(): void {
    subscription?.dispose();
    subscription = undefined;
    runtime = undefined;
    samples = [];
    sampledAt = 0;
    publish(undefined);
    publishSpeed(undefined);
  }

  function requireSession(operation: 'pause' | 'resume' | 'restart'): ISimulationRuntime {
    if (closed) throw new Error(`simulation.${operation} requires an active workbench`);
    if (runtime === undefined) throw new Error(`simulation.${operation} requires a run session`);
    return runtime;
  }

  return {
    get status() {
      return status;
    },
    get timeLimit() {
      return timeLimit;
    },
    get speed() {
      return speed;
    },
    onDidChangeSpeed: speedChanged.event,
    attach(next) {
      if (closed) throw new Error('The simulation control is disposed');
      detach();
      runtime = next;
      subscription = next.onDidChangeState((state) => {
        if (runtime !== next) return;
        publish(state.status);
        sample(state);
      });
      const initial = next.getState();
      publish(initial.status);
      sample(initial);
    },
    detach,
    async pause() {
      const active = requireSession('pause');
      if (status === 'paused') return;
      await active.pause();
      if (runtime === active && !closed) publish(active.getState().status);
    },
    async resume() {
      const active = requireSession('resume');
      // `starting` already means advancement is scheduled, including a boot still translating.
      if (status === 'running' || status === 'starting') return;
      await active.resume();
      if (runtime === active && !closed) publish(active.getState().status);
    },
    async restart() {
      const active = requireSession('restart');
      await active.reset();
      if (runtime === active && !closed) publish(active.getState().status);
    },
    dispose() {
      if (closed) return;
      closed = true;
      subscription?.dispose();
      subscription = undefined;
      runtime = undefined;
      status = undefined;
      speed = undefined;
      samples = [];
      speedChanged.dispose();
    },
  };
}
