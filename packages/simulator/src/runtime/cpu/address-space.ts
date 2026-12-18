import {
  CpuIrSessionBuilder,
  isSupportedInlineMmioFragment,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_INVALID_TAG,
  TLB_META_EXECUTABLE,
  TLB_META_OFF,
  TLB_META_RAM,
  TLB_META_WATCH_R,
  TLB_META_WATCH_W,
  TLB_META_WRITABLE,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  type CpuArenaLayout,
  type CpuArenaViews,
  type CpuMmioProfile,
  type CpuSpaceLayout,
  type CpuSpaceSpec,
} from '@mica-js/compiler';
import type {
  CpuAddressSpace,
  CpuAddressSpaceOptions,
  CpuMemoryMapRange,
  CpuMmioMapRange,
  CpuWatchpoint,
} from '../../types';
import type { Instance, InstanceBoard } from '../instance';
import { dataObject, identity, integer, nonnegative } from '../../values';

interface MappedMemoryRegion {
  readonly base: number;
  readonly end: number;
  readonly size: number;
  readonly memory: string;
  readonly offset: number;
  readonly writable: boolean;
  readonly executable: boolean;
  readonly onWrite?: CpuMemoryMapRange['onWrite'] | undefined;
  arenaOffset: number;
}

interface MappedMmioRegion {
  readonly base: number;
  readonly end: number;
  readonly size: number;
  readonly read: CpuMmioMapRange['read'];
  readonly write: CpuMmioMapRange['write'];
  readonly emitReadStatic?: CpuMmioMapRange['emitReadStatic'] | undefined;
  readonly emitWriteStatic?: CpuMmioMapRange['emitWriteStatic'] | undefined;
}

interface MmioIcSlot {
  readonly addr: number;
  readonly width: 1 | 2 | 4;
  hits: number;
  compiled: boolean;
  failed: boolean;
  profile?: CpuMmioProfile | undefined;
}

interface MmioIcSiteTracker {
  readonly slots: MmioIcSlot[];
  megamorphic: boolean;
}

const IC_PROMOTE_THRESHOLD = 16;
const MAX_IC_SLOTS_PER_SITE = 4;

export interface CpuSpaceSlowHost {
  readonly layout: CpuArenaLayout;
  readonly views: CpuArenaViews;
  readonly coreIndex: number;
  readonly endianness: 'little' | 'big';
  readonly pc: number;
  readonly checkWatchpoint: (
    spaceName: string,
    addr: number,
    width: number,
    isWrite: boolean,
  ) => void;
  readonly onExecutableWrite: (memory: string, offset: number, size: number) => void;
  readonly onMmioICPromoted: (pc: number, profile: CpuMmioProfile) => void;
  readonly onExternalMmioEffect: (isWrite: boolean) => void;
}

export class CpuAddressSpaceImpl implements CpuAddressSpace {
  readonly name: string;
  readonly addressBits: 8 | 16 | 24 | 32;
  readonly pageBits: number;
  readonly pageSize: number;
  readonly unmapped: 'zero' | 'fault';
  readonly addressLimit: number;
  readonly addressMask: number;

  readonly memRanges: MappedMemoryRegion[] = [];
  readonly mmioRanges: MappedMmioRegion[] = [];
  readonly watchpoints: CpuWatchpoint[] = [];

  spaceLayout?: CpuSpaceLayout | undefined;
  private arenaLayout?: CpuArenaLayout | undefined;
  private views?: CpuArenaViews | undefined;
  disposed = false;

  private readonly icTrackers = new Map<number, MmioIcSiteTracker>();
  private readonly scratchIcBuilder = new CpuIrSessionBuilder();
  private readonly executedPages = new Set<number>();
  private readonly executedWritableMemories = new Set<string>();

  constructor(
    readonly owner: Instance,
    readonly board: InstanceBoard,
    options: CpuAddressSpaceOptions,
  ) {
    try {
      dataObject(options, ['name', 'addressBits', 'pageBits', 'unmapped']);
    } catch (cause) {
      throw board.error('INVALID_CONFIGURATION', 'Invalid CpuAddressSpaceOptions', owner, cause);
    }
    this.name = identity(options.name);
    if (
      options.addressBits !== 8 &&
      options.addressBits !== 16 &&
      options.addressBits !== 24 &&
      options.addressBits !== 32
    ) {
      throw board.error(
        'INVALID_CONFIGURATION',
        `Invalid addressBits ${String(options.addressBits)}`,
        owner,
      );
    }
    this.addressBits = options.addressBits;
    this.addressLimit = Math.pow(2, this.addressBits);
    this.addressMask = this.addressBits === 32 ? 0xffff_ffff : (this.addressLimit - 1) >>> 0;

    const defaultPageBits = Math.min(12, this.addressBits);
    const pageBits =
      options.pageBits !== undefined ? integer(options.pageBits, 'pageBits') : defaultPageBits;
    if (pageBits < 8 || pageBits > 16 || pageBits > this.addressBits) {
      throw board.error('INVALID_CONFIGURATION', `Invalid pageBits ${pageBits}`, owner);
    }
    this.pageBits = pageBits;
    this.pageSize = 1 << pageBits;

    const unmapped = options.unmapped ?? 'zero';
    if (unmapped !== 'zero' && unmapped !== 'fault') {
      throw board.error(
        'INVALID_CONFIGURATION',
        `Invalid unmapped policy ${String(unmapped)}`,
        owner,
      );
    }
    this.unmapped = unmapped;
  }

