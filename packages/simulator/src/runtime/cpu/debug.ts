import type { CpuDebugController, CpuDisassembledInstruction, CpuWatchpoint } from '../../types';
import { dataObject, identity, nonnegative } from '../../values';
import type { Instance, InstanceBoard } from '../instance';
import type { CpuCoreImpl } from './core';

const MAX_DEBUG_MEMORY_READ = 1_048_576;
const MAX_DISASSEMBLE_COUNT = 4096;

export interface CpuDebugState {
  breakpoints: Set<number>;
  watchpoints: CpuWatchpoint[];
  trapFilters: Set<string>;
  stepMode: 'continue' | 'instruction';
  bypass:
    | { readonly kind: 'breakpoint'; readonly pc: number }
    | { readonly kind: 'watchpoint'; readonly pc: number }
    | { readonly kind: 'exception'; readonly pc: number; readonly filter: string }
    | undefined;
  stepArmed: boolean;
  halted: boolean;
  active: boolean;
}

export function createCpuDebugState(): CpuDebugState {
  return {
    breakpoints: new Set<number>(),
    watchpoints: [],
    trapFilters: new Set<string>(),
    stepMode: 'continue',
    bypass: undefined,
    stepArmed: false,
    halted: false,
    active: false,
  };
}

function recomputeActive(state: CpuDebugState): void {
  state.active =
    state.breakpoints.size > 0 ||
    state.watchpoints.length > 0 ||
    state.trapFilters.size > 0 ||
    state.stepMode === 'instruction' ||
    state.bypass !== undefined;
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

export class CpuDebugControllerImpl implements CpuDebugController {
  constructor(
    private readonly board: InstanceBoard,
    private readonly owner: Instance,
    private readonly core: CpuCoreImpl,
  ) {}

  get halted(): boolean {
    this.board.assertAlive(this.owner);
    return this.core.debugState.halted;
  }

  get pc(): number {
    this.board.assertAlive(this.owner);
    return this.core.readPc();
  }

  setBreakpoints(pcs: ReadonlySet<number>): void {
    this.board.assertCallAllowed(this.owner);
    if (!(pcs instanceof Set)) throw new TypeError('Breakpoints must be a Set');
    const next = new Set<number>();
    for (const pc of pcs) {
      if (typeof pc !== 'number' || !Number.isSafeInteger(pc) || pc < 0) {
        throw new TypeError('Breakpoint PC must be a non-negative safe integer');
      }
      next.add(pc >>> 0);
    }
    const d = this.core.debugState;
    if (sameSet(d.breakpoints, next)) return;
    d.breakpoints = next;
    if (d.bypass?.kind === 'breakpoint' && !next.has(d.bypass.pc)) {
      d.bypass = undefined;
    }
    recomputeActive(d);
    this.core.invalidateBreakpointsOrDebug();
  }

  setWatchpoints(watchpoints: readonly CpuWatchpoint[]): void {
    this.board.assertCallAllowed(this.owner);
    if (!Array.isArray(watchpoints)) throw new TypeError('Watchpoints must be an array');
    const validated: CpuWatchpoint[] = [];
    for (const wp of watchpoints) {
      dataObject(wp, ['space', 'base', 'size', 'access']);
      const spaceName = identity(wp.space);
      const spaceObj =
        this.core.dataSpaces.get(spaceName) ??
        (spaceName === 'code' ? this.core.codeSpace : undefined) ??
        this.core.runtime.spaceByName.get(spaceName);
      if (spaceObj === undefined) {
        throw this.board.error(
          'INVALID_BINDING',
          `Unknown watchpoint space "${spaceName}"`,
          this.owner,
        );
      }
      const base = nonnegative(wp.base, 'watchpoint base');
      const size = nonnegative(wp.size, 'watchpoint size');
      if (size === 0) throw new RangeError('Watchpoint size must be positive');
      if (wp.access !== 'read' && wp.access !== 'write' && wp.access !== 'read-write') {
        throw new TypeError(`Invalid watchpoint access "${String(wp.access)}"`);
      }
      validated.push({ space: spaceObj.name, base, size, access: wp.access });
    }
    const d = this.core.debugState;
    d.watchpoints = validated;
    if (validated.length === 0 && d.bypass?.kind === 'watchpoint') {
      d.bypass = undefined;
    }
    recomputeActive(d);
    for (const space of this.core.runtime.spaces) {
      space.setWatchpoints(validated);
    }
    this.core.invalidateBreakpointsOrDebug();
  }

  setTrapFilters(filters: ReadonlySet<string>): void {
    this.board.assertCallAllowed(this.owner);
    if (!(filters instanceof Set)) throw new TypeError('Trap filters must be a Set');
    const next = new Set<string>();
    for (const filter of filters) {
      if (typeof filter !== 'string' || filter.length === 0) {
        throw new TypeError('Trap filter must be a non-empty string');
      }
      next.add(filter);
    }
    const d = this.core.debugState;
    if (sameSet(d.trapFilters, next)) return;
    d.trapFilters = next;
    if (d.bypass?.kind === 'exception' && !next.has(d.bypass.filter)) {
      d.bypass = undefined;
    }
    recomputeActive(d);
  }

  armStep(mode: 'continue' | 'instruction'): void {
    this.board.assertCallAllowed(this.owner);
    if (mode !== 'continue' && mode !== 'instruction') {
      throw new TypeError('Step mode must be "continue" or "instruction"');
    }
    const d = this.core.debugState;
    const wasSingle = d.stepMode === 'instruction';
    d.stepMode = mode;
    d.stepArmed = false;
    recomputeActive(d);
    if (wasSingle !== (mode === 'instruction')) {
      this.core.invalidateBreakpointsOrDebug();
    }
  }

  halt(): void {
    this.board.assertCallAllowed(this.owner);
    const d = this.core.debugState;
    if (d.halted) return;
    d.halted = true;
    d.stepMode = 'continue';
    d.stepArmed = false;
    recomputeActive(d);
  }

  resume(): void {
    this.board.assertCallAllowed(this.owner);
    const d = this.core.debugState;
    if (!d.halted) return;
    d.halted = false;
    recomputeActive(d);
    if (this.core.localTimePs < this.board.time) {
      this.core.localTimePs = this.board.time;
    }
  }

  readRegisters(): Readonly<Record<string, number | bigint>> {
    this.board.assertDebugInspectAllowed(this.owner);
    const out: Record<string, number | bigint> = {};
    for (const reg of this.core.regSpecs) {
      out[reg.name] = this.core.readReg(reg.name);
    }
    return Object.freeze(out);
  }

  writeRegister(name: string, value: number | bigint): void {
    this.board.assertCallAllowed(this.owner);
    this.core.writeReg(name, value);
  }

  readFlags(): Readonly<Record<string, 0 | 1>> {
    this.board.assertDebugInspectAllowed(this.owner);
    const out: Record<string, 0 | 1> = {};
    for (const flag of this.core.flagSpecs) {
      out[flag.name] = this.core.readFlag(flag.name);
    }
    return Object.freeze(out);
  }

  writeFlag(name: string, value: 0 | 1): void {
    this.board.assertCallAllowed(this.owner);
    this.core.writeFlag(name, value);
  }

  readAddressSpace(space: string, address: number, length: number): Uint8Array {
    this.board.assertDebugInspectAllowed(this.owner);
    const name = identity(space);
    const target =
      (name === 'code' ? this.core.codeSpace : undefined) ??
      this.core.dataSpaces.get(name) ??
      this.core.runtime.spaceByName.get(name);
    if (target === undefined) {
      throw this.board.error('INVALID_BINDING', `Unknown address space "${name}"`, this.owner);
    }
    const addr = nonnegative(address, 'address space address');
    const len = nonnegative(length, 'address space read length');
    if (len > MAX_DEBUG_MEMORY_READ) {
      throw new RangeError(`Debug address space read length exceeds ${MAX_DEBUG_MEMORY_READ}`);
    }
    return target.debugRead(addr, len);
  }

  disassemble(pc: number, count: number): readonly CpuDisassembledInstruction[] {
    this.board.assertDebugInspectAllowed(this.owner);
    let curPc = nonnegative(pc, 'disassemble pc');
    const maxCount = nonnegative(count, 'disassemble count');
    if (maxCount > MAX_DISASSEMBLE_COUNT) {
      throw new RangeError(`Disassemble count exceeds ${MAX_DISASSEMBLE_COUNT}`);
    }
    const out: CpuDisassembledInstruction[] = [];
    const fn = this.core.options.disassemble;
    for (let i = 0; i < maxCount; i++) {
      const maskedPc = (curPc & this.core.codeSpace.addressMask) >>> 0;
      const bytes = this.core.codeSpace.debugRead(maskedPc, 16);
      if (fn !== undefined) {
        const res = fn(maskedPc, bytes);
        const byteLen = Math.max(1, res.byteLength | 0);
        out.push(Object.freeze({ pc: maskedPc, byteLength: byteLen, text: res.text }));
        curPc = (maskedPc + byteLen) >>> 0;
      } else {
        out.push(
          Object.freeze({
            pc: maskedPc,
            byteLength: 2,
            text: `.half 0x${((bytes[0]! | (bytes[1]! << 8)) >>> 0).toString(16).padStart(4, '0')}`,
          }),
        );
        curPc = (maskedPc + 2) >>> 0;
      }
    }
    return Object.freeze(out);
  }
}
