import {
  IR_STRIDE,
  CpuOp,
  VAL_KIND_F32,
  VAL_KIND_F64,
  VAL_KIND_I32,
  VAL_KIND_I64,
  packMemFlags,
} from './opcodes.js';
import type {
  CpuAccessWidth,
  CpuArenaLayout,
  CpuBlock,
  CpuCoreLayout,
  CpuEndianness,
  CpuIrBuilder,
  CpuValKind,
  CpuValue,
  DecodedCpuInstruction,
} from './types.js';

const KIND_CODE: Record<CpuValKind, number> = {
  i32: VAL_KIND_I32,
  i64: VAL_KIND_I64,
  f32: VAL_KIND_F32,
  f64: VAL_KIND_F64,
};

const f32Scratch = new DataView(new ArrayBuffer(4));

function checkKind(val: CpuValue, expected: CpuValKind, opName: string): void {
  if (val.kind !== expected) {
    throw new TypeError(`${opName} expects ${expected}, got ${val.kind}`);
  }
}

function checkSameKind(a: CpuValue, b: CpuValue, opName: string): void {
  if (a.kind !== b.kind) {
    throw new TypeError(`${opName} operand mismatch: ${a.kind} vs ${b.kind}`);
  }
}

interface IfFrame {
  readonly ifOpIdx: number;
  elseOpIdx: number;
  readonly entryTerminated: boolean;
  thenTerminated: boolean;
}

/**
 * Reusable zero-allocation linear SSA builder for CPU instructions and superblocks.
 */
export class CpuIrSessionBuilder implements CpuIrBuilder {
  private tape = new Int32Array(4096 * IR_STRIDE);
  private opCount = 0;
  private valKinds = new Uint8Array(4096);
  private valCount = 0;
  private f64Pool = new Float64Array(256);
  private f64Count = 0;

  private readonly ifStack: IfFrame[] = [];
  private terminated = false;
  private targets: number[] = [];
  private hasDynamicJump = false;
  private hasExternalCalls = false;
  private hasFaultingTrap = false;
  private lastFallthroughOpIdx = -1;
  private lastFallthroughPc = 0;

  private core!: CpuCoreLayout;
  private layout!: CpuArenaLayout;
  private currentCycleOffset = 0;

  resetForBlock(layout: CpuArenaLayout, coreIndex: number): void {
    this.layout = layout;
    this.core = layout.cores[coreIndex]!;
    this.opCount = 0;
    this.valCount = 0;
    this.f64Count = 0;
    this.ifStack.length = 0;
    this.terminated = false;
    this.targets = [];
    this.hasDynamicJump = false;
    this.hasExternalCalls = false;
    this.hasFaultingTrap = false;
    this.lastFallthroughOpIdx = -1;
    this.lastFallthroughPc = 0;
    this.currentCycleOffset = 0;
  }

  /**
   * Prepares for appending the next instruction in an extended basic block after
   * a previous straight-line `fallthrough`. Removes the prior block-end fallthrough.
   */
  beginInstruction(pc: number, cycleOffset: number): number {
    if (this.lastFallthroughOpIdx >= 0 && this.lastFallthroughOpIdx === this.opCount - 1) {
      this.opCount -= 1;
      this.terminated = false;
    }
    this.lastFallthroughOpIdx = -1;
    this.currentCycleOffset = cycleOffset;
    return this.emitRaw(CpuOp.INSN_MARK, pc | 0, 0, 0, cycleOffset | 0);
  }

  finishInstructionMark(markOpIdx: number, size: number, cycles: number): void {
    const base = markOpIdx * IR_STRIDE;
    this.tape[base + 2] = size | 0;
    this.tape[base + 3] = cycles | 0;
  }

