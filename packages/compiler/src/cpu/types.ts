/**
 * ISA-agnostic CPU IR, Arena layout, and Wasm-JIT compiler contracts.
 */

export type CpuValKind = 'i32' | 'i64' | 'f32' | 'f64';
export type CpuRegType = 'u8' | 'u16' | 'u32' | 'u64' | 'f32' | 'f64';
export type CpuRegRole = 'pc' | 'sp' | 'lr' | 'status' | 'gpr' | 'fpu' | 'csr';
export type CpuAccessWidth = 1 | 2 | 4 | 8;
export type CpuEndianness = 'little' | 'big';

export interface CpuValue {
  readonly id: number;
  readonly kind: CpuValKind;
}

export interface CpuRegSpec {
  readonly name: string;
  readonly type: CpuRegType;
  readonly initial?: number | bigint | undefined;
  readonly role?: CpuRegRole | undefined;
  readonly constZero?: boolean | undefined;
  readonly aliasOf?: { readonly reg: string; readonly byteOffset: number } | undefined;
}

export interface CpuFlagSpec {
  readonly name: string;
  readonly initial?: 0 | 1 | undefined;
}

export interface CpuStaticRangeSpec {
  readonly base: number;
  readonly size: number;
  readonly memory: string;
  readonly offset: number;
  readonly writable: boolean;
  readonly executable: boolean;
}

export interface CpuStaticRangeLayout {
  readonly base: number;
  readonly size: number;
  readonly arenaOffset: number;
  readonly writable: boolean;
  readonly executable: boolean;
  readonly memory?: string | undefined;
}

export interface CpuSpaceSpec {
  readonly name: string;
  readonly addressBits: 8 | 16 | 24 | 32;
  readonly pageBits?: number | undefined;
  readonly unmapped?: 'zero' | 'fault' | undefined;
  /** Direct-mask fast mode when entire space maps 1:1 into a single RAM/ROM slice with no MMIO/watchpoints. */
  readonly directSlice?:
    | {
        readonly memory: string;
        readonly offset: number;
        readonly size: number;
        readonly writable: boolean;
        readonly executable: boolean;
      }
    | undefined;
  /** Known static memory ranges mapped into this space for const-address Soft-TLB bypass. */
  readonly staticRanges?: readonly CpuStaticRangeSpec[] | undefined;
}

export interface CpuMemorySpec {
  readonly name: string;
  readonly size: number;
}

export interface CpuCoreSpec {
  readonly id: string;
  readonly isaId: string;
  readonly codeSpace: string;
  readonly dataSpaces?: Readonly<Record<string, string>> | undefined;
  readonly endianness: CpuEndianness;
  readonly registers: readonly CpuRegSpec[];
  readonly flags: readonly CpuFlagSpec[];
}

export const CPU_RUN_ACTIVE = 0;
export const CPU_RUN_SLEEP = 1;
export const CPU_RUN_HALT = 2;
export const CPU_RUN_RESET = 3;

export const CPU_EXIT_QUANTUM_END = 0;
export const CPU_EXIT_ATTENTION = 1;
export const CPU_EXIT_SLEEP = 2;
export const CPU_EXIT_HALT = 3;
export const CPU_EXIT_TRAP = 4;
export const CPU_EXIT_BREAKPOINT = 5;
export const CPU_EXIT_FAULT = 6;
export const CPU_EXIT_BLOCK_MISS = 7;
export const CPU_EXIT_PIN_FLUSH = 8;

export const CPU_ATTN_IRQ = 1 << 0;
export const CPU_ATTN_TIMER = 1 << 1;
export const CPU_ATTN_PIN_FLUSH = 1 << 2;
export const CPU_ATTN_RESCHED = 1 << 3;
export const CPU_ATTN_DEBUG = 1 << 4;
export const CPU_ATTN_RESET = 1 << 5;

