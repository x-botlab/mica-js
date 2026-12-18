export const RUNTIME_PROFILER_OPT_IN = Symbol.for('mica-js.simulator/runtime-profiler');
export const RUNTIME_PROFILER_PROBE = Symbol.for('mica-js.simulator/runtime-profiler-report');

export const enum ProfilerBucket {
  CpuJit = 0,
  MmioBus = 1,
  ElectricalSwitched = 2,
  PhysicsCamera = 3,
  JsBridge = 4,
  FrameEvent = 5,
  Other = 6,
}

export const PROFILER_BUCKET_NAMES = [
  'cpuJit',
  'mmioBus',
  'electricalSwitched',
  'physicsCamera',
  'jsBridge',
  'frameEvent',
  'other',
] as const;

export type ProfilerBucketKey = (typeof PROFILER_BUCKET_NAMES)[number];

export interface ProfilerBucketStats {
  readonly ms: number;
  readonly calls: number;
  readonly share: number;
}

export interface RuntimeProfilerReport {
  readonly enabled: boolean;
  readonly totalMs: number;
  readonly buckets: Readonly<Record<ProfilerBucketKey, ProfilerBucketStats>>;
  reset(): void;
  enter(bucket: ProfilerBucket): number;
  leave(prevBucket: number): void;
}

const nowMs = (): number => globalThis.performance.now();

export function runtimeProfilerOptInEnabled(): boolean {
  const cfg = (globalThis as unknown as Record<PropertyKey, unknown>)[RUNTIME_PROFILER_OPT_IN];
  return typeof cfg === 'object' && cfg !== null && (cfg as { enabled?: unknown }).enabled === true;
}

export function createDisabledProfilerReport(): RuntimeProfilerReport {
  const zero = Object.freeze({ ms: 0, calls: 0, share: 0 });
  return Object.freeze({
    enabled: false,
    totalMs: 0,
    buckets: Object.freeze({
      cpuJit: zero,
      mmioBus: zero,
      electricalSwitched: zero,
      physicsCamera: zero,
      jsBridge: zero,
      frameEvent: zero,
      other: zero,
    }),
    reset: () => {},
    enter: () => -1,
    leave: () => {},
  });
}

/**
 * Low-overhead 7-bucket stack-attributed runtime profiler.
 * Only allocated on a board when `globalThis[RUNTIME_PROFILER_OPT_IN]?.enabled === true`.
 */
export class RuntimeProfiler {
  private readonly ms = new Float64Array(7);
  private readonly calls = new Uint32Array(7);
  private activeBucket = -1;
  private lastStamp = 0;

  enter(bucket: ProfilerBucket): number {
    const now = nowMs();
    const prev = this.activeBucket;
    if (prev >= 0) {
      const dt = now - this.lastStamp;
      if (dt > 0) this.ms[prev]! += dt;
    }
    this.calls[bucket]!++;
    this.activeBucket = bucket;
    this.lastStamp = now;
    return prev;
  }

  leave(prevBucket: number): void {
    const now = nowMs();
    const cur = this.activeBucket;
    if (cur >= 0) {
      const dt = now - this.lastStamp;
      if (dt > 0) this.ms[cur]! += dt;
    }
    this.activeBucket = prevBucket;
    this.lastStamp = now;
  }

  reset(): void {
    this.ms.fill(0);
    this.calls.fill(0);
    this.activeBucket = -1;
    this.lastStamp = 0;
  }

  report(): RuntimeProfilerReport {
    let totalMs = 0;
    for (let i = 0; i < 7; i++) totalMs += this.ms[i]!;
    const mk = (idx: ProfilerBucket): ProfilerBucketStats => {
      const ms = this.ms[idx]!;
      return Object.freeze({
        ms,
        calls: this.calls[idx]!,
        share: totalMs > 0 ? ms / totalMs : 0,
      });
    };
    return Object.freeze({
      enabled: true,
      totalMs,
      buckets: Object.freeze({
        cpuJit: mk(ProfilerBucket.CpuJit),
        mmioBus: mk(ProfilerBucket.MmioBus),
        electricalSwitched: mk(ProfilerBucket.ElectricalSwitched),
        physicsCamera: mk(ProfilerBucket.PhysicsCamera),
        jsBridge: mk(ProfilerBucket.JsBridge),
        frameEvent: mk(ProfilerBucket.FrameEvent),
        other: mk(ProfilerBucket.Other),
      }),
      reset: () => this.reset(),
      enter: (bucket: ProfilerBucket) => this.enter(bucket),
      leave: (prevBucket: number) => this.leave(prevBucket),
    });
  }
}
