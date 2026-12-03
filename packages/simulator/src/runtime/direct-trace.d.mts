import type { DirectJitFrame } from '@mica-js/compiler';
import type { RegionIR } from '@mica-js/device-model';
import type { Jit } from './state';

export const decline: unique symbol;
export function writesChipSelect(body: RegionIR): boolean;
export function recordPixelPath(
  jit: Jit,
  frame: DirectJitFrame,
  start: number,
  loop: boolean,
): (frame: DirectJitFrame, limit: number) => number;
export function recordPollingPath(
  jit: Jit,
  frame: DirectJitFrame,
  start: number,
): (frame: DirectJitFrame, limit: number) => number;