/** Core Control Block (192 bytes = 3 * 64B cache lines per core, 64-byte aligned). */
export const CCB_STRIDE = 192;
// Cache Line 0 (0x00..0x3f): core-private hot execution fields
export const CCB_PC_OFF = 0x00; // u32
export const CCB_CYCLES_LEFT_OFF = 0x04; // i32
export const CCB_CYCLE_PS_OFF = 0x08; // u32
export const CCB_RUN_STATE_OFF = 0x0c; // u32
export const CCB_BURST_END_PS_OFF = 0x10; // i64
export const CCB_INSN_COUNT_OFF = 0x18; // u64
export const CCB_CYCLE_REM_OFF = 0x20; // u32 (remaining cycles in exited block for precise time projection)
export const CCB_CLOCK_BASE_PS_OFF = 0x28; // i64 (burst startPs for zero-exit clock/counter reads)
export const CCB_CODE_EPOCH_OFF = 0x30; // u32 (monotonically incremented on code/flash write or loadBytes)
export const CCB_DEFERRED_PIN_DIRTY_OFF = 0x34; // u32 (non-zero when any deferrable pin drive changed since last flush)
// Cache Line 1 (0x40..0x7f): inter-core snooped / synchronization fields
export const CCB_ATTENTION_OFF = 0x40; // u32
export const CCB_EXCL_ADDR_OFF = 0x48; // u64
export const CCB_EXCL_MASK_OFF = 0x50; // u32 (bitmask of cores holding valid reservation)
export const CCB_EXCL_VALID_OFF = 0x54; // u32 (1 = valid reservation on this core)
export const CCB_IRQ_PENDING_OFF = 0x58; // u32 (pending IRQ bitmap for 1-instruction back-edge check)
export const CCB_IRQ_ENABLED_OFF = 0x5c; // u32 (enabled IRQ bitmap for 1-instruction back-edge check)
// Cache Line 2 (0x80..0xbf): cold exit / trap / fault metadata
export const CCB_EXIT_REASON_OFF = 0x80; // u32
export const CCB_TRAP_ID_OFF = 0x84; // u32
export const CCB_TRAP_ARG0_OFF = 0x88; // u32
export const CCB_TRAP_ARG1_OFF = 0x8c; // u32
export const CCB_FAULT_ADDR_OFF = 0x90; // u32
export const CCB_TRAP_PC_OFF = 0x94; // u32

/** Soft-TLB entry (16 bytes per page entry). */
export const TLB_ENTRY_STRIDE = 16;
export const TLB_READ_TAG_OFF = 0; // u32 (virtual page base when RAM-readable, else 0xFFFFFFFF)
export const TLB_WRITE_TAG_OFF = 4; // u32 (virtual page base when RAM-writable & clean, else 0xFFFFFFFF)
export const TLB_ARENA_DELTA_OFF = 8; // i32 (arenaOffset = (addr >>> 0) + arenaDelta)
export const TLB_META_OFF = 12; // u32 (flags: bit0=ram, bit1=writable, bit2=executable, bit3=watchR, bit4=watchW)

export const TLB_META_RAM = 1 << 0;
export const TLB_META_WRITABLE = 1 << 1;
export const TLB_META_EXECUTABLE = 1 << 2;
export const TLB_META_WATCH_R = 1 << 3;
export const TLB_META_WATCH_W = 1 << 4;
export const TLB_INVALID_TAG = 0xffff_ffff;

/** Pin state entry in CpuArena (8 bytes per pin). */
export const PIN_ENTRY_STRIDE = 8;
export const PIN_DRIVE_CODE_OFF = 0; // i32 (-1 = Hi-Z, >= 0 = packed (level << 30) | resCode, or -2 = uninit)
export const PIN_CONNECTED_AND_LEVEL_OFF = 4; // i32: bit31 = connected (1/0), bits 0..1 = level (0=low, 1=high, 2=unknown)

