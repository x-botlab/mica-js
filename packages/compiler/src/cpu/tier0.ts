import {
  IR_STRIDE,
  CpuOp,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from './opcodes.js';
import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_DEFERRED_PIN_DIRTY_OFF,
  CCB_EXCL_ADDR_OFF,
  CCB_EXCL_VALID_OFF,
  CCB_EXIT_REASON_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_IRQ_ENABLED_OFF,
  CCB_IRQ_PENDING_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CCB_TRAP_ARG0_OFF,
  CCB_TRAP_ARG1_OFF,
  CCB_TRAP_ID_OFF,
  CCB_TRAP_PC_OFF,
  CPU_ATTN_RESCHED,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_HALT,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_SLEEP,
  CPU_EXIT_TRAP,
  CPU_RUN_HALT,
  CPU_RUN_SLEEP,
  PIN_CONNECTED_AND_LEVEL_OFF,
  PIN_DRIVE_CODE_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_ENTRY_STRIDE,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  type CpuAffineCondOp,
  type CpuArenaLayout,
  type CpuBlock,
  type CpuCoreLayout,
  type CpuLoopFoldPlan,
  type CpuRuntimeCallbacks,
  type CpuSpaceLayout,
} from './types.js';

export interface CpuArenaViews {
  readonly buffer: ArrayBuffer;
  readonly u8: Uint8Array;
  readonly i8: Int8Array;
  readonly u16: Uint16Array;
  readonly i16: Int16Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly f32: Float32Array;
  readonly f64: Float64Array;
  readonly i64: BigInt64Array;
  readonly u64: BigUint64Array;
  readonly dv: DataView;
}

export function createCpuArenaViews(buffer: ArrayBuffer): CpuArenaViews {
  return {
    buffer,
    u8: new Uint8Array(buffer),
    i8: new Int8Array(buffer),
    u16: new Uint16Array(buffer),
    i16: new Int16Array(buffer),
    i32: new Int32Array(buffer),
    u32: new Uint32Array(buffer),
    f32: new Float32Array(buffer),
    f64: new Float64Array(buffer),
    i64: new BigInt64Array(buffer),
    u64: new BigUint64Array(buffer),
    dv: new DataView(buffer),
  };
}

const F32_ROUND = new Float32Array(1);
const F32_SCRATCH_DV = new DataView(F32_ROUND.buffer);
const SCRATCH8_DV = new DataView(new ArrayBuffer(8));
const I64_MAX = 0x7fff_ffff_ffff_ffffn;
const I64_MIN = -0x8000_0000_0000_0000n;
const U64_MAX = 0xffff_ffff_ffff_ffffn;

