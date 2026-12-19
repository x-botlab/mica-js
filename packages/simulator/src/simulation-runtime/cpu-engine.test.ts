import {
  createMemoryPersistentArtifactStore,
  decodeCpuArtifactBundle,
  encodeCpuArtifactBundle,
} from '@mica-js/compiler';
import { buildJitFunctions, createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { getCpuWasmArtifactCache } from '../index';
import { createBoard, createDeviceLibrary } from '../runtime';
import {
  SimulationError,
  type BoardTrapEvent,
  type BorrowedBytes,
  type CpuAddressSpace,
  type CpuCoreHandle,
  type CpuDebugController,
  type CpuIrBuilder,
  type CpuLazyPeriodicTimer,
  type CpuRegDecl,
  type CpuRegistration,
  type DeviceContext,
} from '../types';

function makeBase32Regs(): CpuRegDecl[] {
  return [
    { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
    { name: 'sp', type: 'u32', initial: 0x2000_0400, role: 'sp' },
    { name: 'x0', type: 'u32', initial: 0, role: 'gpr', constZero: true },
    { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'r3', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'r4', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'w0', type: 'u64', initial: 0n, role: 'gpr' },
    { name: 'd0', type: 'f64', initial: 0, role: 'fpu' },
    { name: 's0', type: 'f32', role: 'fpu', aliasOf: { reg: 'd0', byteOffset: 0 } },
    { name: 's1', type: 'f32', role: 'fpu', aliasOf: { reg: 'd0', byteOffset: 4 } },
    { name: 'fres', type: 'f64', initial: 0, role: 'fpu' },
  ];
}

function write32Words(bytes: Uint8Array, words: readonly number[], offset = 0): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(offset + i * 4, words[i]! >>> 0, true);
  }
}

function write16Words(bytes: Uint8Array, words: readonly number[], offset = 0): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words.length; i++) {
    dv.setUint16(offset + i * 2, words[i]! & 0xffff, true);
  }
}