/** Cross-region WebAssembly.Table dispatch cache in CpuArena (8 bytes per slot). */
export const CPU_DISPATCH_ENTRIES = 1024;
export const CPU_DISPATCH_MASK = CPU_DISPATCH_ENTRIES - 1;
export const CPU_DISPATCH_ENTRY_STRIDE = 8; // +0: u32 pcTag, +4: i32 tableSlot (0 = empty; slots start at 1)

export interface CpuRegLayout {
  readonly index: number;
  readonly name: string;
  readonly type: CpuRegType;
  readonly kind: CpuValKind;
  readonly role: CpuRegRole;
  readonly byteOffset: number;
  readonly byteSize: number;
  readonly constZero: boolean;
  readonly aliasBaseIndex: number;
  readonly initial: number | bigint;
}

export interface CpuFlagLayout {
  readonly index: number;
  readonly name: string;
  readonly byteOffset: number;
  readonly initial: 0 | 1;
}

export interface CpuCoreLayout {
  readonly index: number;
  readonly id: string;
  readonly isaId: string;
  readonly codeSpaceIndex: number;
  readonly spaceByAlias: ReadonlyMap<string, CpuSpaceLayout>;
  readonly endianness: CpuEndianness;
  readonly ccbOffset: number;
  readonly dispatchTableOffset: number;
  readonly pcRegIndex: number;
  readonly registers: readonly CpuRegLayout[];
  readonly regByName: ReadonlyMap<string, CpuRegLayout>;
  readonly flags: readonly CpuFlagLayout[];
  readonly flagByName: ReadonlyMap<string, CpuFlagLayout>;
}

export interface CpuSpaceLayout {
  readonly index: number;
  readonly name: string;
  readonly addressBits: 8 | 16 | 24 | 32;
  readonly addressMask: number;
  readonly pageBits: number;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly tlbOffset: number;
  readonly tlbEntries: number;
  readonly directMode: boolean;
  readonly directArenaBase: number;
  readonly directSize?: number | undefined;
  readonly directWritable: boolean;
  readonly directExecutable: boolean;
  readonly directMemory?: string | undefined;
  readonly unmappedFault: boolean;
  readonly staticRanges: readonly CpuStaticRangeLayout[];
}

export interface CpuMemoryLayout {
  readonly index: number;
  readonly name: string;
  readonly size: number;
  readonly arenaOffset: number;
}

export interface CpuPinLayout {
  readonly index: number;
  readonly name: string;
  readonly arenaOffset: number;
}

export interface CpuArenaLayout {
  readonly signature: string;
  readonly cores: readonly CpuCoreLayout[];
  readonly spaces: readonly CpuSpaceLayout[];
  readonly spaceByName: ReadonlyMap<string, CpuSpaceLayout>;
  readonly memories: readonly CpuMemoryLayout[];
  readonly memoryByName: ReadonlyMap<string, CpuMemoryLayout>;
  readonly pins: readonly CpuPinLayout[];
  readonly pinByName: ReadonlyMap<string, CpuPinLayout>;
  readonly totalBytes: number;
  readonly pageCount: number;
}

export interface CpuMmioInlineDescriptor {
  readonly spaceIndex: number;
  readonly address: number;
  readonly width: CpuAccessWidth;
  readonly isWrite: boolean;
  /** Encoded IR slice for static MMIO read/write if provided by device. */
  readonly tape: Int32Array;
  readonly f64Pool: readonly number[];
  readonly resultValueId: number;
  readonly addrArgValueId: number;
  readonly writeArgValueId: number;
}

export interface CpuIrBuilder {
  constI32(value: number): CpuValue;
  constI64(value: bigint): CpuValue;
  constF32(value: number): CpuValue;
  constF64(value: number): CpuValue;

  readReg(name: string): CpuValue;
  writeReg(name: string, value: CpuValue): void;
  readFlag(name: string): CpuValue;
  writeFlag(name: string, value: CpuValue): void;

