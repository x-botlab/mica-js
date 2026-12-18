import {
  CCB_STRIDE,
  CPU_DISPATCH_ENTRIES,
  CPU_DISPATCH_ENTRY_STRIDE,
  PIN_ENTRY_STRIDE,
  TLB_ENTRY_STRIDE,
  type CpuArenaLayout,
  type CpuCoreLayout,
  type CpuCoreSpec,
  type CpuFlagLayout,
  type CpuMemoryLayout,
  type CpuMemorySpec,
  type CpuPinLayout,
  type CpuRegLayout,
  type CpuRegType,
  type CpuSpaceLayout,
  type CpuSpaceSpec,
  type CpuStaticRangeLayout,
  type CpuValKind,
} from './types.js';

function regByteSize(type: CpuRegType): number {
  switch (type) {
    case 'u8':
      return 1;
    case 'u16':
      return 2;
    case 'u32':
    case 'f32':
      return 4;
    case 'u64':
    case 'f64':
      return 8;
  }
}

function regValKind(type: CpuRegType): CpuValKind {
  switch (type) {
    case 'u8':
    case 'u16':
    case 'u32':
      return 'i32';
    case 'u64':
      return 'i64';
    case 'f32':
      return 'f32';
    case 'f64':
      return 'f64';
  }
}

function alignUp(value: number, align: number): number {
  return (value + (align - 1)) & ~(align - 1);
}

/**
 * Computes a deterministic, flat WebAssembly.Memory Arena layout for all CPU cores,
 * registers, unpacked flags, Soft-TLBs, pin slots, and mapped memory slices.
 */