function sdiv32(a: number, b: number): number {
  if (b === 0) return 0;
  if (a === -2147483648 && b === -1) return -2147483648;
  return (a / b) | 0;
}
function udiv32(a: number, b: number): number {
  const ub = b >>> 0;
  if (ub === 0) return 0;
  return ((a >>> 0) / ub) | 0;
}
function srem32(a: number, b: number): number {
  if (b === 0) return 0;
  if (a === -2147483648 && b === -1) return 0;
  return (a % b) | 0;
}
function urem32(a: number, b: number): number {
  const ub = b >>> 0;
  if (ub === 0) return 0;
  return ((a >>> 0) % ub) | 0;
}
function sdiv64(a: bigint, b: bigint): bigint {
  if (b === 0n) return 0n;
  if (a === I64_MIN && b === -1n) return I64_MIN;
  return BigInt.asIntN(64, a / b);
}
function udiv64(a: bigint, b: bigint): bigint {
  const ub = BigInt.asUintN(64, b);
  if (ub === 0n) return 0n;
  return BigInt.asIntN(64, BigInt.asUintN(64, a) / ub);
}
function srem64(a: bigint, b: bigint): bigint {
  if (b === 0n) return 0n;
  if (a === I64_MIN && b === -1n) return 0n;
  return BigInt.asIntN(64, a % b);
}
function urem64(a: bigint, b: bigint): bigint {
  const ub = BigInt.asUintN(64, b);
  if (ub === 0n) return 0n;
  return BigInt.asIntN(64, BigInt.asUintN(64, a) % ub);
}
function ctz32(x: number): number {
  const u = x >>> 0;
  if (u === 0) return 32;
  return 31 - Math.clz32(u & -u);
}
function popcnt32(x: number): number {
  let u = x >>> 0;
  u -= (u >>> 1) & 0x55555555;
  u = (u & 0x33333333) + ((u >>> 2) & 0x33333333);
  return (Math.imul((u + (u >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}
function clz64(x: bigint): bigint {
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  if (hi !== 0) return BigInt(Math.clz32(hi));
  const lo = Number(BigInt.asUintN(32, x));
  return BigInt(32 + Math.clz32(lo));
}
function ctz64(x: bigint): bigint {
  const lo = Number(BigInt.asUintN(32, x));
  if (lo !== 0) return BigInt(ctz32(lo));
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  return BigInt(32 + ctz32(hi));
}
function popcnt64(x: bigint): bigint {
  const lo = Number(BigInt.asUintN(32, x));
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  return BigInt(popcnt32(lo) + popcnt32(hi));
}
function nearestFloat(v: number): number {
  if (!Number.isFinite(v)) return v;
  const r = Math.round(v);
  if (Math.abs(v - r) === 0.5 && r % 2 !== 0) {
    // Math.round() always rounds exact .5 ties toward +Infinity, so the adjacent even integer is always r - 1.
    const even = r - 1;
    return even === 0 ? (v < 0 ? -0 : 0) : even;
  }
  return r === 0 ? (v < 0 || Object.is(v, -0) ? -0 : 0) : r;
}

function readRegU32(views: CpuArenaViews, reg: CpuCoreLayout['registers'][number]): number {
  if (reg.constZero) return 0;
  if (reg.type === 'u8') return views.u8[reg.byteOffset]!;
  if (reg.type === 'u16') return views.dv.getUint16(reg.byteOffset, true);
  return views.u32[reg.byteOffset >>> 2]!;
}

function writeRegU32(
  views: CpuArenaViews,
  reg: CpuCoreLayout['registers'][number],
  val: number,
): void {
  if (reg.constZero) return;
  if (reg.type === 'u8') views.u8[reg.byteOffset] = val & 0xff;
  else if (reg.type === 'u16') views.dv.setUint16(reg.byteOffset, val & 0xffff, true);
  else views.u32[reg.byteOffset >>> 2] = val >>> 0;
}

function invalidatePeerReservations(
  layout: CpuArenaLayout,
  views: CpuArenaViews,
  coreIndex: number,
  spaceIndex: number,
  addr: number,
): void {
  if (layout.cores.length <= 1) return;
  const granule = addr & ~15;
  for (const peer of layout.cores) {
    if (peer.index === coreIndex) continue;
    if (
      views.u32[(peer.ccbOffset + CCB_EXCL_VALID_OFF) >>> 2] !== 0 &&
      views.u32[(peer.ccbOffset + CCB_EXCL_ADDR_OFF + 4) >>> 2] === spaceIndex &&
      (views.i32[(peer.ccbOffset + CCB_EXCL_ADDR_OFF) >>> 2]! & ~15) === granule
    ) {
      views.u32[(peer.ccbOffset + CCB_EXCL_VALID_OFF) >>> 2] = 0;
    }
  }
}

function modInverseOdd32(a: number): number {
  let x = 1;
  for (let i = 0; i < 5; i++) {
    x = Math.imul(x, (2 - Math.imul(a, x)) | 0);
  }
  return x >>> 0;
}

function computeDistMinus1(
  cur: number,
  step: number,
  limit: number,
  mask: number,
  condOp: CpuAffineCondOp,
): number {
  const uMask = mask >>> 0;
  if (condOp === 'ne') {
    const effStep = (step & uMask) >>> 0;
    if (effStep === 0) return 0;
    const tz = ctz32(effStep);
    const dMask = tz === 0 ? 0 : ((1 << tz) - 1) >>> 0;
    const diff = ((limit - cur) & uMask) >>> 0;
    if ((diff & dMask) !== 0) return 0;
    const sOdd = effStep >>> tz;
    const inv = sOdd === 1 ? 1 : modInverseOdd32(sOdd);
    const subMask = uMask >>> tz;
    const tMod = (Math.imul(diff >>> tz, inv) & subMask) >>> 0;
    return ((tMod - 1) & subMask) >>> 0;
  }
  const v1 = ((cur + step) & uMask) >>> 0;
  if (condOp === 'ltu' || condOp === 'leu') {
    const effLimit = condOp === 'leu' ? (limit >>> 0) + 1 : limit >>> 0;
    if (v1 >= effLimit) return 0;
    return (Math.floor((effLimit - 1 - v1) / step) + 1) >>> 0;
  }
  if (condOp === 'gtu' || condOp === 'geu') {
    const effLimit = condOp === 'geu' ? (limit >>> 0) - 1 : limit >>> 0;
    if (v1 <= effLimit) return 0;
    const absStep = -step >>> 0;
    return (Math.floor((v1 - (effLimit + 1)) / absStep) + 1) >>> 0;
  }
  const sv1 = v1 | 0;
  if (condOp === 'lts' || condOp === 'les') {
    const effLimit = condOp === 'les' ? (limit | 0) + 1 : limit | 0;
    if (sv1 >= effLimit) return 0;
    const rem = (effLimit - 1 - sv1) >>> 0;
    return (Math.floor(rem / step) + 1) >>> 0;
  }
  const effLimit = condOp === 'ges' ? (limit | 0) - 1 : limit | 0;
  if (sv1 <= effLimit) return 0;
  const absStep = -step >>> 0;
  const rem = (sv1 - (effLimit + 1)) >>> 0;
  return (Math.floor(rem / absStep) + 1) >>> 0;
}

function truncSatI32S(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v >= 2147483647) return 2147483647;
  if (v <= -2147483648) return -2147483648;
  return Math.trunc(v) | 0;
}
function truncSatI32U(v: number): number {
  if (Number.isNaN(v) || v <= 0) return 0;
  if (v >= 4294967295) return -1;
  return Math.trunc(v) | 0;
}
function truncSatI64S(v: number): bigint {
  if (Number.isNaN(v)) return 0n;
  if (v >= 9223372036854775808) return I64_MAX;
  if (v < -9223372036854775808) return I64_MIN;
  return BigInt.asIntN(64, BigInt(Math.trunc(v)));
}
function truncSatI64U(v: number): bigint {
  if (Number.isNaN(v) || v <= 0) return 0n;
  if (v >= 18446744073709551616) return BigInt.asIntN(64, U64_MAX);
  return BigInt.asIntN(64, BigInt(Math.trunc(v)));
}

export class Tier0Interpreter {
  private valI32 = new Int32Array(4096);
  private valI64 = new BigInt64Array(4096);
  private valF32 = new Float32Array(4096);
  private valF64 = new Float64Array(4096);

  private ensureVals(count: number): void {
    if (count <= this.valI32.length) return;
    let cap = this.valI32.length;
    while (cap < count) cap *= 2;
    this.valI32 = new Int32Array(cap);
    this.valI64 = new BigInt64Array(cap);
    this.valF32 = new Float32Array(cap);
    this.valF64 = new Float64Array(cap);
  }

  private readReg(views: CpuArenaViews, core: CpuCoreLayout, regIdx: number, valId: number): void {
    const reg = core.registers[regIdx]!;
    if (reg.constZero) {
      if (reg.kind === 'i32') this.valI32[valId] = 0;
      else if (reg.kind === 'i64') this.valI64[valId] = 0n;
      else if (reg.kind === 'f32') this.valF32[valId] = 0;
      else this.valF64[valId] = 0;
      return;
    }
    const off = reg.byteOffset;
    switch (reg.type) {
      case 'u8':
        this.valI32[valId] = views.u8[off]!;
        break;
      case 'u16':
        this.valI32[valId] = views.dv.getUint16(off, true);
        break;
      case 'u32':
        this.valI32[valId] = views.i32[off >>> 2]!;
        break;
      case 'u64':
        this.valI64[valId] = views.i64[off >>> 3]!;
        break;
      case 'f32':
        this.valF32[valId] = views.f32[off >>> 2]!;
        break;
      case 'f64':
        this.valF64[valId] = views.f64[off >>> 3]!;
        break;
    }
  }

  private writeReg(views: CpuArenaViews, core: CpuCoreLayout, regIdx: number, valId: number): void {
    const reg = core.registers[regIdx]!;
    if (reg.constZero) return;
    const off = reg.byteOffset;
    switch (reg.type) {
      case 'u8':
        views.u8[off] = this.valI32[valId]! & 0xff;
        break;
      case 'u16':
        views.dv.setUint16(off, this.valI32[valId]! & 0xffff, true);
        break;
      case 'u32':
        views.i32[off >>> 2] = this.valI32[valId]!;
        break;
      case 'u64':
        views.i64[off >>> 3] = this.valI64[valId]!;
        break;
      case 'f32':
        views.f32[off >>> 2] = this.valF32[valId]!;
        break;
      case 'f64':
        views.f64[off >>> 3] = this.valF64[valId]!;
        break;
    }
  }

  private loadSpace(
    views: CpuArenaViews,
    space: CpuSpaceLayout,
    addrU: number,
    flags: number,
    cycleOff: number,
    callbacks: CpuRuntimeCallbacks,
    valId: number,
    sitePc: number,
  ): boolean {
    const width = unpackMemWidth(flags);
    const signed = unpackMemSigned(flags);
    const bigEndian = unpackMemBigEndian(flags);
    const addr = (addrU & space.addressMask) >>> 0;

    let arenaOff = -1;
    if (space.directMode) {
      arenaOff = space.directArenaBase + addr;
    } else {
      const idx = (addr >>> space.pageBits) & (space.tlbEntries - 1);
      const tlbEntry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
      const pageMask = (~(space.pageSize - 1) | (width - 1)) >>> 0;
      const tag = views.u32[(tlbEntry + TLB_READ_TAG_OFF) >>> 2]!;
      if (((addr & pageMask) ^ tag) === 0) {
        arenaOff = (addr + views.i32[(tlbEntry + TLB_ARENA_DELTA_OFF) >>> 2]!) >>> 0;
      }
    }

    if (arenaOff >= 0) {
      if (width === 1) {
        this.valI32[valId] = signed ? views.i8[arenaOff]! : views.u8[arenaOff]!;
      } else if (width === 2) {
        this.valI32[valId] = signed
          ? views.dv.getInt16(arenaOff, !bigEndian)
          : views.dv.getUint16(arenaOff, !bigEndian);
      } else if (width === 4) {
        this.valI32[valId] = views.dv.getInt32(arenaOff, !bigEndian);
      } else {
        this.valI64[valId] = views.dv.getBigInt64(arenaOff, !bigEndian);
      }
      return false;
    }

    if (width === 8) {
      this.valI64[valId] = callbacks.mmioRead64(space.index, addr, cycleOff, sitePc);
    } else {
      this.valI32[valId] =
        callbacks.mmioRead32(space.index, addr, width, signed ? 1 : 0, cycleOff, sitePc) | 0;
    }
    return true;
  }

  private storeSpace(
    layout: CpuArenaLayout,
    coreIndex: number,
    views: CpuArenaViews,
    space: CpuSpaceLayout,
    addrU: number,
    flags: number,
    cycleOff: number,
    callbacks: CpuRuntimeCallbacks,
    valId: number,
    sitePc: number,
  ): boolean {
    const width = unpackMemWidth(flags);
    const bigEndian = unpackMemBigEndian(flags);
    const addr = (addrU & space.addressMask) >>> 0;

    let arenaOff = -1;
    if (space.directMode) {
      if (space.directWritable && !space.directExecutable) {
        arenaOff = space.directArenaBase + addr;
      }
    } else {
      const idx = (addr >>> space.pageBits) & (space.tlbEntries - 1);
      const tlbEntry = space.tlbOffset + idx * TLB_ENTRY_STRIDE;
      const pageMask = (~(space.pageSize - 1) | (width - 1)) >>> 0;
      const tag = views.u32[(tlbEntry + TLB_WRITE_TAG_OFF) >>> 2]!;
      if (((addr & pageMask) ^ tag) === 0) {
        arenaOff = (addr + views.i32[(tlbEntry + TLB_ARENA_DELTA_OFF) >>> 2]!) >>> 0;
      }
    }

    if (arenaOff >= 0) {
      if (width === 1) {
        views.u8[arenaOff] = this.valI32[valId]! & 0xff;
      } else if (width === 2) {
        views.dv.setUint16(arenaOff, this.valI32[valId]! & 0xffff, !bigEndian);
      } else if (width === 4) {
        views.dv.setInt32(arenaOff, this.valI32[valId]!, !bigEndian);
      } else {
        views.dv.setBigInt64(arenaOff, this.valI64[valId]!, !bigEndian);
      }
      invalidatePeerReservations(layout, views, coreIndex, space.index, addr);
      return false;
    }

    if (width === 8) {
      callbacks.mmioWrite64(space.index, addr, this.valI64[valId]!, cycleOff, sitePc);
    } else {
      callbacks.mmioWrite32(space.index, addr, width, this.valI32[valId]! >>> 0, cycleOff, sitePc);
    }
    invalidatePeerReservations(layout, views, coreIndex, space.index, addr);
    return true;
  }

  private tryFoldLoop(
    layout: CpuArenaLayout,
    views: CpuArenaViews,
    core: CpuCoreLayout,
    fold: CpuLoopFoldPlan,
    insnCount: number,
    callbacks: CpuRuntimeCallbacks,
  ): void {
    const ccb = core.ccbOffset;
    const cyclesLeft = views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]!;
    if (fold.kind === 'spin') {
      const trips = Math.floor(cyclesLeft / fold.loopCycles);
      if (trips > 0) {
        const consumed = trips * fold.loopCycles;
        views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - consumed;
        views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(trips * insnCount);
      }
      return;
    }

    if (cyclesLeft < 2 * fold.loopCycles) return;
    const maxBudgetTrips = Math.floor(cyclesLeft / fold.loopCycles) - 1;
    if (maxBudgetTrips <= 0) return;

    if (fold.kind === 'mem_affine') {
      const space = layout.spaces[fold.spaceIndex]!;
      if (!space.directMode || !space.directWritable || space.directExecutable) return;
      let rawAddr: number;
      if (fold.addrMode === 'const') {
        rawAddr = fold.addrImm;
      } else {
        const regVal = readRegU32(views, core.registers[fold.addrRegIndex]!);
        rawAddr =
          fold.addrMode === 'reg_mask_or'
            ? ((regVal & fold.addrMask) | fold.addrImm) >>> 0
            : (regVal + fold.addrImm) >>> 0;
      }
      const addr = (rawAddr & space.addressMask) >>> 0;
      if (fold.width > 1) {
        const maxSafe = (space.addressMask + 1 - fold.width) >>> 0;
        if (addr > maxSafe) return;
      }
      const arenaOff = space.directArenaBase + addr;
      const widthMask = fold.width === 1 ? 0xff : fold.width === 2 ? 0xffff : 0xffff_ffff;
      const rawCur =
        fold.width === 1
          ? views.u8[arenaOff]!
          : fold.width === 2
            ? views.dv.getUint16(arenaOff, true)
            : views.dv.getUint32(arenaOff, true);
      const cur = (rawCur & fold.mask & widthMask) >>> 0;
      const distRaw =
        (fold.step < 0 ? (cur - fold.limit) & fold.mask : (fold.limit - cur) & fold.mask) >>> 0;
      const dist = distRaw === 0 ? (fold.mask >>> 0) + 1 : distRaw;
      const k = Math.min(dist - 1, maxBudgetTrips);
      if (k > 0) {
        const nextVal = ((cur + fold.step * k) & fold.mask) >>> 0;
        if (fold.width === 1) views.u8[arenaOff] = nextVal & 0xff;
        else if (fold.width === 2) views.dv.setUint16(arenaOff, nextVal & 0xffff, true);
        else views.dv.setInt32(arenaOff, nextVal | 0, true);
        views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - k * fold.loopCycles;
        views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(k * insnCount);
      }
      return;
    }

    const applyFoldFlagWrites = (
      nextVal: number,
      step: number,
      flagImm: number | undefined,
      flagWrites: readonly { readonly flagIndex: number; readonly kind: string }[] | undefined,
    ) => {
      if (flagWrites === undefined || flagWrites.length === 0) return;
      const next = nextVal | 0;
      const prev = (next - step) | 0;
      const imm = (flagImm ?? 0) | 0;
      for (const fw of flagWrites) {
        let fv: 0 | 1;
        switch (fw.kind) {
          case 'n':
            fv = (next >>> 31) & 1 ? 1 : 0;
            break;
          case 'z':
            fv = next === 0 ? 1 : 0;
            break;
          case 'sub_c_not_borrow':
            fv = prev >>> 0 >= imm >>> 0 ? 1 : 0;
            break;
          case 'sub_borrow':
            fv = prev >>> 0 < imm >>> 0 ? 1 : 0;
            break;
          case 'sub_ovf':
            fv = (((prev ^ imm) & (prev ^ next)) >>> 31) & 1 ? 1 : 0;
            break;
          case 'add_carry':
            fv = next >>> 0 < prev >>> 0 ? 1 : 0;
            break;
          case 'add_ovf':
            fv = ((~(prev ^ imm) & (prev ^ next)) >>> 31) & 1 ? 1 : 0;
            break;
          case 'const0':
            fv = 0;
            break;
          default:
            fv = 1;
            break;
        }
        views.u8[core.flags[fw.flagIndex]!.byteOffset] = fv;
      }
    };

    if (fold.kind === 'affine') {
      const reg = core.registers[fold.regIndex]!;
      const cur = (readRegU32(views, reg) & fold.mask) >>> 0;
      const distMinus1 = computeDistMinus1(cur, fold.step, fold.limit, fold.mask, fold.condOp);
      const k = Math.min(distMinus1, maxBudgetTrips);
      if (k > 0) {
        const nextVal = (cur + Math.imul(k, fold.step)) & fold.mask;
        writeRegU32(views, reg, nextVal);
        applyFoldFlagWrites(nextVal, fold.step, fold.flagImm, fold.flagWrites);
        if (fold.auxRegIndex >= 0) {
          const auxReg = core.registers[fold.auxRegIndex]!;
          const auxCur = readRegU32(views, auxReg) & fold.auxMask;
          const auxNext = (auxCur + Math.imul(k, fold.auxDelta)) & fold.auxMask;
          writeRegU32(views, auxReg, auxNext);
        }
        views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - k * fold.loopCycles;
        views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(k * insnCount);
      }
      return;
    }

    if (fold.kind === 'memfill') {
      const cntReg = core.registers[fold.cntRegIndex]!;
      const ptrReg = core.registers[fold.ptrRegIndex]!;
      const curCnt = (readRegU32(views, cntReg) & fold.cntMask) >>> 0;
      const distMinus1 = computeDistMinus1(curCnt, fold.cntStep, fold.cntLimit, fold.cntMask, 'ne');
      const k = Math.min(distMinus1, maxBudgetTrips);
      if (k >= 4) {
        const ptr = readRegU32(views, ptrReg);
        const val = fold.valueIsConst
          ? fold.valueConst
          : readRegU32(views, core.registers[fold.valueRegIndex]!);
        const done = callbacks.memFill(fold.spaceIndex, ptr, fold.width, k, val);
        if (done > 0) {
          const nextCnt = (curCnt + Math.imul(done, fold.cntStep)) & fold.cntMask;
          writeRegU32(views, ptrReg, (ptr + Math.imul(done, fold.ptrStep)) >>> 0);
          writeRegU32(views, cntReg, nextCnt);
          applyFoldFlagWrites(nextCnt, fold.cntStep, fold.flagImm, fold.flagWrites);
          views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - done * fold.loopCycles;
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
            views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(done * insnCount);
        }
      }
      return;
    }

    if (fold.kind === 'memcopy') {
      const cntReg = core.registers[fold.cntRegIndex]!;
      const srcReg = core.registers[fold.srcRegIndex]!;
      const dstReg = core.registers[fold.dstRegIndex]!;
      const curCnt = (readRegU32(views, cntReg) & fold.cntMask) >>> 0;
      const distMinus1 = computeDistMinus1(
        curCnt,
        fold.cntStep,
        fold.cntLimit,
        fold.cntMask,
        fold.cntCondOp,
      );
      const k = Math.min(distMinus1, maxBudgetTrips);
      if (k >= 4 && callbacks.memCopy !== undefined) {
        const srcPtr = readRegU32(views, srcReg);
        const dstPtr = readRegU32(views, dstReg);
        const done = callbacks.memCopy(
          fold.srcSpaceIndex,
          srcPtr,
          fold.dstSpaceIndex,
          dstPtr,
          fold.width,
          k,
          fold.ptrStep,
        );
        if (done > 0) {
          writeRegU32(
            views,
            srcReg,
            ((srcPtr + Math.imul(done, fold.ptrStep)) & fold.srcMask) >>> 0,
          );
          writeRegU32(
            views,
            dstReg,
            ((dstPtr + Math.imul(done, fold.ptrStep)) & fold.dstMask) >>> 0,
          );
          if (fold.cntRegIndex !== fold.srcRegIndex && fold.cntRegIndex !== fold.dstRegIndex) {
            writeRegU32(views, cntReg, (curCnt + Math.imul(done, fold.cntStep)) & fold.cntMask);
          }
          views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - done * fold.loopCycles;
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
            views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(done * insnCount);
        }
      }
    }
    void layout;
  }

  /**
   * Executes one decoded block on Tier-0 and writes updated PC, cyclesLeft, and exitReason to CCB.
   * Returns `CPU_EXIT_*`.
   */
  runBlock(
    layout: CpuArenaLayout,
    views: CpuArenaViews,
    block: CpuBlock,
    callbacks: CpuRuntimeCallbacks,
    allowFold: boolean,
    allowPartialQuantum: boolean,
  ): number {
    const core = layout.cores[block.coreIndex]!;
    const ccb = core.ccbOffset;
    const pcReg = core.registers[core.pcRegIndex]!;

    if (allowFold && block.loopFold !== undefined) {
      this.tryFoldLoop(layout, views, core, block.loopFold, block.instructionCount, callbacks);
    }

    const cyclesLeft = views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]!;
    if (cyclesLeft <= 0 || (!allowPartialQuantum && cyclesLeft < block.totalCycles)) {
      views.i32[(ccb + CCB_EXIT_REASON_OFF) >>> 2] = CPU_EXIT_QUANTUM_END;
      return CPU_EXIT_QUANTUM_END;
    }

    this.ensureVals(block.valCount);
    const { valI32, valI64, valF32, valF64 } = this;
    const { tape, opCount, f64Pool } = block;
    const spaces = layout.spaces;

    // Deduct full block cycles up front; early side-exits refund remaining cycles.
    views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = cyclesLeft - block.totalCycles;

    let insnPc = block.entryPc;
    let insnCycles = block.totalCycles;
    let insnCycleOff = 0;
    let executedInsns = 0;
    let pinExit = false;
    let mmioExit = false;

    const checkMmioAttention = () => {
      if (
        ((views.u32[(ccb + CCB_ATTENTION_OFF) >>> 2]! & ~CPU_ATTN_RESCHED) |
          (views.u32[(ccb + CCB_IRQ_PENDING_OFF) >>> 2]! &
            views.u32[(ccb + CCB_IRQ_ENABLED_OFF) >>> 2]!) |
          views.u32[(ccb + CCB_RUN_STATE_OFF) >>> 2]!) !==
        0
      ) {
        mmioExit = true;
      }
    };

    const refundRemaining = (afterThisInsn: boolean) => {
      const consumed = afterThisInsn ? insnCycleOff + insnCycles : insnCycleOff;
      const refund = block.totalCycles - consumed;
      if (refund !== 0) {
        views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] =
          views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]! + refund;
      }
    };

    const finishWithExit = (reason: number, nextPc: number, afterThisInsn: boolean): number => {
      refundRemaining(afterThisInsn);
      writeRegU32(views, pcReg, nextPc);
      views.u32[(ccb + CCB_PC_OFF) >>> 2] = nextPc >>> 0;
      views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
        views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(executedInsns);
      views.i32[(ccb + CCB_EXIT_REASON_OFF) >>> 2] = reason;
      return reason;
    };

    let ip = 0;
    while (ip < opCount) {
      const base = ip * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;
      ip++;

      switch (op) {
        case CpuOp.NOP:
          break;
        case CpuOp.INSN_MARK:
          if (pinExit) {
            return finishWithExit(CPU_EXIT_PIN_FLUSH, r >>> 0, true);
          }
          if (mmioExit) {
            return finishWithExit(CPU_EXIT_ATTENTION, r >>> 0, true);
          }
          insnPc = r >>> 0;
          insnCycles = b;
          insnCycleOff = c;
          executedInsns++;
          break;

        case CpuOp.CONST_I32:
          valI32[r] = a;
          break;
        case CpuOp.CONST_I64:
          valI64[r] = (BigInt(b) << 32n) | BigInt(a >>> 0);
          break;
        case CpuOp.CONST_F32:
          F32_SCRATCH_DV.setInt32(0, a, true);
          valF32[r] = F32_SCRATCH_DV.getFloat32(0, true);
          break;
        case CpuOp.CONST_F64:
          valF64[r] = f64Pool[a]!;
          break;

        case CpuOp.READ_REG:
          this.readReg(views, core, a, r);
          break;
        case CpuOp.WRITE_REG:
          this.writeReg(views, core, r, a);
          break;
        case CpuOp.READ_FLAG:
          valI32[r] = views.u8[core.flags[a]!.byteOffset]!;
          break;
        case CpuOp.WRITE_FLAG:
          views.u8[core.flags[r]!.byteOffset] = valI32[a]! !== 0 ? 1 : 0;
          break;

        case CpuOp.ADD_I32:
          valI32[r] = (valI32[a]! + valI32[b]!) | 0;
          break;
        case CpuOp.SUB_I32:
          valI32[r] = (valI32[a]! - valI32[b]!) | 0;
          break;
        case CpuOp.MUL_I32:
          valI32[r] = Math.imul(valI32[a]!, valI32[b]!);
          break;
        case CpuOp.SDIV_I32:
          valI32[r] = sdiv32(valI32[a]!, valI32[b]!);
          break;
        case CpuOp.UDIV_I32:
          valI32[r] = udiv32(valI32[a]!, valI32[b]!);
          break;
        case CpuOp.SREM_I32:
          valI32[r] = srem32(valI32[a]!, valI32[b]!);
          break;
        case CpuOp.UREM_I32:
          valI32[r] = urem32(valI32[a]!, valI32[b]!);
          break;
        case CpuOp.IMULH_I32:
          valI32[r] = Number((BigInt(valI32[a]!) * BigInt(valI32[b]!)) >> 32n) | 0;
          break;
        case CpuOp.UMULH_I32:
          valI32[r] = Number((BigInt(valI32[a]! >>> 0) * BigInt(valI32[b]! >>> 0)) >> 32n) | 0;
          break;
        case CpuOp.AND_I32:
          valI32[r] = valI32[a]! & valI32[b]!;
          break;
        case CpuOp.OR_I32:
          valI32[r] = valI32[a]! | valI32[b]!;
          break;
        case CpuOp.XOR_I32:
          valI32[r] = valI32[a]! ^ valI32[b]!;
          break;
        case CpuOp.SHL_I32:
          valI32[r] = valI32[a]! << (valI32[b]! & 31);
          break;
        case CpuOp.SHRU_I32:
          valI32[r] = (valI32[a]! >>> (valI32[b]! & 31)) | 0;
          break;
        case CpuOp.SHRS_I32:
          valI32[r] = valI32[a]! >> (valI32[b]! & 31);
          break;
        case CpuOp.ROTL_I32: {
          const s = valI32[b]! & 31;
          const v = valI32[a]!;
          valI32[r] = s === 0 ? v : (v << s) | (v >>> (32 - s));
          break;
        }
        case CpuOp.ROTR_I32: {
          const s = valI32[b]! & 31;
          const v = valI32[a]!;
          valI32[r] = s === 0 ? v : (v >>> s) | (v << (32 - s));
          break;
        }
        case CpuOp.CLZ_I32:
          valI32[r] = Math.clz32(valI32[a]!);
          break;
        case CpuOp.CTZ_I32:
          valI32[r] = ctz32(valI32[a]!);
          break;
        case CpuOp.POPCNT_I32:
          valI32[r] = popcnt32(valI32[a]!);
          break;
        case CpuOp.ZEXT8_I32:
          valI32[r] = valI32[a]! & 0xff;
          break;
        case CpuOp.ZEXT16_I32:
          valI32[r] = valI32[a]! & 0xffff;
          break;
        case CpuOp.SEXT8_I32:
          valI32[r] = (valI32[a]! << 24) >> 24;
          break;
        case CpuOp.SEXT16_I32:
          valI32[r] = (valI32[a]! << 16) >> 16;
          break;
        case CpuOp.EQZ_I32:
          valI32[r] = valI32[a]! === 0 ? 1 : 0;
          break;
        case CpuOp.PARITY8:
          valI32[r] = popcnt32(valI32[a]! & 0xff) & 1;
          break;

        case CpuOp.UADD_CARRY_I32: {
          const cin = c >= 0 ? (valI32[c]! !== 0 ? 1 : 0) : 0;
          const sum = (valI32[a]! >>> 0) + (valI32[b]! >>> 0) + cin;
          valI32[r] = sum > 0xffff_ffff ? 1 : 0;
          break;
        }
        case CpuOp.SADD_OVF_I32: {
          const cin = c >= 0 ? (valI32[c]! !== 0 ? 1 : 0) : 0;
          const sa = valI32[a]!;
          const sb = valI32[b]!;
          const res = (sa + sb + cin) | 0;
          valI32[r] = ((~(sa ^ sb) & (sa ^ res)) >>> 31) & 1;
          break;
        }
        case CpuOp.USUB_BORROW_I32: {
          const bin = c >= 0 ? (valI32[c]! !== 0 ? 1 : 0) : 0;
          valI32[r] = valI32[a]! >>> 0 < (valI32[b]! >>> 0) + bin ? 1 : 0;
          break;
        }
        case CpuOp.SSUB_OVF_I32: {
          const bin = c >= 0 ? (valI32[c]! !== 0 ? 1 : 0) : 0;
          const sa = valI32[a]!;
          const sb = valI32[b]!;
          const res = (sa - sb - bin) | 0;
          valI32[r] = (((sa ^ sb) & (sa ^ res)) >>> 31) & 1;
          break;
        }

        case CpuOp.EQ_I32:
          valI32[r] = valI32[a]! === valI32[b]! ? 1 : 0;
          break;
        case CpuOp.NE_I32:
          valI32[r] = valI32[a]! !== valI32[b]! ? 1 : 0;
          break;
        case CpuOp.LTS_I32:
          valI32[r] = valI32[a]! < valI32[b]! ? 1 : 0;
          break;
        case CpuOp.LTU_I32:
          valI32[r] = valI32[a]! >>> 0 < valI32[b]! >>> 0 ? 1 : 0;
          break;
        case CpuOp.GTS_I32:
          valI32[r] = valI32[a]! > valI32[b]! ? 1 : 0;
          break;
        case CpuOp.GTU_I32:
          valI32[r] = valI32[a]! >>> 0 > valI32[b]! >>> 0 ? 1 : 0;
          break;
        case CpuOp.LES_I32:
          valI32[r] = valI32[a]! <= valI32[b]! ? 1 : 0;
          break;
        case CpuOp.LEU_I32:
          valI32[r] = valI32[a]! >>> 0 <= valI32[b]! >>> 0 ? 1 : 0;
          break;
        case CpuOp.GES_I32:
          valI32[r] = valI32[a]! >= valI32[b]! ? 1 : 0;
          break;
        case CpuOp.GEU_I32:
          valI32[r] = valI32[a]! >>> 0 >= valI32[b]! >>> 0 ? 1 : 0;
          break;

        // i64
        case CpuOp.ADD_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! + valI64[b]!);
          break;
        case CpuOp.SUB_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! - valI64[b]!);
          break;
        case CpuOp.MUL_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! * valI64[b]!);
          break;
        case CpuOp.SDIV_I64:
          valI64[r] = sdiv64(valI64[a]!, valI64[b]!);
          break;
        case CpuOp.UDIV_I64:
          valI64[r] = udiv64(valI64[a]!, valI64[b]!);
          break;
        case CpuOp.SREM_I64:
          valI64[r] = srem64(valI64[a]!, valI64[b]!);
          break;
        case CpuOp.UREM_I64:
          valI64[r] = urem64(valI64[a]!, valI64[b]!);
          break;
        case CpuOp.AND_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! & valI64[b]!);
          break;
        case CpuOp.OR_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! | valI64[b]!);
          break;
        case CpuOp.XOR_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! ^ valI64[b]!);
          break;
        case CpuOp.SHL_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! << (valI64[b]! & 63n));
          break;
        case CpuOp.SHRU_I64:
          valI64[r] = BigInt.asIntN(64, BigInt.asUintN(64, valI64[a]!) >> (valI64[b]! & 63n));
          break;
        case CpuOp.SHRS_I64:
          valI64[r] = BigInt.asIntN(64, valI64[a]! >> (valI64[b]! & 63n));
          break;
        case CpuOp.ROTL_I64: {
          const s = valI64[b]! & 63n;
          const u = BigInt.asUintN(64, valI64[a]!);
          valI64[r] = BigInt.asIntN(64, s === 0n ? u : (u << s) | (u >> (64n - s)));
          break;
        }
        case CpuOp.ROTR_I64: {
          const s = valI64[b]! & 63n;
          const u = BigInt.asUintN(64, valI64[a]!);
          valI64[r] = BigInt.asIntN(64, s === 0n ? u : (u >> s) | (u << (64n - s)));
          break;
        }
        case CpuOp.CLZ_I64:
          valI64[r] = clz64(valI64[a]!);
          break;
        case CpuOp.CTZ_I64:
          valI64[r] = ctz64(valI64[a]!);
          break;
        case CpuOp.POPCNT_I64:
          valI64[r] = popcnt64(valI64[a]!);
          break;
        case CpuOp.EQZ_I64:
          valI32[r] = valI64[a]! === 0n ? 1 : 0;
          break;
        case CpuOp.EQ_I64:
          valI32[r] = valI64[a]! === valI64[b]! ? 1 : 0;
          break;
        case CpuOp.NE_I64:
          valI32[r] = valI64[a]! !== valI64[b]! ? 1 : 0;
          break;
        case CpuOp.LTS_I64:
          valI32[r] = valI64[a]! < valI64[b]! ? 1 : 0;
          break;
        case CpuOp.LTU_I64:
          valI32[r] = BigInt.asUintN(64, valI64[a]!) < BigInt.asUintN(64, valI64[b]!) ? 1 : 0;
          break;
        case CpuOp.GTS_I64:
          valI32[r] = valI64[a]! > valI64[b]! ? 1 : 0;
          break;
        case CpuOp.GTU_I64:
          valI32[r] = BigInt.asUintN(64, valI64[a]!) > BigInt.asUintN(64, valI64[b]!) ? 1 : 0;
          break;
        case CpuOp.LES_I64:
          valI32[r] = valI64[a]! <= valI64[b]! ? 1 : 0;
          break;
        case CpuOp.LEU_I64:
          valI32[r] = BigInt.asUintN(64, valI64[a]!) <= BigInt.asUintN(64, valI64[b]!) ? 1 : 0;
          break;
        case CpuOp.GES_I64:
          valI32[r] = valI64[a]! >= valI64[b]! ? 1 : 0;
          break;
        case CpuOp.GEU_I64:
          valI32[r] = BigInt.asUintN(64, valI64[a]!) >= BigInt.asUintN(64, valI64[b]!) ? 1 : 0;
          break;

        // f32
        case CpuOp.ADD_F32:
          valF32[r] = Math.fround(valF32[a]! + valF32[b]!);
          break;
        case CpuOp.SUB_F32:
          valF32[r] = Math.fround(valF32[a]! - valF32[b]!);
          break;
        case CpuOp.MUL_F32:
          valF32[r] = Math.fround(valF32[a]! * valF32[b]!);
          break;
        case CpuOp.DIV_F32:
          valF32[r] = Math.fround(valF32[a]! / valF32[b]!);
          break;
        case CpuOp.FMA_F32:
          valF32[r] = Math.fround(valF32[a]! * valF32[b]! + valF32[c]!);
          break;
        case CpuOp.SQRT_F32:
          valF32[r] = Math.fround(Math.sqrt(valF32[a]!));
          break;
        case CpuOp.ABS_F32:
          valF32[r] = Math.abs(valF32[a]!);
          break;
        case CpuOp.NEG_F32:
          valF32[r] = -valF32[a]!;
          break;
        case CpuOp.MIN_F32:
          valF32[r] = Math.min(valF32[a]!, valF32[b]!);
          break;
        case CpuOp.MAX_F32:
          valF32[r] = Math.max(valF32[a]!, valF32[b]!);
          break;
        case CpuOp.FLOOR_F32:
          valF32[r] = Math.floor(valF32[a]!);
          break;
        case CpuOp.CEIL_F32:
          valF32[r] = Math.ceil(valF32[a]!);
          break;
        case CpuOp.TRUNC_F32:
          valF32[r] = Math.trunc(valF32[a]!);
          break;
        case CpuOp.NEAREST_F32:
          valF32[r] = nearestFloat(valF32[a]!);
          break;
        case CpuOp.EQ_F32:
          valI32[r] = valF32[a]! === valF32[b]! ? 1 : 0;
          break;
        case CpuOp.NE_F32:
          valI32[r] = valF32[a]! !== valF32[b]! ? 1 : 0;
          break;
        case CpuOp.LT_F32:
          valI32[r] = valF32[a]! < valF32[b]! ? 1 : 0;
          break;
        case CpuOp.GT_F32:
          valI32[r] = valF32[a]! > valF32[b]! ? 1 : 0;
          break;
        case CpuOp.LE_F32:
          valI32[r] = valF32[a]! <= valF32[b]! ? 1 : 0;
          break;
        case CpuOp.GE_F32:
          valI32[r] = valF32[a]! >= valF32[b]! ? 1 : 0;
          break;

        // f64
        case CpuOp.ADD_F64:
          valF64[r] = valF64[a]! + valF64[b]!;
          break;
        case CpuOp.SUB_F64:
          valF64[r] = valF64[a]! - valF64[b]!;
          break;
        case CpuOp.MUL_F64:
          valF64[r] = valF64[a]! * valF64[b]!;
          break;
        case CpuOp.DIV_F64:
          valF64[r] = valF64[a]! / valF64[b]!;
          break;
        case CpuOp.FMA_F64:
          valF64[r] = valF64[a]! * valF64[b]! + valF64[c]!;
          break;
        case CpuOp.SQRT_F64:
          valF64[r] = Math.sqrt(valF64[a]!);
          break;
        case CpuOp.ABS_F64:
          valF64[r] = Math.abs(valF64[a]!);
          break;
        case CpuOp.NEG_F64:
          valF64[r] = -valF64[a]!;
          break;
        case CpuOp.MIN_F64:
          valF64[r] = Math.min(valF64[a]!, valF64[b]!);
          break;
        case CpuOp.MAX_F64:
          valF64[r] = Math.max(valF64[a]!, valF64[b]!);
          break;
        case CpuOp.FLOOR_F64:
          valF64[r] = Math.floor(valF64[a]!);
          break;
        case CpuOp.CEIL_F64:
          valF64[r] = Math.ceil(valF64[a]!);
          break;
        case CpuOp.TRUNC_F64:
          valF64[r] = Math.trunc(valF64[a]!);
          break;
        case CpuOp.NEAREST_F64:
          valF64[r] = nearestFloat(valF64[a]!);
          break;
        case CpuOp.EQ_F64:
          valI32[r] = valF64[a]! === valF64[b]! ? 1 : 0;
          break;
        case CpuOp.NE_F64:
          valI32[r] = valF64[a]! !== valF64[b]! ? 1 : 0;
          break;
        case CpuOp.LT_F64:
          valI32[r] = valF64[a]! < valF64[b]! ? 1 : 0;
          break;
        case CpuOp.GT_F64:
          valI32[r] = valF64[a]! > valF64[b]! ? 1 : 0;
          break;
        case CpuOp.LE_F64:
          valI32[r] = valF64[a]! <= valF64[b]! ? 1 : 0;
          break;
        case CpuOp.GE_F64:
          valI32[r] = valF64[a]! >= valF64[b]! ? 1 : 0;
          break;

        // conversions
        case CpuOp.WRAP_I64_TO_I32:
          valI32[r] = Number(BigInt.asIntN(32, valI64[a]!));
          break;
        case CpuOp.EXTEND_I32S_TO_I64:
          valI64[r] = BigInt(valI32[a]!);
          break;
        case CpuOp.EXTEND_I32U_TO_I64:
          valI64[r] = BigInt(valI32[a]! >>> 0);
          break;
        case CpuOp.PROMOTE_F32_TO_F64:
          valF64[r] = valF32[a]!;
          break;
        case CpuOp.DEMOTE_F64_TO_F32:
          valF32[r] = Math.fround(valF64[a]!);
          break;
        case CpuOp.TRUNC_F32_TO_I32S:
          valI32[r] = truncSatI32S(valF32[a]!);
          break;
        case CpuOp.TRUNC_F32_TO_I32U:
          valI32[r] = truncSatI32U(valF32[a]!);
          break;
        case CpuOp.TRUNC_F64_TO_I32S:
          valI32[r] = truncSatI32S(valF64[a]!);
          break;
        case CpuOp.TRUNC_F64_TO_I32U:
          valI32[r] = truncSatI32U(valF64[a]!);
          break;
        case CpuOp.TRUNC_F32_TO_I64S:
          valI64[r] = truncSatI64S(valF32[a]!);
          break;
        case CpuOp.TRUNC_F32_TO_I64U:
          valI64[r] = truncSatI64U(valF32[a]!);
          break;
        case CpuOp.TRUNC_F64_TO_I64S:
          valI64[r] = truncSatI64S(valF64[a]!);
          break;
        case CpuOp.TRUNC_F64_TO_I64U:
          valI64[r] = truncSatI64U(valF64[a]!);
          break;
        case CpuOp.CONVERT_I32S_TO_F32:
          valF32[r] = Math.fround(valI32[a]!);
          break;
        case CpuOp.CONVERT_I32U_TO_F32:
          valF32[r] = Math.fround(valI32[a]! >>> 0);
          break;
        case CpuOp.CONVERT_I32S_TO_F64:
          valF64[r] = valI32[a]!;
          break;
        case CpuOp.CONVERT_I32U_TO_F64:
          valF64[r] = valI32[a]! >>> 0;
          break;
        case CpuOp.CONVERT_I64S_TO_F32:
          valF32[r] = Math.fround(Number(valI64[a]!));
          break;
        case CpuOp.CONVERT_I64U_TO_F32:
          valF32[r] = Math.fround(Number(BigInt.asUintN(64, valI64[a]!)));
          break;
        case CpuOp.CONVERT_I64S_TO_F64:
          valF64[r] = Number(valI64[a]!);
          break;
        case CpuOp.CONVERT_I64U_TO_F64:
          valF64[r] = Number(BigInt.asUintN(64, valI64[a]!));
          break;
        case CpuOp.BITCAST_I32_TO_F32:
          F32_SCRATCH_DV.setInt32(0, valI32[a]!, true);
          valF32[r] = F32_SCRATCH_DV.getFloat32(0, true);
          break;
        case CpuOp.BITCAST_F32_TO_I32:
          F32_SCRATCH_DV.setFloat32(0, valF32[a]!, true);
          valI32[r] = F32_SCRATCH_DV.getInt32(0, true);
          break;
        case CpuOp.BITCAST_I64_TO_F64:
          SCRATCH8_DV.setBigInt64(0, valI64[a]!, true);
          valF64[r] = SCRATCH8_DV.getFloat64(0, true);
          break;
        case CpuOp.BITCAST_F64_TO_I64:
          SCRATCH8_DV.setFloat64(0, valF64[a]!, true);
          valI64[r] = SCRATCH8_DV.getBigInt64(0, true);
          break;

        case CpuOp.SELECT: {
          const src = valI32[a]! !== 0 ? b : c;
          const kind = block.valKinds[r]!;
          if (kind === 0) valI32[r] = valI32[src]!;
          else if (kind === 1) valI64[r] = valI64[src]!;
          else if (kind === 2) valF32[r] = valF32[src]!;
          else valF64[r] = valF64[src]!;
          break;
        }
        case CpuOp.IF:
          if (valI32[a]! === 0) ip = b + 1; // skip past IF/ELSE or to END_IF+1
          break;
        case CpuOp.ELSE:
          ip = b + 1; // came from then-branch, skip to END_IF+1
          break;
        case CpuOp.END_IF:
          break;

        case CpuOp.LOAD:
          if (
            this.loadSpace(
              views,
              spaces[b]!,
              valI32[a]! >>> 0,
              c,
              insnCycleOff,
              callbacks,
              r,
              insnPc,
            )
          ) {
            checkMmioAttention();
          }
          break;
        case CpuOp.STORE:
          if (
            this.storeSpace(
              layout,
              core.index,
              views,
              spaces[r]!,
              valI32[a]! >>> 0,
              c,
              insnCycleOff,
              callbacks,
              b,
              insnPc,
            )
          ) {
            checkMmioAttention();
          }
          break;
        case CpuOp.LOAD_LINK: {
          const space = spaces[b]!;
          const addr = (valI32[a]! & space.addressMask) >>> 0;
          if (this.loadSpace(views, space, addr, c, insnCycleOff, callbacks, r, insnPc)) {
            checkMmioAttention();
          }
          views.u64[(ccb + CCB_EXCL_ADDR_OFF) >>> 3] = (BigInt(space.index) << 32n) | BigInt(addr);
          views.u32[(ccb + CCB_EXCL_VALID_OFF) >>> 2] = 1;
          break;
        }
        case CpuOp.STORE_COND: {
          const spaceIdx = (c >>> 4) & 0xff;
          const flags = c & 0xf;
          const space = spaces[spaceIdx]!;
          const addr = (valI32[a]! & space.addressMask) >>> 0;
          const expectedKey = (BigInt(space.index) << 32n) | BigInt(addr);
          if (
            views.u32[(ccb + CCB_EXCL_VALID_OFF) >>> 2] === 1 &&
            views.u64[(ccb + CCB_EXCL_ADDR_OFF) >>> 3] === expectedKey
          ) {
            if (
              this.storeSpace(
                layout,
                core.index,
                views,
                space,
                addr,
                flags,
                insnCycleOff,
                callbacks,
                b,
                insnPc,
              )
            ) {
              checkMmioAttention();
            }
            views.u32[(ccb + CCB_EXCL_VALID_OFF) >>> 2] = 0;
            valI32[r] = 1;
          } else {
            valI32[r] = 0;
          }
          break;
        }
        case CpuOp.ATOMIC_CMPSWAP: {
          const replId = c >>> 12;
          const spaceIdx = (c >>> 4) & 0xff;
          const flags = c & 0xf;
          const space = spaces[spaceIdx]!;
          const width = unpackMemWidth(flags);
          const addr = (valI32[a]! & space.addressMask) >>> 0;
          if (this.loadSpace(views, space, addr, flags, insnCycleOff, callbacks, r, insnPc)) {
            checkMmioAttention();
          }
          if (width === 8) {
            if (valI64[r]! === valI64[b]!) {
              if (
                this.storeSpace(
                  layout,
                  core.index,
                  views,
                  space,
                  addr,
                  flags,
                  insnCycleOff,
                  callbacks,
                  replId,
                  insnPc,
                )
              ) {
                checkMmioAttention();
              }
            }
          } else if (valI32[r]! === valI32[b]!) {
            if (
              this.storeSpace(
                layout,
                core.index,
                views,
                space,
                addr,
                flags,
                insnCycleOff,
                callbacks,
                replId,
                insnPc,
              )
            ) {
              checkMmioAttention();
            }
          }
          break;
        }
        case CpuOp.MEM_COPY: {
          const srcSpace = spaces[r & 0xff]!;
          const dstSpace = spaces[(r >>> 8) & 0xff]!;
          const dstAddr = (valI32[a]! & dstSpace.addressMask) >>> 0;
          const srcAddr = (valI32[b]! & srcSpace.addressMask) >>> 0;
          const lenBytes = valI32[c]! >>> 0;
          if (lenBytes > 0) {
            const resolveArenaOff = (
              sp: CpuSpaceLayout,
              addr: number,
              len: number,
              needWrite: boolean,
            ): number => {
              if (sp.directMode) {
                if (needWrite && (!sp.directWritable || sp.directExecutable)) return -1;
                const lim = sp.directSize ?? sp.addressMask + 1;
                if (addr + len <= lim) return sp.directArenaBase + addr;
                return -1;
              }
              for (const rng of sp.staticRanges) {
                if (needWrite && (!rng.writable || rng.executable)) continue;
                if (
                  addr >= rng.base &&
                  addr - rng.base <= rng.size &&
                  len <= rng.size - (addr - rng.base)
                ) {
                  return rng.arenaOffset + (addr - rng.base);
                }
              }
              return -1;
            };
            const dstOff = resolveArenaOff(dstSpace, dstAddr, lenBytes, true);
            const srcOff = resolveArenaOff(srcSpace, srcAddr, lenBytes, false);
            if (dstOff >= 0 && srcOff >= 0) {
              views.u8.copyWithin(dstOff, srcOff, srcOff + lenBytes);
              if (layout.cores.length > 1) {
                for (let off = 0; off < lenBytes; off += 16) {
                  invalidatePeerReservations(
                    layout,
                    views,
                    core.index,
                    dstSpace.index,
                    dstAddr + off,
                  );
                }
                invalidatePeerReservations(
                  layout,
                  views,
                  core.index,
                  dstSpace.index,
                  dstAddr + lenBytes - 1,
                );
              }
            } else if (
              callbacks.memCopy !== undefined &&
              callbacks.memCopy(
                srcSpace.index,
                srcAddr,
                dstSpace.index,
                dstAddr,
                1,
                lenBytes,
                1,
              ) === lenBytes
            ) {
              // Handled completely by host memCopy
            } else {
              // Memmove-safe byte-by-byte fallback via callbacks/spaces
              const tmp = new Uint8Array(lenBytes);
              for (let k = 0; k < lenBytes; k++) {
                const sA = ((srcAddr + k) & srcSpace.addressMask) >>> 0;
                tmp[k] =
                  callbacks.mmioRead32(srcSpace.index, sA, 1, 0, insnCycleOff, insnPc) & 0xff;
              }
              for (let k = 0; k < lenBytes; k++) {
                const dA = ((dstAddr + k) & dstSpace.addressMask) >>> 0;
                callbacks.mmioWrite32(dstSpace.index, dA, 1, tmp[k]!, insnCycleOff, insnPc);
              }
            }
          }
          break;
        }

        case CpuOp.READ_PIN: {
          const pinSlot = layout.pins[a]!.arenaOffset;
          const word = views.i32[(pinSlot + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2]!;
          const lvl = word & 3;
          valI32[r] = lvl === 0 ? 0 : lvl === 1 ? 1 : -1;
          break;
        }
        case CpuOp.WRITE_PIN: {
          const pin = layout.pins[r]!;
          const lvl = valI32[a]!;
          const normLvl = lvl < 0 ? -1 : lvl !== 0 ? 1 : 0;
          const resOhms = b >= 0 && b < block.f64Count ? block.f64Pool[b]! : 25;
          const resCode =
            Math.min(0x3fff_ffff, Math.max(1, Math.round(resOhms * 1000))) & 0x3fff_ffff;
          const driveCode = normLvl < 0 ? -1 : (normLvl << 30) | resCode;
          const prevCode = views.i32[(pin.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2]!;
          if (prevCode !== driveCode) {
            views.i32[(pin.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2] = driveCode;
            const connected =
              (views.i32[(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2]! & 0x8000_0000) !==
              0;
            if (connected) {
              callbacks.writePinDrive(pin.index, normLvl, resCode, insnCycleOff + insnCycles);
              pinExit = true;
            } else {
              views.u32[(ccb + CCB_DEFERRED_PIN_DIRTY_OFF) >>> 2] = 1;
            }
          }
          break;
        }
        case CpuOp.NOW_PS: {
          const endPs = views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3]!;
          const cycPs = BigInt(views.u32[(ccb + CCB_CYCLE_PS_OFF) >>> 2]!);
          const remLeft = BigInt(views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]!);
          const remBlock = BigInt(block.totalCycles - a);
          valI64[r] = endPs - (remLeft + remBlock) * cycPs;
          break;
        }

        case CpuOp.FALLTHROUGH:
        case CpuOp.BRANCH:
          return finishWithExit(
            pinExit ? CPU_EXIT_PIN_FLUSH : mmioExit ? CPU_EXIT_ATTENTION : CPU_EXIT_QUANTUM_END,
            a >>> 0,
            true,
          );
        case CpuOp.COND_BRANCH:
          return finishWithExit(
            pinExit ? CPU_EXIT_PIN_FLUSH : mmioExit ? CPU_EXIT_ATTENTION : CPU_EXIT_QUANTUM_END,
            (valI32[a]! !== 0 ? b : c) >>> 0,
            true,
          );
        case CpuOp.JUMP:
          return finishWithExit(
            pinExit ? CPU_EXIT_PIN_FLUSH : mmioExit ? CPU_EXIT_ATTENTION : CPU_EXIT_QUANTUM_END,
            valI32[a]! >>> 0,
            true,
          );
        case CpuOp.SLEEP: {
          const resumePc = r !== 0 ? a >>> 0 : insnPc >>> 0;
          views.u32[(ccb + CCB_RUN_STATE_OFF) >>> 2] = CPU_RUN_SLEEP;
          return finishWithExit(CPU_EXIT_SLEEP, resumePc, true);
        }
        case CpuOp.HALT: {
          const haltPc = r !== 0 ? a >>> 0 : insnPc >>> 0;
          views.u32[(ccb + CCB_RUN_STATE_OFF) >>> 2] = CPU_RUN_HALT;
          return finishWithExit(CPU_EXIT_HALT, haltPc, true);
        }
        case CpuOp.TRAP: {
          const arg0 = b >= 0 ? valI32[b]! >>> 0 : 0;
          const arg1 = c >= 0 ? valI32[c]! >>> 0 : 0;
          views.u32[(ccb + CCB_TRAP_ID_OFF) >>> 2] = a >>> 0;
          views.u32[(ccb + CCB_TRAP_ARG0_OFF) >>> 2] = arg0;
          views.u32[(ccb + CCB_TRAP_ARG1_OFF) >>> 2] = arg1;
          views.u32[(ccb + CCB_TRAP_PC_OFF) >>> 2] = insnPc >>> 0;
          const extra = callbacks.trap(a >>> 0, arg0, arg1, insnPc, insnCycleOff + insnCycles);
          // onTrap may update PC & cyclesLeft; keep CCB synchronized
          const nextPc = readRegU32(views, pcReg);
          views.u32[(ccb + CCB_PC_OFF) >>> 2] = nextPc;
          refundRemaining(true);
          if (extra > 0) {
            views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] =
              views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]! - extra;
          }
          views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3] =
            views.u64[(ccb + CCB_INSN_COUNT_OFF) >>> 3]! + BigInt(executedInsns);
          views.i32[(ccb + CCB_EXIT_REASON_OFF) >>> 2] = CPU_EXIT_TRAP;
          return CPU_EXIT_TRAP;
        }
        case CpuOp.COPY: {
          const kind = block.valKinds[r]!;
          if (kind === 0) valI32[r] = valI32[a]!;
          else if (kind === 1) valI64[r] = valI64[a]!;
          else if (kind === 2) valF32[r] = valF32[a]!;
          else valF64[r] = valF64[a]!;
          break;
        }
        default:
          throw new Error(`Unsupported CpuOp ${op}`);
      }
    }

    return finishWithExit(CPU_EXIT_QUANTUM_END, block.exitPc, true);
  }
}