  get currentOpCount(): number {
    return this.opCount;
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  get hasOpenIf(): boolean {
    return this.ifStack.length > 0;
  }

  get fallthroughPc(): number | undefined {
    return this.lastFallthroughOpIdx >= 0 && this.lastFallthroughOpIdx === this.opCount - 1
      ? this.lastFallthroughPc
      : undefined;
  }

  private ensureTape(): void {
    const needed = (this.opCount + 1) * IR_STRIDE;
    if (needed <= this.tape.length) return;
    const next = new Int32Array(this.tape.length * 2);
    next.set(this.tape);
    this.tape = next;
  }

  private allocVal(kind: CpuValKind): CpuValue {
    const id = this.valCount++;
    if (id >= this.valKinds.length) {
      const next = new Uint8Array(this.valKinds.length * 2);
      next.set(this.valKinds);
      this.valKinds = next;
    }
    this.valKinds[id] = KIND_CODE[kind];
    return { id, kind };
  }

  private allocF64(value: number): number {
    for (let i = 0; i < this.f64Count; i++) {
      if (Object.is(this.f64Pool[i], value)) return i;
    }
    const idx = this.f64Count++;
    if (idx >= this.f64Pool.length) {
      const next = new Float64Array(this.f64Pool.length * 2);
      next.set(this.f64Pool);
      this.f64Pool = next;
    }
    this.f64Pool[idx] = value;
    return idx;
  }

  private emitRaw(op: CpuOp, r: number, a: number, b: number, c: number): number {
    this.ensureTape();
    const opIdx = this.opCount++;
    const base = opIdx * IR_STRIDE;
    this.tape[base] = op;
    this.tape[base + 1] = r;
    this.tape[base + 2] = a;
    this.tape[base + 3] = b;
    this.tape[base + 4] = c;
    return opIdx;
  }

  private emitVal(op: CpuOp, kind: CpuValKind, a = 0, b = 0, c = 0): CpuValue {
    const val = this.allocVal(kind);
    this.emitRaw(op, val.id, a, b, c);
    return val;
  }

  private assertNotTerminated(opName: string): void {
    if (this.terminated) {
      throw new Error(`Cannot emit ${opName} after block terminator in current branch`);
    }
  }

  private addTarget(pc: number): void {
    const u = pc >>> 0;
    if (!this.targets.includes(u)) this.targets.push(u);
  }

  // ---- Constants ----

  constI32(value: number): CpuValue {
    return this.emitVal(CpuOp.CONST_I32, 'i32', value | 0);
  }

  constI64(value: bigint): CpuValue {
    const lo = Number(BigInt.asIntN(32, value));
    const hi = Number(BigInt.asIntN(32, value >> 32n));
    return this.emitVal(CpuOp.CONST_I64, 'i64', lo, hi);
  }

  constF32(value: number): CpuValue {
    f32Scratch.setFloat32(0, value, true);
    return this.emitVal(CpuOp.CONST_F32, 'f32', f32Scratch.getInt32(0, true));
  }

  constF64(value: number): CpuValue {
    const idx = this.allocF64(value);
    return this.emitVal(CpuOp.CONST_F64, 'f64', idx);
  }

  // ---- Registers & Flags ----

  readReg(name: string): CpuValue {
    const reg = this.core.regByName.get(name);
    if (reg === undefined) throw new Error(`Unknown register "${name}" on core "${this.core.id}"`);
    return this.emitVal(CpuOp.READ_REG, reg.kind, reg.index);
  }

  writeReg(name: string, value: CpuValue): void {
    this.assertNotTerminated('writeReg');
    const reg = this.core.regByName.get(name);
    if (reg === undefined) throw new Error(`Unknown register "${name}" on core "${this.core.id}"`);
    checkKind(value, reg.kind, `writeReg(${name})`);
    this.emitRaw(CpuOp.WRITE_REG, reg.index, value.id, 0, 0);
  }

  readFlag(name: string): CpuValue {
    const flag = this.core.flagByName.get(name);
    if (flag === undefined) throw new Error(`Unknown flag "${name}" on core "${this.core.id}"`);
    return this.emitVal(CpuOp.READ_FLAG, 'i32', flag.index);
  }

  writeFlag(name: string, value: CpuValue): void {
    this.assertNotTerminated('writeFlag');
    const flag = this.core.flagByName.get(name);
    if (flag === undefined) throw new Error(`Unknown flag "${name}" on core "${this.core.id}"`);
    checkKind(value, 'i32', `writeFlag(${name})`);
    this.emitRaw(CpuOp.WRITE_FLAG, flag.index, value.id, 0, 0);
  }

  // ---- i32 ALU & bitops ----

  private binI32(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'i32', name);
    checkKind(b, 'i32', name);
    return this.emitVal(op, 'i32', a.id, b.id);
  }

  private unI32(op: CpuOp, name: string, a: CpuValue): CpuValue {
    checkKind(a, 'i32', name);
    return this.emitVal(op, 'i32', a.id);
  }