  // 32-bit integer arithmetic & bitwise
  addI32(a: CpuValue, b: CpuValue): CpuValue;
  subI32(a: CpuValue, b: CpuValue): CpuValue;
  mulI32(a: CpuValue, b: CpuValue): CpuValue;
  sdivI32(a: CpuValue, b: CpuValue): CpuValue;
  udivI32(a: CpuValue, b: CpuValue): CpuValue;
  sremI32(a: CpuValue, b: CpuValue): CpuValue;
  uremI32(a: CpuValue, b: CpuValue): CpuValue;
  imulhI32(a: CpuValue, b: CpuValue): CpuValue;
  umulhI32(a: CpuValue, b: CpuValue): CpuValue;
  andI32(a: CpuValue, b: CpuValue): CpuValue;
  orI32(a: CpuValue, b: CpuValue): CpuValue;
  xorI32(a: CpuValue, b: CpuValue): CpuValue;
  shlI32(a: CpuValue, b: CpuValue): CpuValue;
  shrUI32(a: CpuValue, b: CpuValue): CpuValue;
  shrSI32(a: CpuValue, b: CpuValue): CpuValue;
  rotlI32(a: CpuValue, b: CpuValue): CpuValue;
  rotrI32(a: CpuValue, b: CpuValue): CpuValue;
  clzI32(a: CpuValue): CpuValue;
  ctzI32(a: CpuValue): CpuValue;
  popcntI32(a: CpuValue): CpuValue;
  zext8I32(a: CpuValue): CpuValue;
  zext16I32(a: CpuValue): CpuValue;
  sext8I32(a: CpuValue): CpuValue;
  sext16I32(a: CpuValue): CpuValue;

  // Carry, borrow, overflow, parity helpers (return i32 0 | 1)
  uaddCarryI32(a: CpuValue, b: CpuValue, cin?: CpuValue): CpuValue;
  saddOverflowI32(a: CpuValue, b: CpuValue, cin?: CpuValue): CpuValue;
  usubBorrowI32(a: CpuValue, b: CpuValue, bin?: CpuValue): CpuValue;
  ssubOverflowI32(a: CpuValue, b: CpuValue, bin?: CpuValue): CpuValue;
  parity8(a: CpuValue): CpuValue;

  // 32-bit comparisons (return i32 0 | 1)
  eqI32(a: CpuValue, b: CpuValue): CpuValue;
  neI32(a: CpuValue, b: CpuValue): CpuValue;
  ltSI32(a: CpuValue, b: CpuValue): CpuValue;
  ltUI32(a: CpuValue, b: CpuValue): CpuValue;
  gtSI32(a: CpuValue, b: CpuValue): CpuValue;
  gtUI32(a: CpuValue, b: CpuValue): CpuValue;
  leSI32(a: CpuValue, b: CpuValue): CpuValue;
  leUI32(a: CpuValue, b: CpuValue): CpuValue;
  geSI32(a: CpuValue, b: CpuValue): CpuValue;
  geUI32(a: CpuValue, b: CpuValue): CpuValue;
  eqzI32(a: CpuValue): CpuValue;