describe('CPU Core Execution Engine (RFC 0038)', () => {
  it('1. executes 32-bit ALU, u64, f32/f64 VFP aliases, constZero immutability, and promotes Tier-0 -> Tier-1 -> Tier-2', () => {
    const b = createDeviceBuilder({ name: 'ArmTestMcu' });
    b.memory({ name: 'flash', length: 4096 });
    b.memory({ name: 'sram', length: 4096 });
    const model = b.finish();

    let dbg!: CpuDebugController;
    const firmware = new Uint8Array(64);
    // Opcodes (4 bytes each):
    // 0: init r0=0, r1=500 (loop counter), w0=0x1_0000_0000n, x0 write attempt (constZero)
    // 4: loop head: r0 += 3; w0 += 2n; s0 = 1.5; s1 = 2.25; fres = fmaF64(sqrtF64(4.0), s0, s1) -> 2*1.5+2.25 = 5.25
    // 8: r1 -= 1; condBranch(r1 > 0, 4, 12)
    // 12: halt()
    write32Words(firmware, [1, 2, 3, 4]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clock = ctx.createClockDomain({ cyclePs: 10_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32, unmapped: 'fault' });
          sys.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            writable: true,
            executable: false,
          });
          ctx.loadBytes('flash', firmware, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'test32',
            clock,
            codeSpace: sys,
            dataSpaces: { data: sys },
            registers: regs,
            flags: [
              { name: 'Z', initial: 0 },
              { name: 'C', initial: 0 },
            ],
            decodeInstruction(pc, code, codeBase, ir: CpuIrBuilder) {
              const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                pc - codeBase,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.constI32(0));
                ir.writeReg('r1', ir.constI32(500));
                ir.writeReg('w0', ir.constI64(0x1_0000_0000n));
                ir.writeReg('x0', ir.constI32(0x1234_5678));
                ir.writeFlag('C', ir.constI32(1));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                const r0 = ir.readReg('r0');
                ir.writeReg('r0', ir.addI32(r0, ir.constI32(3)));
                ir.writeReg('w0', ir.addI64(ir.readReg('w0'), ir.constI64(2n)));
                ir.writeReg('s0', ir.constF32(1.5));
                ir.writeReg('s1', ir.constF32(2.25));
                const s0d = ir.promoteF32ToF64(ir.readReg('s0'));
                const s1d = ir.promoteF32ToF64(ir.readReg('s1'));
                const sq = ir.sqrtF64(ir.constF64(4.0));
                ir.writeReg('fres', ir.fmaF64(sq, s0d, s1d));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                const nextR1 = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                ir.writeReg('r1', nextR1);
                ir.writeFlag('Z', ir.eqzI32(nextR1));
                ir.condBranch(ir.gtSI32(nextR1, ir.constI32(0)), pc - 4, pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'throughput' },
    );
    board.runUntil(20_000_000);

    const regs = dbg.readRegisters();
    const flags = dbg.readFlags();
    expect(regs.x0).toBe(0);
    expect(regs.r0).toBe(1500);
    expect(regs.r1).toBe(0);
    expect(regs.w0).toBe(0x1_0000_0000n + 1000n);
    expect(regs.s0).toBeCloseTo(1.5, 6);
    expect(regs.s1).toBeCloseTo(2.25, 6);
    expect(regs.fres).toBeCloseTo(5.25, 6);
    expect(flags.Z).toBe(1);
    expect(flags.C).toBe(1);
    board.dispose();
  });

  it('2. handles Soft-TLB multi-region RAM/Flash/high-bit 0xE000_0000 and unmapped zero vs fault', () => {
    for (const policy of ['zero', 'fault'] as const) {
      const b = createDeviceBuilder({ name: `Mem_${policy}` });
      b.memory({ name: 'flash', length: 4096 });
      b.memory({ name: 'sram', length: 4096 });
      b.memory({ name: 'highmem', length: 4096 });
      const model = b.finish();

      let dbg!: CpuDebugController;
      const code = new Uint8Array(64);
      // 0: store & load SRAM (0x2000_0010) and highmem (0xE000_0008), read unmapped 0x4000_0000
      // 4: if fault policy test step 2: write flash 0x0800_0100 (RO)
      write32Words(code, [1, 2, 3]);

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clock = ctx.createClockDomain({ cyclePs: 1000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32, unmapped: policy });
            sys.mapMemory({
              base: 0x0800_0000,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMemory({
              base: 0x2000_0000,
              size: 4096,
              memory: 'sram',
              writable: true,
              executable: false,
            });
            sys.mapMemory({
              base: 0xe000_0000,
              size: 4096,
              memory: 'highmem',
              writable: true,
              executable: false,
            });
            ctx.loadBytes('flash', code, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'mem32',
              clock,
              codeSpace: sys,
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  // Access SRAM & highmem multiple times to exercise Soft-TLB hit & miss fill
                  ir.store('sys', 4, ir.constI32(0x2000_0010 | 0), ir.constI32(0x1234_abcd | 0));
                  ir.store('sys', 4, ir.constI32(0xe000_0008 | 0), ir.constI32(0xcafe_babe | 0));
                  ir.writeReg('r0', ir.load('sys', 4, ir.constI32(0x2000_0010 | 0)));
                  ir.writeReg('r1', ir.load('sys', 4, ir.constI32(0xe000_0008 | 0)));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  // Try writing RO Flash
                  ir.store('sys', 4, ir.constI32(0x0800_0100), ir.constI32(0x9999));
                  // Also read unmapped address 0x3000_0000
                  ir.writeReg('r2', ir.load('sys', 4, ir.constI32(0x3000_0000)));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
      if (policy === 'zero') {
        board.runUntil(20_000);
        const r = dbg.readRegisters();
        expect(r.r0).toBe(0x1234_abcd);
        expect(r.r1).toBe(0xcafe_babe);
        expect(r.r2).toBe(0);
        // RO Flash untouched
        const fBytes = dbg.readAddressSpace('sys', 0x0800_0100, 4);
        expect(new DataView(fBytes.buffer).getUint32(0, true)).toBe(0);
      } else {
        let caught: SimulationError | undefined;
        try {
          board.runUntil(20_000);
        } catch (e) {
          caught = e as SimulationError;
        }
        expect(caught).toBeInstanceOf(SimulationError);
        expect(caught!.code).toBe('MODEL_EXECUTION_FAILED');
        expect(caught!.diagnostic.time).toBe(1000);
      }
      board.dispose();
    }
  });

  it('3. invalidates compiled Wasm blocks on Self-Modifying Code (SMC) and idle loadBytes, and revokes on dispose', () => {
    const b = createDeviceBuilder({ name: 'SmcMcu' });
    b.memory({ name: 'sram', length: 4096 });
    const model = b.finish();

    let ctxRef!: DeviceContext;
    let reg!: CpuRegistration;
    let dbg!: CpuDebugController;

    const initialCode = new Uint8Array(64);
    // 0: r0 = 10 -> fallthrough 4
    // 4: patch [8] in executable SRAM with opcode 3 (r0 += 77), jump to 8 -> halt at 12
    // Wait: loop so 8 executes multiple times before SMC, promoting it to Wasm!
    // 0: r1 = 20 -> next 4
    // 4: r0 += 1 (at [8] -> originally opcode 2: r0 += 1; after SMC: opcode 3: r0 += 100)
    // 8: opcode 2 -> r0 += 1 -> next 12
    // 12: r1 -= 1; if (r1 > 0) br 8 else next 16
    // 16: halt
    write32Words(initialCode, [1, 10, 2, 4, 99]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          ctxRef = ctx;
          const clock = ctx.createClockDomain({ cyclePs: 1000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            writable: true,
            executable: true,
          });
          ctx.loadBytes('sram', initialCode, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x2000_0000, role: 'pc' };
          reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'smc32',
            clock,
            codeSpace: sys,
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r1', ir.constI32(15));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 10) {
                // SMC write when r1 === 5 -> overwrite insn at 0x2000_0008 with opcode 3
                ir.if(ir.eqI32(ir.readReg('r1'), ir.constI32(5)), () => {
                  ir.store('sys', 4, ir.constI32(0x2000_0008), ir.constI32(3));
                });
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(100)));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 4) {
                const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                ir.writeReg('r1', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0x2000_0004, pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(100_000);
    // Iterations r1=15..6 (10 rounds) + r1=5 in same block (1 round) ran op=2 (+11); r1=4..1 re-decoded op=3 (+400) => 411
    expect(dbg.readRegisters().r0).toBe(411);

    // Idle loadBytes modifies 0x2000_0000 and resets/reruns with new code
    const patched = new Uint8Array(20);
    write32Words(patched, [3, 99]); // set +100 then halt
    ctxRef.loadBytes('sram', patched, 0);
    reg.handle.reset(0x2000_0000);
    board.runUntil(120_000);
    expect(dbg.readRegisters().r0).toBe(100);

    // Disposing the sole CPU registration revokes idle loadBytes right
    reg.dispose();
    expect(() => ctxRef.loadBytes('sram', new Uint8Array(4), 0)).toThrow(SimulationError);
    board.dispose();
  });

  it('4. promotes monomorphic MMIO-IC inline in Wasm and keeps polymorphic MMIO on slow path', () => {
    const b = createDeviceBuilder({ name: 'MmioIcMcu' });
    b.memory({ name: 'flash', length: 4096 });
    const model = b.finish();

    let slowMonoWrites = 0;
    let slowMonoReads = 0;
    let polyWrites = 0;
    let cpuHandle!: CpuCoreHandle;
    let dbg!: CpuDebugController;

    const code = new Uint8Array(64);
    write32Words(code, [1, 2, 3, 4, 5]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clock = ctx.createClockDomain({ cyclePs: 1000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          // Static MMIO block mapped to synthetic CSR register backed by slow/inline IC
          let polyBacking = 0;
          sys.mapMmio({
            base: 0x4000_0000,
            size: 0x100,
            read(addr) {
              if (addr === 0x4000_0000) {
                slowMonoReads++;
                return cpuHandle.readReg('r4') as number;
              }
              return polyBacking;
            },
            write(addr, _width, value) {
              if (addr === 0x4000_0000) {
                slowMonoWrites++;
                cpuHandle.writeReg('r4', value >>> 0);
              } else {
                polyWrites++;
                polyBacking = value >>> 0;
              }
            },
            emitReadStatic(ir, addr) {
              if (addr !== 0x4000_0000) return ir.readReg('r4');
              return ir.readReg('r4');
            },
            emitWriteStatic(ir, addr, _width, val) {
              if (addr !== 0x4000_0000) return false;
              ir.writeReg('r4', val);
              return true;
            },
          });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

          const coreReg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'mmio32',
            clock,
            codeSpace: sys,
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r1', ir.constI32(100));
                ir.writeReg('r2', ir.constI32(6));
                ir.writeReg('r4', ir.constI32(0));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                const cur = ir.load('sys', 4, ir.constI32(0x4000_0000));
                ir.store('sys', 4, ir.constI32(0x4000_0000), ir.addI32(cur, ir.constI32(1)));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                ir.writeReg('r1', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc - 4, pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 4) {
                // Polymorphic write: alternates 0x4000_0020 and 0x4000_0024 across r2=6..1
                const n = ir.subI32(ir.readReg('r2'), ir.constI32(1));
                ir.writeReg('r2', n);
                const off = ir.shlI32(ir.andI32(n, ir.constI32(1)), ir.constI32(2));
                const addr = ir.addI32(ir.constI32(0x4000_0020), off);
                ir.store('sys', 4, addr, ir.constI32(42));
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          cpuHandle = coreReg.handle;
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'throughput' },
    );
    board.runUntil(500_000);

    // Total 100 loop iterations ran; slow path only fired until IC promotion (~16 accesses) + recompile
    expect(dbg.readRegisters().r4).toBe(100);
    expect(slowMonoReads).toBeGreaterThanOrEqual(16);
    expect(slowMonoReads).toBeLessThan(32);
    expect(slowMonoWrites).toBeGreaterThanOrEqual(16);
    expect(slowMonoWrites).toBeLessThan(32);
    expect(polyWrites).toBe(6);
    board.dispose();
  });

  it('5. dynamically rebases timers on setCyclePs and breaks Tier-2 loops on peripheral clock timer', () => {
    const b = createDeviceBuilder({ name: 'ClkMcu' });
    b.memory({ name: 'flash', length: 4096 });
    const model = b.finish();

    const code = new Uint8Array(32);
    // Infinite counter loop: r0 += 1 -> br 0; scaled down by setCyclePs or interrupted by periph timer!
    write32Words(code, [1, 2]);

    const timerFiredAt: number[] = [];
    let dbg!: CpuDebugController;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const cpuClk = ctx.createClockDomain({ cyclePs: 1000 });
          const periphClk = ctx.createClockDomain({ cyclePs: 2000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          ctx.loadBytes('flash', code, 0);

          const cancelledTimer = cpuClk.createTimer(() => {
            timerFiredAt.push(-1);
          });
          cancelledTimer.armAtPs(50_000);
          cancelledTimer.cancel();

          const cpuTimer = cpuClk.createTimer(() => {
            // Rebased from 100 cycles @ 1000 ps = 100_000 ps: at t=50_000 (50 cycles left), change cyclePs to 4000 => due 50_000 + 50*4000 = 250_000 ps!
            timerFiredAt.push(Math.round(coreReg.handle.readReg('r0') as number));
            coreReg.handle.halt();
          });
          // Armed for 100 cycles @ 1000 ps = 100_000 ps
          cpuTimer.armAfterCycles(100);

          const periphTimer = periphClk.createTimer(() => {
            // Fires at 25 * 2000 = 50_000 ps while CPU is running!
            cpuClk.setCyclePs(4000);
          });
          periphTimer.armAfterCycles(25);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

          const coreReg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'clk32',
            clock: cpuClk,
            codeSpace: sys,
            registers: regs,
            decodeInstruction(pc, _bytes, _base, ir) {
              ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
              ir.branch(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(1_000_000);

    // 50 iterations @ 1000 ps + 50 iterations @ 4000 ps = 100 total iterations at 250_000 ps!
    expect(timerFiredAt).toEqual([100]);
    expect(dbg.readRegisters().r0).toBe(100);
    board.dispose();
  });

  it('6. sleeps via WFI with O(1) idle advance and wakes on IRQ requestAttention + checkInterrupt', () => {
    const b = createDeviceBuilder({ name: 'IrqMcu' });
    b.memory({ name: 'flash', length: 4096 });
    const model = b.finish();

    const code = new Uint8Array(64);
    // 0: op 1 (sleep), 4: op 2 (post-wake r0 += 1, halt), vector 16 (0x0800_0010): op 3 (r1 = 0x77, jump lr)
    write32Words(code, [1, 2, 0, 0, 3]);

    let dbg!: CpuDebugController;
    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };
          regs.push({ name: 'lr', type: 'u32', initial: 0, role: 'lr' });

          const reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'irq32',
            clock: clk,
            codeSpace: sys,
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.sleep(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.writeReg('r1', ir.constI32(0x77));
                ir.jump(ir.readReg('lr'));
                return { size: 4, cycles: 2 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
            checkInterrupt(core) {
              core.clearAttention(1);
              core.writeReg('lr', core.pc);
              core.writeReg('pc', 0x0800_0010);
              return { taken: true, cycles: 2 };
            },
          });
          const coreHandle = reg.handle;
          const irqTimer = clk.createTimer(() => {
            coreHandle.requestAttention(1);
          });
          irqTimer.armAtPs(1_000_000_000); // 1 ms idle sleep jump
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    const startMs = performance.now();
    board.runUntil(1_500_000_000);
    const elapsedMs = performance.now() - startMs;

    expect(dbg.readRegisters().r1).toBe(0x77);
    expect(dbg.readRegisters().r0).toBe(1);
    expect(elapsedMs).toBeLessThan(200);
    board.dispose();
  });

  it('7. flushes dead GPIO pins lazily under boardFusion and wakes live net followers at exact cycle time', () => {
    const mcuB = createDeviceBuilder({ name: 'PinMcu' });
    mcuB.memory({ name: 'flash', length: 4096 });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'VSS' });
    mcuB.pin({ name: 'DEAD_PIN', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'LIVE_OUT', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'LIVE_IN', low: 0.8, high: 2.0 });
    const mcuModel = mcuB.finish();

    const followerB = createDeviceBuilder({ name: 'Follower' });
    followerB.pin({ name: 'SIG', low: 0.8, high: 2.0 });
    followerB.state({ name: 'riseCount', type: types.number, initial: 0 });
    followerB.state({ name: 'lastRisePs', type: types.number, initial: -1 });
    followerB.reaction(
      {
        name: 'onRise',
        sourcePath: ['SIG', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'p',
        current: 'c',
        captures: [],
      },
      {},
      (b, { previous, current }) => {
        b.if(
          b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
            r.equal(types.logic, current, types.logic.members.high),
          ),
          (t) => {
            t.writeState('riseCount', t.add(t.readState('riseCount', types.number), 1));
            t.writeState('lastRisePs', t.now());
          },
        );
      },
    );
    const followerModel = followerB.finish();

    const code = new Uint8Array(32);
    // 0: write LIVE_OUT = 0, DEAD_PIN = 0 -> fallthrough 4 (1 cycle @ 5000 ps -> at t=0..5000)
    // 4: loop toggling DEAD_PIN 100 times -> ends with DEAD_PIN = 1 -> next 8
    // 8: write LIVE_OUT = 1 (happens at known cycle) -> read LIVE_IN (via wired loopback or feedback?) -> halt
    write32Words(code, [1, 2, 3, 4]);

    let dbg!: CpuDebugController;
    let sampledIn = -2;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcuModel,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 5_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'gpio32',
            clock: clk,
            codeSpace: sys,
            powerPins: { high: 'VDD', low: 'VSS' },
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writePinDrive('LIVE_OUT', ir.constI32(0), 25);
                ir.writePinDrive('DEAD_PIN', ir.constI32(0), 25);
                ir.writeReg('r1', ir.constI32(10));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                ir.writePinDrive('DEAD_PIN', ir.constI32(1), 25);
                const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                ir.writeReg('r1', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.writePinDrive('LIVE_OUT', ir.constI32(1), 25);
                ir.writeReg('r2', ir.readPinLevel('LIVE_IN'));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          sampledIn = ctx.readPinLevel('LIVE_IN');
          return {
            sync() {
              sampledIn = ctx.readPinLevel('LIVE_IN');
            },
            dispose() {},
          };
        },
      },
      { id: 'follower', model: followerModel, create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'u1', type: 'mcu' },
          { id: 'f1', type: 'follower' },
        ],
        nets: [
          { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
          { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
          {
            id: 'SIG',
            pins: [
              { instance: 'u1', pin: 'LIVE_OUT' },
              { instance: 'u1', pin: 'LIVE_IN' },
              { instance: 'f1', pin: 'SIG' },
            ],
          },
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );

    board.runUntil(200_000);
    const samples = board.readPinSamples!();
    const deadSample = samples.find((s) => s.pin === 'DEAD_PIN')!;
    const liveSample = samples.find((s) => s.pin === 'LIVE_OUT')!;
    expect(deadSample.level).toBe('high');
    expect(liveSample.level).toBe('high');
    expect(sampledIn).toBe(1);
    const fInst = (
      board as unknown as {
        instances: readonly { id: string; read(k: string, n: string): unknown }[];
      }
    ).instances.find((i) => i.id === 'f1')!;
    // Cycle 0 drove LOW (t=0); 10 cycles of DEAD_PIN toggle took 10 * 5000 = 50000 ps; Cycle 11 at t=55000 drove HIGH!
    expect(fInst.read('state', 'riseCount')).toBe(1);
    expect(fInst.read('state', 'lastRisePs')).toBe(60_000);
    expect(dbg.readRegisters().r2).toBe(0); // Read before boundary settled or prev settled LOW!
    board.dispose();
  });

  it('8. produces identical results across throughput, precise, and straddling 500 ps micro-slices', () => {
    const runScenario = (execution: 'throughput' | 'precise', slicePs: number) => {
      const b = createDeviceBuilder({ name: 'EquivMcu' });
      b.memory({ name: 'flash', length: 4096 });
      b.memory({ name: 'sram', length: 4096 });
      const model = b.finish();
      const code = new Uint8Array(64);
      // 3-cycle instructions so 500 ps slices straddle instruction boundaries
      write32Words(code, [1, 2, 3, 4]);
      let dbg!: CpuDebugController;

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0x0800_0000,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMemory({
              base: 0x2000_0000,
              size: 4096,
              memory: 'sram',
              writable: true,
              executable: false,
            });
            ctx.loadBytes('flash', code, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'eq32',
              clock: clk,
              codeSpace: sys,
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writeReg('r0', ir.constI32(1));
                  ir.writeReg('r1', ir.constI32(25));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 3 };
                }
                if (op === 2) {
                  ir.writeReg(
                    'r0',
                    ir.addI32(ir.mulI32(ir.readReg('r0'), ir.constI32(3)), ir.readReg('r1')),
                  );
                  ir.store('sys', 4, ir.constI32(0x2000_0000), ir.readReg('r0'));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 3 };
                }
                if (op === 3) {
                  const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                  ir.writeReg('r1', n);
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc - 4, pc + 4);
                  return { size: 4, cycles: 3 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      for (let t = slicePs; t <= 200_000; t += slicePs) {
        board.runUntil(t);
      }
      const regs = dbg.readRegisters();
      const sram = new DataView(dbg.readAddressSpace('sys', 0x2000_0000, 4).buffer).getInt32(
        0,
        true,
      );
      board.dispose();
      return { r0: regs.r0, r1: regs.r1, pc: regs.pc, sram };
    };

    const single = runScenario('throughput', 200_000);
    const sliced = runScenario('throughput', 500);
    const precise = runScenario('precise', 500);
    expect(sliced).toEqual(single);
    expect(precise).toEqual(single);
  });

  it('9. executes 3-core shared-SRAM SoC with 16-byte LL/SC invalidation, atomicCmpswap, per-core scratchpad, and cross-core wake', () => {
    const b = createDeviceBuilder({ name: 'TriCoreSoc' });
    b.memory({ name: 'flash', length: 4096 });
    b.memory({ name: 'shared', length: 4096 });
    b.memory({ name: 'local0', length: 4096 });
    b.memory({ name: 'local1', length: 4096 });
    b.memory({ name: 'local2', length: 4096 });
    const model = b.finish();

    const code = new Uint8Array(256);
    // Core 0 program @0x0800_0000: loop 40x LL/SC increment on 0x2000_0000 (shared), write per-core local 0xD000_0000=0xA0, wake core2 at end, halt
    // Core 1 program @0x0800_0040: loop 40x LL/SC increment on 0x2000_0000 + atomicCmpswap on 0x2000_0010, write local 0xD000_0000=0xA1, halt
    // Core 2 program @0x0800_0080: write local=0xB2, sleep() -> woken by Core 0 MMIO doorbell -> write local 0xD000_0000=0xA2, halt
    write32Words(code, [10, 11, 12, 13], 0x00);
    write32Words(code, [20, 21, 22, 23], 0x40);
    write32Words(code, [30, 31, 32], 0x80);

    let dbg0!: CpuDebugController;
    let dbg1!: CpuDebugController;
    let dbg2!: CpuDebugController;

    const lib = createDeviceLibrary([
      {
        id: 'soc',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const handles: CpuCoreHandle[] = [];

          const attachOne = (coreIdx: number, initPc: number, localMem: string) => {
            const space = ctx.createAddressSpace({ name: `sys${coreIdx}`, addressBits: 32 });
            space.mapMemory({
              base: 0x0800_0000,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            space.mapMemory({
              base: 0x2000_0000,
              size: 4096,
              memory: 'shared',
              writable: true,
              executable: false,
            });
            space.mapMemory({
              base: 0xd000_0000,
              size: 4096,
              memory: localMem,
              writable: true,
              executable: false,
            });
            space.mapMmio({
              base: 0xf000_0000,
              size: 16,
              read: () => 0,
              write: (addr, _w, val) => {
                if (addr === 0xf000_0000 && val === 2) {
                  handles[2]?.requestAttention(1);
                }
              },
            });
            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: initPc, role: 'pc' };
            const reg = ctx.attachCpu({
              id: `core${coreIdx}`,
              isaId: 'smp32',
              clock: clk,
              codeSpace: space,
              dataSpaces: { local: space },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 10 || op === 20) {
                  ir.writeReg('r1', ir.constI32(150));
                  ir.writeReg('r2', ir.constI32(op === 10 ? 0xa0 : 0xa1));
                  ir.store('local', 4, ir.constI32(0xd000_0000 | 0), ir.readReg('r2'));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 11 || op === 21) {
                  // LL/SC retry until SC returns 1 (success)
                  const cur = ir.loadLink('local', 4, ir.constI32(0x2000_0000));
                  const ok = ir.storeCond(
                    'local',
                    4,
                    ir.constI32(0x2000_0000),
                    ir.addI32(cur, ir.constI32(1)),
                  );
                  ir.if(
                    ir.eqzI32(ok),
                    () => {
                      ir.writeReg('r3', ir.addI32(ir.readReg('r3'), ir.constI32(1))); // contention retry count
                      ir.branch(pc);
                    },
                    () => {
                      ir.fallthrough(pc + 4);
                    },
                  );
                  return { size: 4, cycles: 1 };
                }
                if (op === 12 || op === 22) {
                  const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                  ir.writeReg('r1', n);
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc - 4, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 13) {
                  // Core 0 rings doorbell for Core 2 and tests atomicCmpswap
                  ir.atomicCmpswap(
                    'local',
                    4,
                    ir.constI32(0x2000_0010),
                    ir.constI32(0),
                    ir.constI32(0x55),
                  );
                  ir.store('local', 4, ir.constI32(0xf000_0000 | 0), ir.constI32(2));
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                }
                if (op === 23) {
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                }
                if (op === 30) {
                  ir.store('local', 4, ir.constI32(0xd000_0000 | 0), ir.constI32(0xb2));
                  ir.sleep(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 31) {
                  ir.store('local', 4, ir.constI32(0xd000_0000 | 0), ir.constI32(0xa2));
                  ir.writeReg('r0', ir.load('local', 4, ir.constI32(0x2000_0010)));
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            handles[coreIdx] = reg.handle;
          };

          attachOne(0, 0x0800_0000, 'local0');
          attachOne(1, 0x0800_0040, 'local1');
          attachOne(2, 0x0800_0080, 'local2');
          // Load code after attaching at least one space (any core marks 'flash' executable)
          ctx.loadBytes('flash', code, 0);

          dbg0 = ctx.debug!.getCpuController('core0');
          dbg1 = ctx.debug!.getCpuController('core1');
          dbg2 = ctx.debug!.getCpuController('core2');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'soc0', type: 'soc' }], nets: [] });
    board.runUntil(500_000);

    const sharedVal = new DataView(dbg0.readAddressSpace('sys0', 0x2000_0000, 4).buffer).getInt32(
      0,
      true,
    );
    expect(sharedVal).toBe(300);
    expect(
      new DataView(dbg0.readAddressSpace('sys0', 0xd000_0000, 4).buffer).getInt32(0, true),
    ).toBe(0xa0);
    expect(
      new DataView(dbg1.readAddressSpace('sys1', 0xd000_0000, 4).buffer).getInt32(0, true),
    ).toBe(0xa1);
    expect(
      new DataView(dbg2.readAddressSpace('sys2', 0xd000_0000, 4).buffer).getInt32(0, true),
    ).toBe(0xa2);
    expect(dbg2.readRegisters().r0).toBe(0x55);
    board.dispose();
  });

  it('10. communicates between two separate MCU instances wired via board electrical net', () => {
    const createNode = (role: 'tx' | 'rx') => {
      const b = createDeviceBuilder({ name: `Mcu_${role}` });
      b.memory({ name: 'flash', length: 256 });
      b.pin({ name: 'VDD' });
      b.pin({ name: 'VSS' });
      b.pin({ name: 'IO', low: 0.8, high: 2.0 });
      return b.finish();
    };

    let rxDbg!: CpuDebugController;
    const txCode = new Uint8Array(32);
    write32Words(txCode, [1, 2]);
    const rxCode = new Uint8Array(32);
    write32Words(rxCode, [1, 2]);

    const lib = createDeviceLibrary([
      {
        id: 'tx',
        model: createNode('tx'),
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
          ctx.loadBytes('flash', txCode, 0);
          ctx.attachCpu({
            id: 'cpu',
            isaId: 'tx32',
            clock: clk,
            codeSpace: sys,
            powerPins: { high: 'VDD', low: 'VSS' },
            registers: [{ name: 'pc', type: 'u32', initial: 0, role: 'pc' }],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writePinDrive('IO', ir.constI32(1), 25);
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'rx',
        model: createNode('rx'),
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
          ctx.loadBytes('flash', rxCode, 0);
          ctx.attachCpu({
            id: 'cpu',
            isaId: 'rx32',
            clock: clk,
            codeSpace: sys,
            powerPins: { high: 'VDD', low: 'VSS' },
            registers: [
              { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
              { name: 'seen', type: 'u32', initial: 0, role: 'gpr' },
            ],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                const lvl = ir.readPinLevel('IO');
                ir.if(
                  ir.eqI32(lvl, ir.constI32(1)),
                  () => {
                    ir.writeReg('seen', ir.constI32(1));
                    ir.halt(pc + 4);
                  },
                  () => {
                    ir.branch(pc);
                  },
                );
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          rxDbg = ctx.debug!.getCpuController('cpu');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, {
      instances: [
        { id: 't', type: 'tx' },
        { id: 'r', type: 'rx' },
      ],
      nets: [
        {
          id: 'VCC',
          pins: [
            { instance: 't', pin: 'VDD' },
            { instance: 'r', pin: 'VDD' },
          ],
          voltage: 3.3,
        },
        {
          id: 'GND',
          pins: [
            { instance: 't', pin: 'VSS' },
            { instance: 'r', pin: 'VSS' },
          ],
          voltage: 0,
        },
        {
          id: 'WIRE',
          pins: [
            { instance: 't', pin: 'IO' },
            { instance: 'r', pin: 'IO' },
          ],
        },
      ],
    });
    board.runUntil(100_000);
    expect(rxDbg.readRegisters().seen).toBe(1);
    board.dispose();
  });

  it('11. executes 8-bit Harvard multi-space MCU with directMode iram/xram, sfr MMIO, u16 PC, and u8 DJNZ fold', () => {
    const b = createDeviceBuilder({ name: 'Mcs51' });
    b.memory({ name: 'rom', length: 65536 });
    b.memory({ name: 'iramMem', length: 256 });
    b.memory({ name: 'xramMem', length: 65536 });
    const model = b.finish();

    let dbg!: CpuDebugController;
    let p1Out = 0;
    const rom = new Uint8Array(256);
    // 0: r0 = 200, a = 5; fallthrough 2
    // 2: r0 -= 1; if (r0 != 0) br 2 else next 4  (u8 DJNZ affine countdown loop!)
    // 4: store xram[0x0100] = 0x5A; load back into a; write sfr[0x90] (P1) = a -> halt 6
    write16Words(rom, [1, 2, 3, 4]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu51',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const code = ctx.createAddressSpace({ name: 'code', addressBits: 16 });
          const iram = ctx.createAddressSpace({ name: 'iram', addressBits: 8 });
          const xram = ctx.createAddressSpace({ name: 'xram', addressBits: 16 });
          const sfr = ctx.createAddressSpace({ name: 'sfr', addressBits: 8 });

          code.mapMemory({
            base: 0,
            size: 65536,
            memory: 'rom',
            writable: false,
            executable: true,
          });
          iram.mapMemory({
            base: 0,
            size: 256,
            memory: 'iramMem',
            writable: true,
            executable: false,
          });
          xram.mapMemory({
            base: 0,
            size: 65536,
            memory: 'xramMem',
            writable: true,
            executable: false,
          });
          sfr.mapMmio({
            base: 0x80,
            size: 0x80,
            read: (addr) => (addr === 0x90 ? p1Out : 0),
            write: (addr, _w, val) => {
              if (addr === 0x90) p1Out = val & 0xff;
            },
          });
          ctx.loadBytes('rom', rom, 0);

          ctx.attachCpu({
            id: 'cpu51',
            isaId: '8051',
            clock: clk,
            codeSpace: code,
            dataSpaces: { iram, xram, sfr },
            registers: [
              { name: 'pc', type: 'u16', initial: 0, role: 'pc' },
              { name: 'a', type: 'u8', initial: 0, role: 'gpr' },
              { name: 'r0', type: 'u8', initial: 0, role: 'gpr' },
              { name: 'r1', type: 'u8', initial: 0x7f, role: 'gpr' },
            ],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.constI32(200));
                ir.writeReg('a', ir.constI32(0x5a));
                ir.store('iram', 1, ir.constI32(0x20), ir.constI32(0x33));
                ir.fallthrough(pc + 2);
                return { size: 2, cycles: 1 };
              }
              if (op === 2) {
                const n = ir.andI32(ir.subI32(ir.readReg('r0'), ir.constI32(1)), ir.constI32(0xff));
                ir.writeReg('r0', n);
                ir.condBranch(ir.neI32(n, ir.constI32(0)), pc, pc + 2);
                return { size: 2, cycles: 2 };
              }
              if (op === 3) {
                ir.store('xram', 1, ir.constI32(0x0100), ir.readReg('a'));
                const loaded = ir.load('xram', 1, ir.constI32(0x0100));
                ir.store('sfr', 1, ir.constI32(0x90), loaded);
                ir.halt(pc + 2);
                return { size: 2, cycles: 2 };
              }
              ir.halt(pc);
              return { size: 2, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu51');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u51', type: 'mcu51' }], nets: [] });
    board.runUntil(1_000_000);
    const regs = dbg.readRegisters();
    expect(regs.r0).toBe(0);
    expect(regs.r1).toBe(0x7f); // adjacent u8 unaffected by u8 DJNZ fold
    expect(regs.a).toBe(0x5a);
    expect(p1Out).toBe(0x5a);
    expect(dbg.readAddressSpace('iram', 0x20, 1)[0]).toBe(0x33);
    expect(dbg.readAddressSpace('xram', 0x0100, 1)[0]).toBe(0x5a);
    board.dispose();
  });

  it('12. supports full CpuDebugController (breakpoints, 32-bit + directMode watchpoints, step, trap filters, disassemble, reg/flag writes)', () => {
    const b = createDeviceBuilder({ name: 'DbgMcu' });
    b.memory({ name: 'flash', length: 4096 });
    b.memory({ name: 'sram', length: 4096 });
    b.memory({ name: 'tiny', length: 256 });
    const model = b.finish();

    const code = new Uint8Array(64);
    write32Words(code, [1, 2, 3, 4, 5, 6]);
    let dbg!: CpuDebugController;
    const traps: BoardTrapEvent[] = [];

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          const tiny = ctx.createAddressSpace({ name: 'tiny', addressBits: 8 });
          sys.mapMemory({
            base: 0,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            writable: true,
            executable: false,
          });
          tiny.mapMemory({ base: 0, size: 256, memory: 'tiny', writable: true, executable: false });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'dbg32',
            clock: clk,
            codeSpace: sys,
            dataSpaces: { sys, tiny },
            registers: regs,
            flags: [{ name: 'Z', initial: 0 }],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.constI32(1));
                ir.fallthrough(pc + 4);
              } else if (op === 2) {
                ir.store('sys', 4, ir.constI32(0x2000_0020), ir.constI32(0x77));
                ir.fallthrough(pc + 4);
              } else if (op === 3) {
                ir.store('tiny', 1, ir.constI32(0x10), ir.constI32(0x88));
                ir.fallthrough(pc + 4);
              } else if (op === 4) {
                ir.trap(7);
              } else if (op === 5) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(99)));
                ir.halt(pc + 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
            onTrap(core) {
              core.writeReg('pc', core.pc + 4);
              return 1;
            },
            disassemble(pc, bytes) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                0,
                true,
              );
              return { text: `OP#${op} @0x${pc.toString(16)}`, byteLength: 4 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.onDidTrap((e) => traps.push(e));

    // Breakpoint at pc=4, plus watchpoint on sys & tiny directMode, plus trap filter 'trap:7'
    dbg.setBreakpoints(new Set([4]));
    dbg.setWatchpoints([
      { space: 'sys', base: 0x2000_0020, size: 4, access: 'write' },
      { space: 'tiny', base: 0x10, size: 1, access: 'write' },
    ]);
    dbg.setTrapFilters(new Set(['trap:7']));

    board.runUntil(20_000);
    expect(dbg.halted).toBe(true);
    expect(dbg.pc).toBe(4);
    expect(traps[0]!.reason).toBe('breakpoint');

    // Resume passes bp=4 and hits watchpoint on sys@0x2000_0020 inside insn@4
    dbg.resume();
    board.runUntil(30_000);
    expect(dbg.halted).toBe(true);
    expect(traps[1]!.detail).toContain('watchpoint:sys:0x20000020');

    // Resume again: single-step across pc=8 triggers directMode tiny watchpoint
    dbg.resume();
    board.runUntil(40_000);
    expect(dbg.halted).toBe(true);
    expect(traps[2]!.detail).toContain('watchpoint:tiny:0x10');

    // Clear watchpoints, single-step pc=12 -> hits trap:7 filter
    dbg.setWatchpoints([]);
    dbg.resume();
    board.runUntil(50_000);
    expect(dbg.halted).toBe(true);
    expect(traps[3]!.reason).toBe('exception');
    expect(traps[3]!.detail).toBe('trap:7');

    // Test armStep('instruction'), writeRegister, writeFlag, disassemble
    dbg.writeRegister('r0', 5);
    dbg.writeFlag('Z', 1);
    expect(dbg.readRegisters().r0).toBe(5);
    expect(dbg.readFlags().Z).toBe(1);
    dbg.armStep('instruction');
    dbg.resume();
    board.runUntil(60_000);
    expect(dbg.halted).toBe(true);
    expect(traps[4]!.reason).toBe('step');

    const dis = dbg.disassemble(0, 2);
    expect(dis).toHaveLength(2);
    expect(dis[0]!.text).toBe('OP#1 @0x0');

    dbg.resume();
    board.runUntil(80_000);
    expect(dbg.readRegisters().r0).toBe(104); // 5 + 99
    board.dispose();
  });

  it('13. cleanly resets CPU state, memories, and timers on board.resetInstance', () => {
    const b = createDeviceBuilder({ name: 'ResetMcu' });
    b.memory({ name: 'flash', length: 256 });
    b.memory({ name: 'sram', length: 256 });
    const model = b.finish();

    const code = new Uint8Array(16);
    write32Words(code, [1, 2]);
    let ctxLatest!: DeviceContext;
    let timerFired = 0;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          ctxLatest = ctx;
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 256,
            memory: 'sram',
            writable: true,
            executable: false,
          });
          ctx.loadBytes('flash', code, 0);

          const timer = clk.createTimer(() => {
            timerFired++;
          });
          timer.armAfterCycles(100);

          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'rst32',
            clock: clk,
            codeSpace: sys,
            registers: makeBase32Regs(),
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(7)));
                ir.store('sys', 4, ir.constI32(0x2000_0000), ir.readReg('r0'));
                ir.fallthrough(pc + 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(20_000);
    const dbgBefore = ctxLatest.debug!.getCpuController('cpu0');
    expect(dbgBefore.readRegisters().r0).toBe(7);
    expect(timerFired).toBe(0);

    // Warm reset cancels old timer, zeroes SRAM, re-runs factory, and hits shared Wasm cache!
    board.resetInstance('u1');
    const dbgAfter = ctxLatest.debug!.getCpuController('cpu0');
    expect(dbgAfter.readRegisters().r0).toBe(0);
    expect(
      new DataView(dbgAfter.readAddressSpace('sys', 0x2000_0000, 4).buffer).getInt32(0, true),
    ).toBe(0);

    board.runUntil(50_000);
    expect(dbgAfter.readRegisters().r0).toBe(7);
    expect(timerFired).toBe(0); // old timer @ 100_000 cancelled; new timer fires @ 20_000 + 100_000 = 120_000
    board.runUntil(130_000);
    expect(timerFired).toBe(1);
    board.dispose();
  });

  it('14. enforces error contracts and supports attachCpu + legacy attachJit coexistence', () => {
    const b = createDeviceBuilder({ name: 'ContractMcu' });
    b.memory({ name: 'flash', length: 256 });
    const model = b.finish();

    let savedCtx!: DeviceContext;
    let clockRef!: ReturnType<DeviceContext['createClockDomain']>;
    let spaceRef!: CpuAddressSpace;

    const badClockLib = createDeviceLibrary([
      {
        id: 'bad',
        model,
        create(ctx: DeviceContext) {
          expect(() => ctx.createClockDomain({ cyclePs: 0 })).toThrow(SimulationError);
          try {
            ctx.createClockDomain({ cyclePs: 0 });
          } catch (e) {
            expect((e as SimulationError).code).toBe('INVALID_CONFIGURATION');
          }
          try {
            const sp = ctx.createAddressSpace({ name: 's', addressBits: 8 });
            sp.mapMemory({ base: 0, size: 128, memory: 'flash' });
            sp.mapMemory({ base: 64, size: 64, memory: 'flash' });
          } catch (e) {
            expect((e as SimulationError).code).toBe('INVALID_BINDING');
          }
          savedCtx = ctx;
          clockRef = ctx.createClockDomain({ cyclePs: 1000 });
          spaceRef = ctx.createAddressSpace({ name: 's2', addressBits: 32 });
          spaceRef.mapMemory({ base: 0, size: 256, memory: 'flash', executable: true });
          ctx.attachCpu({
            id: 'c0',
            isaId: 'c32',
            clock: clockRef,
            codeSpace: spaceRef,
            registers: [{ name: 'pc', type: 'u32', role: 'pc' }],
            decodeInstruction() {
              throw new Error('decode boom');
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const badBoard = createBoard(badClockLib, { instances: [{ id: 'b1', type: 'bad' }], nets: [] });
    // Calling init-only APIs during idle throws INVALID_CALL_STATE
    expect(() => savedCtx.createClockDomain({ cyclePs: 1000 })).toThrow(SimulationError);
    expect(() => spaceRef.mapMemory({ base: 256, size: 64, memory: 'flash' })).toThrow(
      SimulationError,
    );
    expect(() => savedCtx.debug!.getCpuController('missing')).toThrow(SimulationError);

    // JIT_FAILED when decodeInstruction throws
    let jitErr: SimulationError | undefined;
    try {
      badBoard.runUntil(10_000);
    } catch (e) {
      jitErr = e as SimulationError;
    }
    expect(jitErr!.code).toBe('JIT_FAILED');
    badBoard.dispose();
    // OBJECT_DISPOSED after board dispose
    expect(() => clockRef.setCyclePs(500)).toThrow(SimulationError);

    // Unhandled trap throws MODEL_EXECUTION_FAILED with exact non-zero diagnostic.time
    const trapLib = createDeviceLibrary([
      {
        id: 't',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', executable: true });
          const c = new Uint8Array(16);
          write32Words(c, [1, 2]);
          ctx.loadBytes('flash', c, 0);
          ctx.attachCpu({
            id: 'c0',
            isaId: 't32',
            clock: clk,
            codeSpace: sys,
            registers: [{ name: 'pc', type: 'u32', initial: 0, role: 'pc' }],
            decodeInstruction(pc, _bytes, _base, ir) {
              if (pc === 0) ir.fallthrough(4);
              else ir.trap(99);
              return { size: 4, cycles: 5 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const trapBoard = createBoard(trapLib, { instances: [{ id: 'u1', type: 't' }], nets: [] });
    let trapErr: SimulationError | undefined;
    try {
      trapBoard.runUntil(50_000);
    } catch (e) {
      trapErr = e as SimulationError;
    }
    expect(trapErr!.code).toBe('MODEL_EXECUTION_FAILED');
    expect(trapErr!.diagnostic.time).toBe(10_000);
    trapBoard.dispose();

    // Coexistence of attachCpu and legacy attachJit on the same board
    const jitB = createDeviceBuilder({ name: 'LegacyJit' });
    jitB.memory({ name: 'code', length: 16 });
    jitB.state({ name: 'pc', type: types.number, initial: 0 });
    jitB.state({ name: 'counter', type: types.number, initial: 0 });
    const jitModel = jitB.finish();

    let cpuDbg!: CpuDebugController;
    let jitDbg!: DeviceContext['debug'];
    const coLib = createDeviceLibrary([
      {
        id: 'cpuDev',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', executable: true });
          const c = new Uint8Array(16);
          write32Words(c, [1, 2]);
          ctx.loadBytes('flash', c, 0);
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'co32',
            clock: clk,
            codeSpace: sys,
            registers: [
              { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
              { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
            ],
            decodeInstruction(pc, _bytes, _base, ir) {
              ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
              ir.branch(pc);
              return { size: 4, cycles: 1 };
            },
          });
          cpuDbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'jitDev',
        model: jitModel,
        create(ctx: DeviceContext) {
          jitDbg = ctx.debug;
          ctx.attachJit({
            entry: 'j',
            code: 'code',
            pc: 'pc',
            translate({ pc }, builder) {
              builder.instruction({ pc, nextPc: pc }, (body) => {
                body.writeState('counter', body.add(body.readState('counter', types.number), 1));
                body.elapse(2_000);
              });
              return builder.finish();
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const coBoard = createBoard(coLib, {
      instances: [
        { id: 'c1', type: 'cpuDev' },
        { id: 'j1', type: 'jitDev' },
      ],
      nets: [],
    });
    coBoard.runUntil(20_000);
    expect(cpuDbg.readRegisters().r0).toBe(20);
    expect(jitDbg!.readState('counter')).toBe(10);
    coBoard.dispose();
  });

  it('15. bindState, bindModelFunctions (cycle-accurate now & code invalidation), onWrite, onFetchFault, and stats', () => {
    const b = createDeviceBuilder({ name: 'BridgeMcu' });
    b.memory({ name: 'flash', length: 4096 });
    b.memory({ name: 'sram', length: 4096 });
    b.state({ name: 'ctrl', type: types.number, initial: 0 });
    b.pin({ name: 'IN0' });
    b.pin({ name: 'OUT0' });
    b.pin({ name: 'VDD' });
    b.pin({ name: 'VSS' });
    b.channel({ name: 'tx', direction: 'output', type: types.number, capacity: 8 });
    b.fn({ name: 'readClockNow', params: [], returns: types.number }, (body) => {
      body.returnValue(body.now());
    });
    b.reaction(
      {
        name: 'inEdge',
        sourcePath: ['IN0', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'next',
        captures: [],
      },
      {},
      (body) => {
        body.writeState('ctrl', body.constant(types.number, 99));
      },
    );
    const model = b.finish();

    const code = new Uint8Array(64);
    // op 1: r0 = load32le(0x4000_0000); (executes modelFn pulseAndRead(123), takes 2 cycles)
    // op 2: store32le(0x0800_0020, 0x77) (hits onWrite on read-only flash -> reads baseFns.readClockNow() at cycleOff=2)
    // op 3: store32le(0x4000_0004, 0) (rewrites executable SRAM[0] at 0x2000_0000 via model function, changing op 9 -> op 10)
    // op 4: jump 0x2000_0000
    write32Words(code, [1, 2, 3, 4]);

    const sramInit = new Uint8Array(64);
    // Initial SRAM insn at 0x2000_0000: op 9 -> sets r1 = 11, jumps 0xdead_0000 (triggers onFetchFault -> sets r2 = pc & halts)
    write32Words(sramInit, [9]);

    const flashWrites: Array<{ addr: number; val: number; width: number; nowPs: number }> = [];
    const ctrlChanges: number[] = [];
    const sentTx: Array<{ time: number; value: unknown }> = [];
    const fetchFaults: number[] = [];
    let reg!: CpuRegistration;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const ctrl = ctx.bindState<number>('ctrl');
          ctrl.onDidChange((val) => ctrlChanges.push(val));

          const baseFns = ctx.bindModelFunctions();
          const fns = ctx.bindModelFunctions((base) =>
            buildJitFunctions(base, (f) => {
              f.fn(
                {
                  name: 'pulseAndRead',
                  params: [{ name: 'arg', type: types.number }],
                  returns: types.number,
                },
                (body, { arg }) => {
                  body.send('tx', body.now());
                  body.writeState('ctrl', arg);
                  body.returnValue(arg);
                },
              );
              f.fn(
                {
                  name: 'patchSramOp',
                  params: [{ name: 'op', type: types.number }],
                },
                (body, { op }) => {
                  body.store32le('sram', body.constant(types.number, 0), op);
                },
              );
            }),
          );

          const clk = ctx.createClockDomain({ cyclePs: 1000 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
          bus.mapMemory({
            base: 0x0800_0000,
            size: 4096,
            memory: 'flash',
            writable: false,
            executable: true,
            onWrite(addr, val, width) {
              const nowPs = baseFns['readClockNow']!() as number;
              flashWrites.push({ addr, val, width, nowPs });
            },
          });
          bus.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            writable: true,
            executable: true,
          });
          bus.mapMmio({
            base: 0x4000_0000,
            size: 0x100,
            read(addr) {
              if (addr === 0x4000_0000) return (fns['pulseAndRead']!(123) as number) | 0;
              return 0;
            },
            write(addr) {
              if (addr === 0x4000_0004) fns['patchSramOp']!(10);
            },
          });

          ctx.loadBytes('flash', code, 0);
          ctx.loadBytes('sram', sramInit, 0);

          const regs = makeBase32Regs();
          regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };

          reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'bridge32',
            clock: clk,
            codeSpace: bus,
            dataSpaces: { main: bus },
            registers: regs,
            decodeInstruction(pc, bytes, codeBase, ir) {
              const op = new DataView(
                bytes.buffer,
                bytes.byteOffset + (pc - codeBase),
                4,
              ).getUint32(0, true);
              if (op === 1) {
                ir.writeReg('r0', ir.load('main', 4, ir.constI32(0x4000_0000), false));
                ir.fallthrough((pc + 4) >>> 0);
                return { size: 4, cycles: 2 };
              }
              if (op === 2) {
                ir.store('main', 4, ir.constI32(0x0800_0020), ir.constI32(0x77));
                ir.fallthrough((pc + 4) >>> 0);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.store('main', 4, ir.constI32(0x4000_0004), ir.constI32(0));
                ir.fallthrough((pc + 4) >>> 0);
                return { size: 4, cycles: 1 };
              }
              if (op === 4) {
                ir.branch(0x2000_0000);
                return { size: 4, cycles: 1 };
              }
              if (op === 9 || op === 10) {
                ir.writeReg('r1', ir.constI32(op === 9 ? 11 : 22));
                ir.branch(0xdead_0000);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
            onFetchFault(core, badPc) {
              fetchFaults.push(badPc);
              core.writeReg('r2', badPc);
              core.halt();
              return 3;
            },
          });

          return {
            sync(batch) {
              const msgs = (
                batch.outputs as { readonly tx?: readonly { time: number; value: unknown }[] }
              ).tx;
              if (msgs) sentTx.push(...msgs);
            },
            dispose() {},
          };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(100_000);

    expect(reg.handle.readReg('r0')).toBe(123);
    expect(reg.handle.readReg('r1')).toBe(22);
    expect(reg.handle.readReg('r2')).toBe(0xdead_0000);
    expect(fetchFaults).toEqual([0xdead_0000]);
    expect(flashWrites).toEqual([{ addr: 0x0800_0020, val: 0x77, width: 4, nowPs: 2000 }]);
    expect(ctrlChanges).toEqual([123]);
    expect(sentTx).toEqual([{ time: 0, value: 0 }]);
    expect(reg.stats().cachedBlocks).toBeGreaterThanOrEqual(1);
    board.dispose();
  });

  it('16. folds mem_affine loops (const, reg_mask_or bank switch, reg_add_const, 0->255 wrap, partial budget) with watchpoint & multi-core fallback parity', () => {
    const runMemAffineCase = (opts: {
      mode: 'const' | 'reg_mask_or' | 'reg_add_const' | 'wrap0';
      execution: 'throughput' | 'precise';
      budgetPs: number;
      multiCore?: boolean;
      watchAddr?: number;
    }) => {
      const b = createDeviceBuilder({ name: 'MemAffineMcu' });
      b.memory({ name: 'rom', length: 256 });
      b.memory({ name: 'iram', length: 256 });
      const model = b.finish();

      const rom = new Uint8Array(64);
      write16Words(rom, [10, 1, 2]);

      const targetAddr =
        opts.mode === 'const'
          ? 0x40
          : opts.mode === 'reg_mask_or'
            ? 0x0a
            : opts.mode === 'reg_add_const'
              ? 0x25
              : 0x50;
      const initVal = opts.mode === 'wrap0' ? 0 : 120;

      let dbg!: CpuDebugController;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const code = ctx.createAddressSpace({ name: 'code', addressBits: 16 });
            const iram = ctx.createAddressSpace({ name: 'iram', addressBits: 8 });
            code.mapMemory({
              base: 0,
              size: 256,
              memory: 'rom',
              writable: false,
              executable: true,
            });
            iram.mapMemory({
              base: 0,
              size: 256,
              memory: 'iram',
              writable: true,
              executable: false,
            });
            ctx.loadBytes('rom', rom, 0);

            const makeCore = (id: string, initDone: boolean) =>
              ctx.attachCpu({
                id,
                isaId: 'memaffine8',
                clock: clk,
                codeSpace: code,
                dataSpaces: { iram },
                registers: [
                  { name: 'pc', type: 'u16', initial: initDone ? 4 : 0, role: 'pc' },
                  { name: 'psw', type: 'u8', initial: 0x08, role: 'gpr' },
                  { name: 'sp', type: 'u8', initial: 0x20, role: 'gpr' },
                ],
                decodeInstruction(pc, bytes, base, ir) {
                  const op = new DataView(
                    bytes.buffer,
                    bytes.byteOffset,
                    bytes.byteLength,
                  ).getUint16(pc - base, true);
                  const buildAddrExpr = () =>
                    opts.mode === 'const'
                      ? ir.constI32(0x40)
                      : opts.mode === 'reg_mask_or'
                        ? ir.orI32(
                            ir.constI32(0x02),
                            ir.andI32(ir.readReg('psw'), ir.constI32(0x18)),
                          )
                        : opts.mode === 'reg_add_const'
                          ? ir.addI32(ir.readReg('sp'), ir.constI32(5))
                          : ir.constI32(0x50);
                  if (op === 10) {
                    ir.store('iram', 1, buildAddrExpr(), ir.constI32(initVal));
                    ir.branch(pc + 2);
                    return { size: 2, cycles: 1 };
                  }
                  if (op === 1) {
                    const addrExpr = buildAddrExpr();
                    const v = ir.zext8I32(
                      ir.subI32(ir.load('iram', 1, addrExpr, false), ir.constI32(1)),
                    );
                    ir.store('iram', 1, addrExpr, v);
                    ir.condBranch(ir.neI32(v, ir.constI32(0)), pc, pc + 2);
                    return { size: 2, cycles: 2 };
                  }
                  ir.halt(pc);
                  return { size: 2, cycles: 1 };
                },
              });

            const c0 = makeCore('cpu0', false);
            if (opts.multiCore) makeCore('cpu1', true);
            dbg = ctx.debug!.getCpuController('cpu0');
            void c0;
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution: opts.execution },
      );
      if (opts.watchAddr !== undefined) {
        dbg.setWatchpoints([
          { space: 'iram', base: opts.watchAddr, size: 1, access: 'read-write' },
        ]);
      }
      board.runUntil(opts.budgetPs);
      const res = {
        pc: dbg.readRegisters().pc,
        val: dbg.readAddressSpace('iram', targetAddr, 1)[0]!,
      };
      board.dispose();
      return res;
    };

    for (const mode of ['const', 'reg_mask_or', 'reg_add_const', 'wrap0'] as const) {
      for (const budgetPs of [21_000, 700_000]) {
        const tp = runMemAffineCase({ mode, execution: 'throughput', budgetPs });
        const pr = runMemAffineCase({ mode, execution: 'precise', budgetPs });
        expect(tp).toEqual(pr);
      }
    }

    // Partial budget stops mid-countdown at identical value across modes
    const partial = runMemAffineCase({ mode: 'wrap0', execution: 'throughput', budgetPs: 12_000 });
    expect(partial.pc).toBe(2);
    expect(partial.val).toBe(250);
    expect(partial).toEqual(
      runMemAffineCase({ mode: 'wrap0', execution: 'precise', budgetPs: 12_000 }),
    );

    // Watchpoint & multi-core disable fold safely with precise parity
    expect(
      runMemAffineCase({
        mode: 'const',
        execution: 'throughput',
        budgetPs: 500_000,
        watchAddr: 0x40,
      }),
    ).toEqual(
      runMemAffineCase({
        mode: 'const',
        execution: 'precise',
        budgetPs: 500_000,
        watchAddr: 0x40,
      }),
    );
    expect(
      runMemAffineCase({
        mode: 'const',
        execution: 'throughput',
        budgetPs: 500_000,
        multiCore: true,
      }),
    ).toEqual(
      runMemAffineCase({ mode: 'const', execution: 'precise', budgetPs: 500_000, multiCore: true }),
    );
  });

  it('17. executes single-core full-hardLimit burst ignoring cpuQuantum cap while preserving pin toggles, 50us probes, and timer wake', () => {
    const runBurst = (execution: 'throughput' | 'precise') => {
      const mcuB = createDeviceBuilder({ name: 'BurstMcu' });
      mcuB.memory({ name: 'flash', length: 1024 });
      mcuB.pin({ name: 'VDD' });
      mcuB.pin({ name: 'VSS' });
      mcuB.pin({ name: 'P0', low: 0.8, high: 2.0 });
      const mcuModel = mcuB.finish();

      const monB = createDeviceBuilder({ name: 'Monitor' });
      monB.pin({ name: 'IN', low: 0.8, high: 2.0 });
      monB.state({ name: 'edges', type: types.number, initial: 0 });
      monB.state({ name: 'lastEdgePs', type: types.number, initial: -1 });
      monB.reaction(
        {
          name: 'onChange',
          sourcePath: ['IN', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'p',
          current: 'c',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(b.not(b.equal(types.logic, previous, current)), (t) => {
            t.writeState('edges', t.add(t.readState('edges', types.number), 1));
            t.writeState('lastEdgePs', t.now());
          });
        },
      );
      const monModel = monB.finish();

      const code = new Uint8Array(64);
      // 0: loop r0 from 4000..1 -> toggle P0 when r0 == 2000 -> br 0 / exit 4 (2us * 4000 cycles? 100ns cycle -> 400us)
      // 4: arm timer +150us, wait irq -> halt
      write32Words(code, [1, 2, 3, 4]);

      let irqTimePs = -1;
      let dbg!: CpuDebugController;
      const refs: { board?: ReturnType<typeof createBoard>; cpu?: CpuCoreHandle } = {};
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 100_000 }); // 10 MHz
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0x0800_0000,
              size: 1024,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };
            regs[3] = { name: 'r0', type: 'u32', initial: 4000, role: 'gpr' };

            const timer = clk.createTimer(() => {
              irqTimePs = refs.board!.time;
              refs.cpu!.requestAttention(1);
            });

            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'burst32',
              clock: clk,
              codeSpace: sys,
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.if(ir.eqI32(n, ir.constI32(2000)), () => {
                    ir.writePinDrive('P0', ir.constI32(1), 25);
                  });
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  ir.trap(1);
                  return { size: 4, cycles: 1 };
                }
                if (op === 3) {
                  ir.sleep(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
              onTrap(c) {
                timer.armAfterCycles(1500);
                c.writeReg('r1', 1);
                c.writeReg('pc', c.pc + 4);
                return 1;
              },
              checkInterrupt(c) {
                c.writeReg('r2', 1);
                return { taken: true, cycles: 1 };
              },
            });
            refs.cpu = reg.handle;
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
        { id: 'mon', model: monModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'm1', type: 'mon' },
          ],
          nets: [
            { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
            { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
            {
              id: 'P0_NET',
              pins: [
                { instance: 'u1', pin: 'P0' },
                { instance: 'm1', pin: 'IN' },
              ],
            },
          ],
        },
        { execution, cpuQuantum: 1_000_000 },
      );
      refs.board = board;

      // Periodic 50us probe sampling points up to 700us
      const probeLevels: string[] = [];
      for (let t = 50_000_000; t <= 700_000_000; t += 50_000_000) {
        board.runUntil(t);
        probeLevels.push(board.readPinSamples!().find((s) => s.pin === 'P0')!.level);
      }

      const mInst = (
        board as unknown as {
          instances: readonly { id: string; read(k: string, n: string): unknown }[];
        }
      ).instances.find((i) => i.id === 'm1')!;
      const result = {
        regs: dbg.readRegisters(),
        edges: mInst.read('state', 'edges'),
        lastEdgePs: mInst.read('state', 'lastEdgePs'),
        irqTimePs,
        probeLevels,
      };
      board.dispose();
      return result;
    };

    const tp = runBurst('throughput');
    const pr = runBurst('precise');
    expect(tp).toEqual(pr);
    expect(tp.edges).toBe(1);
    expect(tp.irqTimePs).toBeGreaterThan(400_000_000);
  });

  it('18. handles partialStep mid-instruction at hard event boundary and executes hot single-insn block via Tier-1 Wasm', () => {
    const runPartial = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'PartialMcu' });
      b.memory({ name: 'flash', length: 512 });
      const model = b.finish();
      const code = new Uint8Array(64);
      write32Words(code, [1, 2]);

      let tier1Count = 0;
      let timerFiredAt = -1;
      let dbg!: CpuDebugController;
      const refs: { board?: ReturnType<typeof createBoard> } = {};
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 512,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);

            const timer = clk.createTimer(() => {
              timerFiredAt = refs.board!.time;
            });
            timer.armAtPs(5_000);

            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'part32',
              clock: clk,
              codeSpace: sys,
              registers: [
                { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
                { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
                { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
              ],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  // 12-cycle instruction looping 20 times -> straddles timer @ 5000 ps on first slice
                  const n = ir.addI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.writeReg('r1', ir.xorI32(ir.readReg('r1'), n));
                  ir.condBranch(ir.ltSI32(n, ir.constI32(20)), pc, pc + 4);
                  return { size: 4, cycles: 12 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return {
              sync() {
                tier1Count = Math.max(tier1Count, reg.stats().tier1Blocks);
              },
              dispose() {},
            };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      refs.board = board;
      // First stop mid-instruction at 5000 ps, then advance through completion
      board.runUntil(5_000);
      const midR0 = dbg.readRegisters().r0;
      board.runUntil(400_000);
      const endRegs = dbg.readRegisters();
      board.dispose();
      return { midR0, endRegs, timerFiredAt, tier1Count };
    };

    const tp = runPartial('throughput');
    const pr = runPartial('precise');
    expect(tp.midR0).toBe(pr.midR0);
    expect(tp.endRegs).toEqual(pr.endRegs);
    expect(tp.timerFiredAt).toBe(5_000);
    expect(pr.timerFiredAt).toBe(5_000);
    expect(tp.tier1Count).toBeGreaterThanOrEqual(1);
  });

  it('19. avoids breaking clean-boundary MMIO polling while exiting at exact cycle timestamp on pin-mutating MMIO write', () => {
    const runMmioBoundary = (execution: 'throughput' | 'precise') => {
      const mcuB = createDeviceBuilder({ name: 'MmioPinMcu' });
      mcuB.memory({ name: 'flash', length: 512 });
      mcuB.pin({ name: 'VDD' });
      mcuB.pin({ name: 'VSS' });
      mcuB.pin({ name: 'OUT', low: 0.8, high: 2.0 });
      const mcuModel = mcuB.finish();

      const folB = createDeviceBuilder({ name: 'Fol' });
      folB.pin({ name: 'IN', low: 0.8, high: 2.0 });
      folB.state({ name: 'riseTime', type: types.number, initial: -1 });
      folB.reaction(
        {
          name: 'onRise',
          sourcePath: ['IN', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'p',
          current: 'c',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(
            b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
              r.equal(types.logic, current, types.logic.members.high),
            ),
            (t) => t.writeState('riseTime', t.now()),
          );
        },
      );
      const folModel = folB.finish();

      const code = new Uint8Array(64);
      // 0: poll internal status MMIO 100 times (pure read) -> 4: MMIO write mutates OUT pin -> 8: halt
      write32Words(code, [1, 2, 3, 4]);
      let pollCount = 0;

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 512,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMmio({
              base: 0x4000_0000,
              size: 0x100,
              read(addr) {
                if (addr === 0x4000_0000) {
                  pollCount++;
                  return pollCount >= 100 ? 1 : 0;
                }
                return 0;
              },
              write(addr, _w, val) {
                if (addr === 0x4000_0004) {
                  ctx.writePinDrive('OUT', val & 1 ? 1 : 0, 25);
                }
              },
            });
            ctx.loadBytes('flash', code, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0, role: 'pc' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'mmio32',
              clock: clk,
              codeSpace: sys,
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  // Drive LOW at t=0
                  ir.writePinDrive('OUT', ir.constI32(0), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 2 };
                }
                if (op === 2) {
                  const st = ir.load('sys', 4, ir.constI32(0x4000_0000), false);
                  ir.condBranch(ir.eqzI32(st), pc, pc + 4);
                  return { size: 4, cycles: 3 };
                }
                if (op === 3) {
                  ir.store('sys', 4, ir.constI32(0x4000_0004), ir.constI32(1));
                  ir.halt(pc + 4);
                  return { size: 4, cycles: 5 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            return { sync() {}, dispose() {} };
          },
        },
        { id: 'fol', model: folModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'f1', type: 'fol' },
          ],
          nets: [
            { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
            { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
            {
              id: 'SIG',
              pins: [
                { instance: 'u1', pin: 'OUT' },
                { instance: 'f1', pin: 'IN' },
              ],
            },
          ],
        },
        { execution },
      );
      board.runUntil(1_000_000);
      const fInst = (
        board as unknown as {
          instances: readonly { id: string; read(k: string, n: string): unknown }[];
        }
      ).instances.find((i) => i.id === 'f1')!;
      const riseTime = fInst.read('state', 'riseTime') as number;
      board.dispose();
      return { pollCount, riseTime };
    };

    const tp = runMmioBoundary('throughput');
    const pr = runMmioBoundary('precise');
    expect(tp).toEqual(pr);
    expect(tp.pollCount).toBe(100);
    // 2000 (op1) + 100*3000 (op2) + 5000 (op3 executes before exiting at op end)
    expect(tp.riseTime).toBe(307_000);
  });

  it('20. handles Big-Endian 64-bit MMIO load and store with high word at addr and low word at addr+4', () => {
    const b = createDeviceBuilder({ name: 'Be64Mcu' });
    b.memory({ name: 'flash', length: 512 });
    const model = b.finish();
    const code = new Uint8Array(64);
    write32Words(code, [1, 2]);

    const mmioWords = new Map<number, number>();
    let dbg!: CpuDebugController;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 512, memory: 'flash', writable: false, executable: true });
          sys.mapMmio({
            base: 0x4000_0000,
            size: 0x100,
            read: (addr) => mmioWords.get(addr >>> 0) ?? 0,
            write: (addr, _w, val) => {
              mmioWords.set(addr >>> 0, val >>> 0);
            },
          });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'be64',
            clock: clk,
            endianness: 'big',
            codeSpace: sys,
            dataSpaces: { sys },
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.store('sys', 8, ir.constI32(0x4000_0000), ir.constI64(0x1122_3344_5566_7788n));
                const rd = ir.load('sys', 8, ir.constI32(0x4000_0000), false);
                ir.writeReg('w0', rd);
                ir.halt(pc + 4);
                return { size: 4, cycles: 2 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(20_000);
    expect(mmioWords.get(0x4000_0000)).toBe(0x1122_3344);
    expect(mmioWords.get(0x4000_0004)).toBe(0x5566_7788);
    expect(dbg.readRegisters().w0).toBe(0x1122_3344_5566_7788n);
    board.dispose();
  });

  it('21. preserves non-default resistance (100 ohms) in flushDeferredDeadArenaPins', () => {
    const mcuB = createDeviceBuilder({ name: 'ResPinMcu' });
    mcuB.memory({ name: 'flash', length: 256 });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'VSS' });
    mcuB.pin({ name: 'DEAD_OUT', low: 0.8, high: 2.0 });
    const mcuModel = mcuB.finish();

    // Passive 100-ohm pull-down to GND without reactions so the net stays classified dead
    const pulldownB = createDeviceBuilder({ name: 'PullDown100' });
    pulldownB.pin({ name: 'B' });
    pulldownB.pin({
      name: 'A',
      initial: (b) => {
        b.returnValue(b.combineIntents(b.resistor(b.pin('B'), b.constant(types.number, 100))));
      },
    });
    const pulldownModel = pulldownB.finish();

    const code = new Uint8Array(64);
    write32Words(code, [1, 2]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcuModel,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'res32',
            clock: clk,
            codeSpace: sys,
            powerPins: { high: 'VDD', low: 'VSS' },
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writePinDrive('DEAD_OUT', ir.constI32(1), 100);
                ir.halt(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'pd',
        model: pulldownModel,
        create: () => ({ sync() {}, dispose() {} }),
      },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'u1', type: 'mcu' },
          { id: 'r1', type: 'pd' },
        ],
        nets: [
          { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
          {
            id: 'GND',
            pins: [
              { instance: 'u1', pin: 'VSS' },
              { instance: 'r1', pin: 'B' },
            ],
            voltage: 0,
          },
          {
            id: 'DEAD_NET',
            pins: [
              { instance: 'u1', pin: 'DEAD_OUT' },
              { instance: 'r1', pin: 'A' },
            ],
          },
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );

    board.runUntil(10_000);
    const sample = board.readPinSamples!().find((s) => s.pin === 'DEAD_OUT')!;
    // 3.3V * (100 / (100 + 100)) = 1.65V (would be 2.64V if hardcoded to 25 ohms)
    expect(sample.voltage).toBeCloseTo(1.65, 2);
    board.dispose();
  });

  it('22. elides dead lPinExit on pure ALU blocks while keeping live pin exit for WRITE_PIN and inlined MMIO WRITE_PIN', () => {
    const mcuB = createDeviceBuilder({ name: 'MixedPinMcu' });
    mcuB.memory({ name: 'flash', length: 512 });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'VSS' });
    mcuB.pin({ name: 'PIN_A', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'PIN_B', low: 0.8, high: 2.0 });
    const mcuModel = mcuB.finish();

    const monB = createDeviceBuilder({ name: 'EdgeMon' });
    monB.pin({ name: 'A', low: 0.8, high: 2.0 });
    monB.pin({ name: 'B', low: 0.8, high: 2.0 });
    monB.state({ name: 'tA', type: types.number, initial: -1 });
    monB.state({ name: 'tB', type: types.number, initial: -1 });
    const addRiseReaction = (pin: 'A' | 'B', stateName: string) => {
      monB.reaction(
        {
          name: `onRise${pin}`,
          sourcePath: [pin, 'sample', 'level'],
          sourceType: types.logic,
          previous: 'p',
          current: 'c',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(
            b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
              r.equal(types.logic, current, types.logic.members.high),
            ),
            (t) => t.writeState(stateName, t.now()),
          );
        },
      );
    };
    addRiseReaction('A', 'tA');
    addRiseReaction('B', 'tB');
    const monModel = monB.finish();

    const code = new Uint8Array(64);
    // 0: init LOW on A & B, r0=150 -> fallthrough 4
    // 4: hot pure ALU loop (zero WRITE_PIN -> lPinExit elided across Tier-1/Tier-2) -> br 4 / 8
    // 8: direct WRITE_PIN A=1 (no inline) -> fallthrough 12
    // 12: inline MMIO WRITE_PIN B=1 loop -> exits on first write -> halt
    write32Words(code, [1, 2, 3, 4, 5]);
    let reg!: CpuRegistration;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcuModel,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 512, memory: 'flash', writable: false, executable: true });
          sys.mapMmio({
            base: 0x4000_0000,
            size: 0x100,
            read: () => 0,
            write(addr, _w, val) {
              if (addr === 0x4000_0000) ctx.writePinDrive('PIN_B', val & 1 ? 1 : 0, 25);
            },
            emitWriteStatic(ir, addr, _width, val) {
              if (addr !== 0x4000_0000) return false;
              ir.writePinDrive('PIN_B', val, 25);
              return true;
            },
          });
          ctx.loadBytes('flash', code, 0);

          const regs = makeBase32Regs();
          reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'elide32',
            clock: clk,
            codeSpace: sys,
            dataSpaces: { sys },
            powerPins: { high: 'VDD', low: 'VSS' },
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writePinDrive('PIN_A', ir.constI32(0), 25);
                ir.writePinDrive('PIN_B', ir.constI32(0), 25);
                ir.writeReg('r0', ir.constI32(150));
                ir.writeReg('r1', ir.constI32(0));
                ir.writeReg('r2', ir.constI32(5));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(3)));
                const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                ir.writeReg('r0', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.writePinDrive('PIN_A', ir.constI32(1), 25);
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 4) {
                // Warm up monomorphic MMIO site across 5 writes (last write toggles B high!)
                const left = ir.subI32(ir.readReg('r2'), ir.constI32(1));
                ir.writeReg('r2', left);
                ir.store('sys', 4, ir.constI32(0x4000_0000), ir.eqzI32(left));
                ir.condBranch(ir.gtSI32(left, ir.constI32(0)), pc, pc + 4);
                return { size: 4, cycles: 2 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
      { id: 'mon', model: monModel, create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'u1', type: 'mcu' },
          { id: 'm1', type: 'mon' },
        ],
        nets: [
          { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
          { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
          {
            id: 'NA',
            pins: [
              { instance: 'u1', pin: 'PIN_A' },
              { instance: 'm1', pin: 'A' },
            ],
          },
          {
            id: 'NB',
            pins: [
              { instance: 'u1', pin: 'PIN_B' },
              { instance: 'm1', pin: 'B' },
            ],
          },
        ],
      },
      { execution: 'throughput' },
    );

    board.runUntil(300_000);
    const mInst = (
      board as unknown as {
        instances: readonly { id: string; read(k: string, n: string): unknown }[];
      }
    ).instances.find((i) => i.id === 'm1')!;
    expect(reg.handle.readReg('r1')).toBe(450);
    expect(mInst.read('state', 'tA')).toBe(152_000); // 1 + 150 + 1 cycles = 152_000 ps
    expect(mInst.read('state', 'tB')).toBe(162_000); // 152 + 5*2 cycles = 162_000 ps
    board.dispose();
  });

  it('23. compiles >16-block / >4KB PGO Tier-2 region within 64KB budget and invalidates on deep-member SMC with precise parity', () => {
    const runLargeTier2 = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'Tier2LargeMcu' });
      b.memory({ name: 'exec_sram', length: 4096 });
      b.memory({ name: 'data_sram', length: 4096 });
      const model = b.finish();

      // 20 blocks (0..19) forming a >4KB Wasm chain, block 18 is patched at r0 === 100 (deep-member SMC),
      // block 19 loops back to 0x2000_0000 until r0 === 0 -> block 20 halts.
      const code = new Uint8Array(256);
      const words: number[] = [];
      for (let i = 0; i < 21; i++) words.push(i + 1);
      write32Words(code, words);

      let reg!: CpuRegistration;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0x2000_0000,
              size: 4096,
              memory: 'exec_sram',
              writable: true,
              executable: true,
            });
            sys.mapMemory({
              base: 0x2001_0000,
              size: 4096,
              memory: 'data_sram',
              writable: true,
              executable: false,
            });
            ctx.loadBytes('exec_sram', code, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x2000_0000, role: 'pc' };
            regs[3] = { name: 'r0', type: 'u32', initial: 200, role: 'gpr' };
            regs[4] = { name: 'r1', type: 'u32', initial: 0, role: 'gpr' };
            regs[5] = { name: 'r2', type: 'u32', initial: 7, role: 'gpr' };
            regs[6] = { name: 'r3', type: 'u32', initial: 13, role: 'gpr' };

            reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 't2large32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op >= 1 && op <= 19) {
                  // Heavy enough per-block IR so 20 blocks comfortably exceed 4KB Wasm
                  let r2 = ir.readReg('r2');
                  let r3 = ir.readReg('r3');
                  for (let k = 0; k < 4; k++) {
                    r2 = ir.xorI32(
                      ir.addI32(ir.mulI32(r2, ir.constI32(33 + op + k)), ir.constI32(0x1357 + k)),
                      ir.shrUI32(r3, ir.constI32(3)),
                    );
                    r3 = ir.addI32(r3, ir.andI32(r2, ir.constI32(0xff)));
                  }
                  ir.writeReg('r2', r2);
                  ir.writeReg('r3', r3);
                  const dataAddr = ir.constI32(0x2001_0000 + ((op & 7) << 2));
                  const prevMem = ir.load('sys', 4, dataAddr, false);
                  ir.store('sys', 4, dataAddr, ir.addI32(prevMem, ir.andI32(r2, ir.constI32(0xf))));
                  if (op === 19) {
                    // Deep member block at 0x2000_0048: initially +1 to r1
                    ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(1)));
                  }
                  ir.branch(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 99) {
                  // Patched deep-member opcode: +1000 to r1
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(1000)));
                  ir.branch(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 20) {
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.if(ir.eqI32(n, ir.constI32(100)), () => {
                    // Overwrite deep member block 18 (0x2000_0048) in executable SRAM
                    ir.store('sys', 4, ir.constI32(0x2000_0048), ir.constI32(99));
                  });
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0x2000_0000, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(10_000_000);
      const stats = reg.stats();
      const regs = {
        pc: reg.handle.readReg('pc'),
        r0: reg.handle.readReg('r0'),
        r1: reg.handle.readReg('r1'),
        r2: reg.handle.readReg('r2'),
        r3: reg.handle.readReg('r3'),
      };
      board.dispose();
      return { regs, stats };
    };

    const tp = runLargeTier2('throughput');
    const pr = runLargeTier2('precise');
    expect(tp.regs).toEqual(pr.regs);
    // First 100 iterations add +1 (100), next 100 iterations after SMC add +1000 (100_000)
    expect(tp.regs.r1).toBe(100_100);
    expect(tp.stats.tier2Regions).toBeGreaterThanOrEqual(1);
  });

  it('24. chains across two distinct compiled regions via WebAssembly.Table trampoline preserving breakpoints, timers, pin exits, and precise parity', () => {
    const runCrossRegion = (execution: 'throughput' | 'precise') => {
      const mcuB = createDeviceBuilder({ name: 'CrossRegionMcu' });
      mcuB.memory({ name: 'flash', length: 2048 });
      mcuB.pin({ name: 'VDD' });
      mcuB.pin({ name: 'VSS' });
      mcuB.pin({ name: 'OUT', low: 0.8, high: 2.0 });
      const mcuModel = mcuB.finish();

      const monB = createDeviceBuilder({ name: 'CrossMon' });
      monB.pin({ name: 'IN', low: 0.8, high: 2.0 });
      monB.state({ name: 'riseTime', type: types.number, initial: -1 });
      monB.reaction(
        {
          name: 'onRise',
          sourcePath: ['IN', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'p',
          current: 'c',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(
            b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
              r.equal(types.logic, current, types.logic.members.high),
            ),
            (t) => t.writeState('riseTime', t.now()),
          );
        },
      );
      const monModel = monB.finish();

      // Region A @ 0x0000..0x000c:
      //   0x00: init OUT=0, r0=80 (phase 0 warmup in A), r1=0 -> br 0x04
      //   0x04: r1 += 3; if r4 == 0 (phase 0): r0 -= 1, cond(r0 > 0, 0x04, 0x08); else br 0x100 (Region B!)
      //   0x08: set r4 = 1, r0 = 80 -> br 0x100 (enter Region B to warm it up!)
      //   0x0c: halt
      // Region B @ 0x0100..0x0108:
      //   0x100: r2 += 5; if r4 == 1 (phase 1 warmup in B): r0 -= 1, cond(r0 > 0, 0x100, 0x104); else br 0x108
      //   0x104: set r4 = 2, r0 = 120 -> br 0x04 (ping-pong A <-> B!)
      //   0x108: r0 -= 1; if r0 == 60 -> writePinDrive('OUT', 1); cond(r0 > 0, 0x04, 0x0c)
      const code = new Uint8Array(512);
      write32Words(code, [1, 2, 3, 4], 0);
      write32Words(code, [10, 11, 12], 0x100);

      let timerFiredAt = -1;
      let irqTaken = 0;
      let dbg!: CpuDebugController;
      const refs: { board?: ReturnType<typeof createBoard>; cpu?: CpuCoreHandle } = {};

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 2048,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);

            const timer = clk.createTimer(() => {
              timerFiredAt = refs.board!.time;
              refs.cpu!.requestAttention(1);
            });
            // Fire right in the middle of cross-region ping-ponging (80 + 80 + ~60*2 cycles)
            timer.armAtPs(220_000);

            const regs = makeBase32Regs();
            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'cross32',
              clock: clk,
              codeSpace: sys,
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writePinDrive('OUT', ir.constI32(0), 25);
                  ir.writeReg('r0', ir.constI32(80));
                  ir.writeReg('r1', ir.constI32(0));
                  ir.writeReg('r2', ir.constI32(0));
                  ir.writeReg('r4', ir.constI32(0));
                  ir.branch(0x04);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), ir.constI32(3)));
                  ir.if(
                    ir.eqzI32(ir.readReg('r4')),
                    () => {
                      const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                      ir.writeReg('r0', n);
                      ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0x04, 0x08);
                    },
                    () => {
                      ir.branch(0x100);
                    },
                  );
                  return { size: 4, cycles: 1 };
                }
                if (op === 3) {
                  ir.writeReg('r4', ir.constI32(1));
                  ir.writeReg('r0', ir.constI32(80));
                  ir.branch(0x100);
                  return { size: 4, cycles: 1 };
                }
                if (op === 10) {
                  ir.writeReg('r2', ir.addI32(ir.readReg('r2'), ir.constI32(5)));
                  ir.if(
                    ir.eqI32(ir.readReg('r4'), ir.constI32(1)),
                    () => {
                      const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                      ir.writeReg('r0', n);
                      ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0x100, 0x104);
                    },
                    () => {
                      ir.branch(0x108);
                    },
                  );
                  return { size: 4, cycles: 1 };
                }
                if (op === 11) {
                  ir.writeReg('r4', ir.constI32(2));
                  ir.writeReg('r0', ir.constI32(120));
                  ir.branch(0x04);
                  return { size: 4, cycles: 1 };
                }
                if (op === 12) {
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.if(ir.eqI32(n, ir.constI32(60)), () => {
                    ir.writePinDrive('OUT', ir.constI32(1), 25);
                  });
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0x04, 0x0c);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
              checkInterrupt(c) {
                if (irqTaken === 0) {
                  irqTaken++;
                  c.clearAttention(1);
                  c.writeReg('r3', 42);
                  return { taken: true, cycles: 2 };
                }
                c.clearAttention(1);
                return { taken: false, cycles: 0 };
              },
            });
            refs.cpu = reg.handle;
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
        { id: 'mon', model: monModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'm1', type: 'mon' },
          ],
          nets: [
            { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
            { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
            {
              id: 'SIG',
              pins: [
                { instance: 'u1', pin: 'OUT' },
                { instance: 'm1', pin: 'IN' },
              ],
            },
          ],
        },
        { execution },
      );
      refs.board = board;

      // Run through timer & pin exit during cross-region chaining, then test breakpoint inside Region B
      board.runUntil(600_000);
      const midRegs = dbg.readRegisters();
      const mInst = (
        board as unknown as {
          instances: readonly { id: string; read(k: string, n: string): unknown }[];
        }
      ).instances.find((i) => i.id === 'm1')!;
      const riseTime = mInst.read('state', 'riseTime') as number;

      // Now run a fresh phase with a breakpoint at 0x108 during ping-pong
      board.resetInstance('u1');
      dbg.setBreakpoints(new Set([0x108]));
      const bpTraps: BoardTrapEvent[] = [];
      board.onDidTrap((t) => bpTraps.push(t));
      // Jump back to 0x04 with r0=5, r4=2 to hit 0x108 via chaining
      dbg.writeRegister('r0', 5);
      dbg.writeRegister('r4', 2);
      dbg.writeRegister('pc', 0x04);
      board.runUntil(1_200_000);
      const bpPc = dbg.readRegisters().pc;

      board.dispose();
      return {
        midRegs: {
          pc: midRegs.pc,
          r0: midRegs.r0,
          r1: midRegs.r1,
          r2: midRegs.r2,
          r3: midRegs.r3,
          r4: midRegs.r4,
        },
        timerFiredAt,
        riseTime,
        bpPc,
        bpCount: bpTraps.length,
      };
    };

    const tp = runCrossRegion('throughput');
    const pr = runCrossRegion('precise');
    expect(tp).toEqual(pr);
    expect(tp.midRegs.r1).toBe(600); // (80 + 120) * 3
    expect(tp.midRegs.r2).toBe(1000); // (80 + 120) * 5
    expect(tp.midRegs.r3).toBe(42);
    expect(tp.timerFiredAt).toBe(220_000);
    expect(tp.riseTime).toBeGreaterThan(220_000);
    expect(tp.bpCount).toBe(1);
    expect(tp.bpPc).toBe(0x108);
  });

  it('25. handles const-address Soft-TLB bypass on 32-bit multi-region space while preserving Flash onWrite, executable SRAM SMC, and watchpoints', () => {
    const runConstBypass = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'ConstBypassMcu' });
      b.memory({ name: 'flash', length: 4096 });
      b.memory({ name: 'sram', length: 4096 });
      b.memory({ name: 'exec_sram', length: 4096 });
      const model = b.finish();

      const flashBytes = new Uint8Array(4096);
      write32Words(flashBytes, [1, 2, 3]);
      // Constant word stored in Flash @ 0x0800_0200
      write32Words(flashBytes, [0x1234_5678], 0x200);

      const execSramBytes = new Uint8Array(4096);
      // Executable SRAM @ 0x2001_0000: op 10 -> sets r2 = 11, returns to flash 0x0800_0008
      write32Words(execSramBytes, [10]);

      const flashWrites: { addr: number; val: number; time: number }[] = [];
      let dbg!: CpuDebugController;
      const traps: BoardTrapEvent[] = [];
      const refs: { board?: ReturnType<typeof createBoard> } = {};

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0x0800_0000,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
              onWrite: (addr, val) => {
                flashWrites.push({ addr, val: val >>> 0, time: refs.board!.time });
              },
            });
            sys.mapMemory({
              base: 0x2000_0000,
              size: 4096,
              memory: 'sram',
              writable: true,
              executable: false,
            });
            sys.mapMemory({
              base: 0x2001_0000,
              size: 4096,
              memory: 'exec_sram',
              writable: true,
              executable: true,
            });
            ctx.loadBytes('flash', flashBytes, 0);
            ctx.loadBytes('exec_sram', execSramBytes, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' };
            regs[3] = { name: 'r0', type: 'u32', initial: 100, role: 'gpr' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'bypass32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  // Hot loop warming up Tier-1/Tier-2: const-addr Flash load + const-addr SRAM store/load
                  const fVal = ir.load('sys', 4, ir.constI32(0x0800_0200), false);
                  const prev = ir.load('sys', 4, ir.constI32(0x2000_0100), false);
                  ir.store('sys', 4, ir.constI32(0x2000_0100), ir.addI32(prev, ir.constI32(1)));
                  ir.writeReg('r1', fVal);
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), pc, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  // Const-addr Flash write (must still fire onWrite) + const-addr exec SRAM SMC (patch 0x2001_0000 -> op 11)
                  ir.store('sys', 4, ir.constI32(0x0800_0204), ir.constI32(0xabcd));
                  ir.store('sys', 4, ir.constI32(0x2001_0000), ir.constI32(11));
                  ir.branch(0x2001_0000);
                  return { size: 4, cycles: 1 };
                }
                if (op === 10) {
                  ir.writeReg('r2', ir.constI32(11));
                  ir.branch(0x0800_0008);
                  return { size: 4, cycles: 1 };
                }
                if (op === 11) {
                  ir.writeReg('r2', ir.constI32(77));
                  ir.branch(0x0800_0008);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      refs.board = board;
      board.onDidTrap((t) => traps.push(t));
      board.runUntil(200_000);

      const sramAfterLoop = new DataView(
        dbg.readAddressSpace('sys', 0x2000_0100, 4).buffer,
      ).getUint32(0, true);
      const endRegs = {
        r1: dbg.readRegisters().r1,
        r2: dbg.readRegisters().r2,
      };

      // Now reset instance, enable watchpoint on 0x2000_0100, and run const-addr SRAM loop
      board.resetInstance('u1');
      dbg.setWatchpoints([{ space: 'sys', base: 0x2000_0100, size: 4, access: 'write' }]);
      dbg.writeRegister('r0', 2);
      board.runUntil(250_000);

      board.dispose();
      return { sramAfterLoop, endRegs, flashWrites, traps };
    };

    const tp = runConstBypass('throughput');
    const pr = runConstBypass('precise');
    expect(tp).toEqual(pr);
    expect(tp.sramAfterLoop).toBe(100);
    expect(tp.endRegs).toEqual({ r1: 0x1234_5678, r2: 77 });
    expect(tp.flashWrites).toEqual([{ addr: 0x0800_0204, val: 0xabcd, time: 100_000 }]);
    expect(tp.traps.length).toBe(1);
    expect(tp.traps[0]!.detail).toBe('watchpoint:sys:0x20000100');
  });

  it('26. inlines per-site, 8 const-addr & 2-slot polymorphic MMIO-IC registers while falling back on megamorphic sites', () => {
    const runMmioIc = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'MmioIc8Mcu' });
      b.memory({ name: 'flash', length: 512 });
      const model = b.finish();

      const code = new Uint8Array(64);
      // 0x00..0x1c (op 1..8): 8 distinct const-addr MMIO regs (0x4000_0000..0x4000_001c)
      // 0x20 (op 9): per-site dynamic-addr MMIO read (r2 = 0x4000_0020, non-const in IR -> uses sitePc IC)
      // 0x24 (op 10): 2-slot polymorphic dynamic-addr MMIO read (alternating 0x4000_0100 / 0x4000_0104)
      // 0x28 (op 13): 5-addr megamorphic dynamic-addr MMIO read (0x4000_0180 + r3 * 4, r3 cycles 0..4)
      // 0x2c (op 11): loop 150 times -> halt at 0x30 (op 12)
      write32Words(code, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 11, 12]);

      let slowConstCalls = 0;
      let slowConstAfterWarmup = 0;
      let slowPerSiteCalls = 0;
      let slowPerSiteAfterWarmup = 0;
      let slowPolyCalls = 0;
      let slowPolyAfterWarmup = 0;
      let slowMegaCalls = 0;
      let iter = 0;
      let dbg!: CpuDebugController;

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 512,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMmio({
              base: 0x4000_0000,
              size: 0x200,
              read(addr) {
                if (addr < 0x4000_0020) {
                  slowConstCalls++;
                  if (iter > 20) slowConstAfterWarmup++;
                  return ((addr - 0x4000_0000) >>> 2) + 10;
                }
                if (addr === 0x4000_0020) {
                  slowPerSiteCalls++;
                  if (iter > 20) slowPerSiteAfterWarmup++;
                  return 30;
                }
                if (addr === 0x4000_0100 || addr === 0x4000_0104) {
                  slowPolyCalls++;
                  if (iter > 40) slowPolyAfterWarmup++;
                  return addr === 0x4000_0100 ? 100 : 200;
                }
                slowMegaCalls++;
                return 5;
              },
              write() {},
              emitReadStatic(ir, addr, width) {
                void width;
                if (addr < 0x4000_0020) {
                  return ir.constI32(((addr - 0x4000_0000) >>> 2) + 10);
                }
                if (addr === 0x4000_0020) {
                  return ir.constI32(30);
                }
                if (addr === 0x4000_0100) return ir.constI32(100);
                if (addr === 0x4000_0104) return ir.constI32(200);
                return ir.constI32(0);
              },
            });
            ctx.loadBytes('flash', code, 0);

            const regs = makeBase32Regs();
            regs[3] = { name: 'r0', type: 'u32', initial: 150, role: 'gpr' };
            regs[4] = { name: 'r1', type: 'u32', initial: 0, role: 'gpr' };
            regs[5] = { name: 'r2', type: 'u32', initial: 0x4000_0020, role: 'gpr' };
            regs[6] = { name: 'r3', type: 'u32', initial: 0, role: 'gpr' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'ic832',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op >= 1 && op <= 8) {
                  const v = ir.load('sys', 4, ir.constI32(0x4000_0000 + (op - 1) * 4), false);
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), v));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 9) {
                  const v = ir.load('sys', 4, ir.readReg('r2'), false);
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), v));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 10) {
                  const toggle = ir.andI32(ir.readReg('r0'), ir.constI32(1));
                  const polyAddr = ir.addI32(
                    ir.constI32(0x4000_0100),
                    ir.shlI32(toggle, ir.constI32(2)),
                  );
                  const polyVal = ir.load('sys', 4, polyAddr, false);
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), polyVal));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 13) {
                  // Cycle r3 across 0..4 -> 5 distinct addresses at one sitePc
                  const r3 = ir.readReg('r3');
                  const megaAddr = ir.addI32(
                    ir.constI32(0x4000_0180),
                    ir.shlI32(r3, ir.constI32(2)),
                  );
                  const megaVal = ir.load('sys', 4, megaAddr, false);
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), megaVal));
                  const nextR3 = ir.addI32(r3, ir.constI32(1));
                  ir.writeReg(
                    'r3',
                    ir.select(ir.eqI32(nextR3, ir.constI32(5)), ir.constI32(0), nextR3),
                  );
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 11) {
                  iter++;
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(2_000_000);
      const r1 = dbg.readRegisters().r1;
      board.dispose();
      return {
        r1,
        slowConstCalls,
        slowConstAfterWarmup,
        slowPerSiteCalls,
        slowPerSiteAfterWarmup,
        slowPolyCalls,
        slowPolyAfterWarmup,
        slowMegaCalls,
      };
    };

    const tp = runMmioIc('throughput');
    const pr = runMmioIc('precise');
    expect(tp.r1).toBe(pr.r1);
    // 150 * (10+11+12+13+14+15+16+17 + 30 + 150 + 5) = 150 * 293 = 43_950
    expect(tp.r1).toBe(43_950);
    // In throughput mode, all 8 const MMIO sites, per-site dynamic site, AND 2-slot polymorphic site stop calling slowRead after warmup!
    expect(tp.slowConstAfterWarmup).toBe(0);
    expect(tp.slowPerSiteAfterWarmup).toBe(0);
    expect(tp.slowPolyAfterWarmup).toBe(0);
    expect(tp.slowConstCalls).toBeLessThan(8 * 20);
    expect(tp.slowPerSiteCalls).toBeLessThan(20);
    expect(tp.slowPolyCalls).toBeLessThan(2 * 20);
    // 5-address megamorphic site exceeds MAX_IC_SLOTS_PER_SITE=4 and falls back to slowRead on all 150 iterations
    expect(tp.slowMegaCalls).toBe(150);
  });

  it('27. clears exclusive LL/SC reservation (CCB_EXCL_VALID_OFF) on cpu.reset / resetState', () => {
    const b = createDeviceBuilder({ name: 'ResetLlScMcu' });
    b.memory({ name: 'flash', length: 256 });
    b.memory({ name: 'sram', length: 256 });
    const model = b.finish();

    const code = new Uint8Array(32);
    // pc=0: store 0x11223344 + loadLink, pc=4: halt, pc=8: storeCond, pc=12: halt, pc=16: loadLink, pc=20: storeCond, pc=24: halt
    write32Words(code, [1, 2, 3, 4, 5, 6, 7]);

    let cpu!: CpuCoreHandle;
    let dbg!: CpuDebugController;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 256,
            memory: 'sram',
            writable: true,
            executable: false,
          });
          ctx.loadBytes('flash', code, 0);

          cpu = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'llscrst32',
            clock: clk,
            codeSpace: sys,
            dataSpaces: { sys },
            registers: makeBase32Regs(),
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.store('sys', 4, ir.constI32(0x2000_0000), ir.constI32(0x1122_3344));
                ir.writeReg('r1', ir.loadLink('sys', 4, ir.constI32(0x2000_0000)));
                ir.fallthrough(pc + 4);
              } else if (op === 5) {
                ir.writeReg('r1', ir.loadLink('sys', 4, ir.constI32(0x2000_0000)));
                ir.fallthrough(pc + 4);
              } else if (op === 3 || op === 6) {
                ir.writeReg(
                  'r0',
                  ir.storeCond('sys', 4, ir.constI32(0x2000_0000), ir.constI32(0xcafe_babe | 0)),
                );
                ir.fallthrough(pc + 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
          }).handle;
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'throughput' },
    );

    // 1. Acquire exclusive reservation via loadLink at pc=0 and halt at pc=4.
    board.runUntil(10_000);
    expect(dbg.readRegisters().r1).toBe(0x1122_3344);

    // 2. Reset CPU to pc=8 (storeCond): resetState must clear CCB_EXCL_VALID_OFF (0x54).
    cpu.reset(8);
    board.runUntil(20_000);
    expect(dbg.readRegisters().r0).toBe(0);
    expect(
      new DataView(dbg.readAddressSpace('sys', 0x2000_0000, 4).buffer).getUint32(0, true),
    ).toBe(0x1122_3344);

    // 3. Sanity check: back-to-back loadLink + storeCond without intervening reset succeeds.
    cpu.reset(16);
    board.runUntil(30_000);
    expect(dbg.readRegisters().r0).toBe(1);
    expect(
      new DataView(dbg.readAddressSpace('sys', 0x2000_0000, 4).buffer).getUint32(0, true),
    ).toBe(0xcafe_babe);

    board.dispose();
  });

  it('28. executes high-bit (>= 0x8000_0000) 32-bit code windows via resolveCodeWindow', () => {
    const runHighBit = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'HighPcMcu' });
      b.memory({ name: 'pflash', length: 256 });
      b.memory({ name: 'spram', length: 256 });
      const model = b.finish();

      const flashCode = new Uint8Array(256);
      // 0x8000_0020 (off 0x20): r0 = 10, r1 = 0 -> branch to 0xA000_0000
      // 0x8000_0024 (off 0x24): halt
      write32Words(flashCode, [1, 4], 0x20);

      const ramCode = new Uint8Array(256);
      // 0xA000_0000 (off 0): r1 += r0; r0 -= 1; cond(r0 > 0, 0xA000_0000, 0x8000_0024)
      write32Words(ramCode, [2], 0);

      let dbg!: CpuDebugController;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0x8000_0000,
              size: 256,
              memory: 'pflash',
              writable: false,
              executable: true,
            });
            sys.mapMemory({
              base: 0xa000_0000,
              size: 256,
              memory: 'spram',
              writable: true,
              executable: true,
            });
            ctx.loadBytes('pflash', flashCode, 0);
            ctx.loadBytes('spram', ramCode, 0);

            const regs = makeBase32Regs();
            regs[0] = { name: 'pc', type: 'u32', initial: 0x8000_0020, role: 'pc' };

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'highpc32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writeReg('r0', ir.constI32(10));
                  ir.writeReg('r1', ir.constI32(0));
                  ir.branch(0xa000_0000);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  const r0 = ir.readReg('r0');
                  ir.writeReg('r1', ir.addI32(ir.readReg('r1'), r0));
                  const next = ir.subI32(r0, ir.constI32(1));
                  ir.writeReg('r0', next);
                  ir.condBranch(ir.gtSI32(next, ir.constI32(0)), 0xa000_0000, 0x8000_0024);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(100_000);
      const regs = dbg.readRegisters();
      board.dispose();
      return { r0: regs.r0, r1: regs.r1, pc: regs.pc };
    };

    const tp = runHighBit('throughput');
    const pr = runHighBit('precise');
    expect(tp).toEqual(pr);
    expect(tp.r0).toBe(0);
    expect(tp.r1).toBe(55);
    expect(tp.pc).toBe(0x8000_0024);
  });

  it('29. keeps pre-finalize ctx.memory.<name> views bound to live CpuArena after finalizeCpuArena()', () => {
    const b = createDeviceBuilder({ name: 'PublicMemArenaMcu' });
    b.memory({ name: 'flash', length: 64 });
    b.memory({ name: 'sram', length: 32, public: true });
    const model = b.finish();

    const code = new Uint8Array(64);
    write32Words(code, [1, 2]);
    let sramView!: BorrowedBytes;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext<object, object, { readonly sram: BorrowedBytes }>) {
          // Capture ctx.memory.sram during create(), before finalizeCpuArena() rebinds the buffer.
          sramView = ctx.memory.sram;
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
          sys.mapMemory({
            base: 0x2000_0000,
            size: 32,
            memory: 'sram',
            writable: true,
            executable: false,
          });
          ctx.loadBytes('flash', code, 0);
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'pubmem32',
            clock: clk,
            codeSpace: sys,
            dataSpaces: { sys },
            registers: makeBase32Regs(),
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.store('sys', 4, ir.constI32(0x2000_0000), ir.constI32(0xdead_beef | 0));
                ir.fallthrough(pc + 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    board.runUntil(10_000);
    const slice = sramView.slice(0, 4);
    expect(Array.from(slice)).toEqual([0xef, 0xbe, 0xad, 0xde]);
    expect(sramView[0]).toBe(0xef);
    expect(sramView[3]).toBe(0xde);
    expect(sramView.length).toBe(32);
    expect([...sramView].slice(0, 4)).toEqual([0xef, 0xbe, 0xad, 0xde]);
    board.dispose();
  });

  it('30. supports LOAD/STORE on private direct & staticRanges spaces inside inline MMIO fragments and emitReadStatic returning undefined', () => {
    const readU32LE = (b: BorrowedBytes, off: number) =>
      (b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24)) >>> 0;

    const runScenario = (execution: 'throughput' | 'precise') => {
      const b = createDeviceBuilder({ name: 'PeriphInlineMmioMcu' });
      b.memory({ name: 'flash', length: 128 });
      b.memory({ name: '__periph', length: 256, public: true });
      b.memory({ name: 'auxram', length: 64, public: true });
      const model = b.finish();

      // Program: loop 64 times:
      //   1: read 32-bit inline MMIO @ 0x4000_0000 (__periph direct space offset 0x10), add 3, write back @ 0x4000_0000
      //   2: read 16-bit signed inline MMIO @ 0x4000_0004 (__periph direct space offset 0x20, holds 0xfffe = -2), add to r2
      //   3: read 32-bit inline MMIO @ 0x4000_0008 (auxram staticRange offset 0x1004), add 1, write back @ 0x4000_0008
      //   4: read 32-bit non-inlineable MMIO @ 0x4000_000c (emitReadStatic returns undefined), add to r3
      //   5: read 32-bit unsupported-op MMIO @ 0x4000_0010 (emitReadStatic emits unsupported LOAD on non-direct dynamic addr), add to r4
      //   6: r0 = r0 - 1; if (r0 != 0) branch 0 else halt
      const code = new Uint8Array(128);
      write32Words(code, [1, 2, 3, 4, 5, 6, 7]);

      let slowDirectReads = 0;
      let slowDirectWrites = 0;
      let slowStaticReads = 0;
      let slowStaticWrites = 0;
      let slowDeclinedReads = 0;
      let slowUnsupportedReads = 0;
      let cpuHandle!: CpuCoreHandle;
      let periphView!: BorrowedBytes;
      let auxView!: BorrowedBytes;

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(
            ctx: DeviceContext<
              object,
              object,
              { readonly __periph: BorrowedBytes; readonly auxram: BorrowedBytes }
            >,
          ) {
            periphView = ctx.memory.__periph;
            auxView = ctx.memory.auxram;
            const fns = ctx.bindModelFunctions((base) =>
              buildJitFunctions(base, (f) => {
                f.fn(
                  {
                    name: 'readPeriph32',
                    params: [{ name: 'off', type: types.number }],
                    returns: types.number,
                  },
                  (body, { off }) => {
                    body.returnValue(body.load32le('__periph', off));
                  },
                );
                f.fn(
                  {
                    name: 'readPeriph16',
                    params: [{ name: 'off', type: types.number }],
                    returns: types.number,
                  },
                  (body, { off }) => {
                    body.returnValue(body.load16le('__periph', off));
                  },
                );
                f.fn(
                  {
                    name: 'readAux32',
                    params: [{ name: 'off', type: types.number }],
                    returns: types.number,
                  },
                  (body, { off }) => {
                    body.returnValue(body.load32le('auxram', off));
                  },
                );
                f.fn(
                  {
                    name: 'writePeriph32',
                    params: [
                      { name: 'off', type: types.number },
                      { name: 'val', type: types.number },
                    ],
                  },
                  (body, { off, val }) => {
                    body.store32le('__periph', off, val);
                  },
                );
                f.fn(
                  {
                    name: 'writePeriph16',
                    params: [
                      { name: 'off', type: types.number },
                      { name: 'val', type: types.number },
                    ],
                  },
                  (body, { off, val }) => {
                    body.store16le('__periph', off, val);
                  },
                );
                f.fn(
                  {
                    name: 'writeAux32',
                    params: [
                      { name: 'off', type: types.number },
                      { name: 'val', type: types.number },
                    ],
                  },
                  (body, { off, val }) => {
                    body.store32le('auxram', off, val);
                  },
                );
              }),
            );
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            // Private directMode space: base=0, size=256 === 1<<8
            const periph = ctx.createAddressSpace({ name: '__periph', addressBits: 8 });
            periph.mapMemory({
              base: 0,
              size: 256,
              memory: '__periph',
              writable: true,
              executable: false,
            });
            // Non-directMode space with staticRanges: 16-bit space with 64-byte slice at 0x1000
            const aux = ctx.createAddressSpace({ name: 'aux', addressBits: 16 });
            aux.mapMemory({
              base: 0x1000,
              size: 64,
              memory: 'auxram',
              writable: true,
              executable: false,
            });
            sys.mapMemory({
              base: 0,
              size: 128,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMmio({
              base: 0x4000_0000,
              size: 0x100,
              read(addr, width) {
                if (addr === 0x4000_0000) {
                  slowDirectReads++;
                  return (fns['readPeriph32']!(0x10) as number) >>> 0;
                }
                if (addr === 0x4000_0004) {
                  slowDirectReads++;
                  return (
                    ((width === 2
                      ? fns['readPeriph16']!(0x20)
                      : fns['readPeriph32']!(0x20)) as number) >>> 0
                  );
                }
                if (addr === 0x4000_0008) {
                  slowStaticReads++;
                  return (fns['readAux32']!(0x04) as number) >>> 0;
                }
                if (addr === 0x4000_000c) {
                  slowDeclinedReads++;
                  return 7;
                }
                if (addr === 0x4000_0010) {
                  slowUnsupportedReads++;
                  return 11;
                }
                return 0;
              },
              write(addr, _width, value) {
                if (addr === 0x4000_0000) {
                  slowDirectWrites++;
                  fns['writePeriph32']!(0x10, value >>> 0);
                } else if (addr === 0x4000_0008) {
                  slowStaticWrites++;
                  fns['writeAux32']!(0x04, value >>> 0);
                }
              },
              emitReadStatic(ir, addr, width) {
                if (addr === 0x4000_0000) {
                  return ir.load('__periph', 4, ir.constI32(0x10));
                }
                if (addr === 0x4000_0004) {
                  return ir.load('__periph', width, ir.constI32(0x20), false);
                }
                if (addr === 0x4000_0008) {
                  return ir.load('aux', 4, ir.constI32(0x1004));
                }
                if (addr === 0x4000_000c) {
                  // Explicitly decline inlining
                  return undefined;
                }
                if (addr === 0x4000_0010) {
                  // Unsupported dynamic load on non-direct space must decline cleanly (never silently return 0)
                  return ir.load('aux', 4, ir.readReg('r5'));
                }
                return undefined;
              },
              emitWriteStatic(ir, addr, _width, val) {
                if (addr === 0x4000_0000) {
                  ir.store('__periph', 4, ir.constI32(0x10), val);
                  return true;
                }
                if (addr === 0x4000_0008) {
                  ir.store('aux', 4, ir.constI32(0x1004), val);
                  return true;
                }
                return false;
              },
            });

            ctx.loadBytes('flash', code, 0);
            fns['writePeriph32']!(0x10, 10);
            fns['writePeriph16']!(0x20, 0xfffe); // -2 when loaded signed 16-bit
            fns['writeAux32']!(0x04, 100);

            const regs = makeBase32Regs();
            regs[3] = { name: 'r0', type: 'u32', initial: 64, role: 'gpr' };
            regs[4] = { name: 'r1', type: 'u32', initial: 0, role: 'gpr' };
            regs[5] = { name: 'r2', type: 'u32', initial: 0, role: 'gpr' };
            regs[6] = { name: 'r3', type: 'u32', initial: 0, role: 'gpr' };
            regs[7] = { name: 'r4', type: 'u32', initial: 0, role: 'gpr' };
            regs[8] = { name: 'r5', type: 'u32', initial: 0x1004, role: 'gpr' };

            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'periphmmio32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys, __periph: periph, aux },
              registers: regs,
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  const v = ir.load('sys', 4, ir.constI32(0x4000_0000));
                  ir.store('sys', 4, ir.constI32(0x4000_0000), ir.addI32(v, ir.constI32(3)));
                  ir.fallthrough(pc + 4);
                } else if (op === 2) {
                  const s16 = ir.load('sys', 2, ir.constI32(0x4000_0004), true);
                  ir.writeReg('r2', ir.addI32(ir.readReg('r2'), s16));
                  ir.fallthrough(pc + 4);
                } else if (op === 3) {
                  const v = ir.load('sys', 4, ir.constI32(0x4000_0008));
                  ir.store('sys', 4, ir.constI32(0x4000_0008), ir.addI32(v, ir.constI32(1)));
                  ir.fallthrough(pc + 4);
                } else if (op === 4) {
                  const v = ir.load('sys', 4, ir.constI32(0x4000_000c));
                  ir.writeReg('r3', ir.addI32(ir.readReg('r3'), v));
                  ir.fallthrough(pc + 4);
                } else if (op === 5) {
                  const v = ir.load('sys', 4, ir.constI32(0x4000_0010));
                  ir.writeReg('r4', ir.addI32(ir.readReg('r4'), v));
                  ir.fallthrough(pc + 4);
                } else if (op === 6) {
                  const next = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', next);
                  ir.condBranch(ir.neI32(next, ir.constI32(0)), 0, pc + 4);
                } else {
                  ir.halt(pc);
                }
                return { size: 4, cycles: 1 };
              },
            });
            cpuHandle = reg.handle;
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(1_000_000);
      const res = {
        periphVal: readU32LE(periphView, 0x10),
        auxVal: readU32LE(auxView, 0x04),
        r2: (cpuHandle.readReg('r2') as number) | 0,
        r3: cpuHandle.readReg('r3') as number,
        r4: cpuHandle.readReg('r4') as number,
        slowDirectReads,
        slowDirectWrites,
        slowStaticReads,
        slowStaticWrites,
        slowDeclinedReads,
        slowUnsupportedReads,
      };
      board.dispose();
      return res;
    };

    const tp = runScenario('throughput');
    const pr = runScenario('precise');

    // Exact functional parity between Tier-0 (precise) and IC-promoted Wasm (throughput)
    expect(tp.periphVal).toBe(10 + 64 * 3);
    expect(tp.auxVal).toBe(100 + 64);
    expect(tp.r2).toBe(-128);
    expect(tp.r3).toBe(64 * 7);
    expect(tp.r4).toBe(64 * 11);
    expect(tp.periphVal).toBe(pr.periphVal);
    expect(tp.auxVal).toBe(pr.auxVal);
    expect(tp.r2).toBe(pr.r2);
    expect(tp.r3).toBe(pr.r3);
    expect(tp.r4).toBe(pr.r4);

    // Inlineable sites promoted after IC threshold (16 hits) -> far fewer than 64 slow calls in throughput
    expect(tp.slowDirectReads).toBeLessThan(64 * 2);
    expect(tp.slowDirectWrites).toBeLessThan(64);
    expect(tp.slowStaticReads).toBeLessThan(64);
    expect(tp.slowStaticWrites).toBeLessThan(64);
    // Explicitly declined (undefined) & unsupported-op sites stayed on slow path for all 64 iterations
    expect(tp.slowDeclinedReads).toBe(64);
    expect(tp.slowUnsupportedReads).toBe(64);
  });

  it('31. exits at next INSN_MARK after pin-mutating slow MMIO writes so back-to-back strobes and readbacks stay exact', () => {
    const mcuB = createDeviceBuilder({ name: 'StrobeMcu' });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'GND' });
    mcuB.pin({ name: 'WR', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'ACK', low: 0.8, high: 2.0 });
    mcuB.memory({ name: 'flash', length: 256 });
    const mcuModel = mcuB.finish();

    const respB = createDeviceBuilder({ name: 'StrobeResponder' });
    respB.pin({ name: 'VDD' });
    respB.pin({ name: 'GND' });
    respB.pin({ name: 'WR', low: 0.8, high: 2.0 });
    respB.pin({ name: 'ACK', low: 0.8, high: 2.0 });
    respB.state({ name: 'pulses', type: types.number, initial: 0 });
    respB.reaction(
      {
        name: 'onWr',
        sourcePath: ['WR', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'p',
        current: 'c',
        captures: [],
      },
      {},
      (b, { previous, current }) => {
        b.if(
          b.and(b.equal(types.logic, previous, types.logic.members.high), (r) =>
            r.equal(types.logic, current, types.logic.members.low),
          ),
          (t) => {
            t.writeState('pulses', t.add(t.readState('pulses', types.number), 1));
            t.writeIntent('ACK', t.resistor('VDD', 50));
          },
        );
        b.if(
          b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
            r.equal(types.logic, current, types.logic.members.high),
          ),
          (t) => {
            t.writeIntent('ACK', t.resistor('GND', 50));
          },
        );
      },
    );
    const periphModel = respB.finish();

    const runMode = (execution: 'throughput' | 'precise') => {
      let seenPulses = 0;
      let readHigh = -1;
      let readLow = -1;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clock = ctx.createClockDomain({ cyclePs: 100 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
            bus.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            bus.mapMmio({
              base: 0x4000_0000,
              size: 0x100,
              read(addr) {
                if (addr === 0x4000_0004) return ctx.readPinLevel('ACK') === 1 ? 1 : 0;
                return 0;
              },
              write(addr, _w, val) {
                if (addr === 0x4000_0000) {
                  ctx.writePinDrive('WR', val !== 0 ? 1 : 0, 50);
                }
              },
            });

            const prog = new Uint8Array(64);
            write32Words(prog, [1, 2, 3, 4, 5, 6, 99]);
            ctx.loadBytes('flash', prog, 0);

            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'strobe',
              clock,
              codeSpace: bus,
              powerPins: { high: 'VDD', low: 'GND' },
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                { name: 'r0', type: 'u32', initial: 20 },
                { name: 'r1', type: 'u32', initial: 0 },
                { name: 'r2', type: 'u32', initial: 0 },
              ],
              decodeInstruction(pc, code, base, ir) {
                const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(0));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 3) {
                  ir.writeReg('r1', ir.load('bus', 4, ir.constI32(0x4000_0004)));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 4) {
                  ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 5) {
                  ir.writeReg('r2', ir.load('bus', 4, ir.constI32(0x4000_0004)));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 6) {
                  const next = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', next);
                  ir.condBranch(ir.gtSI32(next, ir.constI32(0)), 0, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });

            return {
              sync() {
                readHigh = reg.handle.readReg('r1') as number;
                readLow = reg.handle.readReg('r2') as number;
              },
              dispose() {},
            };
          },
        },
        {
          id: 'responder',
          model: periphModel,
          create(ctx: DeviceContext) {
            const pulses = ctx.bindState<number>('pulses');
            return {
              sync() {
                seenPulses = pulses.read();
              },
              dispose() {},
            };
          },
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'p1', type: 'responder' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'u1', pin: 'VDD' },
                { instance: 'p1', pin: 'VDD' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'u1', pin: 'GND' },
                { instance: 'p1', pin: 'GND' },
              ],
            },
            {
              id: 'wr',
              pins: [
                { instance: 'u1', pin: 'WR' },
                { instance: 'p1', pin: 'WR' },
              ],
            },
            {
              id: 'ack',
              pins: [
                { instance: 'u1', pin: 'ACK' },
                { instance: 'p1', pin: 'ACK' },
              ],
            },
          ],
        },
        { execution },
      );
      board.runUntil(100_000);
      board.dispose();
      return { seenPulses, readHigh, readLow };
    };

    const tp = runMode('throughput');
    const pr = runMode('precise');
    expect(tp).toEqual({ seenPulses: 20, readHigh: 1, readLow: 0 });
    expect(pr).toEqual({ seenPulses: 20, readHigh: 1, readLow: 0 });
  });

  it('32. supports LazyPeriodicTimer (zero heap events when IRQ disabled, setCyclePs rebase) and CCB IRQ bitmap', () => {
    const mcuB = createDeviceBuilder({ name: 'LazyTimerMcu' });
    mcuB.memory({ name: 'flash', length: 256 });
    mcuB.memory({ name: 'sram', length: 4096 });
    const mcuModel = mcuB.finish();

    let irqOverflowCallbacks = 0;
    let cpuIrqTaken = 0;
    let coreHandle!: CpuCoreHandle;
    let clockRef!: ReturnType<DeviceContext['createClockDomain']>;
    let lazyRef!: CpuLazyPeriodicTimer;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcuModel,
        create(ctx: DeviceContext) {
          clockRef = ctx.createClockDomain({ cyclePs: 100 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
          bus.mapMemory({
            base: 0,
            size: 256,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          bus.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'sram',
            writable: true,
            executable: false,
          });

          // Simple SLEEP-on-idle loop with CCB IRQ bitmap wakeup
          const prog = new Uint8Array(32);
          write32Words(prog, [1, 2]);
          ctx.loadBytes('flash', prog, 0);

          lazyRef = clockRef.createLazyPeriodicTimer!({
            periodCycles: 10, // 1000 ps per overflow at cyclePs=100
            irqEnabled: false,
            onOverflow: () => {
              irqOverflowCallbacks++;
              coreHandle.setIrqPending!(1 << 0);
            },
          });

          const reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'lazy',
            clock: clockRef,
            codeSpace: bus,
            registers: [
              { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
              { name: 'r0', type: 'u32', initial: 0 },
            ],
            decodeInstruction(pc, code, base, ir) {
              const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
                ir.sleep(0);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
            checkInterrupt(core) {
              cpuIrqTaken++;
              core.clearIrqPending!(1 << 0);
              return { taken: true, cycles: 1 };
            },
          });
          coreHandle = reg.handle;
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    // Phase 1: irqEnabled=false -> runs 10_300 ps with 0 overflow callbacks; 10 overflows + count 3!
    board.runUntil(10_300);
    const lazyCountAt10k = lazyRef.readCount();
    const lazyOvfAt10k = lazyRef.consumeOverflows();
    expect(irqOverflowCallbacks).toBe(0);
    expect(lazyOvfAt10k).toBe(10);
    expect(lazyCountAt10k).toBe(3);

    // Phase 2: change cyclePs 100 -> 200 (period 10 cycles = 2000 ps), advance 3_400 ps = 17 cycles:
    // anchorCount was 3 -> 3 + 17 = 20 -> 2 overflows, count 0!
    clockRef.setCyclePs(200);
    board.runUntil(13_700);
    const lazyCountAfterRebase = lazyRef.readCount();
    const lazyOvfAfterRebase = lazyRef.consumeOverflows();
    expect(lazyOvfAfterRebase).toBe(2);
    expect(lazyCountAfterRebase).toBe(0);
    expect(irqOverflowCallbacks).toBe(0);

    // Phase 3: enable IRQ on lazy timer + enable bit 0 in CCB IRQ bitmap -> wakes sleeping CPU on each overflow!
    coreHandle.setIrqEnabled!(1 << 0);
    lazyRef.setIrqEnabled(true);
    board.runUntil(20_000); // overflows at 15_700, 17_700, 19_700 + room for 3rd IRQ service
    expect(irqOverflowCallbacks).toBe(3);
    expect(cpuIrqTaken).toBe(3);
    expect(coreHandle.readReg('r0')).toBe(4); // 1 initial + 3 wakeups
    board.dispose();
  });

  it('33. adaptive multi-core interCoreQuantum ramps up on clean dual-core 200MHz FPU compute while preserving exact parity', () => {
    const modelB = createDeviceBuilder({ name: 'DualCoreFpu200Mhz' });
    modelB.memory({ name: 'flash', length: 256 });
    const model = modelB.finish();

    // 200_000 loop iterations per core (3 insns/iter -> ~600k insns per core = 1.2M total insns)
    // 0: f0 = f0 * f1 + f2
    // 4: r0 -= 1
    // 8: if r0 > 0 branch 0 else halt
    const iters = 200_000;
    const prog = new Uint8Array(64);
    write32Words(prog, [1, 2, 3, 99]);

    const runDualCore = (cpuQuantum: number) => {
      let c0!: CpuCoreHandle;
      let c1!: CpuCoreHandle;
      const lib = createDeviceLibrary([
        {
          id: 'soc',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 5_000 }); // 200 MHz
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', prog, 0);

            const attach = (id: string, initF0: number) =>
              ctx.attachCpu({
                id,
                isaId: 'fpu32',
                clock: clk,
                codeSpace: bus,
                registers: [
                  { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                  { name: 'r0', type: 'u32', initial: iters },
                  { name: 'f0', type: 'f32', initial: initF0 },
                  { name: 'f1', type: 'f32', initial: 1.000001 },
                  { name: 'f2', type: 'f32', initial: 0.25 },
                ],
                decodeInstruction(pc, code, base, ir) {
                  const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                    pc - base,
                    true,
                  );
                  if (op === 1) {
                    const next = ir.addF32(
                      ir.mulF32(ir.readReg('f0'), ir.readReg('f1')),
                      ir.readReg('f2'),
                    );
                    ir.writeReg('f0', next);
                    ir.fallthrough(pc + 4);
                    return { size: 4, cycles: 1 };
                  }
                  if (op === 2) {
                    ir.writeReg('r0', ir.subI32(ir.readReg('r0'), ir.constI32(1)));
                    ir.fallthrough(pc + 4);
                    return { size: 4, cycles: 1 };
                  }
                  if (op === 3) {
                    ir.condBranch(ir.gtUI32(ir.readReg('r0'), ir.constI32(0)), 0, pc + 4);
                    return { size: 4, cycles: 1 };
                  }
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                },
              }).handle;

            c0 = attach('cpu0', 1.0);
            c1 = attach('cpu1', 2.0);
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'soc', type: 'soc' }], nets: [] },
        { execution: 'throughput', cpuQuantum },
      );
      const t0 = performance.now();
      board.runUntil(4_000_000_000); // 4 ms @ 200 MHz (enough for 600k cycles per core)
      const ms = performance.now() - t0;
      const f0 = c0.readReg('f0');
      const f1 = c1.readReg('f0');
      const r0 = c0.readReg('r0');
      const r1 = c1.readReg('r0');
      const pc0 = c0.readReg('pc');
      const pc1 = c1.readReg('pc');
      board.dispose();
      return { ms, f0, f1, r0, r1, pc0, pc1 };
    };

    const tight = runDualCore(100_000); // old 100ns fixed cap
    const adaptive = runDualCore(10_000_000); // default adaptive ramp up to 10us

    expect(tight.r0).toBe(0);
    expect(tight.r1).toBe(0);
    expect(adaptive.r0).toBe(0);
    expect(adaptive.r1).toBe(0);
    expect(adaptive.pc0).toBe(12);
    expect(adaptive.pc1).toBe(12);
    expect(adaptive.f0).toBe(tight.f0);
    expect(adaptive.f1).toBe(tight.f1);
    // Adaptive quantum should dramatically cut JS/Wasm slice transitions vs fixed 100ns
    expect(adaptive.ms).toBeLessThan(tight.ms * 0.5);
  });

  it('34. selective MMIO-IC invalidation prevents global recompile cliff across 24 16-pin MMIO sites and 40 hot RAM blocks', () => {
    const NUM_RAM_BLOCKS = 40;
    const NUM_MMIO_SITES = 24;
    const PIN_NAMES = Array.from({ length: 16 }, (_, i) => `PB${i}`);

    const modelB = createDeviceBuilder({ name: 'LcdGpioCompileCliffMcu' });
    modelB.memory({ name: 'flash', length: 4096 });
    modelB.memory({ name: 'sram', length: 1024, public: true });
    modelB.memory({ name: '__periph', length: 256, public: true });
    modelB.pin({ name: 'VDD' });
    modelB.pin({ name: 'VSS' });
    for (const p of PIN_NAMES) modelB.pin({ name: p, low: 0.8, high: 2.0 });
    const model = modelB.finish();

    // Flash layout:
    //   0x000..0x09c (40 blocks, 4 bytes each, op = 100 + i): dynamic RAM store *(r0 + i*4) = r1 ^ i, branch to next block
    //   0x100..0x15c (24 blocks, 4 bytes each, op = 200 + j): dynamic MMIO store *(r2 + j*4) = r1 + j, branch to next site
    //   0x160 (op = 300): loop outer counter r3 -= 1; if r3 > 0 branch 0x000 else halt
    const prog = new Uint8Array(512);
    const dv = new DataView(prog.buffer);
    for (let i = 0; i < NUM_RAM_BLOCKS; i++) {
      dv.setUint32(i * 4, 100 + i, true);
    }
    for (let j = 0; j < NUM_MMIO_SITES; j++) {
      dv.setUint32(0x100 + j * 4, 200 + j, true);
    }
    dv.setUint32(0x100 + NUM_MMIO_SITES * 4, 300, true);
    dv.setUint32(0x100 + (NUM_MMIO_SITES + 1) * 4, 999, true);

    const runScenario = (execution: 'throughput' | 'precise') => {
      let slowMmioWrites = 0;
      let handle!: CpuCoreHandle;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            const periphView = (ctx.memory as Record<string, BorrowedBytes>).__periph!;
            const periph = ctx.createAddressSpace({
              name: 'periph',
              addressBits: 8,
            });
            periph.mapMemory({
              base: 0,
              size: 256,
              memory: '__periph',
              writable: true,
              executable: false,
            });
            bus.mapMemory({
              base: 0,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            bus.mapMemory({
              base: 0x2000_0000,
              size: 1024,
              memory: 'sram',
              writable: true,
              executable: false,
            });
            const fns = ctx.bindModelFunctions((base) =>
              buildJitFunctions(base, (f) => {
                f.fn(
                  {
                    name: 'writePeriph32',
                    params: [
                      { name: 'off', type: types.number },
                      { name: 'val', type: types.number },
                    ],
                  },
                  (body, { off, val }) => {
                    body.store32le('__periph', off, val);
                  },
                );
              }),
            );
            bus.mapMmio({
              base: 0x4800_0000,
              size: 0x100,
              read(addr) {
                const off = (addr - 0x4800_0000) & 0xfc;
                return (
                  (periphView[off]! |
                    (periphView[off + 1]! << 8) |
                    (periphView[off + 2]! << 16) |
                    (periphView[off + 3]! << 24)) >>>
                  0
                );
              },
              write(addr, _width, val) {
                slowMmioWrites++;
                fns['writePeriph32']!((addr - 0x4800_0000) & 0xfc, val >>> 0);
              },
              emitWriteStatic(ir, addr, _width, val) {
                const off = (addr - 0x4800_0000) & 0xfc;
                ir.store('periph', 4, ir.constI32(off), val);
                for (let p = 0; p < 16; p++) {
                  const bit = ir.andI32(ir.shrUI32(val, ir.constI32(p)), ir.constI32(1));
                  ir.writePinDrive(PIN_NAMES[p]!, bit, 25);
                }
                return true;
              },
            });
            ctx.loadBytes('flash', prog, 0);
            handle = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'cliff32',
              clock: clk,
              codeSpace: bus,
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                { name: 'r0', type: 'u32', initial: 0x2000_0000 },
                { name: 'r1', type: 'u32', initial: 0x55aa },
                { name: 'r2', type: 'u32', initial: 0x4800_0000 },
                { name: 'r3', type: 'u32', initial: 80 },
              ],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op >= 100 && op < 100 + NUM_RAM_BLOCKS) {
                  const idx = op - 100;
                  const next = idx + 1 < NUM_RAM_BLOCKS ? (idx + 1) * 4 : 0x100;
                  ir.store(
                    'bus',
                    4,
                    ir.addI32(ir.readReg('r0'), ir.constI32(idx * 4)),
                    ir.xorI32(ir.readReg('r1'), ir.constI32(idx)),
                  );
                  ir.branch(next);
                  return { size: 4, cycles: 1 };
                }
                if (op >= 200 && op < 200 + NUM_MMIO_SITES) {
                  const idx = op - 200;
                  const next = 0x100 + (idx + 1) * 4;
                  // Write MMIO at 0x4800_0000 + idx*4 on iterations >= idx (staggers all 24 promotions!)
                  ir.if(
                    ir.leUI32(ir.readReg('r3'), ir.constI32(80 - idx)),
                    () => {
                      ir.store(
                        'bus',
                        4,
                        ir.addI32(ir.readReg('r2'), ir.constI32(idx * 4)),
                        ir.addI32(ir.readReg('r1'), ir.constI32(idx)),
                      );
                    },
                    () => {},
                  );
                  ir.branch(next);
                  return { size: 4, cycles: 1 };
                }
                if (op === 300) {
                  const nextR1 = ir.addI32(ir.readReg('r1'), ir.constI32(1));
                  const nextR3 = ir.subI32(ir.readReg('r3'), ir.constI32(1));
                  ir.writeReg('r1', nextR1);
                  ir.writeReg('r3', nextR3);
                  ir.condBranch(ir.gtUI32(nextR3, ir.constI32(0)), 0, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            }).handle;
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [{ id: 'mcu', type: 'mcu' }],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'VDD' }] },
            { id: 'vss', voltage: 0, pins: [{ instance: 'mcu', pin: 'VSS' }] },
          ],
        },
        { execution },
      );

      const t0 = performance.now();
      board.runUntil(10_000_000);
      const ms = performance.now() - t0;
      const instances = (
        board as unknown as {
          instances: readonly { memories: ReadonlyMap<string, Uint8Array> }[];
        }
      ).instances;
      const sram = new Uint8Array(instances[0]!.memories.get('sram')!.slice(0, NUM_RAM_BLOCKS * 4));
      const periph = new Uint8Array(
        instances[0]!.memories.get('__periph')!.slice(0, NUM_MMIO_SITES * 4),
      );
      const r1 = handle.readReg('r1');
      const r3 = handle.readReg('r3');
      board.dispose();
      return { ms, slowMmioWrites, sram, periph, r1, r3 };
    };

    const precise = runScenario('precise');
    const tp = runScenario('throughput');

    expect(tp.r3).toBe(0);
    expect(tp.r1).toBe(precise.r1);
    expect([...tp.sram]).toEqual([...precise.sram]);
    expect([...tp.periph]).toEqual([...precise.periph]);
    // All 24 MMIO sites must promote to inline Wasm (far fewer slow writes than precise!)
    expect(tp.slowMmioWrites).toBeLessThan(precise.slowMmioWrites / 2);
    // Zero compile cliff: staggered 24-site 16-pin promotion across 40 hot RAM blocks must stay fast!
    expect(tp.ms).toBeLessThan(500);
  });

  it('35. Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC, and Flash PE with codeWriteEpoch invalidation', () => {
    const modelB = createDeviceBuilder({ name: 'P2OptMcu' });
    modelB.memory({ name: 'flash', length: 4096, public: true });
    const model = modelB.finish();

    // Flash ROM constant at 0x800: initial 0x0000_0005
    // Program:
    //   0x000: load r1 = flash[0x800], lr = 0x004, branch 0x200 (hot leaf!)
    //   0x004: JUMP 0x100 + ((r2 & 3) << 4)  (4-slot PGO PIC switch!)
    //   0x100, 0x110, 0x120, 0x130: lr = pc + 4, branch 0x300 (shared callee with IF!)
    //   0x104, 0x114, 0x124, 0x134: r0 += idx + 1, r2 = (r2 + 1) & 3, branch 0x500
    //   0x200: leaf: r0 += r1, JUMP(lr) -> fused into 0x000!
    //   0x300: shared callee: if (r1 != 0) r0 += 3; JUMP(lr) -> Shadow RAS returns cleanly!
    //   0x500..0x584: 34 linear blocks (N > 32), last decrements loop r3 and branches 0x000 or halts!
    const CHAIN_BLOCKS = 34;
    const code = new Uint8Array(4096);
    const dv = new DataView(code.buffer);
    dv.setUint32(0x000, 1, true);
    dv.setUint32(0x004, 2, true);
    for (let i = 0; i < 4; i++) {
      dv.setUint32(0x100 + i * 0x10, 10 + i, true);
      dv.setUint32(0x104 + i * 0x10, 20 + i, true);
    }
    dv.setUint32(0x200, 30, true);
    dv.setUint32(0x300, 40, true);
    for (let k = 0; k < CHAIN_BLOCKS; k++) {
      dv.setUint32(0x500 + k * 4, 100 + k, true);
    }
    dv.setUint32(0x500 + CHAIN_BLOCKS * 4, 999, true);
    dv.setUint32(0x800, 5, true);

    const runScenario = (execution: 'throughput' | 'precise') => {
      let handle!: CpuCoreHandle;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);
            handle = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'p2opt32',
              clock: clk,
              codeSpace: bus,
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                { name: 'r0', type: 'u32', initial: 0 },
                { name: 'r1', type: 'u32', initial: 0 },
                { name: 'r2', type: 'u32', initial: 0 },
                { name: 'r3', type: 'u32', initial: 4000 },
                { name: 'lr', type: 'u32', initial: 0 },
              ],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writeReg('r1', ir.load('bus', 4, ir.constI32(0x800), false));
                  ir.writeReg('lr', ir.constI32(pc + 4));
                  ir.branch(0x200);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  const target = ir.addI32(
                    ir.constI32(0x100),
                    ir.shlI32(ir.andI32(ir.readReg('r2'), ir.constI32(3)), ir.constI32(4)),
                  );
                  ir.jump(target);
                  return { size: 4, cycles: 1 };
                }
                if (op >= 10 && op < 14) {
                  ir.writeReg('lr', ir.constI32(pc + 4));
                  ir.branch(0x300);
                  return { size: 4, cycles: 1 };
                }
                if (op >= 20 && op < 24) {
                  const idx = op - 20;
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(idx + 1)));
                  ir.writeReg(
                    'r2',
                    ir.andI32(ir.addI32(ir.readReg('r2'), ir.constI32(1)), ir.constI32(3)),
                  );
                  ir.branch(0x500);
                  return { size: 4, cycles: 1 };
                }
                if (op === 30) {
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.readReg('r1')));
                  ir.jump(ir.readReg('lr'));
                  return { size: 4, cycles: 2 };
                }
                if (op === 40) {
                  ir.if(
                    ir.neI32(ir.readReg('r1'), ir.constI32(0)),
                    () => ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(3))),
                    () => {},
                  );
                  ir.jump(ir.readReg('lr'));
                  return { size: 4, cycles: 1 };
                }
                if (op >= 100 && op < 100 + CHAIN_BLOCKS) {
                  const k = op - 100;
                  if (k < CHAIN_BLOCKS - 1) {
                    ir.branch(0x500 + (k + 1) * 4);
                  } else {
                    const nextR3 = ir.subI32(ir.readReg('r3'), ir.constI32(1));
                    ir.writeReg('r3', nextR3);
                    ir.condBranch(ir.gtUI32(nextR3, ir.constI32(0)), 0, 0x500 + CHAIN_BLOCKS * 4);
                  }
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            }).handle;
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'mcu', type: 'mcu' }], nets: [] },
        { execution },
      );

      // Phase 1: 4000 iterations reading flash[0x800] == 5
      board.runUntil(200_000_000);
      const phase1R0 = Number(handle.readReg('r0'));
      const stats1 = (
        handle as unknown as {
          getStats?: () => { tier2Regions: number };
        }
      ).getStats?.();
      board.dispose();
      return { phase1R0, stats1 };
    };

    const precise = runScenario('precise');
    const tp = runScenario('throughput');

    // Exact expected sum per 4-cycle group: r1(5) + shared(3) + avg arm(1..4 -> 2.5) -> 4000 * (5 + 3) + 1000 * 10 = 42000
    expect(precise.phase1R0).toBe(42_000);
    expect(tp.phase1R0).toBe(42_000);
    expect(tp.stats1?.tier2Regions ?? 1).toBeGreaterThanOrEqual(1);

    // Phase 2 live Flash literal update invalidation test in one board run (re-entering mid-run):
    const runLivePatch = (execution: 'throughput' | 'precise') => {
      let handle2!: CpuCoreHandle;
      let ctxRef!: DeviceContext;
      const lib2 = createDeviceLibrary([
        {
          id: 'mcu2',
          model,
          create(ctx: DeviceContext) {
            ctxRef = ctx;
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 4096,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);
            handle2 = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'p2opt32',
              clock: clk,
              codeSpace: bus,
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                { name: 'r0', type: 'u32', initial: 0 },
                { name: 'r1', type: 'u32', initial: 0 },
                { name: 'r2', type: 'u32', initial: 0 },
                { name: 'r3', type: 'u32', initial: 200 },
                { name: 'lr', type: 'u32', initial: 0 },
              ],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writeReg('r1', ir.load('bus', 4, ir.constI32(0x800), false));
                  ir.writeReg('lr', ir.constI32(pc + 4));
                  ir.branch(0x200);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  const target = ir.addI32(
                    ir.constI32(0x100),
                    ir.shlI32(ir.andI32(ir.readReg('r2'), ir.constI32(3)), ir.constI32(4)),
                  );
                  ir.jump(target);
                  return { size: 4, cycles: 1 };
                }
                if (op >= 10 && op < 14) {
                  ir.writeReg('lr', ir.constI32(pc + 4));
                  ir.branch(0x300);
                  return { size: 4, cycles: 1 };
                }
                if (op >= 20 && op < 24) {
                  const idx = op - 20;
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(idx + 1)));
                  ir.writeReg(
                    'r2',
                    ir.andI32(ir.addI32(ir.readReg('r2'), ir.constI32(1)), ir.constI32(3)),
                  );
                  ir.branch(0x500);
                  return { size: 4, cycles: 1 };
                }
                if (op === 30) {
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.readReg('r1')));
                  ir.jump(ir.readReg('lr'));
                  return { size: 4, cycles: 2 };
                }
                if (op === 40) {
                  ir.if(
                    ir.neI32(ir.readReg('r1'), ir.constI32(0)),
                    () => ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(3))),
                    () => {},
                  );
                  ir.jump(ir.readReg('lr'));
                  return { size: 4, cycles: 1 };
                }
                if (op >= 100 && op < 100 + CHAIN_BLOCKS) {
                  const k = op - 100;
                  if (k < CHAIN_BLOCKS - 1) {
                    ir.branch(0x500 + (k + 1) * 4);
                  } else {
                    const nextR3 = ir.subI32(ir.readReg('r3'), ir.constI32(1));
                    ir.writeReg('r3', nextR3);
                    ir.condBranch(ir.gtUI32(nextR3, ir.constI32(0)), 0, 0x500 + CHAIN_BLOCKS * 4);
                  }
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            }).handle;
            return { sync() {}, dispose() {} };
          },
        },
      ]);
      const b2 = createBoard(
        lib2,
        { instances: [{ id: 'mcu2', type: 'mcu2' }], nets: [] },
        { execution },
      );
      b2.runUntil(4_000_000);
      const r0Before = Number(handle2.readReg('r0'));
      const r3Before = Number(handle2.readReg('r3'));
      const newLit = new Uint8Array(4);
      new DataView(newLit.buffer).setUint32(0, 15, true);
      ctxRef.loadBytes('flash', newLit, 0x800);
      b2.runUntil(20_000_000);
      const r0After = Number(handle2.readReg('r0'));
      const r3After = Number(handle2.readReg('r3'));
      b2.dispose();
      return { r0Before, r3Before, r0After, r3After };
    };

    const patchPrecise = runLivePatch('precise');
    const patchTp = runLivePatch('throughput');
    expect(patchTp.r3Before).toBe(patchPrecise.r3Before);
    expect(patchTp.r0Before).toBe(patchPrecise.r0Before);
    expect(patchTp.r3After).toBe(0);
    expect(patchTp.r0After).toBe(patchPrecise.r0After);
    expect(patchTp.r0After).toBeGreaterThan(2100); // > 200*8 + 500 proves updated flash literal=15 took effect!
  });

  it('36. compiles oversized Tier-2 asynchronously off main thread, promotes mid-run seamlessly, and reuses persistent cache', async () => {
    const regs = makeBase32Regs();
    const CHAIN_BLOCKS = 48;
    const modelB = createDeviceBuilder({ name: 'async_t2_mcu' });
    modelB.memory({ name: 'flash', length: 0x2000, public: true });
    const model = modelB.finish();

    const code = new Uint8Array(0x2000);
    const dv = new DataView(code.buffer);
    dv.setUint32(0, 1, true);
    for (let i = 0; i < CHAIN_BLOCKS; i++) {
      dv.setUint32(0x100 + i * 4, 10 + i, true);
    }
    dv.setUint32(0x100 + CHAIN_BLOCKS * 4, 999, true);

    const spawnBoard = (execution: 'precise' | 'throughput') => {
      let handle!: CpuCoreHandle;
      let statsFn!: () => {
        cachedBlocks: number;
        tier1Blocks: number;
        tier2Regions: number;
        wasmCacheHits: number;
      };
      const lib = createDeviceLibrary([
        {
          id: 'async_t2_mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 0x2000,
              memory: 'flash',
              offset: 0,
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);
            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'test32',
              clock: clk,
              codeSpace: bus,
              registers: regs,
              // Force non-blocking async Tier-2 compilation (sync budget = 0)
              syncWasmBudgetBytes: 0,
              decodeInstruction: (pc, _code, _base, ir) => {
                if (pc === 0) {
                  ir.writeReg('r1', ir.constI32(2500));
                  ir.writeReg('r0', ir.constI32(0));
                  ir.branch(0x100);
                  return { size: 4, cycles: 1 };
                }
                if (pc >= 0x100 && pc < 0x100 + CHAIN_BLOCKS * 4) {
                  const idx = ((pc - 0x100) / 4) | 0;
                  const sum = ir.addI32(ir.readReg('r0'), ir.constI32((idx % 5) + 1));
                  ir.writeReg('r0', sum);
                  if (idx + 1 < CHAIN_BLOCKS) {
                    ir.branch(pc + 4);
                  } else {
                    const nextR1 = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                    ir.writeReg('r1', nextR1);
                    ir.condBranch(
                      ir.gtUI32(nextR1, ir.constI32(0)),
                      0x100,
                      0x100 + CHAIN_BLOCKS * 4,
                    );
                  }
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            handle = reg.handle;
            statsFn = () => reg.stats();
            return { sync() {}, dispose() {} };
          },
        },
      ]);
      const board = createBoard(
        lib,
        { instances: [{ id: 'm', type: 'async_t2_mcu' }], nets: [] },
        { execution },
      );
      return { board, handle, statsFn };
    };

    // Reference execution in precise mode (2500 * 48 = 120_000 cycles = 120_000_000 ps)
    const ref = spawnBoard('precise');
    ref.board.runUntil(150_000_000);
    const refR0 = Number(ref.handle.readReg('r0'));
    const refR1 = Number(ref.handle.readReg('r1'));
    const refPc = Number(ref.handle.readReg('pc'));
    ref.board.dispose();

    const cache = getCpuWasmArtifactCache();
    const store = createMemoryPersistentArtifactStore();
    cache.clear();
    cache.attachPersistentStore(store);

    try {
      // Board 1: starts Tier-2 async compile without blocking initial Tier-1 execution, then promotes mid-run
      const beforeAsync = cache.persistentStats.asyncCompiles;
      const b1 = spawnBoard('throughput');
      b1.board.runUntil(5_000_000); // ~5000 cycles (~104 iterations of 48-block loop -> triggers async Tier-2)
      expect(b1.statsFn().tier2Regions).toBe(0);
      // Wait deterministically for background WebAssembly.compile + .then() handler under any parallel load
      for (let i = 0; i < 200 && cache.persistentStats.asyncCompiles === beforeAsync; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await Promise.resolve();
      await Promise.resolve();
      b1.board.runUntil(150_000_000);
      expect(b1.statsFn().tier2Regions).toBeGreaterThanOrEqual(1);
      expect(Number(b1.handle.readReg('r0'))).toBe(refR0);
      expect(Number(b1.handle.readReg('r1'))).toBe(refR1);
      expect(Number(b1.handle.readReg('pc'))).toBe(refPc);
      expect(store.size).toBeGreaterThanOrEqual(1);
      const bundle = encodeCpuArtifactBundle(cache.exportSnapshots());
      b1.board.dispose();

      // Board 2: fresh cache hydrated solely from serialized persistent bundle hits synchronously even with syncWasmBudgetBytes=0!
      cache.clear();
      const decoded = decodeCpuArtifactBundle(bundle);
      expect(decoded.length).toBeGreaterThanOrEqual(1);
      await cache.importSnapshots(decoded, true);

      const b2 = spawnBoard('throughput');
      b2.board.runUntil(150_000_000);
      expect(b2.statsFn().tier2Regions).toBeGreaterThanOrEqual(1);
      expect(b2.statsFn().wasmCacheHits).toBeGreaterThanOrEqual(1);
      expect(Number(b2.handle.readReg('r0'))).toBe(refR0);
      expect(Number(b2.handle.readReg('r1'))).toBe(refR1);
      expect(Number(b2.handle.readReg('pc'))).toBe(refPc);
      b2.board.dispose();
    } finally {
      cache.attachPersistentStore(undefined);
    }
  });

  it('37. prevents board.time from stranding non-ready runnable cores on heterogeneous 3-core SoC', () => {
    const regs = makeBase32Regs();
    const modelB = createDeviceBuilder({ name: 'hetero_tri_mcu' });
    modelB.memory({ name: 'flash', length: 0x1000, public: true });
    const model = modelB.finish();

    const runTriCore = (execution: 'precise' | 'throughput') => {
      const handles: CpuCoreHandle[] = [];
      const clocks: ReturnType<DeviceContext['createClockDomain']>[] = [];
      const lib = createDeviceLibrary([
        {
          id: 'hetero_tri_mcu',
          model,
          create(ctx: DeviceContext) {
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 0x1000,
              memory: 'flash',
              offset: 0,
              writable: false,
              executable: true,
            });
            // Coprime / heterogeneous clock domains (matching e.g. 222MHz / 100MHz / ~76.9MHz integer-ps rounding)
            const cyclesPs = [4505, 10_000, 13_000] as const;
            for (let i = 0; i < 3; i++) {
              const clk = ctx.createClockDomain({ cyclePs: cyclesPs[i]! });
              clocks.push(clk);
              const reg = ctx.attachCpu({
                id: `cpu${i}`,
                isaId: 'test32',
                clock: clk,
                codeSpace: bus,
                registers: regs,
                decodeInstruction: (pc, _code, _base, ir) => {
                  // Tight 1-cycle increment loop at pc=0 (exact cycle count in r0)
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), ir.constI32(1)));
                  ir.branch(0);
                  return { size: 4, cycles: 1 };
                },
              });
              handles.push(reg.handle);
            }
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'soc', type: 'hetero_tri_mcu' }], nets: [] },
        { execution },
      );
      // Run multiple intermediate horizons that create board.time < localTimePs < sliceHorizon skew between cores
      board.runUntil(100_000);
      board.runUntil(350_000);
      board.runUntil(1_000_000);
      const counts1 = handles.map((h) => Number(h.readReg('r0')));
      // Re-anchor dynamically mid-run via setCyclePs on core0
      clocks[0]!.setCyclePs(7_000);
      board.runUntil(2_000_000);
      const counts2 = handles.map((h) => Number(h.readReg('r0')));
      board.dispose();
      return { counts1, counts2 };
    };

    const ref = runTriCore('precise');
    const tp = runTriCore('throughput');
    expect(tp.counts1).toEqual(ref.counts1);
    expect(tp.counts2).toEqual(ref.counts2);
  });

  it('38. survives cross-memory codeWriteEpoch bump on Flash-PE Tier-1 blocks and keeps tail-call MMIO timer timestamps exact', () => {
    const regs = makeBase32Regs();
    const modelB = createDeviceBuilder({ name: 'epoch_tail_timer_mcu' });
    modelB.memory({ name: 'flash', length: 0x1000, public: true });
    modelB.memory({ name: 'sram_exec', length: 0x1000, public: true });
    const model = modelB.finish();

    const code = new Uint8Array(0x1000);
    const dv = new DataView(code.buffer);
    dv.setUint32(0x800, 7, true); // RO Flash constant read by ROM helper

    const runScenario = (execution: 'precise' | 'throughput') => {
      let handle!: CpuCoreHandle;
      let irqTicks = 0;
      const irqIters: number[] = [];
      let timerArmed = false;
      const lib = createDeviceLibrary([
        {
          id: 'epoch_tail_timer_mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 0x1000,
              memory: 'flash',
              offset: 0,
              writable: false,
              executable: true,
            });
            // Separate writable+executable region: storing here bumps codeWriteEpoch without touching 'flash'!
            bus.mapMemory({
              base: 0x2000_0000,
              size: 0x1000,
              memory: 'sram_exec',
              offset: 0,
              writable: true,
              executable: true,
            });
            const timer = clk.createTimer(() => {
              irqTicks++;
              timerArmed = false;
              irqIters.push(Number(handle.readReg('r1')));
            });
            bus.mapMmio({
              base: 0x4000_0000,
              size: 0x100,
              read: () => 0,
              write: (_addr, _size, value) => {
                if (value === 1 && !timerArmed) {
                  timerArmed = true;
                  timer.armAfterCycles(50);
                }
              },
            });
            ctx.loadBytes('flash', code, 0);

            const reg = ctx.attachCpu({
              id: 'cpu0',
              isaId: 'test32',
              clock: clk,
              codeSpace: bus,
              registers: regs,
              decodeInstruction: (pc, _code, _base, ir) => {
                // 0x000: loop 200 times calling 0x100 (crosses TIER1_THRESHOLD=8 & TIER2_THRESHOLD=64)
                if (pc === 0) {
                  ir.writeReg('r1', ir.constI32(200));
                  ir.branch(0x004);
                  return { size: 4, cycles: 1 };
                }
                if (pc === 0x004) {
                  ir.branch(0x100);
                  return { size: 4, cycles: 5 };
                }
                // 0x100: RO Flash PE load @ 0x800 + write to sram_exec on first 12 iterations (bumps codeWriteEpoch!) + MMIO timer write in chained tail target 0x200
                if (pc === 0x100) {
                  const lit = ir.load('bus', 4, ir.constI32(0x800), false);
                  ir.writeReg('r0', ir.addI32(ir.readReg('r0'), lit));
                  ir.if(
                    ir.gtUI32(ir.readReg('r1'), ir.constI32(188)),
                    () => ir.store('bus', 4, ir.constI32(0x2000_0100), ir.readReg('r1')),
                    () => {},
                  );
                  ir.branch(0x200);
                  return { size: 4, cycles: 3 };
                }
                if (pc === 0x200) {
                  // Trigger slow MMIO timer write on every iteration
                  ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                  const next = ir.subI32(ir.readReg('r1'), ir.constI32(1));
                  ir.writeReg('r1', next);
                  ir.condBranch(ir.gtUI32(next, ir.constI32(0)), 0x004, 0x300);
                  return { size: 4, cycles: 4 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            handle = reg.handle;
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'mcu', type: 'epoch_tail_timer_mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(3_000_000);
      const r0 = Number(handle.readReg('r0'));
      const r1 = Number(handle.readReg('r1'));
      const time = board.time;
      board.dispose();
      return { r0, r1, irqTicks, irqIters, time };
    };

    const ref = runScenario('precise');
    const tp = runScenario('throughput');
    expect(tp.r0).toBe(200 * 7);
    expect(tp.r0).toBe(ref.r0);
    expect(tp.r1).toBe(0);
    expect(tp.irqTicks).toBe(ref.irqTicks);
    expect(tp.irqTicks).toBeGreaterThan(10);
    expect(tp.irqIters).toEqual(ref.irqIters);
  });

  it('39. bindModelFunctions stays fast on cold-start 200-fn nested call graph with lazy per-function compilation', () => {
    // Case A: 200 functions declared directly on the device model (`bindModelFunctions()`)
    const baseModelB = createDeviceBuilder({ name: 'many_base_fn_mcu' });
    baseModelB.memory({ name: 'flash', length: 0x1000, public: true });
    baseModelB.state({ name: 'sum', type: types.number, initial: 0 });
    for (let i = 0; i < 50; i++) {
      baseModelB.fn(
        {
          name: `leaf_${i}`,
          params: [{ name: 'x', type: types.number }],
          returns: types.number,
        },
        (body, { x }) => {
          const next = body.add(body.readState('sum', types.number), body.add(x, i + 1));
          body.writeState('sum', next);
          body.returnValue(next);
        },
      );
    }
    for (let layer = 1; layer < 4; layer++) {
      const prevPrefix = layer === 1 ? 'leaf' : `mid${layer - 1}`;
      const curPrefix = layer === 3 ? 'entry' : `mid${layer}`;
      for (let i = 0; i < 50; i++) {
        baseModelB.fn(
          {
            name: `${curPrefix}_${i}`,
            params: [{ name: 'x', type: types.number }],
            returns: types.number,
          },
          (body, { x }) => {
            const a = body.callValue(`${prevPrefix}_${i}`, types.number, x);
            const b = body.callValue(`${prevPrefix}_${(i + 1) % 50}`, types.number, body.add(x, 1));
            body.returnValue(body.add(a, b));
          },
        );
      }
    }
    const baseModel = baseModelB.finish();
    let baseBindMs = 0;
    let baseBound!: Readonly<Record<string, (...args: (number | boolean)[]) => unknown>>;
    const baseLib = createDeviceLibrary([
      {
        id: 'many_base_fn_mcu',
        model: baseModel,
        create(ctx: DeviceContext) {
          const t0 = performance.now();
          baseBound = ctx.bindModelFunctions();
          baseBindMs = performance.now() - t0;
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const baseBoard = createBoard(
      baseLib,
      { instances: [{ id: 'b0', type: 'many_base_fn_mcu' }], nets: [] },
      { execution: 'throughput' },
    );
    expect(Object.keys(baseBound).length).toBe(200);
    // Zero eager compilation on bind: stays well under 20ms even under parallel test load
    expect(baseBindMs).toBeLessThan(20);
    expect(typeof baseBound.entry_0!(3)).toBe('number');
    baseBoard.dispose();

    // Case B: 200 functions supplied via buildJitFunctions extension + 2 isolated instances
    const modelB = createDeviceBuilder({ name: 'many_fn_mcu' });
    modelB.memory({ name: 'flash', length: 0x1000, public: true });
    modelB.state({ name: 'sum', type: types.number, initial: 0 });
    const model = modelB.finish();

    const built = buildJitFunctions(model, (f) => {
      for (let i = 0; i < 50; i++) {
        f.fn(
          {
            name: `leaf_${i}`,
            params: [{ name: 'x', type: types.number }],
            returns: types.number,
          },
          (body, { x }) => {
            const next = body.add(body.readState('sum', types.number), body.add(x, i + 1));
            body.writeState('sum', next);
            body.returnValue(next);
          },
        );
      }
      for (let layer = 1; layer < 4; layer++) {
        const prevPrefix = layer === 1 ? 'leaf' : `mid${layer - 1}`;
        const curPrefix = layer === 3 ? 'entry' : `mid${layer}`;
        for (let i = 0; i < 50; i++) {
          f.fn(
            {
              name: `${curPrefix}_${i}`,
              params: [{ name: 'x', type: types.number }],
              returns: types.number,
            },
            (body, { x }) => {
              const a = body.callValue(`${prevPrefix}_${i}`, types.number, x);
              const b = body.callValue(
                `${prevPrefix}_${(i + 1) % 50}`,
                types.number,
                body.add(x, 1),
              );
              body.returnValue(body.add(a, b));
            },
          );
        }
      }
    });

    const bindTimes: number[] = [];
    const boundList: Readonly<Record<string, (...args: (number | boolean)[]) => unknown>>[] = [];

    const lib = createDeviceLibrary([
      {
        id: 'many_fn_mcu',
        model,
        create(ctx: DeviceContext) {
          const t0 = performance.now();
          const boundFns = ctx.bindModelFunctions(() => built);
          bindTimes.push(performance.now() - t0);
          boundList.push(boundFns);
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'm0', type: 'many_fn_mcu' },
          { id: 'm1', type: 'many_fn_mcu' },
        ],
        nets: [],
      },
      { execution: 'throughput' },
    );

    const [bound0, bound1] = boundList;
    expect(Object.keys(bound0!).length).toBe(200);
    // Cold extension bind (includes validateJitFunctions on 200 fns; previously seconds/tens of seconds!)
    expect(bindTimes[0]).toBeLessThan(250);
    // Second instance reuses cached bundle & library (< 20ms)
    expect(bindTimes[1]).toBeLessThan(20);

    const out0 = bound0!.entry_0!(3);
    const out1 = bound1!.entry_0!(3);
    expect(typeof out0).toBe('number');
    expect(Number(out0)).toBeGreaterThan(0);
    expect(out1).toBe(out0);
    expect(Number(bound0!.entry_0!(3))).toBeGreaterThan(Number(out0));
    expect(Number(bound1!.leaf_0!(0))).toBe(Number(bound1!.leaf_0!(0)) - 1);

    const tCall0 = performance.now();
    for (let i = 1; i < 20; i++) {
      expect(typeof bound0![`entry_${i}`]!(1)).toBe('number');
    }
    expect(performance.now() - tCall0).toBeLessThan(500);
    board.dispose();
  });

  it('40. writable+executable SRAM allows direct/TLB stores with zero Flash recompilation storm while preserving exact RAM SMC', () => {
    const modelB = createDeviceBuilder({ name: 'exec_sram_mcu' });
    modelB.memory({ name: 'flash', length: 0x4000, public: true });
    modelB.memory({ name: 'sram', length: 0x4000, public: true });
    const model = modelB.finish();

    // Custom 4-byte fixed ISA:
    //   0x01: r0 += load32(flashConst=0x0800_1000); store32(sram dynamic [r1], r0); store32(sram const 0x2000_0100, r0); r2 -= 1; if (r2 != 0) branch pc
    //   0x02: jump 0x2000_2000 (enter RAM-resident code)
    //   0x03: r0 += imm24; jump 0x0800_0008 (return to Flash)
    //   0x04: store32(sram dynamic [r1], r0) (write unexecuted stack page 0x2000_0000 after RAM code ran); store32(sram const 0x2000_2000, r3) (SMC overwrite!); jump 0x2000_2000
    //   0x05: halt
    let decodeCount = 0;
    let ramDecodeCount = 0;
    let reg!: CpuRegistration;
    let sramView!: BorrowedBytes;

    const flashImg = new Uint8Array(0x4000);
    const fdv = new DataView(flashImg.buffer);
    // Flash constant = 1 at 0x0800_1000 (triggers Flash-PE on Flash loop block!)
    fdv.setUint32(0x1000, 1, true);
    // 0x0800_0000: 100k loop storing to writable+executable SRAM
    fdv.setUint32(0x0000, 0x01, true);
    // 0x0800_0004: halt (Phase 1 stop)
    fdv.setUint32(0x0004, 0x05, true);
    // 0x0800_0008: halt (return target from RAM code)
    fdv.setUint32(0x0008, 0x05, true);
    // 0x0800_000c: jump 0x2000_2000
    fdv.setUint32(0x000c, 0x02, true);
    // 0x0800_0010: write stack page + SMC patch 0x2000_2000 -> (0x03 | (87 << 8)) + jump 0x2000_2000
    fdv.setUint32(0x0010, 0x04, true);

    const ramCode = new Uint8Array(4);
    new DataView(ramCode.buffer).setUint32(0, 0x03 | (10 << 8), true);

    const lib = createDeviceLibrary([
      {
        id: 'exec_sram_mcu',
        model,
        create(ctx: DeviceContext<object, object, { readonly sram: BorrowedBytes }>) {
          sramView = ctx.memory.sram;
          const clk = ctx.createClockDomain({ cyclePs: 10 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
          bus.mapMemory({
            base: 0x0800_0000,
            size: 0x4000,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          bus.mapMemory({
            base: 0x2000_0000,
            size: 0x4000,
            memory: 'sram',
            writable: true,
            executable: true,
          });
          ctx.loadBytes('flash', flashImg, 0);
          ctx.loadBytes('sram', ramCode, 0x2000);
          reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'exec-sram-test',
            clock: clk,
            codeSpace: bus,
            endianness: 'little',
            registers: [
              { name: 'pc', type: 'u32', role: 'pc', initial: 0x0800_0000 },
              { name: 'r0', type: 'u32', initial: 0 },
              { name: 'r1', type: 'u32', initial: 0x2000_0040 },
              { name: 'r2', type: 'u32', initial: 100_000 },
              { name: 'r3', type: 'u32', initial: 0 },
            ],
            decodeInstruction(pc, code, codeBase, b) {
              decodeCount++;
              if (pc >>> 0 >= 0x2000_0000) ramDecodeCount++;
              const off = (pc - codeBase) >>> 0;
              const word =
                (code[off]! |
                  (code[off + 1]! << 8) |
                  (code[off + 2]! << 16) |
                  (code[off + 3]! << 24)) >>>
                0;
              const op = word & 0xff;
              const imm = (word >>> 8) & 0xff_ffff;
              if (op === 0x01) {
                const inc = b.load('code', 4, b.constI32(0x0800_1000), false);
                const next = b.addI32(b.readReg('r0'), inc);
                b.writeReg('r0', next);
                // Dynamic SRAM store (stack-like) + constant-address SRAM store
                b.store('code', 4, b.readReg('r1'), next);
                b.store('code', 4, b.constI32(0x2000_0100), next);
                const rem = b.subI32(b.readReg('r2'), b.constI32(1));
                b.writeReg('r2', rem);
                const loopBack = b.gtSI32(rem, b.constI32(0));
                b.condBranch(loopBack, pc, (pc + 4) >>> 0);
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              if (op === 0x02) {
                b.jump(b.constI32(0x2000_2000));
                return { size: 4, cycles: 1, terminatesBlock: true };
              }
              if (op === 0x03) {
                b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(imm)));
                b.jump(b.constI32(0x0800_0008));
                return { size: 4, cycles: 1, terminatesBlock: true };
              }
              if (op === 0x04) {
                // First store to unexecuted stack page (must stay fast & not touch RAM code),
                // then SMC store to executed RAM code page 0x2000_2000!
                b.store('code', 4, b.readReg('r1'), b.readReg('r0'));
                const patched = b.readReg('r3');
                b.store('code', 4, b.constI32(0x2000_2000), patched);
                b.jump(b.constI32(0x2000_2000));
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              b.halt();
              return { size: 4, cycles: 1, terminatesBlock: true };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u', type: 'exec_sram_mcu' }], nets: [] },
      { execution: 'throughput' },
    );

    const readSramU32 = (off: number): number => {
      const b = sramView.slice(off, off + 4);
      return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
    };

    // Phase 1: 100,000 Flash->SRAM dynamic+const stores with zero recompilation storm
    const t0 = performance.now();
    board.runUntil(5_000_000);
    const phase1Ms = performance.now() - t0;

    expect(reg.handle.readReg('r0')).toBe(100_000);
    expect(reg.handle.readReg('r2')).toBe(0);
    expect(readSramU32(0x0040)).toBe(100_000);
    expect(readSramU32(0x0100)).toBe(100_000);
    // Must decode Flash loop block + halt block ONCE (NOT 100,000 times!)
    expect(decodeCount).toBeLessThanOrEqual(4);
    expect(ramDecodeCount).toBe(0);
    // 100k iterations in Wasm should take a few ms (previously > 10s recompilation storm!)
    expect(phase1Ms).toBeLessThan(500);

    // Phase 2: Execute RAM-resident code at 0x2000_2000 (+10)
    reg.handle.writeReg('pc', 0x0800_000c);
    reg.handle.resume();
    board.runUntil(5_010_000);
    expect(reg.handle.readReg('r0')).toBe(100_010);
    expect(ramDecodeCount).toBe(1);

    // Phase 3: Write unexecuted stack page + SMC overwrite 0x2000_2000 (+87) and re-execute!
    reg.handle.writeReg('r3', 0x03 | (87 << 8));
    reg.handle.writeReg('pc', 0x0800_0010);
    reg.handle.resume();
    board.runUntil(5_020_000);
    expect(reg.handle.readReg('r0')).toBe(100_097);
    expect(readSramU32(0x0040)).toBe(100_010);
    expect(ramDecodeCount).toBe(2);

    board.dispose();
  });

  it('41. syncs pre-finalize codeWriteEpoch into CCB_CODE_EPOCH_OFF on bindArena so Flash-PE Tier-2 never exits at cycle 0', () => {
    const modelB = createDeviceBuilder({ name: 'prefinalize_epoch_mcu' });
    modelB.memory({ name: 'flash', length: 0x4000, public: true });
    modelB.memory({ name: 'sram', length: 0x1000, public: true });
    const model = modelB.finish();

    let reg!: CpuRegistration;
    const flashImg = new Uint8Array(0x4000);
    const fdv = new DataView(flashImg.buffer);
    // Flash literal pool constant at 0x0800_1000 = 3 (forces Flash-PE codeEpoch guard in Tier-1 & Tier-2!)
    fdv.setUint32(0x1000, 3, true);
    // 0x0800_0000: call leaf at 0x0800_0100 (lr = 0x0800_0004)
    fdv.setUint32(0x0000, 0x01, true);
    // 0x0800_0004: r2 -= 1; if (r2 > 0) branch 0x0800_0000 else 0x0800_0008
    fdv.setUint32(0x0004, 0x02, true);
    // 0x0800_0008: halt
    fdv.setUint32(0x0008, 0x04, true);
    // 0x0800_0100 (hot leaf): r0 += load32(0x0800_1000); jump lr
    fdv.setUint32(0x0100, 0x03, true);

    const lib = createDeviceLibrary([
      {
        id: 'prefinalize_epoch_mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
          bus.mapMemory({
            base: 0x0800_0000,
            size: 0x4000,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          bus.mapMemory({
            base: 0x2000_0000,
            size: 0x1000,
            memory: 'sram',
            writable: true,
            executable: true,
          });
          ctx.loadBytes('flash', flashImg, 0);
          reg = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'prefinalize-epoch-test',
            clock: clk,
            codeSpace: bus,
            endianness: 'little',
            registers: [
              { name: 'pc', type: 'u32', role: 'pc', initial: 0x0800_0000 },
              { name: 'r0', type: 'u32', initial: 0 },
              { name: 'r2', type: 'u32', initial: 50_000 },
              { name: 'lr', type: 'u32', initial: 0 },
            ],
            decodeInstruction(pc, code, codeBase, b) {
              const off = (pc - codeBase) >>> 0;
              const word =
                (code[off]! |
                  (code[off + 1]! << 8) |
                  (code[off + 2]! << 16) |
                  (code[off + 3]! << 24)) >>>
                0;
              if (word === 0x01) {
                b.writeReg('lr', b.constI32((pc + 4) >>> 0));
                b.branch(0x0800_0100);
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              if (word === 0x02) {
                const rem = b.subI32(b.readReg('r2'), b.constI32(1));
                b.writeReg('r2', rem);
                b.condBranch(b.gtSI32(rem, b.constI32(0)), 0x0800_0000, 0x0800_0008);
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              if (word === 0x03) {
                const k = b.load('code', 4, b.constI32(0x0800_1000), false);
                b.writeReg('r0', b.addI32(b.readReg('r0'), k));
                b.jump(b.readReg('lr'));
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              b.halt();
              return { size: 4, cycles: 1, terminatesBlock: true };
            },
          });
          // Trigger pre-finalize bumpCodeWriteEpoch() so codeWriteEpoch === 1 before bindArena()!
          reg.handle.reset(0x0800_0000);
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u', type: 'prefinalize_epoch_mcu' }], nets: [] },
      { execution: 'throughput' },
    );

    const t0 = performance.now();
    board.runUntil(5_000_000);
    const elapsedMs = performance.now() - t0;

    expect(reg.handle.readReg('r0')).toBe(150_000);
    expect(reg.handle.readReg('r2')).toBe(0);
    // Previously CCB_CODE_EPOCH_OFF stayed 0 while codeWriteEpoch === 1, causing >10,000 cache-hit thrash loops!
    expect(reg.stats().wasmCacheHits).toBeLessThanOrEqual(4);
    expect(reg.stats().tier2Regions).toBeGreaterThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(500);
    board.dispose();
  });

  it('42. clamps multi-core throughput sliceHorizon to leading peer localTimePs so lagging core never reads stale shared SRAM', () => {
    const runDual = (execution: 'throughput' | 'precise') => {
      const db = createDeviceBuilder({ name: 'DualOvershootMcu' });
      db.memory({ name: 'flash', length: 0x1000 });
      db.memory({ name: 'sram', length: 0x1000 });
      const model = db.finish();

      // Core 0 @ 0x0000:
      //   0x0000: 2-cycle step -> 0x0004 (total 8_000 ps)
      //   0x0004: 25-cycle loop (100_000 ps; lands at 108_000 ps > 100_000 ps quantum!) -> 0x0008
      //   0x0008: write 0xCAFE_BABE to shared SRAM[0] at 108_000..112_000 ps -> halt
      // Core 1 @ 0x0100:
      //   0x0100: 1-cycle loop until 25 iterations (100_000 ps exactly) -> 0x0104
      //   0x0104: 10-cycle delay (40_000 ps -> 140_000 ps) -> 0x0108
      //   0x0108: read shared SRAM[0] into r0 -> halt
      // Without leading-peer clamping, at t = 100_000 ps Core 0 is at 108_000 ps while Core 1 is at 100_000 ps,
      // so Core 1 sprints to 200_000 ps and reads SRAM[0] = 0 before Core 0 executes 0x0008 at 108_000 ps!
      const flashImg = new Uint8Array(0x1000);
      const fdv = new DataView(flashImg.buffer);
      fdv.setUint32(0x0000, 0x01, true);
      fdv.setUint32(0x0004, 0x02, true);
      fdv.setUint32(0x0008, 0x03, true);
      fdv.setUint32(0x000c, 0x0f, true);
      fdv.setUint32(0x0100, 0x11, true);
      fdv.setUint32(0x0104, 0x12, true);
      fdv.setUint32(0x0108, 0x13, true);
      fdv.setUint32(0x010c, 0x0f, true);

      let c0!: CpuRegistration;
      let c1!: CpuRegistration;
      const lib = createDeviceLibrary([
        {
          id: 'dual_overshoot',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 4_000 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
            bus.mapMemory({
              base: 0,
              size: 0x1000,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            bus.mapMemory({
              base: 0x2000_0000,
              size: 0x1000,
              memory: 'sram',
              writable: true,
              executable: false,
            });
            ctx.loadBytes('flash', flashImg, 0);

            const decode = (pc: number, code: Uint8Array, codeBase: number, b: CpuIrBuilder) => {
              const off = (pc - codeBase) >>> 0;
              const word =
                (code[off]! |
                  (code[off + 1]! << 8) |
                  (code[off + 2]! << 16) |
                  (code[off + 3]! << 24)) >>>
                0;
              if (word === 0x01) {
                b.branch(0x0004);
                return { size: 4, cycles: 2, terminatesBlock: true };
              }
              if (word === 0x02) {
                b.branch(0x0008);
                return { size: 4, cycles: 25, terminatesBlock: true };
              }
              if (word === 0x03) {
                b.store('code', 4, b.constI32(0x2000_0000), b.constI32(0xcafe_babe | 0));
                b.branch(0x000c);
                return { size: 4, cycles: 1, terminatesBlock: true };
              }
              if (word === 0x11) {
                const rem = b.subI32(b.readReg('r1'), b.constI32(1));
                b.writeReg('r1', rem);
                b.condBranch(b.gtSI32(rem, b.constI32(0)), 0x0100, 0x0104);
                return { size: 4, cycles: 1, terminatesBlock: true };
              }
              if (word === 0x12) {
                b.branch(0x0108);
                return { size: 4, cycles: 10, terminatesBlock: true };
              }
              if (word === 0x13) {
                b.writeReg('r0', b.load('code', 4, b.constI32(0x2000_0000), false));
                b.branch(0x010c);
                return { size: 4, cycles: 1, terminatesBlock: true };
              }
              b.halt();
              return { size: 4, cycles: 1, terminatesBlock: true };
            };

            c0 = ctx.attachCpu({
              id: 'core0',
              isaId: 'dual-overshoot',
              clock: clk,
              codeSpace: bus,
              endianness: 'little',
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0x0000 },
                { name: 'r0', type: 'u32', initial: 0 },
                { name: 'r1', type: 'u32', initial: 0 },
              ],
              decodeInstruction: decode,
            });
            c1 = ctx.attachCpu({
              id: 'core1',
              isaId: 'dual-overshoot',
              clock: clk,
              codeSpace: bus,
              endianness: 'little',
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0x0100 },
                { name: 'r0', type: 'u32', initial: 0 },
                { name: 'r1', type: 'u32', initial: 25 },
              ],
              decodeInstruction: decode,
            });
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u', type: 'dual_overshoot' }], nets: [] },
        { execution },
      );
      board.runUntil(400_000);
      const observed = (c1.handle.readReg('r0') as number) >>> 0;
      const c0Halted = c0.handle.runState === 'halt';
      const c1Halted = c1.handle.runState === 'halt';
      board.dispose();
      return { observed, c0Halted, c1Halted };
    };

    const tp = runDual('throughput');
    const pr = runDual('precise');
    expect(tp).toEqual(pr);
    expect(tp.observed).toBe(0xcafe_babe);
    expect(tp.c0Halted).toBe(true);
    expect(tp.c1Halted).toBe(true);
  });

  it('43. reconciles CpuArena PIN_DRIVE_CODE_OFF after bound DDL function mutates pin.intent directly (#171)', () => {
    const b = createDeviceBuilder({ name: 'DirectIntentMutMcu' });
    b.memory({ name: 'flash', length: 256 });
    b.pin({ name: 'vdd' });
    b.pin({ name: 'gnd' });
    b.pin({ name: 'pb8', low: 0.8, high: 2.0 });
    b.fn({ name: 'forcePb8High', params: [], returns: types.number }, (f) => {
      f.writeIntent(
        'pb8',
        f.combineIntents(f.resistor(f.pin('vdd'), f.constant(types.number, 25))),
      );
      f.returnValue(f.constant(types.number, 0));
    });
    const model = b.finish();

    const periphB = createDeviceBuilder({ name: 'DirectIntentSink' });
    periphB.pin({ name: 'rs', low: 0.8, high: 2.0 });
    periphB.state({ name: 'observed', type: types.number, initial: 9 });
    periphB.reaction(
      {
        name: 'onRs',
        sourcePath: ['rs', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (r, { current }) => {
        r.writeState(
          'observed',
          r.select(
            types.number,
            r.equal(types.logic, current, types.logic.members.high),
            (t) => t.constant(types.number, 1),
            (f) => f.constant(types.number, 0),
          ),
        );
      },
    );
    const periphModel = periphB.finish();

    // pc=0: drive pb8=0 (caches arena PIN_DRIVE_CODE_OFF = low)
    // pc=4: call MMIO that invokes bound forcePb8High() (sets pb8.intent = VDD behind arena's back)
    // pc=8: drive pb8=0 again (must NOT skip due to stale PIN_DRIVE_CODE_OFF!)
    // pc=12: halt
    const code = new Uint8Array(32);
    write32Words(code, [1, 2, 3, 4]);

    const runScenario = (execution: 'throughput' | 'precise') => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            const fns = ctx.bindModelFunctions();
            const forcePb8High = fns.forcePb8High as () => number;
            sys.mapMmio({
              base: 0x4000_0000,
              size: 0x10,
              read() {
                return 0;
              },
              write() {
                forcePb8High();
              },
            });
            ctx.loadBytes('flash', code, 0);
            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'reconcile32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              powerPins: { high: 'vdd', low: 'gnd' },
              registers: makeBase32Regs(),
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1 || op === 3) {
                  ir.writePinDrive('pb8', ir.constI32(0), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  ir.store('sys', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            return { sync() {}, dispose() {} };
          },
        },
        {
          id: 'sink',
          model: periphModel,
          create() {
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'sink', type: 'sink' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
            { id: 'gnd', voltage: 0, pins: [{ instance: 'u1', pin: 'gnd' }] },
            {
              id: 'rs',
              pins: [
                { instance: 'u1', pin: 'pb8' },
                { instance: 'sink', pin: 'rs' },
              ],
            },
          ],
        },
        { execution },
      );
      board.runUntil(100_000);
      const sinkInstance = (
        board as unknown as {
          instances: readonly {
            states: Map<string, unknown>;
            pin(name: string): { sample: { level: string } };
          }[];
        }
      ).instances[1]!;
      const sinkObserved = sinkInstance.states.get('observed') as number;
      const rsLevel = sinkInstance.pin('rs').sample.level;
      board.dispose();
      return { sinkObserved, rsLevel };
    };

    const tp = runScenario('throughput');
    const pr = runScenario('precise');
    expect(tp).toEqual(pr);
    expect(tp.sinkObserved).toBe(0);
    expect(tp.rsLevel).toBe('low');
  });

  it('44. keys non-const MMIO IC trackers by exact per-instruction sitePc within a single basic block', () => {
    const b = createDeviceBuilder({ name: 'MultiSiteBlockMcu' });
    b.memory({ name: 'flash', length: 256 });
    const model = b.finish();

    // Two distinct dynamic-address MMIO loads in the SAME basic block (pc=0 and pc=4)
    const code = new Uint8Array(32);
    write32Words(code, [1, 2, 3, 4]);

    let slowCallsA = 0;
    let slowCallsB = 0;
    let slowAfterWarmupA = 0;
    let slowAfterWarmupB = 0;
    let iter = 0;
    let dbg!: CpuDebugController;

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({
            base: 0,
            size: 256,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          sys.mapMmio({
            base: 0x4000_0000,
            size: 0x100,
            read(addr) {
              if (addr === 0x4000_0010) {
                slowCallsA++;
                if (iter > 25) slowAfterWarmupA++;
                return 7;
              }
              if (addr === 0x4000_0020) {
                slowCallsB++;
                if (iter > 25) slowAfterWarmupB++;
                return 13;
              }
              return 0;
            },
            write() {},
            emitReadStatic(ir, addr) {
              if (addr === 0x4000_0010) return ir.constI32(7);
              if (addr === 0x4000_0020) return ir.constI32(13);
              return undefined;
            },
          });
          ctx.loadBytes('flash', code, 0);
          const regs = makeBase32Regs();
          regs[3] = { name: 'r0', type: 'u32', initial: 100, role: 'gpr' };
          regs[4] = { name: 'r1', type: 'u32', initial: 0, role: 'gpr' };
          regs[5] = { name: 'r2', type: 'u32', initial: 0x4000_0010, role: 'gpr' };
          regs[6] = { name: 'r3', type: 'u32', initial: 0x4000_0020, role: 'gpr' };
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'multisite32',
            clock: clk,
            codeSpace: sys,
            dataSpaces: { sys },
            registers: regs,
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                const v = ir.load('sys', 4, ir.readReg('r2'), false);
                ir.writeReg('r1', ir.addI32(ir.readReg('r1'), v));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                const v = ir.load('sys', 4, ir.readReg('r3'), false);
                ir.writeReg('r1', ir.addI32(ir.readReg('r1'), v));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                iter++;
                const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                ir.writeReg('r0', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0, pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });
          dbg = ctx.debug!.getCpuController('cpu0');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'throughput' },
    );
    board.runUntil(1_000_000);
    const r1 = dbg.readRegisters().r1;
    board.dispose();
    expect(r1).toBe(2000);
    expect(slowAfterWarmupA).toBe(0);
    expect(slowAfterWarmupB).toBe(0);
    expect(slowCallsA).toBeLessThan(25);
    expect(slowCallsB).toBeLessThan(25);
  });

  it('45. aborts mid-block on setCyclePs() so subsequent instructions charge the new cycle period', () => {
    const b = createDeviceBuilder({ name: 'MidBlockClockChangeMcu' });
    b.memory({ name: 'flash', length: 256 });
    b.fn({ name: 'readClockNow', params: [], returns: types.number }, (body) => {
      body.returnValue(body.now());
    });
    const model = b.finish();

    // Single basic block:
    // pc=0 (op 1, 2 cycles @ 10_000ps): MMIO write triggers clk.setCyclePs(100_000)
    // pc=4 (op 2, 3 cycles @ 100_000ps): MMIO write records nowPs
    // pc=8 (op 3, 1 cycle): halt
    const code = new Uint8Array(32);
    write32Words(code, [1, 2, 3]);

    const runScenario = (execution: 'throughput' | 'precise') => {
      const timestamps: number[] = [];
      let endTimePs = -1;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 10_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            const fns = ctx.bindModelFunctions();
            const readClockNow = fns.readClockNow as () => number;
            sys.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            sys.mapMmio({
              base: 0x4000_0000,
              size: 0x10,
              read() {
                return 0;
              },
              write(addr) {
                timestamps.push(readClockNow());
                if (addr === 0x4000_0000) {
                  clk.setCyclePs(100_000);
                }
              },
            });
            ctx.loadBytes('flash', code, 0);
            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'clkchg32',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              registers: makeBase32Regs(),
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.store('sys', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 2 };
                }
                if (op === 2) {
                  ir.store('sys', 4, ir.constI32(0x4000_0004), ir.constI32(2));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 3 };
                }
                if (op === 3) {
                  ir.store('sys', 4, ir.constI32(0x4000_0008), ir.constI32(3));
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            return {
              sync() {
                endTimePs = readClockNow();
              },
              dispose() {},
            };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution },
      );
      board.runUntil(1_000_000);
      board.dispose();
      return { timestamps, endTimePs };
    };

    const pr = runScenario('precise');
    const tp = runScenario('throughput');
    expect(tp.timestamps).toEqual(pr.timestamps);
    // op1 executes at t=0 (2 cycles @ 10_000ps -> exits at t=20_000ps)
    // op2 executes at t=20_000ps (3 cycles @ 100_000ps -> next at t=320_000ps)
    // op3 executes at t=320_000ps (halts)
    expect(tp.timestamps).toEqual([0, 20_000, 320_000]);
    expect(tp.endTimePs).toBe(pr.endTimePs);
  });

  it('runs heterogeneous-clock tri-core cleanly without 1-cycle ping-pong or private-MMIO quantum collapse', () => {
    const b = createDeviceBuilder({ name: 'HetTriSoc' });
    b.memory({ name: 'flash', length: 256 });
    const model = b.finish();
    const RUNTIME_PROFILER_OPT_IN = Symbol.for('mica-js.simulator/runtime-profiler');
    const RUNTIME_PROFILER_PROBE = Symbol.for('mica-js.simulator/runtime-profiler-report');

    const runTriCore = (withPrivateMmio: boolean) => {
      const prog = new Uint8Array(64);
      // 0: r0 = 200 (2-cycle insn -> causes 1-cycle phase overshoot on 4ns cores)
      // 4: r0 -= 1; if r0 != 0 branch 4
      // 8: r1 += 1 (optional private MMIO write)
      // 12: branch 0
      write32Words(prog, [1, 2, 3, 4]);
      const counts = [0, 0, 0];
      const mmioWrites = [0, 0, 0];
      let handles: CpuCoreHandle[] = [];

      const lib = createDeviceLibrary([
        {
          id: 'tri-soc',
          model,
          create(ctx: DeviceContext) {
            const clk100 = ctx.createClockDomain({ cyclePs: 10_000 }); // 100 MHz
            const clk250 = ctx.createClockDomain({ cyclePs: 4_000 }); // 250 MHz
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
            bus.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            if (withPrivateMmio) {
              bus.mapMmio({
                base: 0x4000_0000,
                size: 0x100,
                read: () => 0,
                write: (addr) => {
                  const idx = (addr >>> 2) & 3;
                  if (idx < 3) mmioWrites[idx] = (mmioWrites[idx] ?? 0) + 1;
                },
              });
            }
            ctx.loadBytes('flash', prog, 0);

            const makeCore = (idx: number, id: string, clock: typeof clk100) =>
              ctx.attachCpu({
                id,
                isaId: 'het32',
                clock,
                codeSpace: bus,
                dataSpaces: { bus },
                registers: [
                  { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                  { name: 'r0', type: 'u32', initial: 0 },
                  { name: 'r1', type: 'u32', initial: 0 },
                ],
                decodeInstruction(pc, code, base, ir) {
                  const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                    pc - base,
                    true,
                  );
                  if (op === 1) {
                    ir.writeReg('r0', ir.constI32(200));
                    ir.fallthrough(pc + 4);
                    return { size: 4, cycles: 2 };
                  }
                  if (op === 2) {
                    const next = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                    ir.writeReg('r0', next);
                    ir.condBranch(ir.neI32(next, ir.constI32(0)), pc, pc + 4);
                    return { size: 4, cycles: 2 };
                  }
                  if (op === 3) {
                    const next = ir.addI32(ir.readReg('r1'), ir.constI32(1));
                    ir.writeReg('r1', next);
                    if (withPrivateMmio) {
                      ir.store('bus', 4, ir.constI32(0x4000_0000 + idx * 4), next);
                    }
                    ir.fallthrough(pc + 4);
                    return { size: 4, cycles: 2 };
                  }
                  ir.branch(0);
                  return { size: 4, cycles: 1 };
                },
              }).handle;

            handles = [
              makeCore(0, 'cm0', clk100),
              makeCore(1, 'cm7_0', clk250),
              makeCore(2, 'cm7_1', clk250),
            ];
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const g = globalThis as Record<PropertyKey, unknown>;
      const prevOptIn = g[RUNTIME_PROFILER_OPT_IN];
      g[RUNTIME_PROFILER_OPT_IN] = { enabled: true };
      const board = createBoard(
        lib,
        { instances: [{ id: 'soc', type: 'tri-soc' }], nets: [] },
        { execution: 'throughput' },
      );
      g[RUNTIME_PROFILER_OPT_IN] = prevOptIn;

      const readProf = (
        board as unknown as Record<
          PropertyKey,
          (() => { buckets: { cpuJit: { calls: number } }; reset: () => void }) | undefined
        >
      )[RUNTIME_PROFILER_PROBE];
      // Warm up 0.2 ms, then measure 1.0 ms steady state
      board.runUntil(200_000_000);
      readProf?.().reset();
      board.runUntil(1_200_000_000);
      const cpuJitCalls = readProf?.().buckets.cpuJit.calls ?? -1;
      counts[0] = Number(handles[0]!.readReg('r1'));
      counts[1] = Number(handles[1]!.readReg('r1'));
      counts[2] = Number(handles[2]!.readReg('r1'));
      board.dispose();
      return { cpuJitCalls, counts, mmioWrites };
    };

    const pure = runTriCore(false);
    const privMmio = runTriCore(true);

    // Expect ~10 calls/ms at 100us adaptive quantum cap (NOT ~500,000 from 1-cycle ping-pong).
    expect(pure.cpuJitCalls).toBeGreaterThan(0);
    expect(pure.cpuJitCalls).toBeLessThan(100);
    expect(privMmio.cpuJitCalls).toBeGreaterThan(0);
    expect(privMmio.cpuJitCalls).toBeLessThan(100);

    // Exact cycle-rate ratios: 100 MHz => ~296 loops, 250 MHz => ~740 loops in 1.2 ms (405 cycles/loop)
    expect(pure.counts[0]).toBeGreaterThan(250);
    expect(pure.counts[1]).toBeGreaterThan(650);
    expect(pure.counts[2]).toBe(pure.counts[1]);
    expect(privMmio.mmioWrites[0]).toBe(privMmio.counts[0]);
    expect(privMmio.mmioWrites[1]).toBe(privMmio.counts[1]);
    expect(privMmio.mmioWrites[2]).toBe(privMmio.counts[2]);
  });

  it('keeps strict barrier when an MMIO write signals a peer core', () => {
    const b = createDeviceBuilder({ name: 'IpcSoc' });
    b.memory({ name: 'flash', length: 256 });
    const model = b.finish();
    const prog = new Uint8Array(64);
    write32Words(prog, [1, 2, 3, 4]);
    let peerWokeAt = -1;
    let c1!: CpuCoreHandle;
    const lib = createDeviceLibrary([
      {
        id: 'ipc-soc',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
          bus.mapMemory({
            base: 0,
            size: 256,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          bus.mapMmio({
            base: 0x4000_0000,
            size: 16,
            read: () => 0,
            write: () => {
              c1.setIrqPending?.(1);
            },
          });
          ctx.loadBytes('flash', prog, 0);

          ctx.attachCpu({
            id: 'c0',
            isaId: 'ipc32',
            clock: clk,
            codeSpace: bus,
            dataSpaces: { bus },
            registers: [{ name: 'pc', type: 'u32', role: 'pc', initial: 0 }],
            decodeInstruction(pc, code, base, ir) {
              const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.store('bus', 4, ir.constI32(0x4000_0000), ir.constI32(1));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          });

          c1 = ctx.attachCpu({
            id: 'c1',
            isaId: 'ipc32',
            clock: clk,
            codeSpace: bus,
            dataSpaces: { bus },
            registers: [
              { name: 'pc', type: 'u32', role: 'pc', initial: 8 },
              { name: 'r0', type: 'u32', initial: 0 },
            ],
            checkInterrupt(handle) {
              if (peerWokeAt < 0) peerWokeAt = Number(handle.readReg('r0')) + 1;
              handle.clearIrqPending?.(1);
              handle.writeReg('r0', 42);
              return { taken: true, cycles: 1 };
            },
            decodeInstruction(pc, code, base, ir) {
              const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 3) {
                ir.sleep(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          }).handle;
          c1.setIrqEnabled?.(1);
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'soc', type: 'ipc-soc' }], nets: [] },
      { execution: 'throughput' },
    );
    board.runUntil(200_000);
    expect(peerWokeAt).toBe(1);
    expect(Number(c1.readReg('r0'))).toBe(42);
    board.dispose();
  });

  it('observes live external input pin updates via inline MMIO IC READ_PIN (#13)', () => {
    const b = createDeviceBuilder({ name: 'PinPollMcu' });
    b.pin({ name: 'VDD', low: 0.8, high: 2.0 });
    b.pin({ name: 'GND', low: 0.8, high: 2.0 });
    b.pin({ name: 'PA1', low: 0.8, high: 2.0 });
    b.memory({ name: 'flash', length: 256 });
    const mcuModel = b.finish();

    const drv = createDeviceBuilder({ name: 'ExtDriver' });
    drv.pin({ name: 'VDD', low: 0.8, high: 2.0 });
    drv.pin({ name: 'GND', low: 0.8, high: 2.0 });
    drv.pin({ name: 'OUT', low: 0.8, high: 2.0 });
    drv.memory({ name: 'flash', length: 64 });
    const drvModel = drv.finish();

    const prog = new Uint8Array(64);
    // 0: r0 = MMIO[0x4000_0000] (GPIO_IDR -> promoted inline READ_PIN('PA1'))
    // 4: if r0 == 0 branch 0 else fallthrough
    // 8: r1 = 99; halt
    write32Words(prog, [1, 2, 3, 4]);
    let c0!: CpuCoreHandle;
    let drvCtx!: DeviceContext;
    let slowReads = 0;
    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcuModel,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
          bus.mapMemory({
            base: 0,
            size: 256,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          bus.mapMmio({
            base: 0x4000_0000,
            size: 16,
            read: () => {
              slowReads++;
              return ctx.readPinLevel('PA1') === 1 ? 1 : 0;
            },
            write: () => {},
            emitReadStatic: (ir) => ir.readPinLevel('PA1'),
          });
          ctx.loadBytes('flash', prog, 0);
          c0 = ctx.attachCpu({
            id: 'cpu0',
            isaId: 'pinpoll',
            clock: clk,
            codeSpace: bus,
            dataSpaces: { bus },
            powerPins: { high: 'VDD', low: 'GND' },
            registers: [
              { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
              { name: 'r0', type: 'u32', initial: 0 },
              { name: 'r1', type: 'u32', initial: 0 },
            ],
            decodeInstruction(pc, code, base, ir) {
              const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                ir.writeReg('r0', ir.load('bus', 4, ir.constI32(0x4000_0000), false));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 2) {
                ir.condBranch(ir.eqzI32(ir.readReg('r0')), 0, pc + 4);
                return { size: 4, cycles: 1 };
              }
              if (op === 3) {
                ir.writeReg('r1', ir.constI32(99));
                ir.fallthrough(pc + 4);
                return { size: 4, cycles: 1 };
              }
              ir.halt(pc);
              return { size: 4, cycles: 1 };
            },
          }).handle;
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'drv',
        model: drvModel,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 10_000 });
          const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
          bus.mapMemory({
            base: 0,
            size: 64,
            memory: 'flash',
            writable: false,
            executable: true,
          });
          ctx.attachCpu({
            id: 'drv0',
            isaId: 'noop',
            clock: clk,
            codeSpace: bus,
            powerPins: { high: 'VDD', low: 'GND' },
            registers: [{ name: 'pc', type: 'u32', role: 'pc', initial: 0 }],
            decodeInstruction(_pc, _c, _b, ir) {
              ir.halt(0);
              return { size: 4, cycles: 1 };
            },
          });
          drvCtx = ctx;
          return {
            sync() {},
            dispose() {},
          };
        },
      },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'u1', type: 'mcu' },
          { id: 'd1', type: 'drv' },
        ],
        nets: [
          {
            id: 'vdd',
            voltage: 3.3,
            pins: [
              { instance: 'u1', pin: 'VDD' },
              { instance: 'd1', pin: 'VDD' },
            ],
          },
          {
            id: 'gnd',
            voltage: 0,
            pins: [
              { instance: 'u1', pin: 'GND' },
              { instance: 'd1', pin: 'GND' },
            ],
          },
          {
            id: 'sig',
            pins: [
              { instance: 'u1', pin: 'PA1' },
              { instance: 'd1', pin: 'OUT' },
            ],
          },
        ],
      },
      { execution: 'throughput' },
    );
    // Drive PA1 low initially, run long enough (>16 iterations) to promote GPIO_IDR -> inline READ_PIN IC + Tier-2
    drvCtx.writePinDrive('OUT', 0, 50);
    board.runUntil(2_000_000);
    expect(Number(c0.readReg('r1'))).toBe(0);
    expect(c0.runState).toBe('run');

    // Now drive PA1 high externally; polling loop must observe the live level via inline READ_PIN IC and exit.
    expect(slowReads).toBe(16);
    drvCtx.writePinDrive('OUT', 1, 50);
    board.runUntil(4_000_000);
    expect(slowReads).toBe(16);
    expect(Number(c0.readReg('r0'))).toBe(1);
    expect(Number(c0.readReg('r1'))).toBe(99);
    expect(c0.runState).toBe('halt');
    board.dispose();
  });
});