  addI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.ADD_I32, 'addI32', a, b);
  }
  subI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SUB_I32, 'subI32', a, b);
  }
  mulI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.MUL_I32, 'mulI32', a, b);
  }
  sdivI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SDIV_I32, 'sdivI32', a, b);
  }
  udivI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.UDIV_I32, 'udivI32', a, b);
  }
  sremI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SREM_I32, 'sremI32', a, b);
  }
  uremI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.UREM_I32, 'uremI32', a, b);
  }
  imulhI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.IMULH_I32, 'imulhI32', a, b);
  }
  umulhI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.UMULH_I32, 'umulhI32', a, b);
  }
  andI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.AND_I32, 'andI32', a, b);
  }
  orI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.OR_I32, 'orI32', a, b);
  }
  xorI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.XOR_I32, 'xorI32', a, b);
  }
  shlI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SHL_I32, 'shlI32', a, b);
  }
  shrUI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SHRU_I32, 'shrUI32', a, b);
  }
  shrSI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.SHRS_I32, 'shrSI32', a, b);
  }
  rotlI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.ROTL_I32, 'rotlI32', a, b);
  }
  rotrI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.ROTR_I32, 'rotrI32', a, b);
  }
  clzI32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.CLZ_I32, 'clzI32', a);
  }
  ctzI32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.CTZ_I32, 'ctzI32', a);
  }
  popcntI32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.POPCNT_I32, 'popcntI32', a);
  }
  zext8I32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.ZEXT8_I32, 'zext8I32', a);
  }
  zext16I32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.ZEXT16_I32, 'zext16I32', a);
  }
  sext8I32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.SEXT8_I32, 'sext8I32', a);
  }
  sext16I32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.SEXT16_I32, 'sext16I32', a);
  }

  // ---- i32 carry / overflow / parity ----

  uaddCarryI32(a: CpuValue, b: CpuValue, cin?: CpuValue): CpuValue {
    checkKind(a, 'i32', 'uaddCarryI32');
    checkKind(b, 'i32', 'uaddCarryI32');
    if (cin !== undefined) checkKind(cin, 'i32', 'uaddCarryI32.cin');
    return this.emitVal(CpuOp.UADD_CARRY_I32, 'i32', a.id, b.id, cin?.id ?? -1);
  }
  saddOverflowI32(a: CpuValue, b: CpuValue, cin?: CpuValue): CpuValue {
    checkKind(a, 'i32', 'saddOverflowI32');
    checkKind(b, 'i32', 'saddOverflowI32');
    if (cin !== undefined) checkKind(cin, 'i32', 'saddOverflowI32.cin');
    return this.emitVal(CpuOp.SADD_OVF_I32, 'i32', a.id, b.id, cin?.id ?? -1);
  }
  usubBorrowI32(a: CpuValue, b: CpuValue, bin?: CpuValue): CpuValue {
    checkKind(a, 'i32', 'usubBorrowI32');
    checkKind(b, 'i32', 'usubBorrowI32');
    if (bin !== undefined) checkKind(bin, 'i32', 'usubBorrowI32.bin');
    return this.emitVal(CpuOp.USUB_BORROW_I32, 'i32', a.id, b.id, bin?.id ?? -1);
  }
  ssubOverflowI32(a: CpuValue, b: CpuValue, bin?: CpuValue): CpuValue {
    checkKind(a, 'i32', 'ssubOverflowI32');
    checkKind(b, 'i32', 'ssubOverflowI32');
    if (bin !== undefined) checkKind(bin, 'i32', 'ssubOverflowI32.bin');
    return this.emitVal(CpuOp.SSUB_OVF_I32, 'i32', a.id, b.id, bin?.id ?? -1);
  }
  parity8(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.PARITY8, 'parity8', a);
  }

  // ---- i32 comparisons ----

  eqI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.EQ_I32, 'eqI32', a, b);
  }
  neI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.NE_I32, 'neI32', a, b);
  }
  ltSI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.LTS_I32, 'ltSI32', a, b);
  }
  ltUI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.LTU_I32, 'ltUI32', a, b);
  }
  gtSI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.GTS_I32, 'gtSI32', a, b);
  }
  gtUI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.GTU_I32, 'gtUI32', a, b);
  }
  leSI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.LES_I32, 'leSI32', a, b);
  }
  leUI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.LEU_I32, 'leUI32', a, b);
  }
  geSI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.GES_I32, 'geSI32', a, b);
  }
  geUI32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI32(CpuOp.GEU_I32, 'geUI32', a, b);
  }
  eqzI32(a: CpuValue): CpuValue {
    return this.unI32(CpuOp.EQZ_I32, 'eqzI32', a);
  }

  // ---- i64 operations ----

  private binI64(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'i64', name);
    checkKind(b, 'i64', name);
    return this.emitVal(op, 'i64', a.id, b.id);
  }
  private cmpI64(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'i64', name);
    checkKind(b, 'i64', name);
    return this.emitVal(op, 'i32', a.id, b.id);
  }
  private unI64(op: CpuOp, name: string, a: CpuValue): CpuValue {
    checkKind(a, 'i64', name);
    return this.emitVal(op, 'i64', a.id);
  }

  addI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.ADD_I64, 'addI64', a, b);
  }
  subI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SUB_I64, 'subI64', a, b);
  }
  mulI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.MUL_I64, 'mulI64', a, b);
  }
  sdivI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SDIV_I64, 'sdivI64', a, b);
  }
  udivI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.UDIV_I64, 'udivI64', a, b);
  }
  sremI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SREM_I64, 'sremI64', a, b);
  }
  uremI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.UREM_I64, 'uremI64', a, b);
  }
  andI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.AND_I64, 'andI64', a, b);
  }
  orI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.OR_I64, 'orI64', a, b);
  }
  xorI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.XOR_I64, 'xorI64', a, b);
  }
  shlI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SHL_I64, 'shlI64', a, b);
  }
  shrUI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SHRU_I64, 'shrUI64', a, b);
  }
  shrSI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.SHRS_I64, 'shrSI64', a, b);
  }
  rotlI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.ROTL_I64, 'rotlI64', a, b);
  }
  rotrI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binI64(CpuOp.ROTR_I64, 'rotrI64', a, b);
  }
  clzI64(a: CpuValue): CpuValue {
    return this.unI64(CpuOp.CLZ_I64, 'clzI64', a);
  }
  ctzI64(a: CpuValue): CpuValue {
    return this.unI64(CpuOp.CTZ_I64, 'ctzI64', a);
  }
  popcntI64(a: CpuValue): CpuValue {
    return this.unI64(CpuOp.POPCNT_I64, 'popcntI64', a);
  }
  eqI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.EQ_I64, 'eqI64', a, b);
  }
  neI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.NE_I64, 'neI64', a, b);
  }
  ltSI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.LTS_I64, 'ltSI64', a, b);
  }
  ltUI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.LTU_I64, 'ltUI64', a, b);
  }
  gtSI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.GTS_I64, 'gtSI64', a, b);
  }
  gtUI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.GTU_I64, 'gtUI64', a, b);
  }
  leSI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.LES_I64, 'leSI64', a, b);
  }
  leUI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.LEU_I64, 'leUI64', a, b);
  }
  geSI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.GES_I64, 'geSI64', a, b);
  }
  geUI64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpI64(CpuOp.GEU_I64, 'geUI64', a, b);
  }
  eqzI64(a: CpuValue): CpuValue {
    checkKind(a, 'i64', 'eqzI64');
    return this.emitVal(CpuOp.EQZ_I64, 'i32', a.id);
  }

  // ---- f32 ----

  private binF32(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'f32', name);
    checkKind(b, 'f32', name);
    return this.emitVal(op, 'f32', a.id, b.id);
  }
  private cmpF32(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'f32', name);
    checkKind(b, 'f32', name);
    return this.emitVal(op, 'i32', a.id, b.id);
  }
  private unF32(op: CpuOp, name: string, a: CpuValue): CpuValue {
    checkKind(a, 'f32', name);
    return this.emitVal(op, 'f32', a.id);
  }

  addF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.ADD_F32, 'addF32', a, b);
  }
  subF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.SUB_F32, 'subF32', a, b);
  }
  mulF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.MUL_F32, 'mulF32', a, b);
  }
  divF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.DIV_F32, 'divF32', a, b);
  }
  fmaF32(a: CpuValue, b: CpuValue, c: CpuValue): CpuValue {
    checkKind(a, 'f32', 'fmaF32');
    checkKind(b, 'f32', 'fmaF32');
    checkKind(c, 'f32', 'fmaF32');
    return this.emitVal(CpuOp.FMA_F32, 'f32', a.id, b.id, c.id);
  }
  sqrtF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.SQRT_F32, 'sqrtF32', a);
  }
  absF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.ABS_F32, 'absF32', a);
  }
  negF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.NEG_F32, 'negF32', a);
  }
  minF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.MIN_F32, 'minF32', a, b);
  }
  maxF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF32(CpuOp.MAX_F32, 'maxF32', a, b);
  }
  floorF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.FLOOR_F32, 'floorF32', a);
  }
  ceilF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.CEIL_F32, 'ceilF32', a);
  }
  truncF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.TRUNC_F32, 'truncF32', a);
  }
  nearestF32(a: CpuValue): CpuValue {
    return this.unF32(CpuOp.NEAREST_F32, 'nearestF32', a);
  }
  eqF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.EQ_F32, 'eqF32', a, b);
  }
  neF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.NE_F32, 'neF32', a, b);
  }
  ltF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.LT_F32, 'ltF32', a, b);
  }
  gtF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.GT_F32, 'gtF32', a, b);
  }
  leF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.LE_F32, 'leF32', a, b);
  }
  geF32(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF32(CpuOp.GE_F32, 'geF32', a, b);
  }

  // ---- f64 ----

  private binF64(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'f64', name);
    checkKind(b, 'f64', name);
    return this.emitVal(op, 'f64', a.id, b.id);
  }
  private cmpF64(op: CpuOp, name: string, a: CpuValue, b: CpuValue): CpuValue {
    checkKind(a, 'f64', name);
    checkKind(b, 'f64', name);
    return this.emitVal(op, 'i32', a.id, b.id);
  }
  private unF64(op: CpuOp, name: string, a: CpuValue): CpuValue {
    checkKind(a, 'f64', name);
    return this.emitVal(op, 'f64', a.id);
  }

  addF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.ADD_F64, 'addF64', a, b);
  }
  subF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.SUB_F64, 'subF64', a, b);
  }
  mulF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.MUL_F64, 'mulF64', a, b);
  }
  divF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.DIV_F64, 'divF64', a, b);
  }
  fmaF64(a: CpuValue, b: CpuValue, c: CpuValue): CpuValue {
    checkKind(a, 'f64', 'fmaF64');
    checkKind(b, 'f64', 'fmaF64');
    checkKind(c, 'f64', 'fmaF64');
    return this.emitVal(CpuOp.FMA_F64, 'f64', a.id, b.id, c.id);
  }
  sqrtF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.SQRT_F64, 'sqrtF64', a);
  }
  absF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.ABS_F64, 'absF64', a);
  }
  negF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.NEG_F64, 'negF64', a);
  }
  minF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.MIN_F64, 'minF64', a, b);
  }
  maxF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.binF64(CpuOp.MAX_F64, 'maxF64', a, b);
  }
  floorF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.FLOOR_F64, 'floorF64', a);
  }
  ceilF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.CEIL_F64, 'ceilF64', a);
  }
  truncF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.TRUNC_F64, 'truncF64', a);
  }
  nearestF64(a: CpuValue): CpuValue {
    return this.unF64(CpuOp.NEAREST_F64, 'nearestF64', a);
  }
  eqF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.EQ_F64, 'eqF64', a, b);
  }
  neF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.NE_F64, 'neF64', a, b);
  }
  ltF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.LT_F64, 'ltF64', a, b);
  }
  gtF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.GT_F64, 'gtF64', a, b);
  }
  leF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.LE_F64, 'leF64', a, b);
  }
  geF64(a: CpuValue, b: CpuValue): CpuValue {
    return this.cmpF64(CpuOp.GE_F64, 'geF64', a, b);
  }

  // ---- Conversions & bitcasts ----

  private conv(op: CpuOp, from: CpuValKind, to: CpuValKind, name: string, a: CpuValue): CpuValue {
    checkKind(a, from, name);
    return this.emitVal(op, to, a.id);
  }

  wrapI64ToI32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.WRAP_I64_TO_I32, 'i64', 'i32', 'wrapI64ToI32', a);
  }
  extendI32SToI64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.EXTEND_I32S_TO_I64, 'i32', 'i64', 'extendI32SToI64', a);
  }
  extendI32UToI64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.EXTEND_I32U_TO_I64, 'i32', 'i64', 'extendI32UToI64', a);
  }
  promoteF32ToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.PROMOTE_F32_TO_F64, 'f32', 'f64', 'promoteF32ToF64', a);
  }
  demoteF64ToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.DEMOTE_F64_TO_F32, 'f64', 'f32', 'demoteF64ToF32', a);
  }
  truncF32ToI32S(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F32_TO_I32S, 'f32', 'i32', 'truncF32ToI32S', a);
  }
  truncF32ToI32U(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F32_TO_I32U, 'f32', 'i32', 'truncF32ToI32U', a);
  }
  truncF64ToI32S(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F64_TO_I32S, 'f64', 'i32', 'truncF64ToI32S', a);
  }
  truncF64ToI32U(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F64_TO_I32U, 'f64', 'i32', 'truncF64ToI32U', a);
  }
  truncF32ToI64S(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F32_TO_I64S, 'f32', 'i64', 'truncF32ToI64S', a);
  }
  truncF32ToI64U(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F32_TO_I64U, 'f32', 'i64', 'truncF32ToI64U', a);
  }
  truncF64ToI64S(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F64_TO_I64S, 'f64', 'i64', 'truncF64ToI64S', a);
  }
  truncF64ToI64U(a: CpuValue): CpuValue {
    return this.conv(CpuOp.TRUNC_F64_TO_I64U, 'f64', 'i64', 'truncF64ToI64U', a);
  }
  convertI32SToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I32S_TO_F32, 'i32', 'f32', 'convertI32SToF32', a);
  }
  convertI32UToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I32U_TO_F32, 'i32', 'f32', 'convertI32UToF32', a);
  }
  convertI32SToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I32S_TO_F64, 'i32', 'f64', 'convertI32SToF64', a);
  }
  convertI32UToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I32U_TO_F64, 'i32', 'f64', 'convertI32UToF64', a);
  }
  convertI64SToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I64S_TO_F32, 'i64', 'f32', 'convertI64SToF32', a);
  }
  convertI64UToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I64U_TO_F32, 'i64', 'f32', 'convertI64UToF32', a);
  }
  convertI64SToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I64S_TO_F64, 'i64', 'f64', 'convertI64SToF64', a);
  }
  convertI64UToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.CONVERT_I64U_TO_F64, 'i64', 'f64', 'convertI64UToF64', a);
  }
  bitcastI32ToF32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.BITCAST_I32_TO_F32, 'i32', 'f32', 'bitcastI32ToF32', a);
  }
  bitcastF32ToI32(a: CpuValue): CpuValue {
    return this.conv(CpuOp.BITCAST_F32_TO_I32, 'f32', 'i32', 'bitcastF32ToI32', a);
  }
  bitcastI64ToF64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.BITCAST_I64_TO_F64, 'i64', 'f64', 'bitcastI64ToF64', a);
  }
  bitcastF64ToI64(a: CpuValue): CpuValue {
    return this.conv(CpuOp.BITCAST_F64_TO_I64, 'f64', 'i64', 'bitcastF64ToI64', a);
  }

  // ---- Select & Structured Control ----

  select(condI32: CpuValue, trueVal: CpuValue, falseVal: CpuValue): CpuValue {
    checkKind(condI32, 'i32', 'select.cond');
    checkSameKind(trueVal, falseVal, 'select');
    return this.emitVal(CpuOp.SELECT, trueVal.kind, condI32.id, trueVal.id, falseVal.id);
  }

  if(condI32: CpuValue, thenBranch: () => void, elseBranch?: () => void): void {
    this.assertNotTerminated('if');
    checkKind(condI32, 'i32', 'if');
    const ifOpIdx = this.emitRaw(CpuOp.IF, 0, condI32.id, -1, -1);
    const frame: IfFrame = {
      ifOpIdx,
      elseOpIdx: -1,
      entryTerminated: this.terminated,
      thenTerminated: false,
    };
    this.ifStack.push(frame);
    thenBranch();
    frame.thenTerminated = this.terminated;

    let elseTerminated = false;
    if (elseBranch !== undefined) {
      const elseOpIdx = this.emitRaw(CpuOp.ELSE, 0, 0, -1, 0);
      frame.elseOpIdx = elseOpIdx;
      this.tape[ifOpIdx * IR_STRIDE + 3] = elseOpIdx;
      this.terminated = frame.entryTerminated;
      elseBranch();
      elseTerminated = this.terminated;
    }

    const endOpIdx = this.emitRaw(CpuOp.END_IF, 0, 0, 0, 0);
    this.tape[ifOpIdx * IR_STRIDE + 4] = endOpIdx;
    if (frame.elseOpIdx >= 0) {
      this.tape[frame.elseOpIdx * IR_STRIDE + 3] = endOpIdx;
    } else {
      this.tape[ifOpIdx * IR_STRIDE + 3] = endOpIdx;
    }
    this.ifStack.pop();
    this.terminated = elseBranch !== undefined && frame.thenTerminated && elseTerminated;
  }

  // ---- Memory & Atomics ----

  private resolveSpace(space: string): number {
    const s = this.core.spaceByAlias.get(space) ?? this.layout.spaceByName.get(space);
    if (s === undefined) throw new Error(`Unknown CPU address space "${space}"`);
    return s.index;
  }

  load(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    signed = false,
    endian: CpuEndianness = this.core.endianness,
  ): CpuValue {
    checkKind(addr, 'i32', 'load.addr');
    const spaceIdx = this.resolveSpace(space);
    const kind: CpuValKind = width === 8 ? 'i64' : 'i32';
    return this.emitVal(
      CpuOp.LOAD,
      kind,
      addr.id,
      spaceIdx,
      packMemFlags(width, signed, endian === 'big'),
    );
  }

  store(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    value: CpuValue,
    endian: CpuEndianness = this.core.endianness,
  ): void {
    this.assertNotTerminated('store');
    checkKind(addr, 'i32', 'store.addr');
    checkKind(value, width === 8 ? 'i64' : 'i32', 'store.value');
    const spaceIdx = this.resolveSpace(space);
    this.emitRaw(
      CpuOp.STORE,
      spaceIdx,
      addr.id,
      value.id,
      packMemFlags(width, false, endian === 'big'),
    );
  }

  loadLink(space: string, width: CpuAccessWidth, addr: CpuValue): CpuValue {
    checkKind(addr, 'i32', 'loadLink.addr');
    const spaceIdx = this.resolveSpace(space);
    return this.emitVal(
      CpuOp.LOAD_LINK,
      width === 8 ? 'i64' : 'i32',
      addr.id,
      spaceIdx,
      packMemFlags(width, false, this.core.endianness === 'big'),
    );
  }

  storeCond(space: string, width: CpuAccessWidth, addr: CpuValue, value: CpuValue): CpuValue {
    this.assertNotTerminated('storeCond');
    checkKind(addr, 'i32', 'storeCond.addr');
    checkKind(value, width === 8 ? 'i64' : 'i32', 'storeCond.value');
    const spaceIdx = this.resolveSpace(space);
    const flags = packMemFlags(width, false, this.core.endianness === 'big');
    return this.emitVal(
      CpuOp.STORE_COND,
      'i32',
      addr.id,
      value.id,
      ((spaceIdx & 0xff) << 4) | flags,
    );
  }

  atomicCmpswap(
    space: string,
    width: CpuAccessWidth,
    addr: CpuValue,
    expected: CpuValue,
    replacement: CpuValue,
  ): CpuValue {
    this.assertNotTerminated('atomicCmpswap');
    checkKind(addr, 'i32', 'atomicCmpswap.addr');
    const kind: CpuValKind = width === 8 ? 'i64' : 'i32';
    checkKind(expected, kind, 'atomicCmpswap.expected');
    checkKind(replacement, kind, 'atomicCmpswap.replacement');
    const spaceIdx = this.resolveSpace(space);
    const flags = packMemFlags(width, false, this.core.endianness === 'big');
    this.hasExternalCalls = true;
    return this.emitVal(
      CpuOp.ATOMIC_CMPSWAP,
      kind,
      addr.id,
      expected.id,
      (replacement.id << 12) | ((spaceIdx & 0xff) << 4) | flags | 0,
    );
  }

  memCopy(
    dstSpace: string,
    dstAddr: CpuValue,
    srcSpace: string,
    srcAddr: CpuValue,
    lengthBytes: CpuValue,
  ): void {
    this.assertNotTerminated('memCopy');
    checkKind(dstAddr, 'i32', 'memCopy.dstAddr');
    checkKind(srcAddr, 'i32', 'memCopy.srcAddr');
    checkKind(lengthBytes, 'i32', 'memCopy.lengthBytes');
    const dstIdx = this.resolveSpace(dstSpace);
    const srcIdx = this.resolveSpace(srcSpace);
    this.emitRaw(
      CpuOp.MEM_COPY,
      ((dstIdx & 0xff) << 8) | (srcIdx & 0xff),
      dstAddr.id,
      srcAddr.id,
      lengthBytes.id,
    );
  }

  // ---- Pins & Time ----

  readPinLevel(pin: string): CpuValue {
    const entry = this.layout.pinByName.get(pin);
    if (entry === undefined) throw new Error(`Unknown pin "${pin}"`);
    return this.emitVal(CpuOp.READ_PIN, 'i32', entry.index);
  }

  writePinDrive(pin: string, level: CpuValue, resistance = 50): void {
    this.assertNotTerminated('writePinDrive');
    const entry = this.layout.pinByName.get(pin);
    if (entry === undefined) throw new Error(`Unknown pin "${pin}"`);
    checkKind(level, 'i32', 'writePinDrive.level');
    if (!Number.isFinite(resistance) || resistance < 0.001 || resistance > 1_000_000_000) {
      throw new RangeError(`Invalid pin resistance ${resistance} for pin "${pin}"`);
    }
    const resIdx = this.allocF64(resistance);
    this.hasExternalCalls = true;
    this.emitRaw(CpuOp.WRITE_PIN, entry.index, level.id, resIdx, 0);
  }

  nowPs(): CpuValue {
    return this.emitVal(CpuOp.NOW_PS, 'i64', this.currentCycleOffset);
  }

  // ---- Terminators ----

  fallthrough(nextPc: number): void {
    this.assertNotTerminated('fallthrough');
    this.terminated = true;
    const u = nextPc >>> 0;
    this.lastFallthroughPc = u;
    this.lastFallthroughOpIdx = this.emitRaw(CpuOp.FALLTHROUGH, 0, u | 0, 0, 0);
    if (this.ifStack.length === 0) {
      this.addTarget(u);
    }
  }

  branch(targetPc: number): void {
    this.assertNotTerminated('branch');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    const u = targetPc >>> 0;
    this.addTarget(u);
    this.emitRaw(CpuOp.BRANCH, 0, u | 0, 0, 0);
  }

  condBranch(condI32: CpuValue, truePc: number, falsePc: number): void {
    this.assertNotTerminated('condBranch');
    checkKind(condI32, 'i32', 'condBranch');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    const t = truePc >>> 0;
    const f = falsePc >>> 0;
    this.addTarget(t);
    this.addTarget(f);
    this.emitRaw(CpuOp.COND_BRANCH, 0, condI32.id, t | 0, f | 0);
  }

  jump(targetPc: CpuValue): void {
    this.assertNotTerminated('jump');
    checkKind(targetPc, 'i32', 'jump');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    this.hasDynamicJump = true;
    this.emitRaw(CpuOp.JUMP, 0, targetPc.id, 0, 0);
  }

  sleep(resumePc?: number): void {
    this.assertNotTerminated('sleep');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    this.emitRaw(CpuOp.SLEEP, resumePc === undefined ? 0 : 1, (resumePc ?? 0) | 0, 0, 0);
  }

  halt(haltPc?: number): void {
    this.assertNotTerminated('halt');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    this.emitRaw(CpuOp.HALT, haltPc === undefined ? 0 : 1, (haltPc ?? 0) | 0, 0, 0);
  }

  trap(trapId: number, arg0?: CpuValue, arg1?: CpuValue): void {
    this.assertNotTerminated('trap');
    if (arg0 !== undefined) checkKind(arg0, 'i32', 'trap.arg0');
    if (arg1 !== undefined) checkKind(arg1, 'i32', 'trap.arg1');
    this.terminated = true;
    this.lastFallthroughOpIdx = -1;
    this.hasExternalCalls = true;
    this.hasFaultingTrap = true;
    this.emitRaw(CpuOp.TRAP, 0, trapId | 0, arg0?.id ?? -1, arg1?.id ?? -1);
  }

  snapshot(
    coreIndex: number,
    entryPc: number,
    exitPc: number,
    byteLength: number,
    instructionCount: number,
    totalCycles: number,
    codeHash: number,
  ): CpuBlock {
    if (this.ifStack.length > 0) {
      throw new Error('Unclosed CpuIrBuilder.if() block');
    }
    if (!this.terminated) {
      throw new Error('Decoded CPU instruction did not emit a block terminator');
    }
    // Ensure final fallthrough target is in targets if block ends with FALLTHROUGH
    if (this.lastFallthroughOpIdx >= 0) {
      this.addTarget(this.lastFallthroughPc);
    }
    return {
      coreIndex,
      entryPc: entryPc >>> 0,
      exitPc: exitPc >>> 0,
      byteLength,
      instructionCount,
      totalCycles,
      tape: this.tape.slice(0, this.opCount * IR_STRIDE),
      opCount: this.opCount,
      valKinds: this.valKinds.slice(0, this.valCount),
      valCount: this.valCount,
      f64Pool: this.f64Pool.slice(0, this.f64Count),
      f64Count: this.f64Count,
      codeHash,
      targets: this.targets,
      hasDynamicJump: this.hasDynamicJump,
      hasExternalCalls: this.hasExternalCalls,
      hasFaultingTrap: this.hasFaultingTrap,
      prunedOps: 0,
    };
  }

  snapshotInlineFragment(): {
    readonly tape: Int32Array;
    readonly valKinds: Uint8Array;
    readonly f64Pool: Float64Array;
  } {
    if (this.ifStack.length > 0) {
      throw new Error('Unclosed CpuIrBuilder.if() block in inline MMIO fragment');
    }
    return {
      tape: this.tape.slice(0, this.opCount * IR_STRIDE),
      valKinds: this.valKinds.slice(0, this.valCount),
      f64Pool: this.f64Pool.slice(0, this.f64Count),
    };
  }
}