  private assertInitializePhase(): void {
    this.board.assertCallAllowed(this.owner);
    if (this.disposed) {
      throw this.board.error(
        'OBJECT_DISPOSED',
        `CpuAddressSpace "${this.name}" is disposed`,
        this.owner,
      );
    }
    if (this.board.phase !== 'initialize' || this.board.current !== this.owner) {
      throw this.board.error(
        'INVALID_CALL_STATE',
        'Address space mapping is initialization-only',
        this.owner,
      );
    }
  }

  private checkNoOverlap(base: number, size: number): void {
    const end = base + size;
    if (end > this.addressLimit) {
      throw this.board.error(
        'INVALID_BINDING',
        `Range [0x${base.toString(16)}, 0x${end.toString(16)}) exceeds ${this.addressBits}-bit space "${this.name}"`,
        this.owner,
      );
    }
    for (const r of this.memRanges) {
      if (base < r.end && r.base < end) {
        throw this.board.error(
          'INVALID_BINDING',
          `Overlapping ranges in address space "${this.name}"`,
          this.owner,
        );
      }
    }
    for (const r of this.mmioRanges) {
      if (base < r.end && r.base < end) {
        throw this.board.error(
          'INVALID_BINDING',
          `Overlapping ranges in address space "${this.name}"`,
          this.owner,
        );
      }
    }
  }

  mapMemory(range: CpuMemoryMapRange): void {
    this.assertInitializePhase();
    try {
      dataObject(range, ['base', 'size', 'memory', 'offset', 'writable', 'executable', 'onWrite']);
    } catch (cause) {
      throw this.board.error('INVALID_BINDING', 'Invalid CpuMemoryMapRange', this.owner, cause);
    }
    const base = nonnegative(range.base, 'base');
    const size = integer(range.size, 'size');
    if (size <= 0)
      throw this.board.error('INVALID_BINDING', 'Memory range size must be positive', this.owner);
    const memory = identity(range.memory);
    const memLen = this.owner.memories.get(memory)?.length;
    if (memLen === undefined) {
      throw this.board.error('INVALID_BINDING', `Unknown memory "${memory}"`, this.owner);
    }
    const offset = range.offset !== undefined ? nonnegative(range.offset, 'offset') : 0;
    if (offset > memLen || size > memLen - offset) {
      throw this.board.error(
        'INVALID_BINDING',
        `Memory range offset+size exceeds "${memory}"`,
        this.owner,
      );
    }
    const writable = range.writable ?? true;
    const executable = range.executable ?? false;
    if (typeof writable !== 'boolean' || typeof executable !== 'boolean') {
      throw this.board.error(
        'INVALID_BINDING',
        'writable and executable must be booleans',
        this.owner,
      );
    }
    if (range.onWrite !== undefined && typeof range.onWrite !== 'function') {
      throw this.board.error('INVALID_BINDING', 'onWrite must be a function', this.owner);
    }
    this.checkNoOverlap(base, size);
    this.memRanges.push({
      base,
      end: base + size,
      size,
      memory,
      offset,
      writable,
      executable,
      ...(range.onWrite !== undefined ? { onWrite: range.onWrite } : {}),
      arenaOffset: -1,
    });
  }

