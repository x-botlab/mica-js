import type { LogLevel, LogRecord } from '@mica-js/core/logging';
import { defineRpcService } from '@mica-js/core/rpc';

export type FusedLogSource = 'workbench' | 'simulation' | 'display' | 'widget' | 'audio';

export interface IFusedLogRecord extends LogRecord {
  readonly source: FusedLogSource;
  /** Workbench receive time, in Unix epoch milliseconds. */
  readonly receivedAt: number;
}

export type FusedStartupKind = 'start' | 'resume' | 'restart';
export type FusedWarmupProgress = 'not-started' | 'partial' | 'completed';
export type FusedStartupOutcome = 'success' | 'failure' | 'cancelled';

export interface IFusedStartupSample {
  readonly phase: 'device-package' | 'simulation-load' | 'first-step' | 'workbench-startup';
  readonly outcome: FusedStartupOutcome;
  readonly durationMs: number;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly kind?: FusedStartupKind;
  readonly warmup?: FusedWarmupProgress;
  readonly packageId?: string;
  readonly version?: string;
}

export interface IFusedStartupSummary {
  readonly phase: IFusedStartupSample['phase'];
  readonly kind?: FusedStartupKind;
  readonly warmup?: FusedWarmupProgress;
  readonly packageId?: string;
  readonly version?: string;
  readonly count: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
}

export interface IFusedObservabilityOptions {
  /** Defaults to info. A workbench writes to its Console when no sink is supplied. */
  readonly logLevel?: LogLevel;
  readonly onLog?: (record: IFusedLogRecord) => void;
  /** Enables User Timing and startup sampling. Defaults to false. */
  readonly performance?: boolean;
  readonly onSample?: (sample: IFusedStartupSample) => void;
}

export interface IFusedObservation {
  readonly debug: boolean;
  readonly performance: boolean;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly kind?: FusedStartupKind;
}

export interface IFusedBootCompletion {
  readonly runId: string;
  readonly outcome: FusedStartupOutcome;
  readonly warmup?: FusedWarmupProgress;
}

export const fusedHostPerformanceService = defineRpcService<{
  record(sample: IFusedStartupSample): void;
}>('fused-host-performance');

const levels: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** Runtime errors already written before a workbench command receives their rejection. */
export const loggedStartupFailures = new WeakSet<object>();

export function writeFusedLog(
  options: IFusedObservabilityOptions | undefined,
  source: FusedLogSource,
  record: LogRecord,
): void {
  if (
    options === undefined ||
    levels.indexOf(record.level) < levels.indexOf(options.logLevel ?? 'info')
  )
    return;
  try {
    options.onLog?.({ ...record, source, receivedAt: Date.now() });
  } catch (cause) {
    console.error('[mica] Workbench log sink failed', cause);
  }
}

export function writeWorkbenchConsole(record: IFusedLogRecord): void {
  const {
    receivedAt,
    level,
    source,
    scope,
    code,
    message,
    runId,
    sessionId,
    instanceId,
    fields,
    data,
  } = record;
  const prefix = `${new Date(receivedAt).toISOString().slice(11, 23)} ${level.toUpperCase()} [${source}/${scope}]`;
  const details = {
    ...(runId === undefined ? {} : { runId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(instanceId === undefined ? {} : { instanceId }),
    ...fields,
  };
  console[level](
    '%s',
    `${prefix} ${code === undefined ? '' : `${code} `}${message}`,
    ...(Object.keys(details).length === 0 ? [] : [details]),
    ...data,
  );
}

let nextMark = 0;

export function startStartupSpan(
  phase: IFusedStartupSample['phase'],
  trace: boolean,
  startedAt = performance.now(),
): () => number {
  if (!trace) return () => performance.now() - startedAt;
  const start = `mica:${phase}:start:${++nextMark}`;
  const measure = `mica:${phase}`;
  performance.mark(start, { startTime: startedAt });
  return () => {
    try {
      return performance.measure(measure, start).duration;
    } finally {
      performance.clearMarks(start);
      performance.clearMeasures(measure);
    }
  };
}

export function summarizeStartup(samples: readonly IFusedStartupSample[]): IFusedStartupSummary[] {
  const groups = new Map<
    string,
    {
      key: Pick<IFusedStartupSummary, 'phase' | 'kind' | 'warmup' | 'packageId' | 'version'>;
      durations: number[];
      failed: number;
      cancelled: number;
    }
  >();
  for (const { phase, kind, warmup, packageId, version, outcome, durationMs } of samples) {
    const key = {
      phase,
      ...(kind === undefined ? {} : { kind }),
      ...(warmup === undefined ? {} : { warmup }),
      ...(packageId === undefined ? {} : { packageId }),
      ...(version === undefined ? {} : { version }),
    };
    const id = JSON.stringify(key);
    let group = groups.get(id);
    if (group === undefined) {
      group = { key, durations: [], failed: 0, cancelled: 0 };
      groups.set(id, group);
    }
    if (outcome === 'success') group.durations.push(durationMs);
    else if (outcome === 'failure') group.failed++;
    else group.cancelled++;
  }
  return Array.from(groups.values(), ({ key, durations, failed, cancelled }) => {
    durations.sort((a, b) => a - b);
    const count = durations.length;
    return {
      ...key,
      count,
      failed,
      cancelled,
      p50Ms: durations[Math.ceil(count * 0.5) - 1] ?? null,
      p95Ms: durations[Math.ceil(count * 0.95) - 1] ?? null,
      maxMs: durations[count - 1] ?? null,
    };
  });
}
