/**
 * Generic, ISA- and device-agnostic MMIO IR primitive helpers for zero-exit
 * inline MMIO compilation (`emitReadStatic` / `emitWriteStatic`).
 */

import type { CpuAccessWidth, CpuIrBuilder, CpuValue } from './types.js';

export interface MmioSetClearOptions {
  /** Bit shift of the set-bits field in `writtenVal` (default `0`). */
  readonly setShift?: number | undefined;
  /** Bit shift of the clear-bits field in `writtenVal` (default `16`). */
  readonly clearShift?: number | undefined;
  /** Bitmask applied to shifted set bits (default `0xffff`). */
  readonly setMask?: number | undefined;
  /** Bitmask applied to shifted clear bits (default `0xffff`). */
  readonly clearMask?: number | undefined;
  /** When both set & clear bits target the same bit, set takes priority if `true` (default `true`). */
  readonly setWins?: boolean | undefined;
}

export interface MmioLinearCounterOptions {
  /** Address space holding the shadow base-time (u64 ps) and base-count (u32) state. */
  readonly space: string;
  /** Byte address of the 64-bit anchor timestamp (ps) in `space`. */
  readonly baseTimeAddr: number;
  /** Byte address of the 32-bit anchor counter value in `space`. */
  readonly baseCountAddr: number;
  /** Picoseconds per base clock cycle (positive integer). */
  readonly cyclePs: number;
  /** Optional integer prescaler multiplier (default `1`). */
  readonly prescaler?: number | undefined;
  /** Optional modulo period (`> 0`). When provided, counter wraps within `[0, period)`. */
  readonly period?: number | undefined;
  /** Count direction: `'up'` (default) or `'down'`. */
  readonly direction?: 'up' | 'down' | undefined;
}

export interface MmioBulkDmaCopyOptions {
  readonly dstSpace: string;
  readonly dstAddr: CpuValue;
  readonly srcSpace: string;
  readonly srcAddr: CpuValue;
  readonly lengthBytes: CpuValue;
  /** Optional bitmask tested against `writtenVal` before triggering the copy. */
  readonly triggerMask?: number | undefined;
  readonly writtenVal?: CpuValue | undefined;
}

/**
 * Emits a generic Write-1-to-Clear (W1C) MMIO register update:
 * `next = mem[regAddr] & ~(writtenVal & mask); mem[regAddr] = next; return next;`
 */
export function emitMmioW1C(
  b: CpuIrBuilder,
  space: string,
  regAddr: number,
  width: Extract<CpuAccessWidth, 1 | 2 | 4>,
  writtenVal: CpuValue,
  mask = 0xffff_ffff,
): CpuValue {
  const addrVal = b.constI32(regAddr | 0);
  const cur = b.load(space, width, addrVal, false);
  const clearBits =
    mask >>> 0 === 0xffff_ffff ? writtenVal : b.andI32(writtenVal, b.constI32(mask | 0));
  const invClear = b.xorI32(clearBits, b.constI32(-1));
  const next = b.andI32(cur, invClear);
  b.store(space, width, addrVal, next);
  return next;
}

/**
 * Emits a generic atomic Bit Set/Clear MMIO register update (e.g. BSRR-style):
 * extracts set-bits and clear-bits from `writtenVal`, updates `mem[regAddr]`, and returns `next`.
 */
export function emitMmioSetClear(
  b: CpuIrBuilder,
  space: string,
  regAddr: number,
  width: Extract<CpuAccessWidth, 1 | 2 | 4>,
  writtenVal: CpuValue,
  options?: MmioSetClearOptions,
): CpuValue {
  const setShift = options?.setShift ?? 0;
  const clearShift = options?.clearShift ?? 16;
  const setMask = (options?.setMask ?? 0xffff) >>> 0;
  const clearMask = (options?.clearMask ?? 0xffff) >>> 0;
  const setWins = options?.setWins ?? true;

  const addrVal = b.constI32(regAddr | 0);
  const cur = b.load(space, width, addrVal, false);

  const rawSet = setShift > 0 ? b.shrUI32(writtenVal, b.constI32(setShift)) : writtenVal;
  const setBits = setMask === 0xffff_ffff ? rawSet : b.andI32(rawSet, b.constI32(setMask | 0));

  const rawClr = clearShift > 0 ? b.shrUI32(writtenVal, b.constI32(clearShift)) : writtenVal;
  const clrBits = clearMask === 0xffff_ffff ? rawClr : b.andI32(rawClr, b.constI32(clearMask | 0));
  const invClr = b.xorI32(clrBits, b.constI32(-1));

  const next = setWins
    ? b.orI32(b.andI32(cur, invClr), setBits)
    : b.andI32(b.orI32(cur, setBits), invClr);

  b.store(space, width, addrVal, next);
  return next;
}

/**
 * Emits a zero-exit linear counter read computed directly from `b.nowPs()` and shadow
 * anchor `(baseTimePs, baseCount)` stored in linear memory.
 */
export function emitMmioLinearCounter(
  b: CpuIrBuilder,
  options: MmioLinearCounterOptions,
): CpuValue {
  const stepPs =
    Math.max(1, Math.trunc(options.cyclePs)) * Math.max(1, Math.trunc(options.prescaler ?? 1));
  const now = b.nowPs();
  const baseTime = b.load(options.space, 8, b.constI32(options.baseTimeAddr | 0), false);
  const baseCount = b.load(options.space, 4, b.constI32(options.baseCountAddr | 0), false);

  const elapsed = b.subI64(now, baseTime);
  const clamped = b.select(b.gtSI64(elapsed, b.constI64(0n)), elapsed, b.constI64(0n));
  const ticksI64 = stepPs === 1 ? clamped : b.udivI64(clamped, b.constI64(BigInt(stepPs)));

  const period =
    options.period !== undefined && options.period > 0 ? Math.trunc(options.period) : 0;
  if (period > 0) {
    const period64 = b.constI64(BigInt(period >>> 0));
    const deltaMod = b.wrapI64ToI32(b.uremI64(ticksI64, period64));
    const period32 = b.constI32(period | 0);
    const baseMod = b.uremI32(baseCount, period32);
    if (options.direction === 'down') {
      const diff = b.subI32(b.addI32(baseMod, period32), deltaMod);
      return b.uremI32(diff, period32);
    }
    return b.uremI32(b.addI32(baseMod, deltaMod), period32);
  }

  const delta32 = b.wrapI64ToI32(ticksI64);
  return options.direction === 'down' ? b.subI32(baseCount, delta32) : b.addI32(baseCount, delta32);
}

/**
 * Emits a zero-exit bulk DMA memory copy primitive (`CpuOp.MEM_COPY`), which lowers
 * directly to bounds-checked native Wasm `memory.copy` inside inline MMIO fragments.
 */
export function emitMmioBulkDmaCopy(b: CpuIrBuilder, options: MmioBulkDmaCopyOptions): void {
  if (b.memCopy === undefined) {
    throw new Error('CpuIrBuilder.memCopy is not supported by this builder');
  }
  const emitCopy = () => {
    b.memCopy!(
      options.dstSpace,
      options.dstAddr,
      options.srcSpace,
      options.srcAddr,
      options.lengthBytes,
    );
  };
  if (options.triggerMask !== undefined && options.writtenVal !== undefined) {
    const triggered = b.neI32(
      b.andI32(options.writtenVal, b.constI32(options.triggerMask | 0)),
      b.constI32(0),
    );
    b.if(triggered, emitCopy);
  } else {
    emitCopy();
  }
}
