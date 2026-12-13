import type { Board, JitDebugController } from '../src/types';

export const PERIODS_PS: readonly number[];
export const FIRST_READY_PS: readonly number[];
export const RELOAD: readonly number[];
export interface DirectBatchFixtureOptions {
  readonly batchExecution?: boolean;
  readonly directBatchDiagnostics?: boolean;
  readonly execution?: 'throughput' | 'precise';
  readonly cpuQuantum?: number;
  readonly mark?: 'none' | 'summary' | 'decline' | 'unsupported';
  readonly reportStores?: boolean;
  readonly rewriteAt?: number;
  readonly observer?: 'pc' | 'lastCore';
  readonly observePcFrom?: number;
  readonly observeSram?: boolean;
  readonly competitorAt?: number;
  readonly enableBatchAt?: number;
}
export interface DirectBatchFixture {
  readonly board: Board;
  readonly markingSupported: boolean;
  readonly effects: readonly (
    readonly ['store' | 'observed' | 'event', number, number] | readonly ['notification', number]
  )[];
  snapshot(): Readonly<Record<string, unknown>>;
  controller(): JitDebugController;
  counters(): number[];
  dispose(): void;
}
export function createDirectBatchFixture(
  api: Pick<typeof import('../src/runtime'), 'createBoard' | 'createDeviceLibrary'>,
  modelApi: typeof import('@mica-js/device-model'),
  options?: DirectBatchFixtureOptions,
): DirectBatchFixture;
export function expectedCounters(targetPs: number): number[];
export function expectedInstructions(targetPs: number): number[];
export function expectedCoreStates(targetPs: number): {
  remaining: number;
  zero: boolean;
  corePc: number;
  ready: number;
}[];