  mapMmio(range: CpuMmioMapRange): void {
    this.assertInitializePhase();
    try {
      dataObject(range, ['base', 'size', 'read', 'write', 'emitReadStatic', 'emitWriteStatic']);
    } catch (cause) {
      throw this.board.error('INVALID_BINDING', 'Invalid CpuMmioMapRange', this.owner, cause);
    }
    const base = nonnegative(range.base, 'base');
    const size = integer(range.size, 'size');
    if (size <= 0)
      throw this.board.error('INVALID_BINDING', 'MMIO range size must be positive', this.owner);
    if (typeof range.read !== 'function' || typeof range.write !== 'function') {
      throw this.board.error(
        'INVALID_BINDING',
        'MMIO range requires read and write callbacks',
        this.owner,
      );
    }
    if (range.emitReadStatic !== undefined && typeof range.emitReadStatic !== 'function') {
      throw this.board.error('INVALID_BINDING', 'emitReadStatic must be a function', this.owner);
    }
    if (range.emitWriteStatic !== undefined && typeof range.emitWriteStatic !== 'function') {
      throw this.board.error('INVALID_BINDING', 'emitWriteStatic must be a function', this.owner);
    }
    this.checkNoOverlap(base, size);
    this.mmioRanges.push({
      base,
      end: base + size,
      size,
      read: range.read,
      write: range.write,
      emitReadStatic: range.emitReadStatic,
      emitWriteStatic: range.emitWriteStatic,
    });
  }

  toSpaceSpec(): CpuSpaceSpec {
    const canDirect =
      this.addressBits <= 16 &&
      this.mmioRanges.length === 0 &&
      this.memRanges.length === 1 &&
      this.memRanges[0]!.base === 0 &&
      this.memRanges[0]!.offset === 0 &&
      this.memRanges[0]!.size === this.addressLimit;

    return {
      name: this.name,
      addressBits: this.addressBits,
      pageBits: this.pageBits,
      unmapped: this.unmapped,
      ...(canDirect
        ? {
            directSlice: {
              memory: this.memRanges[0]!.memory,
              offset: this.memRanges[0]!.offset,
              size: this.memRanges[0]!.size,
              writable: this.memRanges[0]!.writable,
              executable: this.memRanges[0]!.executable,
            },
          }
        : {}),
      ...(this.memRanges.length > 0
        ? {
            staticRanges: this.memRanges.map((r) => ({
              base: r.base,
              size: r.size,
              memory: r.memory,
              offset: r.offset,
              writable: r.writable,
              executable: r.executable,
            })),
          }
        : {}),
    };
  }

  hasExecutableMemory(memoryName: string): boolean {
    return this.memRanges.some((r) => r.memory === memoryName && r.executable);
  }

  touchesExecutedPage(addr: number, byteLength: number): boolean {
    if (this.executedPages.size === 0 || byteLength <= 0) return false;
    const pSize = this.pageSize;
    const pMask = ~(pSize - 1);
    const firstPage = (addr & pMask) >>> 0;
    const lastPage = ((addr + byteLength - 1) & pMask) >>> 0;
    for (let page = firstPage; page <= lastPage; page = (page + pSize) >>> 0) {
      if (this.executedPages.has(page)) return true;
      if (page + pSize < page) break;
    }
    return false;
  }