  // 64-bit integer operations
  addI64(a: CpuValue, b: CpuValue): CpuValue;
  subI64(a: CpuValue, b: CpuValue): CpuValue;
  mulI64(a: CpuValue, b: CpuValue): CpuValue;
  sdivI64(a: CpuValue, b: CpuValue): CpuValue;
  udivI64(a: CpuValue, b: CpuValue): CpuValue;
  sremI64(a: CpuValue, b: CpuValue): CpuValue;
  uremI64(a: CpuValue, b: CpuValue): CpuValue;
  andI64(a: CpuValue, b: CpuValue): CpuValue;
  orI64(a: CpuValue, b: CpuValue): CpuValue;
  xorI64(a: CpuValue, b: CpuValue): CpuValue;
  shlI64(a: CpuValue, b: CpuValue): CpuValue;
  shrUI64(a: CpuValue, b: CpuValue): CpuValue;
  shrSI64(a: CpuValue, b: CpuValue): CpuValue;
  rotlI64(a: CpuValue, b: CpuValue): CpuValue;
  rotrI64(a: CpuValue, b: CpuValue): CpuValue;
  clzI64(a: CpuValue): CpuValue;
  ctzI64(a: CpuValue): CpuValue;
  popcntI64(a: CpuValue): CpuValue;
  eqI64(a: CpuValue, b: CpuValue): CpuValue;
  neI64(a: CpuValue, b: CpuValue): CpuValue;
  ltSI64(a: CpuValue, b: CpuValue): CpuValue;
  ltUI64(a: CpuValue, b: CpuValue): CpuValue;
  gtSI64(a: CpuValue, b: CpuValue): CpuValue;
  gtUI64(a: CpuValue, b: CpuValue): CpuValue;
  leSI64(a: CpuValue, b: CpuValue): CpuValue;
  leUI64(a: CpuValue, b: CpuValue): CpuValue;
  geSI64(a: CpuValue, b: CpuValue): CpuValue;
  geUI64(a: CpuValue, b: CpuValue): CpuValue;
  eqzI64(a: CpuValue): CpuValue;

  // Single-precision floating point (f32)
  addF32(a: CpuValue, b: CpuValue): CpuValue;
  subF32(a: CpuValue, b: CpuValue): CpuValue;
  mulF32(a: CpuValue, b: CpuValue): CpuValue;
  divF32(a: CpuValue, b: CpuValue): CpuValue;
  fmaF32(a: CpuValue, b: CpuValue, c: CpuValue): CpuValue;
  sqrtF32(a: CpuValue): CpuValue;
  absF32(a: CpuValue): CpuValue;
  negF32(a: CpuValue): CpuValue;
  minF32(a: CpuValue, b: CpuValue): CpuValue;
  maxF32(a: CpuValue, b: CpuValue): CpuValue;
  floorF32(a: CpuValue): CpuValue;
  ceilF32(a: CpuValue): CpuValue;
  truncF32(a: CpuValue): CpuValue;
  nearestF32(a: CpuValue): CpuValue;
  eqF32(a: CpuValue, b: CpuValue): CpuValue;
  neF32(a: CpuValue, b: CpuValue): CpuValue;
  ltF32(a: CpuValue, b: CpuValue): CpuValue;
  gtF32(a: CpuValue, b: CpuValue): CpuValue;
  leF32(a: CpuValue, b: CpuValue): CpuValue;
  geF32(a: CpuValue, b: CpuValue): CpuValue;

  // Double-precision floating point (f64)
  addF64(a: CpuValue, b: CpuValue): CpuValue;
  subF64(a: CpuValue, b: CpuValue): CpuValue;
  mulF64(a: CpuValue, b: CpuValue): CpuValue;
  divF64(a: CpuValue, b: CpuValue): CpuValue;
  fmaF64(a: CpuValue, b: CpuValue, c: CpuValue): CpuValue;
  sqrtF64(a: CpuValue): CpuValue;
  absF64(a: CpuValue): CpuValue;
  negF64(a: CpuValue): CpuValue;
  minF64(a: CpuValue, b: CpuValue): CpuValue;
  maxF64(a: CpuValue, b: CpuValue): CpuValue;
  floorF64(a: CpuValue): CpuValue;
  ceilF64(a: CpuValue): CpuValue;
  truncF64(a: CpuValue): CpuValue;
  nearestF64(a: CpuValue): CpuValue;
  eqF64(a: CpuValue, b: CpuValue): CpuValue;
  neF64(a: CpuValue, b: CpuValue): CpuValue;
  ltF64(a: CpuValue, b: CpuValue): CpuValue;
  gtF64(a: CpuValue, b: CpuValue): CpuValue;
  leF64(a: CpuValue, b: CpuValue): CpuValue;
  geF64(a: CpuValue, b: CpuValue): CpuValue;

