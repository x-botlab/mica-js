// Steady-state staging adapter for CT117E-M4 2.0.7. All installation is local
// to this disposable benchmark board, after its normal JIT has warmed up.
import { decodeThumb, ThumbDecodeError } from './cpu.mjs';
import { emitThumbRegion, lowerThumb } from './linked-thumb.mjs';
export function installParkingRegions(board, profile) {
  const [jit] = board.jits,
    { instance, direct, directLayout: layout } = jit;
  if (board.jits.length !== 1 || !direct || jit.options.beforeInstruction)
    throw Error('Expected one warmed Direct board with in-model exception service');
  const routes = direct.session.routes;
  const flagBits = profile.cpu.flagBits;
  const flashBase = profile.flash.base,
    ramBase = profile.ram.base;
  const timing = jit.traceHints?.timing ?? profile.traces.timing;
  const code = instance.memory(jit.options.code),
    view = instance.memoryPlan(jit.options.code).view;
  const data = instance.memoryPlan(profile.ram.name).view;
  const coveredWide = (pc, first) => {
    if (pc - flashBase + 4 > code.length) return;
    const offset = pc - flashBase,
      h1 = view.getUint16(offset, true),
      h2 = view.getUint16(offset + 2, true);
    let source;
    // LDRH.W Rt,[Rn,Rm,LSL #imm2], and LSL.W Rd,Rn,Rm without S.
    if (
      first &&
      (h1 & 0xfff0) === 0xf830 &&
      (h2 & 0x0fc0) === 0 &&
      h2 >>> 12 < 13 &&
      (h1 & 15) < 13 &&
      (h2 & 15) < 13
    ) {
      const base = h1 & 15;
      const index = h2 & 15;
      const shift = (h2 >>> 4) & 3;
      const dest = h2 >>> 12;
      source = `address = (r${base} + (r${index} << ${shift})) >>> 0;
        if (address >= ${flashBase} && address - ${flashBase} <= flash.byteLength - 2)
          value = flash.getUint16(address - ${flashBase}, true);
        else if (address >= ${ramBase} && address - ${ramBase} <= ram.byteLength - 2)
          value = ram.getUint16(address - ${ramBase}, true);
        else { EXIT_INSTRUCTION }
        r${dest} = value;`;
    } else if (
      (h1 & 0xfff0) === 0xfa00 &&
      (h2 & 0xf0f0) === 0xf000 &&
      (h1 & 15) < 13 &&
      (h2 & 15) < 13 &&
      ((h2 >>> 8) & 15) < 13
    ) {
      const dest = (h2 >>> 8) & 15;
      source = `b = r${h2 & 15} & 255; r${dest} = b >= 32 ? 0 : (r${h1 & 15} << b) >>> 0;`;
    }
    if (source !== undefined) return { i: { pc, nextPc: pc + 4, size: 4, cycles: 2 }, source };
  };
  const stats = {
    candidates: 0,
    coveredRoutes: 0,
    regions: 0,
    attempts: 0,
    runs: 0,
    issued: 0,
    cycles: 0,
    ramWritten: false,
  };
  const version = instance.codeVersion(jit.options.code),
    revision = jit.revision;
  const collected = new Map(),
    generated = new Map();
  for (const [pc, entry] of jit.cache) {
    if (
      !routes.has(pc) ||
      pc < flashBase ||
      pc >= flashBase + code.length ||
      entry.nextPc <= pc ||
      entry.polling ||
      entry.batch ||
      jit.metadata?.delays.has(pc) ||
      jit.metadata?.polling.has(pc) ||
      jit.delays.has(pc) ||
      jit.polling.has(pc)
    )
      continue;
    stats.candidates++;
    const group = [];
    for (
      let cursor = pc;
      cursor < entry.nextPc && group.length < board.directTracePolicy.maxBlocks;
    ) {
      // Re-enter at the original batch head on a dynamic MMIO miss. Only the
      // first instruction may make such a check, before this batch has effects.
      const first = cursor === pc;
      let i;
      try {
        i = decodeThumb(code, cursor, flashBase);
      } catch (e) {
        if (!(e instanceof ThumbDecodeError)) throw e;
        const wide = coveredWide(cursor, first);
        if (!wide || wide.i.nextPc > entry.nextPc) break;
        group.push(wide);
        cursor = wide.i.nextPc;
        continue;
      }
      if (i.nextPc > entry.nextPc || (i.terminal && i.nextPc !== entry.nextPc)) break;
      // Writes, exception returns and interior dynamic accesses stay with the board.
      if (
        (i.kind === 'ld' && !i.literal && !first) ||
        i.kind === 'st' ||
        i.kind === 'push' ||
        i.kind === 'pop' ||
        i.kind === 'bx'
      )
        break;
      if (i.kind === 'ld' && i.literal && ((i.pc + 4) & ~3) + i.imm - flashBase > code.length - 4)
        break;
      const source = lowerThumb(i, flashBase, ramBase);
      if (source === undefined) break;
      i = { ...i, cycles: i.size / 2 };
      group.push({ i, source });
      cursor = i.nextPc;
    }
    if (group.length && group.at(-1).i.nextPc === entry.nextPc) collected.set(pc, group);
  }
  const indices = layout.states,
    get = (name) => {
      const n = indices.get(name);
      if (n === undefined) throw Error('Missing state ' + name);
      return n;
    };
  const pcSlot = get(jit.options.pc),
    flags = get(profile.cpu.flags),
    pending = get(timing.elapsed),
    active = get(timing.active),
    tick = get(timing.deadline),
    clock = get(timing.cycle),
    mask = get(timing.blocked),
    halt = get(profile.cpu.halted),
    it = get(profile.cpu.it);
  const slots = new Map(
    Array.from({ length: 15 }, (_, n) => {
      const r = 'r' + n;
      return [r, get(profile.registers[n])];
    }),
  );
  slots.set('pc', pcSlot);

  const bits = (slot) => 1 << (slot & 31);
  const banks = {
    prelude: `const S = host.states, D = host.stateDirty, apsr = S[${flags}];`,
    read(name) {
      return Object.hasOwn(flagBits, name)
        ? `!!((apsr >>> ${flagBits[name]}) & 1)`
        : `S[${slots.get(name)}]`;
    },
    write(name) {
      const slot = slots.get(name);
      return `S[${slot}] = ${name}; D[${slot >>> 5}] |= ${bits(slot)};`;
    },
    flush(names) {
      const flagsUsed = names.filter((name) => Object.hasOwn(flagBits, name));
      const mask = flagsUsed.reduce((m, name) => m | (1 << flagBits[name]), 0);
      const parts = flagsUsed.map((name) => `(${name} ? ${1 << flagBits[name]} : 0)`);
      const writes = names
        .filter((name) => !Object.hasOwn(flagBits, name))
        .map((name) => `S[${slots.get(name)}] = ${name};`);
      const dirty = new Map();
      for (const name of names) {
        const slot = Object.hasOwn(flagBits, name) ? flags : slots.get(name);
        dirty.set(slot >>> 5, (dirty.get(slot >>> 5) ?? 0) | bits(slot));
      }
      if (flagsUsed.length)
        writes.push(`S[${flags}] = ((apsr & ${~mask}) | ${parts.join(' | ')}) >>> 0;`);
      for (const [word, mask] of dirty) writes.push(`D[${word}] |= ${mask};`);
      return writes.join('\n');
    },
  };
  for (const start of collected.keys()) {
    if (generated.has(start)) continue;
    const pcs = new Set([start]),
      groups = [];
    for (const pc of pcs) {
      const group = collected.get(pc);
      if (!group || generated.has(pc)) continue;
      groups.push(group);
      if (groups.length >= board.directTracePolicy.maxBlocks) break;
      const end = group.at(-1).i;
      if (end.target !== undefined) pcs.add(end.target);
      if (!end.terminal || end.kind === 'b-cond' || end.kind === 'bl') pcs.add(end.nextPc);
    }
    if (groups.length <= 1) continue;
    const region = emitThumbRegion(groups, banks);
    for (const pc of region.entries) generated.set(pc, region.run);
    stats.regions++;
  }
  const masks = new Map();
  for (const s of [...slots.values(), flags, pending])
    masks.set(s >>> 5, (masks.get(s >>> 5) ?? 0) | (1 << (s & 31)));
  for (const [pc, run] of generated) {
    const ordinary = routes.get(pc);
    const fallback =
      typeof ordinary === 'function'
        ? ordinary
        : (f, end) => ordinary.step(f, end, ordinary.nextPc);
    routes.set(pc, (f, end, entry) => {
      stats.attempts++;
      if (
        jit.directStale ||
        jit.revision !== revision ||
        instance.codeVersion(jit.options.code) !== version ||
        f.resume ||
        f.stopAfterInstruction ||
        f.publishPending ||
        f.states[mask] ||
        f.states[halt] ||
        f.states[it] & 15 ||
        !board.boundaryIsClean()
      )
        return fallback(f, end, entry);
      for (const [w, m] of masks) if (f.blockedStates?.[w] & m) return fallback(f, end, entry);
      const dt = f.states[clock],
        oldPending = f.states[pending];
      let time = Math.min(end - f.time, board.cpuQuantum);
      if (f.states[active]) time = Math.min(time, f.states[tick] - oldPending);
      if (time <= dt) return fallback(f, end, entry);
      const n = run(f, view, data, entry, time / dt, stats);
      if (n === undefined) return fallback(f, end, entry);
      f.states[pending] = oldPending + n * dt;
      f.stateDirty[pending >>> 5] |= 1 << (pending & 31);
      f.time += n * dt;
      stats.cycles += n;
      return f.states[pcSlot];
    });
  }
  stats.coveredRoutes = generated.size;
  return stats;
}
