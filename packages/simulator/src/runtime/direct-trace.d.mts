import type { DirectJitFrame } from '@mica-js/compiler';
import type { RegionIR } from '@mica-js/device-model';
import type { TracePolicy } from './trace-policy';
import type { Jit } from './state';

export const defaultTracePolicy: TracePolicy;
export const decline: unique symbol;
export function writesState(body: RegionIR, name: string): boolean;
export function recordWritePath(
  jit: Jit,
  frame: DirectJitFrame,
  start: number,
  loop: boolean,
  policy?: TracePolicy,
): ((frame: DirectJitFrame, limit: number) => number) & { writesDestination?: boolean };
export function recordLoopPath(
  jit: Jit,
  frame: DirectJitFrame,
  start: number,
  policy?: TracePolicy,
): ((frame: DirectJitFrame, limit: number) => number) & { writesDestination?: boolean };
export function recordPollingPath(
  jit: Jit,
  frame: DirectJitFrame,
  start: number,
  policy?: TracePolicy,
): (frame: DirectJitFrame, limit: number) => number;