  // Conversions & bitcasts
  wrapI64ToI32(a: CpuValue): CpuValue;
  extendI32SToI64(a: CpuValue): CpuValue;
  extendI32UToI64(a: CpuValue): CpuValue;
  promoteF32ToF64(a: CpuValue): CpuValue;
  demoteF64ToF32(a: CpuValue): CpuValue;
  truncF32ToI32S(a: CpuValue): CpuValue;
  truncF32ToI32U(a: CpuValue): CpuValue;
  truncF64ToI32S(a: CpuValue): CpuValue;
  truncF64ToI32U(a: CpuValue): CpuValue;
  truncF32ToI64S(a: CpuValue): CpuValue;
  truncF32ToI64U(a: CpuValue): CpuValue;
  truncF64ToI64S(a: CpuValue): CpuValue;
  truncF64ToI64U(a: CpuValue): CpuValue;
  convertI32SToF32(a: CpuValue): CpuValue;
  convertI32UToF32(a: CpuValue): CpuValue;
  convertI32SToF64(a: CpuValue): CpuValue;
  convertI32UToF64(a: CpuValue): CpuValue;
  convertI64SToF32(a: CpuValue): CpuValue;
  convertI64UToF32(a: CpuValue): CpuValue;
  convertI64SToF64(a: CpuValue): CpuValue;
  convertI64UToF64(a: CpuValue): CpuValue;
  bitcastI32ToF32(a: CpuValue): CpuValue;
  bitcastF32ToI32(a: CpuValue): CpuValue;
  bitcastI64ToF64(a: CpuValue): CpuValue;
  bitcastF64ToI64(a: CpuValue): CpuValue;

  // Conditional selection & structured branch
  select(condI32: CpuValue, trueVal: CpuValue, falseVal: CpuValue): CpuValue;
  if(condI32: CpuValue, thenBranch: () => void, elseBranch?: () => void): void;

  // Memory & atomics
  load(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    signed?: boolean,
    endian?: CpuEndianness,
  ): CpuValue;
  store(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    value: CpuValue,
    endian?: CpuEndianness,
  ): void;
  loadLink(space: string, width: CpuAccessWidth, addr: CpuValue): CpuValue;
  storeCond(space: string, width: CpuAccessWidth, addr: CpuValue, value: CpuValue): CpuValue;
  atomicCmpswap(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    expected: CpuValue,
    replacement: CpuValue,
  ): CpuValue;
  /** Bulk byte copy between address spaces (memmove-safe; lowers to native Wasm `memory.copy`). */
  memCopy?(
    dstSpace: string,
    dstAddr: CpuValue,
    srcSpace: string,
    srcAddr: CpuValue,
    lengthBytes: CpuValue,
  ): void;

  // Pin I/O & exact timestamp
  readPinLevel(pin: string): CpuValue;
  writePinDrive(pin: string, level: CpuValue, resistance?: number): void;
  nowPs(): CpuValue;

  // Terminators
  fallthrough(nextPc: number): void;
  branch(targetPc: number): void;
  condBranch(condI32: CpuValue, truePc: number, falsePc: number): void;
  jump(targetPc: CpuValue): void;
  sleep(resumePc?: number): void;
  halt(haltPc?: number): void;
  trap(trapId: number, arg0?: CpuValue, arg1?: CpuValue): void;
}

export interface DecodedCpuInstruction {
  readonly size: number;
  readonly cycles: number;
  readonly mayRaiseAttention?: boolean | undefined;
}

export type CpuAffineCondOp = 'ne' | 'ltu' | 'leu' | 'gtu' | 'geu' | 'lts' | 'les' | 'gts' | 'ges';