  /**
   * Marks guest pages overlapping `(memoryName, memOffset, byteLength)` in any writable+executable
   * mapping as containing decoded code: poisons their Soft-TLB write tags so subsequent stores
   * trap into `slowWrite` -> `onExecutableWrite` for exact SMC invalidation.
   * Returns `true` if `memoryName` became executed for the first time in this space.
   */
  markExecutedMemoryRange(memoryName: string, memOffset: number, byteLength: number): boolean {
    if (byteLength <= 0) return false;
    const reqEnd = memOffset + byteLength;
    const pSize = this.pageSize;
    const pMask = ~(pSize - 1);
    const sl = this.spaceLayout;
    const views = this.views;
    let matched = false;
    for (const r of this.memRanges) {
      if (r.memory !== memoryName || !r.writable || !r.executable) continue;
      const rEnd = r.offset + r.size;
      const ovStart = Math.max(memOffset, r.offset);
      const ovEnd = Math.min(reqEnd, rEnd);
      if (ovStart >= ovEnd) continue;
      matched = true;
      const addrStart = (r.base + (ovStart - r.offset)) >>> 0;
      const addrLast = (r.base + (ovEnd - r.offset) - 1) >>> 0;
      const firstPage = (addrStart & pMask) >>> 0;
      const lastPage = (addrLast & pMask) >>> 0;
      for (let page = firstPage; page <= lastPage; page = (page + pSize) >>> 0) {
        if (!this.executedPages.has(page)) {
          this.executedPages.add(page);
          if (sl !== undefined && views !== undefined && !sl.directMode) {
            const slotIdx = (page >>> this.pageBits) & (sl.tlbEntries - 1);
            const entryOff = sl.tlbOffset + slotIdx * TLB_ENTRY_STRIDE;
            if (views.u32[(entryOff + TLB_WRITE_TAG_OFF) >>> 2] === page) {
              views.u32[(entryOff + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
            }
          }
        }
        if (page + pSize < page) break;
      }
    }
    if (!matched) return false;
    if (this.executedWritableMemories.has(memoryName)) return false;
    this.executedWritableMemories.add(memoryName);
    return true;
  }

  resetExecutedWritableTracking(): void {
    if (this.executedPages.size === 0 && this.executedWritableMemories.size === 0) return;
    this.executedPages.clear();
    this.executedWritableMemories.clear();
    this.rebuildSoftTlb();
  }

  bindArena(layout: CpuArenaLayout, views: CpuArenaViews): void {
    this.arenaLayout = layout;
    this.views = views;
    this.spaceLayout = layout.spaceByName.get(this.name)!;
    for (const r of this.memRanges) {
      r.arenaOffset = layout.memoryByName.get(r.memory)!.arenaOffset + r.offset;
    }
    this.rebuildSoftTlb();
  }

  setWatchpoints(watchpoints: readonly CpuWatchpoint[]): void {
    this.watchpoints.length = 0;
    for (const wp of watchpoints) {
      if (wp.space === this.name) this.watchpoints.push(wp);
    }
    this.rebuildSoftTlb();
  }

  private hasWatchpointInPage(
    pageBase: number,
    pageEnd: number,
  ): { read: boolean; write: boolean } {
    let read = false;
    let write = false;
    for (const wp of this.watchpoints) {
      const wpEnd = wp.base + wp.size;
      if (wp.base < pageEnd && pageBase < wpEnd) {
        if (wp.access === 'read' || wp.access === 'read-write') read = true;
        if (wp.access === 'write' || wp.access === 'read-write') write = true;
      }
    }
    return { read, write };
  }

  private hasMmioInPage(pageBase: number, pageEnd: number): boolean {
    for (const m of this.mmioRanges) {
      if (m.base < pageEnd && pageBase < m.end) return true;
    }
    return false;
  }

  rebuildSoftTlb(): void {
    const sl = this.spaceLayout;
    const views = this.views;
    if (sl === undefined || views === undefined) return;
    if (sl.directMode) {
      // If watchpoints were set on a small direct space, disable direct mode flag on layout
      // at debug time or leave watchpoints enforced via CpuSpaceLayout?
      // Wait: Wasm directMode reads RAM without TLB check! When watchpoints are active,
      // CpuDebugController forces Tier-0 / single-insn or re-routes? Look: in debug.ts we run Tier-0
      // with watchpoint check when watchpoints.length > 0! Let's handle watchpoint checks in debug mode
      // AND invalidate/poison Soft-TLB tags for 32-bit spaces so Wasm still runs at full speed on unwatched pages!
      return;
    }

    const mask = sl.tlbEntries - 1;
    for (let i = 0; i < sl.tlbEntries; i++) {
      const off = sl.tlbOffset + i * TLB_ENTRY_STRIDE;
      views.u32[(off + TLB_READ_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
      views.u32[(off + TLB_WRITE_TAG_OFF) >>> 2] = TLB_INVALID_TAG;
      views.i32[(off + TLB_ARENA_DELTA_OFF) >>> 2] = 0;
      views.u32[(off + TLB_META_OFF) >>> 2] = 0;
    }

    const pSize = this.pageSize;
    for (const r of this.memRanges) {
      const firstPage = (Math.ceil(r.base / pSize) * pSize) >>> 0;
      const lastPageEnd = (Math.floor(r.end / pSize) * pSize) >>> 0;
      let populated = 0;
      for (
        let pageBase = firstPage;
        pageBase < lastPageEnd && populated < sl.tlbEntries;
        pageBase += pSize
      ) {
        const pageEnd = pageBase + pSize;
        if (this.hasMmioInPage(pageBase, pageEnd)) continue;
        const watch = this.hasWatchpointInPage(pageBase, pageEnd);
        const slotIdx = (pageBase >>> this.pageBits) & mask;
        const entryOff = sl.tlbOffset + slotIdx * TLB_ENTRY_STRIDE;
        // Skip if already occupied by an earlier/hotter range (on-demand miss will refill on use)
        if (views.u32[(entryOff + TLB_READ_TAG_OFF) >>> 2] !== TLB_INVALID_TAG) continue;

        const readTag = watch.read ? TLB_INVALID_TAG : pageBase >>> 0;
        const execWriteProtected = r.executable && this.executedPages.has(pageBase >>> 0);
        const writeTag =
          r.writable && !execWriteProtected && !watch.write ? pageBase >>> 0 : TLB_INVALID_TAG;
        const delta = (r.arenaOffset + (pageBase - r.base) - pageBase) | 0;
        let meta = TLB_META_RAM;
        if (r.writable) meta |= TLB_META_WRITABLE;
        if (r.executable) meta |= TLB_META_EXECUTABLE;
        if (watch.read) meta |= TLB_META_WATCH_R;
        if (watch.write) meta |= TLB_META_WATCH_W;

        views.u32[(entryOff + TLB_READ_TAG_OFF) >>> 2] = readTag;
        views.u32[(entryOff + TLB_WRITE_TAG_OFF) >>> 2] = writeTag;
        views.i32[(entryOff + TLB_ARENA_DELTA_OFF) >>> 2] = delta;
        views.u32[(entryOff + TLB_META_OFF) >>> 2] = meta;
        populated++;
      }
    }
  }

  private tryPopulatePageTlb(pageBase: number, r: MappedMemoryRegion): void {
    const sl = this.spaceLayout;
    const views = this.views;
    if (sl === undefined || views === undefined || sl.directMode) return;
    const pageEnd = pageBase + this.pageSize;
    if (pageBase < r.base || pageEnd > r.end) return;
    if (this.hasMmioInPage(pageBase, pageEnd)) return;
    const watch = this.hasWatchpointInPage(pageBase, pageEnd);
    const slotIdx = (pageBase >>> this.pageBits) & (sl.tlbEntries - 1);
    const entryOff = sl.tlbOffset + slotIdx * TLB_ENTRY_STRIDE;

    const readTag = watch.read ? TLB_INVALID_TAG : pageBase >>> 0;
    const execWriteProtected = r.executable && this.executedPages.has(pageBase >>> 0);
    const writeTag =
      r.writable && !execWriteProtected && !watch.write ? pageBase >>> 0 : TLB_INVALID_TAG;
    const delta = (r.arenaOffset + (pageBase - r.base) - pageBase) | 0;
    let meta = TLB_META_RAM;
    if (r.writable) meta |= TLB_META_WRITABLE;
    if (r.executable) meta |= TLB_META_EXECUTABLE;
    if (watch.read) meta |= TLB_META_WATCH_R;
    if (watch.write) meta |= TLB_META_WATCH_W;

    views.u32[(entryOff + TLB_READ_TAG_OFF) >>> 2] = readTag;
    views.u32[(entryOff + TLB_WRITE_TAG_OFF) >>> 2] = writeTag;
    views.i32[(entryOff + TLB_ARENA_DELTA_OFF) >>> 2] = delta;
    views.u32[(entryOff + TLB_META_OFF) >>> 2] = meta;
  }

  findMemRange(addr: number, width: number): MappedMemoryRegion | undefined {
    const end = addr + width;
    for (const r of this.memRanges) {
      if (addr >= r.base && end <= r.end) return r;
    }
    return undefined;
  }

  findMmioRange(addr: number, width: number): MappedMmioRegion | undefined {
    const end = addr + width;
    for (const r of this.mmioRanges) {
      if (addr >= r.base && end <= r.end) return r;
    }
    return undefined;
  }

  resolveCodeWindow(pc: number):
    | {
        readonly bytes: Uint8Array;
        readonly base: number;
        readonly limit: number;
        readonly range: MappedMemoryRegion;
      }
    | undefined {
    const addr = (pc & this.addressMask) >>> 0;
    for (const r of this.memRanges) {
      if (r.executable && addr >= r.base && addr < r.end) {
        const bytes =
          this.views !== undefined && r.arenaOffset >= 0
            ? new Uint8Array(this.views.buffer, r.arenaOffset, r.size)
            : this.owner.memories.get(r.memory)!.subarray(r.offset, r.offset + r.size);
        return { bytes, base: r.base, limit: r.end, range: r };
      }
    }
    return undefined;
  }

  slowRead(
    addrU: number,
    width: 1 | 2 | 4 | 8,
    signed: boolean,
    host: CpuSpaceSlowHost,
  ): number | bigint {
    const addr = (addrU & this.addressMask) >>> 0;
    host.checkWatchpoint(this.name, addr, width, false);

    const mem = this.findMemRange(addr, width);
    if (mem !== undefined) {
      const off = mem.arenaOffset + (addr - mem.base);
      const little = host.endianness === 'little';
      this.tryPopulatePageTlb((addr & ~(this.pageSize - 1)) >>> 0, mem);
      if (width === 1) return signed ? host.views.i8[off]! : host.views.u8[off]!;
      if (width === 2)
        return signed ? host.views.dv.getInt16(off, little) : host.views.dv.getUint16(off, little);
      if (width === 4) return host.views.dv.getInt32(off, little);
      return host.views.dv.getBigInt64(off, little);
    }

    const mmio = this.findMmioRange(addr, width);
    if (mmio !== undefined) {
      if (width === 8) {
        let lo: number;
        let hi: number;
        if (host.endianness === 'big') {
          hi = mmio.read(addr, 4) >>> 0;
          lo = mmio.read((addr + 4) >>> 0, 4) >>> 0;
        } else {
          lo = mmio.read(addr, 4) >>> 0;
          hi = mmio.read((addr + 4) >>> 0, 4) >>> 0;
        }
        host.onExternalMmioEffect(false);
        return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo));
      }
      const raw = mmio.read(addr, width);
      host.onExternalMmioEffect(false);
      if (width < 4) {
        const mask = width === 1 ? 0xff : 0xffff;
        let v = raw & mask;
        if (signed) {
          const shift = width === 1 ? 24 : 16;
          v = (v << shift) >> shift;
        }
        this.recordMmioAccess(mmio, addr, width, false, host);
        return v;
      }
      this.recordMmioAccess(mmio, addr, width, false, host);
      return raw | 0;
    }

    if (this.unmapped === 'fault') {
      throw this.board.error(
        'MODEL_EXECUTION_FAILED',
        `Unmapped ${width}-byte read at 0x${addr.toString(16)} in space "${this.name}"`,
        this.owner,
      );
    }
    return width === 8 ? 0n : 0;
  }

  slowWrite(
    addrU: number,
    width: 1 | 2 | 4 | 8,
    value: number | bigint,
    host: CpuSpaceSlowHost,
  ): void {
    const addr = (addrU & this.addressMask) >>> 0;
    host.checkWatchpoint(this.name, addr, width, true);

    const mem = this.findMemRange(addr, width);
    if (mem !== undefined) {
      if (!mem.writable) {
        if (mem.onWrite !== undefined) {
          if (width === 8) {
            const lo = Number(BigInt.asUintN(32, value as bigint)) >>> 0;
            const hi = Number(BigInt.asUintN(32, (value as bigint) >> 32n)) >>> 0;
            if (host.endianness === 'big') {
              mem.onWrite(addr, hi, 4);
              mem.onWrite((addr + 4) >>> 0, lo, 4);
            } else {
              mem.onWrite(addr, lo, 4);
              mem.onWrite((addr + 4) >>> 0, hi, 4);
            }
          } else {
            mem.onWrite(addr, (value as number) >>> 0, width);
          }
          host.onExternalMmioEffect(true);
          if (mem.executable) {
            const memOff = mem.offset + (addr - mem.base);
            host.onExecutableWrite(mem.memory, memOff, width);
          }
          return;
        }
        if (this.unmapped === 'fault') {
          throw this.board.error(
            'MODEL_EXECUTION_FAILED',
            `Read-only ${width}-byte write at 0x${addr.toString(16)} in space "${this.name}"`,
            this.owner,
          );
        }
        return;
      }
      const off = mem.arenaOffset + (addr - mem.base);
      const little = host.endianness === 'little';
      if (width === 1) host.views.u8[off] = (value as number) & 0xff;
      else if (width === 2) host.views.dv.setUint16(off, (value as number) & 0xffff, little);
      else if (width === 4) host.views.dv.setInt32(off, (value as number) | 0, little);
      else host.views.dv.setBigInt64(off, value as bigint, little);

      if (mem.executable && this.touchesExecutedPage(addr, width)) {
        const memOff = mem.offset + (addr - mem.base);
        host.onExecutableWrite(mem.memory, memOff, width);
      } else {
        this.tryPopulatePageTlb((addr & ~(this.pageSize - 1)) >>> 0, mem);
      }
      return;
    }

    const mmio = this.findMmioRange(addr, width);
    if (mmio !== undefined) {
      if (width === 8) {
        const bi = value as bigint;
        const lo = Number(BigInt.asUintN(32, bi)) >>> 0;
        const hi = Number(BigInt.asUintN(32, bi >> 32n)) >>> 0;
        if (host.endianness === 'big') {
          mmio.write(addr, 4, hi);
          mmio.write((addr + 4) >>> 0, 4, lo);
        } else {
          mmio.write(addr, 4, lo);
          mmio.write((addr + 4) >>> 0, 4, hi);
        }
        host.onExternalMmioEffect(true);
        return;
      }
      mmio.write(addr, width, (value as number) >>> 0);
      host.onExternalMmioEffect(true);
      this.recordMmioAccess(mmio, addr, width, true, host);
      return;
    }

    if (this.unmapped === 'fault') {
      throw this.board.error(
        'MODEL_EXECUTION_FAILED',
        `Unmapped ${width}-byte write at 0x${addr.toString(16)} in space "${this.name}"`,
        this.owner,
      );
    }
  }

  private recordMmioAccess(
    mmio: MappedMmioRegion,
    addr: number,
    width: 1 | 2 | 4,
    isWrite: boolean,
    host: CpuSpaceSlowHost,
  ): void {
    const fn = isWrite ? mmio.emitWriteStatic : mmio.emitReadStatic;
    if (fn === undefined) return;
    const sitePc = host.pc >>> 0;
    const key = sitePc * 2 + (isWrite ? 1 : 0);
    let tracker = this.icTrackers.get(key);
    if (tracker === undefined) {
      if (this.icTrackers.size >= 512) return;
      tracker = {
        slots: [{ addr, width, hits: 1, compiled: false, failed: false }],
        megamorphic: false,
      };
      this.icTrackers.set(key, tracker);
      return;
    }
    if (tracker.megamorphic) return;
    const slots = tracker.slots;
    let slot: MmioIcSlot | undefined;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      if (s.addr === addr && s.width === width) {
        slot = s;
        break;
      }
    }
    if (slot === undefined) {
      if (slots.length >= MAX_IC_SLOTS_PER_SITE) {
        tracker.megamorphic = true;
        return;
      }
      slots.push({ addr, width, hits: 1, compiled: false, failed: false });
      return;
    }
    if (slot.compiled || slot.failed) return;
    slot.hits++;
    if (slot.hits >= IC_PROMOTE_THRESHOLD) {
      slot.compiled = true;
      try {
        this.scratchIcBuilder.resetForBlock(host.layout, host.coreIndex);
        const addrVal = this.scratchIcBuilder.constI32(addr | 0);
        let dataValId = -1;
        let resultValId = -1;
        if (isWrite) {
          // Placeholder i32 argument passed at index dataValId
          const dataVal = this.scratchIcBuilder.constI32(0);
          dataValId = dataVal.id;
          const ok = mmio.emitWriteStatic!(this.scratchIcBuilder, addr, width, dataVal);
          if (!ok) {
            slot.failed = true;
            return;
          }
        } else {
          const res = mmio.emitReadStatic!(this.scratchIcBuilder, addr, width);
          if (res === undefined) {
            slot.failed = true;
            return;
          }
          resultValId = res.id;
        }
        const snap = this.scratchIcBuilder.snapshotInlineFragment();
        const inline: NonNullable<CpuMmioProfile['inline']> = {
          tape: snap.tape,
          valKinds: snap.valKinds,
          f64Pool: snap.f64Pool,
          addrValId: addrVal.id,
          dataValId,
          resultValId,
        };
        if (!isSupportedInlineMmioFragment(host.layout, inline, isWrite)) {
          slot.failed = true;
          return;
        }
        const profile: CpuMmioProfile = {
          addr,
          spaceIndex: this.spaceLayout!.index,
          width,
          isWrite,
          sitePc,
          inline,
        };
        slot.profile = profile;
        host.onMmioICPromoted(sitePc, profile);
      } catch {
        slot.failed = true;
      }
    }
  }

  memFill(
    startAddrU: number,
    width: number,
    count: number,
    value: number,
    host: CpuSpaceSlowHost,
  ): number {
    const startAddr = (startAddrU & this.addressMask) >>> 0;
    const mem = this.findMemRange(startAddr, width);
    if (mem === undefined || !mem.writable) return 0;

    const availElems = Math.floor((mem.end - startAddr) / width);
    const done = Math.min(count, availElems);
    if (done <= 0) return 0;

    // Abort if range touches any executed writable+executable page (SMC) or active write watchpoint
    const fillEnd = startAddr + done * width;
    if (mem.executable && this.touchesExecutedPage(startAddr, fillEnd - startAddr)) {
      return 0;
    }
    for (const wp of this.watchpoints) {
      if (wp.access === 'read') continue;
      if (wp.base < fillEnd && startAddr < wp.base + wp.size) {
        return 0;
      }
    }

    const baseOff = mem.arenaOffset + (startAddr - mem.base);
    if (width === 1) {
      host.views.u8.fill(value & 0xff, baseOff, baseOff + done);
    } else if (width === 2) {
      const v16 = value & 0xffff;
      if ((baseOff & 1) === 0 && host.endianness === 'little') {
        const startIdx = baseOff >>> 1;
        host.views.u16.fill(v16, startIdx, startIdx + done);
      } else {
        const little = host.endianness === 'little';
        for (let i = 0; i < done; i++) host.views.dv.setUint16(baseOff + i * 2, v16, little);
      }
    } else if (width === 4) {
      const v32 = value >>> 0;
      if ((baseOff & 3) === 0 && host.endianness === 'little') {
        const startIdx = baseOff >>> 2;
        host.views.u32.fill(v32, startIdx, startIdx + done);
      } else {
        const little = host.endianness === 'little';
        for (let i = 0; i < done; i++) host.views.dv.setUint32(baseOff + i * 4, v32, little);
      }
    } else {
      return 0;
    }
    return done;
  }

  memCopy(
    srcAddrU: number,
    dstSpace: CpuAddressSpaceImpl,
    dstAddrU: number,
    width: number,
    count: number,
    step: number,
    host: CpuSpaceSlowHost,
  ): number {
    if (count <= 0 || (width !== 1 && width !== 2 && width !== 4)) return 0;
    const absStep = Math.abs(step);
    if (absStep < width) return 0;

    const srcStart = (srcAddrU & this.addressMask) >>> 0;
    const dstStart = (dstAddrU & dstSpace.addressMask) >>> 0;

    const srcMem = this.findMemRange(srcStart, width);
    const dstMem = dstSpace.findMemRange(dstStart, width);
    if (
      srcMem === undefined ||
      dstMem === undefined ||
      !dstMem.writable ||
      dstMem.onWrite !== undefined ||
      srcMem.arenaOffset < 0 ||
      dstMem.arenaOffset < 0
    ) {
      return 0;
    }

    const availSrc =
      step > 0
        ? 1 + Math.floor((srcMem.end - srcStart - width) / step)
        : 1 + Math.floor((srcStart - srcMem.base) / absStep);
    const availDst =
      step > 0
        ? 1 + Math.floor((dstMem.end - dstStart - width) / step)
        : 1 + Math.floor((dstStart - dstMem.base) / absStep);
    const done = Math.min(count, availSrc, availDst);
    if (done <= 0) return 0;

    const span = (done - 1) * absStep;
    const srcMin = step > 0 ? srcStart : srcStart - span;
    const srcMax = (step > 0 ? srcStart + span : srcStart) + width;
    const dstMin = step > 0 ? dstStart : dstStart - span;
    const dstMax = (step > 0 ? dstStart + span : dstStart) + width;
    if (dstMem.executable && dstSpace.touchesExecutedPage(dstMin, dstMax - dstMin)) {
      return 0;
    }

    for (const wp of this.watchpoints) {
      if (wp.access === 'write') continue;
      if (wp.base < srcMax && srcMin < wp.base + wp.size) {
        return 0;
      }
    }
    for (const wp of dstSpace.watchpoints) {
      if (wp.access === 'read') continue;
      if (wp.base < dstMax && dstMin < wp.base + wp.size) {
        return 0;
      }
    }

    const srcArenaStart = srcMem.arenaOffset + (srcStart - srcMem.base);
    const dstArenaStart = dstMem.arenaOffset + (dstStart - dstMem.base);
    const srcArenaMin = srcMem.arenaOffset + (srcMin - srcMem.base);
    const srcArenaMax = srcMem.arenaOffset + (srcMax - srcMem.base);
    const dstArenaMin = dstMem.arenaOffset + (dstMin - dstMem.base);
    const dstArenaMax = dstMem.arenaOffset + (dstMax - dstMem.base);

    const overlaps = srcArenaMin < dstArenaMax && dstArenaMin < srcArenaMax;
    if (overlaps) {
      if (srcArenaStart === dstArenaStart) return done;
      if (step > 0 && dstArenaStart > srcArenaStart) return 0;
      if (step < 0 && dstArenaStart < srcArenaStart) return 0;
    }

    if (step === width) {
      host.views.u8.copyWithin(dstArenaStart, srcArenaStart, srcArenaStart + done * width);
    } else if (step === -width) {
      host.views.u8.copyWithin(dstArenaMin, srcArenaMin, srcArenaMax);
    } else if (width === 1) {
      const u8 = host.views.u8;
      for (let i = 0; i < done; i++) {
        u8[dstArenaStart + i * step] = u8[srcArenaStart + i * step]!;
      }
    } else if (width === 2) {
      const dv = host.views.dv;
      for (let i = 0; i < done; i++) {
        const off = i * step;
        dv.setUint16(dstArenaStart + off, dv.getUint16(srcArenaStart + off, true), true);
      }
    } else {
      const dv = host.views.dv;
      for (let i = 0; i < done; i++) {
        const off = i * step;
        dv.setInt32(dstArenaStart + off, dv.getInt32(srcArenaStart + off, true), true);
      }
    }
    return done;
  }

  debugRead(address: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      const addr = ((address + i) & this.addressMask) >>> 0;
      for (const r of this.memRanges) {
        if (addr >= r.base && addr < r.end) {
          const bytes =
            this.views !== undefined && r.arenaOffset >= 0
              ? this.views.u8
              : this.owner.memories.get(r.memory)!;
          const off =
            (this.views !== undefined && r.arenaOffset >= 0 ? r.arenaOffset : r.offset) +
            (addr - r.base);
          out[i] = bytes[off]!;
          break;
        }
      }
    }
    return out;
  }

  dispose(): void {
    this.disposed = true;
    this.icTrackers.clear();
  }
}