export interface BuildCpuBlockOptions {
  readonly layout: CpuArenaLayout;
  readonly coreIndex: number;
  readonly entryPc: number;
  readonly code: Uint8Array;
  readonly codeBase: number;
  readonly codeLimit: number;
  readonly decodeInstruction: (
    pc: number,
    code: Uint8Array,
    codeBase: number,
    b: CpuIrBuilder,
  ) => DecodedCpuInstruction;
  readonly maxInstructions?: number;
  readonly maxOps?: number;
  readonly isBreakpoint?: (pc: number) => boolean;
}

const DEFAULT_MAX_INSNS = 24;
const DEFAULT_MAX_OPS = 768;

/**
 * Decodes an extended basic block starting at `entryPc` along straight-line
 * fallthrough paths, stopping at branches, attention boundaries, page edges, or breakpoints.
 */
export function buildCpuBlock(session: CpuIrSessionBuilder, opts: BuildCpuBlockOptions): CpuBlock {
  const {
    layout,
    coreIndex,
    entryPc,
    code,
    codeBase,
    codeLimit,
    decodeInstruction,
    maxInstructions = DEFAULT_MAX_INSNS,
    maxOps = DEFAULT_MAX_OPS,
    isBreakpoint,
  } = opts;

  session.resetForBlock(layout, coreIndex);

  let pc = entryPc >>> 0;
  let byteLength = 0;
  let insnCount = 0;
  let totalCycles = 0;
  let codeHash = 0x811c_9dc5;

  const core = layout.cores[coreIndex]!;
  const space = layout.spaces[core.codeSpaceIndex]!;
  const pageMask = ~(space.pageSize - 1) >>> 0;
  const startPage = (pc & pageMask) >>> 0;

  while (insnCount < maxInstructions && session.currentOpCount < maxOps) {
    if (insnCount > 0 && isBreakpoint?.(pc)) break;
    if (insnCount > 0 && (pc & pageMask) >>> 0 !== startPage) break;
    if (pc < codeBase || pc >= codeLimit) break;

    const markOpIdx = session.beginInstruction(pc, totalCycles);
    const decoded = decodeInstruction(pc, code, codeBase, session);

    if (!Number.isSafeInteger(decoded.size) || decoded.size <= 0) {
      throw new RangeError(
        `decodeInstruction returned invalid size ${decoded.size} at 0x${pc.toString(16)}`,
      );
    }
    if (!Number.isSafeInteger(decoded.cycles) || decoded.cycles <= 0) {
      throw new RangeError(
        `decodeInstruction returned invalid cycles ${decoded.cycles} at 0x${pc.toString(16)}`,
      );
    }
    if (session.hasOpenIf) {
      throw new Error(`decodeInstruction left unclosed if() at 0x${pc.toString(16)}`);
    }
    if (!session.isTerminated) {
      throw new Error(`decodeInstruction did not emit a terminator at 0x${pc.toString(16)}`);
    }

    session.finishInstructionMark(markOpIdx, decoded.size, decoded.cycles);

    // Hash the exact instruction bytes for cross-instance Wasm Module cache keys
    const off = pc - codeBase;
    for (let i = 0; i < decoded.size; i++) {
      const byte = off + i < code.length ? code[off + i]! : 0;
      codeHash = Math.imul(codeHash ^ byte, 0x0100_0193) >>> 0;
    }

    byteLength += decoded.size;
    insnCount += 1;
    totalCycles += decoded.cycles;

    const fallPc = session.fallthroughPc;
    if (fallPc === undefined || decoded.mayRaiseAttention === true) {
      break;
    }
    // Only continue straight-line if fallthrough advances linearly to pc + size
    if (fallPc !== (pc + decoded.size) >>> 0) {
      break;
    }
    pc = fallPc;
  }

  // If loop stopped before first instruction (e.g. pc out of code view), decode at least once or trap
  if (insnCount === 0) {
    const markOpIdx = session.beginInstruction(pc, 0);
    const decoded = decodeInstruction(pc, code, codeBase, session);
    if (!Number.isSafeInteger(decoded.size) || decoded.size <= 0) {
      throw new RangeError(
        `decodeInstruction returned invalid size ${decoded.size} at 0x${pc.toString(16)}`,
      );
    }
    if (!Number.isSafeInteger(decoded.cycles) || decoded.cycles <= 0) {
      throw new RangeError(
        `decodeInstruction returned invalid cycles ${decoded.cycles} at 0x${pc.toString(16)}`,
      );
    }
    session.finishInstructionMark(markOpIdx, decoded.size, decoded.cycles);
    byteLength = decoded.size;
    insnCount = 1;
    totalCycles = decoded.cycles;
  }

  const exitPc = session.fallthroughPc ?? (entryPc + byteLength) >>> 0;
  return session.snapshot(
    coreIndex,
    entryPc,
    exitPc,
    byteLength,
    insnCount,
    totalCycles,
    codeHash >>> 0,
  );
}