export type CpuAffineFlagKind =
  | 'n'
  | 'z'
  | 'sub_c_not_borrow'
  | 'sub_borrow'
  | 'sub_ovf'
  | 'add_carry'
  | 'add_ovf'
  | 'const0'
  | 'const1';

export interface CpuAffineFlagWrite {
  readonly flagIndex: number;
  readonly kind: CpuAffineFlagKind;
}

export type CpuLoopFoldPlan =
  | {
      readonly kind: 'spin';
      readonly loopCycles: number;
    }
  | {
      readonly kind: 'affine';
      readonly regIndex: number;
      readonly step: number;
      readonly limit: number;
      readonly mask: number;
      readonly condOp: CpuAffineCondOp;
      readonly auxRegIndex: number;
      readonly auxDelta: number;
      readonly auxMask: number;
      readonly flagOp?: 'add' | 'sub' | undefined;
      readonly flagImm?: number | undefined;
      readonly flagWrites?: readonly CpuAffineFlagWrite[] | undefined;
      readonly loopCycles: number;
    }
  | {
      readonly kind: 'memfill';
      readonly ptrRegIndex: number;
      readonly cntRegIndex: number;
      readonly ptrStep: number;
      readonly cntStep: number;
      readonly cntLimit: number;
      readonly cntMask: number;
      readonly spaceIndex: number;
      readonly width: 1 | 2 | 4;
      readonly valueConst: number;
      readonly valueIsConst: boolean;
      readonly valueRegIndex: number;
      readonly flagOp?: 'add' | 'sub' | undefined;
      readonly flagImm?: number | undefined;
      readonly flagWrites?: readonly CpuAffineFlagWrite[] | undefined;
      readonly loopCycles: number;
    }
  | {
      readonly kind: 'memcopy';
      readonly srcRegIndex: number;
      readonly dstRegIndex: number;
      readonly cntRegIndex: number;
      readonly ptrStep: number;
      readonly cntStep: number;
      readonly cntLimit: number;
      readonly cntMask: number;
      readonly cntCondOp: CpuAffineCondOp;
      readonly srcSpaceIndex: number;
      readonly dstSpaceIndex: number;
      readonly width: 1 | 2 | 4;
      readonly srcMask: number;
      readonly dstMask: number;
      readonly loopCycles: number;
    }
  | {
      readonly kind: 'mem_affine';
      readonly spaceIndex: number;
      readonly width: 1 | 2 | 4;
      readonly addrMode: 'const' | 'reg_mask_or' | 'reg_add_const';
      readonly addrRegIndex: number;
      readonly addrMask: number;
      readonly addrImm: number;
      readonly step: 1 | -1;
      readonly limit: number;
      readonly mask: number;
      readonly loopCycles: number;
    }
  | CpuSimdLoopPlan;

export interface CpuSimdInduction {
  readonly regIndex: number;
  readonly step: number;
  readonly mask: number;
}

export interface CpuSimdReduction {
  readonly regIndex: number;
  readonly op: 'add' | 'or' | 'xor';
  readonly deltaValId: number;
}

export interface CpuSimdMemAccess {
  readonly opIdx: number;
  readonly isStore: boolean;
  readonly spaceIndex: number;
  readonly width: 1 | 2 | 4;
  readonly signed: boolean;
  /** Pointer base register (induction or loop-invariant), or -1 if purely constant/index. */
  readonly baseRegIndex: number;
  /** Optional index register (induction or loop-invariant), or -1 if unused. */
  readonly idxRegIndex: number;
  readonly idxScale: number;
  /** Per-iteration byte stride: must equal width (unit forward stride) or 0 (invariant load). */
  readonly byteStride: number;
  /** Signed constant byte offset relative to base + idx * idxScale. */
  readonly constOffset: number;
  /** SSA value ID produced (LOAD) or consumed (STORE). */
  readonly valId: number;
}