export function computeCpuArenaLayout(
  cores: readonly CpuCoreSpec[],
  spaces: readonly CpuSpaceSpec[],
  memories: readonly CpuMemorySpec[],
  pins: readonly string[],
): CpuArenaLayout {
  let cursor = 0;

  const spaceByName = new Map<string, CpuSpaceLayout>();
  const spacePrelim: {
    readonly spec: CpuSpaceSpec;
    readonly index: number;
    readonly addressMask: number;
    readonly pageBits: number;
    readonly pageSize: number;
    readonly pageCount: number;
    readonly tlbEntries: number;
    readonly tlbOffset: number;
    readonly directMode: boolean;
  }[] = [];

  // 1. Core Control Blocks + RegFiles + Flags
  const coreLayouts: CpuCoreLayout[] = [];
  const spaceIndexMap = new Map<string, number>();
  spaces.forEach((s, idx) => spaceIndexMap.set(s.name, idx));

  for (let coreIdx = 0; coreIdx < cores.length; coreIdx++) {
    const spec = cores[coreIdx]!;
    const codeSpaceIndex = spaceIndexMap.get(spec.codeSpace);
    if (codeSpaceIndex === undefined) {
      throw new Error(`CPU core "${spec.id}" references unknown codeSpace "${spec.codeSpace}"`);
    }

    cursor = alignUp(cursor, 64);
    const ccbOffset = cursor;
    cursor += CCB_STRIDE;

    const regLayouts: (CpuRegLayout | undefined)[] = new Array(spec.registers.length);
    const regByName = new Map<string, CpuRegLayout>();
    let pcRegIndex = -1;

    // Pass 1: non-alias registers
    for (let r = 0; r < spec.registers.length; r++) {
      const reg = spec.registers[r]!;
      if (regByName.has(reg.name)) {
        throw new Error(`Duplicate register "${reg.name}" on CPU core "${spec.id}"`);
      }
      if (reg.role === 'pc') {
        if (pcRegIndex >= 0) {
          throw new Error(`Multiple registers with role "pc" on CPU core "${spec.id}"`);
        }
        pcRegIndex = r;
      }
      if (reg.aliasOf !== undefined) continue;

      const byteSize = regByteSize(reg.type);
      const kind = regValKind(reg.type);
      const constZero = reg.constZero === true;
      let byteOffset = -1;
      if (!constZero) {
        cursor = alignUp(cursor, byteSize);
        byteOffset = cursor;
        cursor += byteSize;
      }
      const layout: CpuRegLayout = {
        index: r,
        name: reg.name,
        type: reg.type,
        kind,
        role: reg.role ?? 'gpr',
        byteOffset,
        byteSize,
        constZero,
        aliasBaseIndex: -1,
        initial: reg.initial ?? (kind === 'i64' ? 0n : 0),
      };
      regLayouts[r] = layout;
      regByName.set(reg.name, layout);
    }

    // Pass 2: alias registers
    for (let r = 0; r < spec.registers.length; r++) {
      const reg = spec.registers[r]!;
      if (reg.aliasOf === undefined) continue;
      if (regByName.has(reg.name)) {
        throw new Error(`Duplicate register "${reg.name}" on CPU core "${spec.id}"`);
      }
      const base = regByName.get(reg.aliasOf.reg);
      if (base === undefined || base.aliasBaseIndex >= 0 || base.constZero) {
        throw new Error(
          `Register "${reg.name}" aliasOf "${reg.aliasOf.reg}" must target a non-alias, non-constZero register`,
        );
      }
      const byteSize = regByteSize(reg.type);
      const kind = regValKind(reg.type);
      if (
        !Number.isInteger(reg.aliasOf.byteOffset) ||
        reg.aliasOf.byteOffset < 0 ||
        reg.aliasOf.byteOffset + byteSize > base.byteSize
      ) {
        throw new RangeError(
          `Register "${reg.name}" alias byteOffset ${reg.aliasOf.byteOffset} out of range for "${base.name}"`,
        );
      }
      const layout: CpuRegLayout = {
        index: r,
        name: reg.name,
        type: reg.type,
        kind,
        role: reg.role ?? 'gpr',
        byteOffset: base.byteOffset + reg.aliasOf.byteOffset,
        byteSize,
        constZero: false,
        aliasBaseIndex: base.index,
        initial: reg.initial ?? (kind === 'i64' ? 0n : 0),
      };
      regLayouts[r] = layout;
      regByName.set(reg.name, layout);
    }

    if (pcRegIndex < 0) {
      throw new Error(`CPU core "${spec.id}" must declare exactly one register with role "pc"`);
    }

    cursor = alignUp(cursor, 4);
    const flagLayouts: CpuFlagLayout[] = [];
    const flagByName = new Map<string, CpuFlagLayout>();
    for (let f = 0; f < spec.flags.length; f++) {
      const flag = spec.flags[f]!;
      if (flagByName.has(flag.name)) {
        throw new Error(`Duplicate flag "${flag.name}" on CPU core "${spec.id}"`);
      }
      const layout: CpuFlagLayout = {
        index: f,
        name: flag.name,
        byteOffset: cursor,
        initial: flag.initial ?? 0,
      };
      cursor += 1;
      flagLayouts.push(layout);
      flagByName.set(flag.name, layout);
    }

    const codeSpaceLayout = spaceByName; // resolved later once spaces finalized
    void codeSpaceLayout;
    cursor = alignUp(cursor, 64);
    const dispatchTableOffset = cursor;
    cursor += CPU_DISPATCH_ENTRIES * CPU_DISPATCH_ENTRY_STRIDE;

    coreLayouts.push({
      index: coreIdx,
      id: spec.id,
      isaId: spec.isaId,
      codeSpaceIndex,
      spaceByAlias: new Map(),
      endianness: spec.endianness,
      ccbOffset,
      dispatchTableOffset,
      pcRegIndex,
      registers: regLayouts as CpuRegLayout[],
      regByName,
      flags: flagLayouts,
      flagByName,
    });
  }

  // 2. Soft-TLBs
  for (let s = 0; s < spaces.length; s++) {
    const spec = spaces[s]!;
    const pageBits = spec.pageBits ?? 12;
    if (!Number.isInteger(pageBits) || pageBits < 8 || pageBits > 16) {
      throw new RangeError(`Invalid pageBits ${pageBits} for space "${spec.name}"`);
    }
    const addressMask = spec.addressBits === 32 ? 0xffff_ffff : ((1 << spec.addressBits) - 1) >>> 0;
    const pageSize = 1 << pageBits;
    const pageCount = Math.pow(2, spec.addressBits - pageBits);
    const directMode = spec.directSlice !== undefined;
    let tlbEntries = 0;
    let tlbOffset = -1;
    if (!directMode) {
      tlbEntries = Math.min(pageCount, 2048);
      cursor = alignUp(cursor, 64);
      tlbOffset = cursor;
      cursor += tlbEntries * TLB_ENTRY_STRIDE;
    }
    spacePrelim.push({
      spec,
      index: s,
      addressMask,
      pageBits,
      pageSize,
      pageCount,
      tlbEntries,
      tlbOffset,
      directMode,
    });
  }

  // 3. Pin slots
  const pinLayouts: CpuPinLayout[] = [];
  const pinByName = new Map<string, CpuPinLayout>();
  cursor = alignUp(cursor, 64);
  for (let p = 0; p < pins.length; p++) {
    const name = pins[p]!;
    const layout: CpuPinLayout = { index: p, name, arenaOffset: cursor };
    cursor += PIN_ENTRY_STRIDE;
    pinLayouts.push(layout);
    pinByName.set(name, layout);
  }

  // 4. Memory slices
  const memLayouts: CpuMemoryLayout[] = [];
  const memoryByName = new Map<string, CpuMemoryLayout>();
  for (let m = 0; m < memories.length; m++) {
    const mem = memories[m]!;
    const align = mem.size >= 4096 ? 4096 : 64;
    cursor = alignUp(cursor, align);
    const layout: CpuMemoryLayout = {
      index: m,
      name: mem.name,
      size: mem.size,
      arenaOffset: cursor,
    };
    cursor += alignUp(mem.size, 64);
    memLayouts.push(layout);
    memoryByName.set(mem.name, layout);
  }

  // 5. Finalize space layouts (resolve directArenaBase)
  const spaceLayouts: CpuSpaceLayout[] = [];
  for (const pre of spacePrelim) {
    let directArenaBase = -1;
    let directSize = 0;
    let directWritable = false;
    let directExecutable = false;
    let directMemory: string | undefined;
    if (pre.directMode && pre.spec.directSlice !== undefined) {
      const mem = memoryByName.get(pre.spec.directSlice.memory);
      if (mem === undefined) {
        throw new Error(
          `Direct space "${pre.spec.name}" references unknown memory "${pre.spec.directSlice.memory}"`,
        );
      }
      directArenaBase = mem.arenaOffset + pre.spec.directSlice.offset;
      directSize = pre.spec.directSlice.size >>> 0;
      directWritable = pre.spec.directSlice.writable;
      directExecutable = pre.spec.directSlice.executable;
      directMemory = pre.spec.directSlice.memory;
    }
    const staticRanges: CpuStaticRangeLayout[] = [];
    if (pre.spec.staticRanges !== undefined) {
      for (const r of pre.spec.staticRanges) {
        const mem = memoryByName.get(r.memory);
        if (mem === undefined) {
          throw new Error(
            `Static range in space "${pre.spec.name}" references unknown memory "${r.memory}"`,
          );
        }
        staticRanges.push({
          base: r.base >>> 0,
          size: r.size >>> 0,
          arenaOffset: mem.arenaOffset + r.offset,
          writable: r.writable,
          executable: r.executable,
          memory: r.memory,
        });
      }
    }
    const layout: CpuSpaceLayout = {
      index: pre.index,
      name: pre.spec.name,
      addressBits: pre.spec.addressBits,
      addressMask: pre.addressMask,
      pageBits: pre.pageBits,
      pageSize: pre.pageSize,
      pageCount: pre.pageCount,
      tlbOffset: pre.tlbOffset,
      tlbEntries: pre.tlbEntries,
      directMode: pre.directMode,
      directArenaBase,
      directSize,
      directWritable,
      directExecutable,
      ...(directMemory !== undefined ? { directMemory } : {}),
      unmappedFault: pre.spec.unmapped === 'fault',
      staticRanges,
    };
    spaceLayouts.push(layout);
    spaceByName.set(layout.name, layout);
  }

  // 6. Populate per-core space aliases (code + explicit dataSpaces)
  for (let c = 0; c < coreLayouts.length; c++) {
    const core = coreLayouts[c]!;
    const spec = cores[c]!;
    const aliases = core.spaceByAlias as Map<string, CpuSpaceLayout>;
    aliases.set('code', spaceLayouts[core.codeSpaceIndex]!);
    aliases.set(spec.codeSpace, spaceLayouts[core.codeSpaceIndex]!);
    if (spec.dataSpaces !== undefined) {
      for (const [aliasName, spaceName] of Object.entries(spec.dataSpaces)) {
        const target = spaceByName.get(spaceName);
        if (target === undefined) {
          throw new Error(
            `CPU core "${core.id}" dataSpaces["${aliasName}"] references unknown space "${spaceName}"`,
          );
        }
        aliases.set(aliasName, target);
      }
    }
  }

  const pageCount = Math.max(1, Math.ceil(cursor / 65536));
  const totalBytes = pageCount * 65536;

  // Signature captures structural Arena offsets & ISA identities so Wasm Modules can be safely shared across instances.
  const sigParts: string[] = [
    `p=${pageCount}`,
    `ccb=${CCB_STRIDE}`,
    ...coreLayouts.map(
      (c) =>
        `c(${c.isaId},${c.endianness},${c.ccbOffset},${c.dispatchTableOffset},${c.pcRegIndex},${c.codeSpaceIndex},` +
        `ds=[${[...c.spaceByAlias.entries()]
          .map(([k, v]) => `${k}:${v.index}`)
          .sort()
          .join(',')}],` +
        `r=[${c.registers.map((r) => `${r.type}:${r.byteOffset}:${r.constZero ? 1 : 0}`).join(',')}],` +
        `f=[${c.flags.map((f) => f.byteOffset).join(',')}])`,
    ),
    ...spaceLayouts.map(
      (s) =>
        `s(${s.addressBits},${s.pageBits},${s.tlbOffset},${s.tlbEntries},${s.directArenaBase},${s.directWritable ? 1 : 0},${s.unmappedFault ? 1 : 0},sr=[${s.staticRanges
          .map(
            (r) =>
              `${r.base}:${r.size}:${r.arenaOffset}:${r.writable ? 1 : 0}:${r.executable ? 1 : 0}`,
          )
          .join(',')}])`,
    ),
    ...pinLayouts.map((p) => `pin(${p.arenaOffset})`),
    ...memLayouts.map((m) => `mem(${m.arenaOffset}:${m.size})`),
  ];

  return {
    signature: sigParts.join(';'),
    cores: coreLayouts,
    spaces: spaceLayouts,
    spaceByName,
    memories: memLayouts,
    memoryByName,
    pins: pinLayouts,
    pinByName,
    totalBytes,
    pageCount,
  };
}