export interface CpuSimdInvariantRegGuard {
  readonly regIndex: number;
  readonly maxUnsigned?: number | undefined;
}

export interface CpuSimdLoopPlan {
  readonly kind: 'simd';
  readonly lanes: 4 | 8 | 16;
  readonly laneMode: 'i8x16' | 'i16x8' | 'i16x8_dot' | 'i32x4';
  readonly cntRegIndex: number;
  readonly cntStep: number;
  readonly cntLimit: number;
  readonly cntLimitRegIndex: number;
  readonly cntMask: number;
  readonly cntCondOp: CpuAffineCondOp;
  readonly inductions: readonly CpuSimdInduction[];
  readonly reductions: readonly CpuSimdReduction[];
  readonly memAccesses: readonly CpuSimdMemAccess[];
  readonly invariantRegs: readonly CpuSimdInvariantRegGuard[];
  readonly bodyOps: readonly number[];
  readonly loopCycles: number;
}

export interface CpuBlock {
  readonly coreIndex: number;
  readonly entryPc: number;
  readonly exitPc: number;
  readonly byteLength: number;
  readonly instructionCount: number;
  readonly totalCycles: number;
  readonly tape: Int32Array;
  readonly opCount: number;
  readonly valKinds: Uint8Array;
  readonly valCount: number;
  readonly f64Pool: Float64Array;
  readonly f64Count: number;
  readonly codeHash: number;
  readonly targets: readonly number[];
  readonly hasDynamicJump: boolean;
  readonly hasExternalCalls: boolean;
  readonly hasFaultingTrap: boolean;
  /** Number of ops pruned during optimization (diagnostics). */
  readonly prunedOps: number;
  readonly loopFold?: CpuLoopFoldPlan | undefined;
}

export interface CpuMmioProfile {
  readonly addr: number;
  readonly spaceIndex: number;
  readonly width: CpuAccessWidth;
  readonly isWrite: boolean;
  readonly sitePc?: number | undefined;
  readonly inline?:
    | {
        readonly tape: Int32Array;
        readonly valKinds: Uint8Array;
        readonly f64Pool: Float64Array;
        readonly addrValId: number;
        readonly dataValId: number;
        readonly resultValId: number;
      }
    | undefined;
}

export interface CpuRuntimeCallbacks {
  readonly mmioRead32: (
    spaceIdx: number,
    addr: number,
    width: number,
    signed: number,
    cycleOff: number,
    sitePc?: number,
  ) => number;
  readonly mmioRead64: (
    spaceIdx: number,
    addr: number,
    cycleOff: number,
    sitePc?: number,
  ) => bigint;
  readonly mmioWrite32: (
    spaceIdx: number,
    addr: number,
    width: number,
    value: number,
    cycleOff: number,
    sitePc?: number,
  ) => void;
  readonly mmioWrite64: (
    spaceIdx: number,
    addr: number,
    value: bigint,
    cycleOff: number,
    sitePc?: number,
  ) => void;
  readonly writePinDrive: (
    pinIdx: number,
    level: number,
    resMilliohms: number,
    cycleOff: number,
  ) => void;
  readonly readPinLevel: (pinIdx: number) => number;
  readonly trap: (
    trapId: number,
    arg0: number,
    arg1: number,
    pc: number,
    cycleOff: number,
  ) => number;
  readonly memFill: (
    spaceIdx: number,
    startAddr: number,
    width: number,
    count: number,
    value: number,
  ) => number;
  readonly memCopy?: (
    srcSpaceIdx: number,
    srcAddr: number,
    dstSpaceIdx: number,
    dstAddr: number,
    width: number,
    count: number,
    step: number,
  ) => number;
}

export interface CpuWasmArtifactStats {
  readonly compiledTier1: number;
  readonly compiledTier2: number;
  readonly moduleCacheHits: number;
  readonly moduleCacheMisses: number;
  readonly moduleEntries: number;
  readonly evictions: number;
}
