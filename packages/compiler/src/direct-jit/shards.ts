import type {
  DirectJitBinding,
  DirectJitEmitStats,
  DirectJitFrame,
  DirectJitProgram,
  DirectJitReason,
} from '../types.js';
import {
  type CallEffects,
  type FrameLine,
  SHARD_CODE_BUDGET,
  appendLines,
  dirty,
  emitShardRoutes,
  finish,
  prelude,
  publish,
  splitFinish,
  stepFinish,
} from './helpers.js';
import { Instruction } from './instruction.js';
import {
  type ArtifactBindingContext,
  type ArtifactCacheState,
  type DirectJitCacheState,
  type ResidentResume,
  type ResidentShard,
  type ResidentStep,
  type SharedVariant,
  artifactShardFactory,
  shardSourceKey,
} from './artifacts.js';
import {
  type WasmRegisteredShard,
  type WasmSessionRuntime,
  compileWasmResidentShard,
  createWasmSessionRuntime,
} from './wasm/index.js';

/**
 * Statements per IR operation, the acceptance metric of #256. `statements` counts the
 * semicolons of the emitted instruction body (write barrier, busy-wait fold, prefix and
 * suffix); the fixed per-instruction bookkeeping the dispatcher emits (PC write, dirty word,
 * continuation return) is excluded, because it does not depend on the body's shape.
 */
export function emitStats(entries: readonly Instruction[]): DirectJitEmitStats {
  let operations = 0;
  let nested = 0;
  let total = 0;
  let folded = 0;
  let selectBlocks = 0;
  let worst: DirectJitEmitStats['worst'] = null;
  const round = (value: number): number => Number(value.toFixed(3));
  for (const entry of entries) {
    operations += entry.operations;
    nested += entry.nestedOperations;
    total += entry.statements;
    folded += entry.foldedOperations;
    selectBlocks += entry.selects;
    const ratio = entry.operations ? entry.statements / entry.operations : 0;
    if (worst === null || ratio > worst.statementsPerOperation)
      worst = Object.freeze({
        pc: entry.pcValue,
        operations: entry.operations,
        statements: entry.statements,
        statementsPerOperation: round(ratio),
        foldedOperations: entry.foldedOperations,
        selectBlocks: entry.selects,
      });
  }
  return Object.freeze({
    blocks: entries.length,
    operations,
    nestedOperations: nested,
    statements: total,
    statementsPerOperation: round(operations ? total / operations : 0),
    statementsPerNestedOperation: round(nested ? total / nested : 0),
    foldedOperations: folded,
    selectBlocks,
    worst,
  });
}

/** Union of one resource field across blocks; insertion order matches Set construction. */
export function resourceNames(
  entries: readonly Instruction[],
  field: 'readStates' | 'writeStates' | 'readMemories' | 'writeMemories',
): readonly string[] {
  const names = new Set<string>();
  for (const entry of entries) for (const name of entry[field]) names.add(name);
  return Object.freeze([...names]);
}

/** The implicit PC write may have been flushed in an earlier batch when resuming. */
function fenceAfterResume(entries: readonly Instruction[], pc: string): string[] {
  const tests = entries.filter((entry) => entry.isolated).map((entry) => `${pc} === ${entry.pc}`);
  return tests.length ? [`if (${tests.join(' || ')}) ${publish}`] : [];
}

/** One function holds the dispatcher, every continuation and every instruction body. */
export function monolithicProgram(
  entries: readonly Instruction[],
  binding: DirectJitBinding,
  registers: readonly string[],
): string[] {
  const fence = fenceAfterResume(entries, `S[${binding.pc.index}]`);
  const lines = ['function run(F, deadline) {'];
  appendLines(lines, prelude(registers));
  lines.push(
    'while (true) {',
    'if (F.time >= deadline) return "deadline";',
    'if (F.resume !== 0) {',
    'if (F.due >= deadline) { F.time = deadline; return "deadline"; }',
    'F.time = Math.max(F.time, F.due);',
    'switch (F.resume) {',
  );
  entries.forEach((entry, index) => {
    lines.push(`case ${index + 1}: {`);
    entry.slots.forEach((slot, slotIndex) => lines.push(`${slot} = L[${slotIndex}];`));
    lines.push('F.resume = 0;');
    appendLines(lines, entry.suffix);
    if (!entry.stop) appendLines(lines, fence);
    lines.push(entry.isolated ? publish : finish(entry.stop), '}');
  });
  lines.push(
    'default: throw new TypeError("Unknown direct JIT continuation");',
    '}',
    '}',
    'if (F.stopAfterInstruction) return "invalidated";',
    `switch (H.checkPc(S[${binding.pc.index}])) {`,
  );
  entries.forEach((entry, index) => {
    lines.push(`case ${entry.pc}: {`);
    appendLines(lines, entry.barrier);
    appendLines(lines, entry.guard);
    lines.push(`S[${binding.pc.index}] = ${entry.nextPc};`, dirty('SD', binding.pc.index));
    appendLines(lines, entry.prefix);
    if (entry.duration !== undefined) appendLines(lines, elapsed(entry, index + 1));
    appendLines(lines, entry.suffix);
    lines.push(entry.isolated ? publish : finish(entry.stop), '}');
  });
  lines.push('default: return "fallback";', '}', '}', '}');
  return lines;
}

/** A light dispatcher plus one step/resume shard keeps every generated function small. */
export function shardProgram(
  entries: readonly Instruction[],
  binding: DirectJitBinding,
  shardSize: number,
): string[] {
  const fence = fenceAfterResume(entries, `S[${binding.pc.index}]`);
  const sorted = [...entries].sort((left, right) => left.pcValue - right.pcValue);
  // Generated function size follows the emitted source, so group by a code budget instead of
  // a fixed count: one oversized block then gets a shard of its own.
  const groups: Instruction[][] = [];
  let current: Instruction[] = [];
  let budget = 0;
  for (const entry of sorted) {
    if (
      current.length &&
      (current.length >= shardSize || budget + entry.size > SHARD_CODE_BUDGET)
    ) {
      groups.push(current);
      current = [];
      budget = 0;
    }
    current.push(entry);
    budget += entry.size;
  }
  if (current.length) groups.push(current);
  let start = 0;
  const shards = groups.map((slice) => {
    let maxSlots = 0;
    for (const entry of slice) {
      if (entry.slots.length > maxSlots) maxSlots = entry.slots.length;
    }
    const shard = {
      start,
      entries: slice,
      maxSlots,
      lastPc: slice[slice.length - 1]!.pc,
      lastResume: start + slice.length,
      resumable: slice.some((entry) => entry.duration !== undefined),
    };
    start += slice.length;
    return shard;
  });
  const registers = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `v${index}`);
  const lines: string[] = [];
  shards.forEach((shard, shardIndex) => {
    const lower = shardIndex ? shards[shardIndex - 1]!.lastPc : undefined;
    lines.push(`function stepShard${shardIndex}(F, deadline, pc) {`);
    appendLines(lines, prelude(registers(shard.maxSlots)));
    lines.push('while (true) {', 'switch (pc) {');
    shard.entries.forEach((entry, offset) => {
      lines.push(`case ${entry.pc}: {`);
      appendLines(lines, entry.barrier);
      appendLines(lines, entry.guard);
      lines.push(`S[${binding.pc.index}] = ${entry.nextPc};`, dirty('SD', binding.pc.index));
      appendLines(lines, entry.prefix);
      appendLines(lines, elapsed(entry, shard.start + offset + 1));
      appendLines(lines, entry.suffix);
      lines.push(
        entry.isolated ? publish : stepFinish(entry.stop, lower, shard.lastPc, binding.pc.index),
        '}',
      );
    });
    lines.push('default: return "fallback";', '}', '}', '}');
  });
  shards.forEach((shard, shardIndex) => {
    if (!shard.resumable) return;
    lines.push(`function resumeShard${shardIndex}(F, resume) {`);
    appendLines(lines, prelude(registers(shard.maxSlots)));
    lines.push('switch (resume) {');
    shard.entries.forEach((entry, offset) => {
      if (entry.duration === undefined) return;
      lines.push(`case ${shard.start + offset + 1}: {`);
      entry.slots.forEach((slot, slotIndex) => lines.push(`${slot} = L[${slotIndex}];`));
      lines.push('F.resume = 0;');
      appendLines(lines, entry.suffix);
      if (!entry.stop) appendLines(lines, fence);
      lines.push(entry.isolated ? publish : splitFinish(entry.stop), '}');
    });
    lines.push('default: throw new TypeError("Unknown direct JIT continuation");', '}', '}');
  });
  lines.push(
    'function run(F, deadline) {',
    'const S = F.states;',
    'while (true) {',
    'if (F.time >= deadline) return "deadline";',
    'let status;',
    'if (F.resume !== 0) {',
    'if (F.due >= deadline) { F.time = deadline; return "deadline"; }',
    'F.time = Math.max(F.time, F.due);',
    'const resume = F.resume;',
  );
  const resumable = shards
    .map((shard, shardIndex) => ({ shard, shardIndex }))
    .filter(({ shard }) => shard.resumable);
  if (resumable.length) {
    emitShardRoutes(
      lines,
      'resume',
      resumable.map(({ shard, shardIndex }) => ({
        bound: String(shard.lastResume),
        call: `status = resumeShard${shardIndex}(F, resume);`,
      })),
      'throw new TypeError("Unknown direct JIT continuation");',
    );
  } else lines.push('throw new TypeError("Unknown direct JIT continuation");');
  lines.push(
    '} else {',
    'if (F.stopAfterInstruction) return "invalidated";',
    `const pc = S[${binding.pc.index}]; if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);`,
  );
  emitShardRoutes(
    lines,
    'pc',
    shards.map((shard, shardIndex) => ({
      bound: String(shard.lastPc),
      call: `status = stepShard${shardIndex}(F, deadline, pc);`,
    })),
    'return "fallback";',
  );
  lines.push('}', 'if (status !== "next") return status;', '}', '}');
  return lines;
}

export function sameInstructions(
  left: readonly Instruction[],
  right: readonly Instruction[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}

export function refreshShard(shard: ResidentShard): void {
  shard.entries.sort((left, right) => left.pcValue - right.pcValue);
  let sourceSize = 0;
  let maxSlots = 0;
  let resumable = false;
  let hasDynamicDuration = false;
  for (const entry of shard.entries) {
    sourceSize += entry.residentSize;
    if (entry.slots.length > maxSlots) maxSlots = entry.slots.length;
    resumable ||= entry.duration !== undefined;
    hasDynamicDuration ||= entry.dynamicDuration;
  }
  shard.sourceSize = sourceSize;
  shard.maxSlots = maxSlots;
  shard.resumable = resumable;
  shard.hasDynamicDuration = hasDynamicDuration;
}

/** Smaller JS host shards limit the code reoptimized when a cold timing branch is first taken. */
function residentShardCodeBudget(binding: DirectJitBinding, hasDynamicDuration: boolean): number {
  return hasDynamicDuration && binding.host === true && binding.wasmShards !== true
    ? 8_000
    : SHARD_CODE_BUDGET;
}

export function shardCanAccept(
  shard: ResidentShard,
  entry: Instruction,
  shardSize: number,
  binding: DirectJitBinding,
): boolean {
  return (
    shard.sealed !== true &&
    shard.entries.length < shardSize &&
    shard.sourceSize + entry.residentSize <=
      residentShardCodeBudget(binding, shard.hasDynamicDuration || entry.dynamicDuration)
  );
}

/** Start a fresh shard for a chain that fits the budget by itself but would overflow the tail. */
export function chainOverflowsShard(
  shard: ResidentShard,
  chain: readonly Instruction[],
  shardSize: number,
  binding: DirectJitBinding,
): boolean {
  if (chain.length > shardSize) return false;
  let chainSize = 0;
  let hasDynamicDuration = false;
  for (const entry of chain) {
    chainSize += entry.residentSize;
    hasDynamicDuration ||= entry.dynamicDuration;
  }
  return (
    chainSize <= residentShardCodeBudget(binding, hasDynamicDuration) &&
    shard.sourceSize + chainSize >
      residentShardCodeBudget(binding, shard.hasDynamicDuration || hasDynamicDuration)
  );
}

/**
 * Group instructions into control-flow chains (loop backedges, local calls and sequential
 * fallthroughs) so related hot blocks stay in the same shard and fall through across `case`s.
 */
export function buildEntryChains(
  entries: readonly Instruction[],
): readonly (readonly Instruction[])[] {
  if (entries.length <= 1) return entries.length ? [entries] : [];
  const byPc = new Map<number, Instruction>();
  for (const entry of entries) byPc.set(entry.pcValue, entry);
  const succ = new Map<Instruction, Instruction>();
  for (const entry of entries) {
    const target = preferredSuccessor(entry, byPc);
    if (target !== undefined) succ.set(entry, target);
  }
  const pred = new Map<Instruction, Instruction>();
  const selectedSucc = new Map<Instruction, Instruction>();
  const rankEdge = (u: Instruction, v: Instruction): number => {
    if (u.pcValue > v.pcValue) return 3;
    if (u.nextPcValue === v.pcValue) return 2;
    return 1;
  };
  const betterPred = (
    candidate: Instruction,
    current: Instruction,
    target: Instruction,
  ): boolean => {
    const rCand = rankEdge(candidate, target);
    const rCurr = rankEdge(current, target);
    if (rCand !== rCurr) return rCand > rCurr;
    if (rCand === 2) return candidate.pcValue < current.pcValue;
    return candidate.pcValue > current.pcValue;
  };
  for (const [u, v] of succ) {
    const current = pred.get(v);
    if (current === undefined || betterPred(u, current, v)) {
      if (current !== undefined) selectedSucc.delete(current);
      pred.set(v, u);
      selectedSucc.set(u, v);
    }
  }
  const chains: Instruction[][] = [];
  const emitted = new Set<Instruction>();
  for (const entry of entries) {
    if (emitted.has(entry) || pred.has(entry)) continue;
    const chain: Instruction[] = [];
    let cursor: Instruction | undefined = entry;
    while (cursor !== undefined && !emitted.has(cursor)) {
      emitted.add(cursor);
      chain.push(cursor);
      cursor = selectedSucc.get(cursor);
    }
    chains.push(chain);
  }
  for (const entry of entries) {
    if (emitted.has(entry)) continue;
    const chain: Instruction[] = [];
    let cursor: Instruction | undefined = entry;
    while (cursor !== undefined && !emitted.has(cursor)) {
      emitted.add(cursor);
      chain.push(cursor);
      cursor = selectedSucc.get(cursor);
    }
    chains.push(chain);
  }
  return chains;
}

export function orderShardEntries(entries: readonly Instruction[]): readonly Instruction[] {
  if (entries.length <= 2) return entries;
  return buildEntryChains(entries).flat();
}

/**
 * Reconcile resident shard generations with the current compiled instruction set. The open
 * tail shard can absorb later blocks while closed shards stay immutable and reusable.
 */
export function syncResidentShards(
  state: DirectJitCacheState,
  entries: readonly Instruction[],
  shardSize: number,
  binding: DirectJitBinding,
): void {
  const active = new Map(entries.map((entry) => [entry.pcValue, entry]));
  const owners = new Map<number, ResidentShard>();

  for (let shardIndex = state.shards.length - 1; shardIndex >= 0; shardIndex--) {
    const shard = state.shards[shardIndex]!;
    const next: Instruction[] = [];
    let changed = false;
    for (const old of shard.entries) {
      const current = active.get(old.pcValue);
      if (current === undefined) {
        changed = true;
        continue;
      }
      if (current !== old) changed = true;
      next.push(current);
    }
    if (changed) {
      shard.entries = next;
      shard.dirty = true;
    }
    if (!next.length) {
      shard.wasmReg?.release();
      shard.wasmReg = undefined;
      state.shards.splice(shardIndex, 1);
      continue;
    }
    refreshShard(shard);
    for (const entry of shard.entries) owners.set(entry.pcValue, shard);
  }

  const pending = [...active.values()]
    .filter((entry) => !owners.has(entry.pcValue))
    .sort((left, right) => left.pcValue - right.pcValue);
  const chains = buildEntryChains(pending);
  for (const chain of chains) {
    let tail = state.shards[state.shards.length - 1];
    if (
      tail !== undefined &&
      tail.entries.length > 0 &&
      chainOverflowsShard(tail, chain, shardSize, binding)
    ) {
      tail = {
        id: state.nextShard++,
        entries: [],
        sourceSize: 0,
        maxSlots: 0,
        resumable: false,
        hasDynamicDuration: false,
        functions: undefined,
        signature: undefined,
        dirty: true,
      };
      state.shards.push(tail);
    }
    for (const entry of chain) {
      let shard = state.shards[state.shards.length - 1];
      if (shard === undefined || !shardCanAccept(shard, entry, shardSize, binding)) {
        shard = {
          id: state.nextShard++,
          entries: [],
          sourceSize: 0,
          maxSlots: 0,
          resumable: false,
          hasDynamicDuration: false,
          functions: undefined,
          signature: undefined,
          dirty: true,
        };
        state.shards.push(shard);
      }
      shard.entries.push(entry);
      shard.dirty = true;
      refreshShard(shard);
      owners.set(entry.pcValue, shard);
    }
  }
}

/** Shortest safe membership fast path for the sorted entries of one resident shard. */
function residentPcSpan(entries: readonly Instruction[]): string {
  const first = entries[0]!;
  if (entries.length === 1) return `pc === ${first.pc}`;
  const last = entries[entries.length - 1]!;
  // Every entry lies in this span. Gaps safely reach the shard switch default, which returns
  // the PC to the dispatcher, so two bounds are shorter than enumerating sparse cases.
  return `pc >= ${first.pc} && pc <= ${last.pc}`;
}

function preferredSuccessor(
  entry: Instruction,
  byPc: ReadonlyMap<number, Instruction>,
): Instruction | undefined {
  let backward: Instruction | undefined;
  let lastTarget: Instruction | undefined;
  for (const targetPc of entry.targets) {
    if (targetPc === entry.nextPcValue) continue;
    const target = byPc.get(targetPc);
    if (target === undefined || target === entry) continue;
    if (targetPc < entry.pcValue) backward = target;
    lastTarget = target;
  }
  if (backward !== undefined) return backward;
  if (lastTarget !== undefined) return lastTarget;
  const sequential = byPc.get(entry.nextPcValue);
  return sequential !== undefined && sequential !== entry ? sequential : undefined;
}

export function residentStepFinish(
  entry: Instruction,
  inside: string | undefined,
  binding: DirectJitBinding,
  fallthrough?: Instruction,
  state?: ResidentState,
  inlinePause = false,
): string {
  if (entry.stop) return 'return "stopped";';
  const emptyInline =
    binding.host === true &&
    entry.duration !== undefined &&
    entry.suffix.length === 0 &&
    !entry.isolated;
  let checkpoint: string;
  const finishCheckpoint = (empty: boolean): string =>
    state?.checkpoint(`F.finishCheckpoint?.(deadline, ${empty})`) ??
    `F.finishCheckpoint?.(deadline, ${empty})`;
  const settleFused = state?.checkpoint('F.settleFused?.(F.time)') ?? 'F.settleFused?.(F.time)';
  const settlePending = `if (F.fusedPending && !${settleFused}) F.publishPending = true; `;
  if (entry.duration === undefined) {
    // Zero-time blocks have no `elapsed()` site to checkpoint a dynamic publication. Settle
    // the instruction boundary here so a resident shard can continue without a scheduler hop.
    checkpoint =
      binding.host === true
        ? `if (F.stopAfterInstruction) return "invalidated"; ${settlePending}if (F.publishPending && ${finishCheckpoint(false)} !== true) return "invalidated"; `
        : 'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; ';
  } else {
    checkpoint = emptyInline
      ? inlinePause || !entry.dynamicDuration
        ? ''
        : `${settlePending}if (F.publishPending) return "invalidated"; `
      : binding.host
        ? `if (F.stopAfterInstruction && !${finishCheckpoint(entry.suffix.length === 0)}) return "invalidated"; ${settlePending}if (F.publishPending) return "invalidated"; `
        : 'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; ';
  }
  const pcCheck =
    'if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);';
  const nextPc = state?.slot(binding.pc.index) ?? `S[${binding.pc.index}]`;
  if (inside === undefined) return `${checkpoint}const pc = ${nextPc}; ${pcCheck} return pc;`;
  const read = `pc = ${nextPc}; ${pcCheck}`;
  if (fallthrough !== undefined) {
    return `${checkpoint}pc = ${nextPc}; if (pc !== ${fallthrough.pc}) { ${pcCheck} if (${inside}) continue; return pc; }`;
  }
  return `${checkpoint}${read} if (${inside}) continue; return pc;`;
}

function residentResumeFinish(stop: boolean, pcIndex: number): string {
  if (stop) return 'return "stopped";';
  return `if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; const pc = S[${pcIndex}]; if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc); return pc;`;
}

function externalTargetsOf(entry: Instruction): number[] {
  const targets: number[] = [entry.nextPcValue];
  for (const target of entry.targets) {
    if (target === entry.nextPcValue) continue;
    if (target === entry.pcValue || target < entry.pcValue || target >= entry.nextPcValue) {
      targets.push(target);
    }
  }
  return targets;
}

/** A bounded shard only benefits from keeping state live if execution can return to a case. */
function residentHasLoop(entries: readonly Instruction[]): boolean {
  const byPc = new Map(entries.map((entry) => [entry.pcValue, entry]));
  const color = new Map<Instruction, number>(); // 1 = visiting, 2 = done
  const visit = (start: Instruction): boolean => {
    const stack: { node: Instruction; edges: Instruction[]; index: number }[] = [];
    const push = (node: Instruction): boolean => {
      const edges: Instruction[] = [];
      for (const targetPc of externalTargetsOf(node)) {
        const target = byPc.get(targetPc);
        if (target === undefined) continue;
        if (target === node || color.get(target) === 1) return true;
        if (!color.has(target)) edges.push(target);
      }
      color.set(node, 1);
      stack.push({ node, edges, index: 0 });
      return false;
    };
    if (push(start)) return true;
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.index < top.edges.length) {
        const next = top.edges[top.index++]!;
        if (color.get(next) === 1) return true;
        if (!color.has(next) && push(next)) return true;
      } else {
        color.set(top.node, 2);
        stack.pop();
      }
    }
    return false;
  };
  for (const entry of entries) {
    if (!color.has(entry) && visit(entry)) return true;
  }
  return false;
}

/** Keep frequently accessed scalar state live across entries in one resident shard. */
export class ResidentState {
  private readonly locals = new Map<number, { name: string; word: string; bit: number }>();
  private readonly readOnly = new Map<number, string>();
  private readonly dirtyWords: string[];
  private readonly clearDirty: string;

  static timeOnly(): ResidentState {
    return new ResidentState([], []);
  }

  static forFused(
    bodies: readonly Instruction[],
    closed: boolean,
    binding: DirectJitBinding,
  ): ResidentState {
    const pc = binding.pc.index;
    const writeSlots = new Set<number>([pc]);
    const readSlots = new Set<number>();
    for (const body of bodies) {
      for (const name of body.writeStates) {
        const slot = binding.states.get(name);
        if (slot !== undefined) writeSlots.add(slot);
      }
      for (const name of body.readStates) {
        const slot = binding.states.get(name);
        if (slot !== undefined) readSlots.add(slot);
      }
    }
    if (!closed || writeSlots.size > 8) return ResidentState.timeOnly();

    const indices = [...writeSlots].sort((a, b) => a - b);
    const readOnlyIndices: number[] = [];
    for (const slot of readSlots) {
      if (!writeSlots.has(slot)) readOnlyIndices.push(slot);
    }
    readOnlyIndices.sort((a, b) => a - b);
    return new ResidentState(indices, readOnlyIndices);
  }

  static forShard(
    entries: readonly Instruction[],
    binding: DirectJitBinding,
  ): ResidentState | undefined {
    if (
      binding.host !== true ||
      entries.length < 2 ||
      entries.some((entry) => entry.isolated) ||
      !residentHasLoop(entries)
    )
      return;
    const score = new Map<number, number>();
    const readSlots = new Set<number>();
    const writeSlots = new Set<number>();
    for (const entry of entries) {
      const pc = binding.pc.index;
      score.set(pc, (score.get(pc) ?? 0) + 2);
      for (const [slot, uses] of entry.frameUses) score.set(slot, (score.get(slot) ?? 0) + uses);
      for (const name of entry.readStates) {
        const slot = binding.states.get(name);
        if (slot !== undefined) readSlots.add(slot);
      }
      for (const name of entry.writeStates) {
        const slot = binding.states.get(name);
        if (slot !== undefined) writeSlots.add(slot);
      }
      for (const accesses of entry.stateCalls.values()) {
        if (accesses.cold) continue;
        for (const slot of accesses.slots) score.set(slot, (score.get(slot) ?? 0) - 2); // flush and reload around the call
      }
    }
    for (const slot of writeSlots) {
      if (readSlots.has(slot)) {
        const current = score.get(slot);
        if (current !== undefined) score.set(slot, current + 1);
      }
    }
    const indices = [...score]
      .filter(([, uses]) => uses > 2) // one initial load and one final publication
      .sort(([left, a], [right, b]) => b - a || left - right)
      .map(([index]) => index);
    if (indices.length !== 0) return new ResidentState(indices);
  }

  private constructor(indices: readonly number[], readOnlyIndices: readonly number[] = []) {
    this.dirtyWords = Array.from({ length: Math.ceil(indices.length / 32) }, (_, word) =>
      word === 0 ? 'localDirty' : `localDirty${word}`,
    );
    this.clearDirty = this.dirtyWords.map((word) => `${word} = 0`).join(', ');
    for (const [ordinal, index] of indices.entries())
      this.locals.set(index, {
        name: `s${index}`,
        word: this.dirtyWords[ordinal >>> 5]!,
        bit: 1 << (ordinal & 31),
      });
    for (const index of readOnlyIndices) {
      if (!this.locals.has(index)) this.readOnly.set(index, `r${index}`);
    }
  }

  slot(index: number): string | undefined {
    return this.locals.get(index)?.name ?? this.readOnly.get(index);
  }

  renderGuard(parts: FrameLine): string {
    return parts
      .map((part) =>
        typeof part === 'string'
          ? part
          : part.kind === 'state'
            ? (this.slot(part.slot) ?? part.source)
            : part.source,
      )
      .join('');
  }

  prelude(): string {
    if (this.locals.size === 0) {
      const line = 'let shardTime = F.time;';
      if (this.readOnly.size === 0) return line;
      const ro = [...this.readOnly].map(([index, name]) => `${name} = S[${index}]`);
      return `${line}\nconst ${ro.join(', ')};`;
    }
    const locals = [...this.locals].map(([index, { name }]) => `${name} = S[${index}]`);
    const line = `let ${this.clearDirty}, checkpointResult, shardTime = F.time, ${locals.join(', ')};`;
    if (this.readOnly.size === 0) return line;
    const ro = [...this.readOnly].map(([index, name]) => `${name} = S[${index}]`);
    return `${line}\nconst ${ro.join(', ')};`;
  }

  private flush(accesses?: ReadonlySet<number>): string[] {
    return [...this.locals].flatMap(([index, { name, word, bit }]) =>
      accesses !== undefined && !accesses.has(index)
        ? []
        : [
            `${word} & ${bit} && (S[${index}] = ${name}, SD[${index >>> 5}] |= ${1 << (index & 31)}, ${word} &= ~${bit})`,
          ],
    );
  }

  private reload(accesses?: ReadonlySet<number>): string[] {
    return [...this.locals].flatMap(([index, { name }]) =>
      accesses !== undefined && !accesses.has(index) ? [] : [`${name} = S[${index}]`],
    );
  }

  private commit(): string {
    if (this.locals.size === 0) return 'false';
    const values = [...this.locals.values()].map(({ name }) => name);
    return `(${this.dirtyWords.join(' | ')}) && commitState(S, SD, ${this.dirtyWords.join(', ')}, ${values.join(', ')})`;
  }

  exit(): string[] {
    if (this.locals.size === 0) return ['F.time = shardTime;'];
    return ['F.time = shardTime;', `${this.commit()};`];
  }

  helper(): string[] {
    if (this.locals.size === 0) return [];
    const values = [...this.locals.values()].map(({ name }) => name);
    return [
      `function commitState(S, SD, ${this.dirtyWords.join(', ')}, ${values.join(', ')}) {`,
      ...[...this.locals].map(
        ([index, { name, word, bit }]) =>
          `if (${word} & ${bit}) { S[${index}] = ${name}; ${dirty('SD', index)} }`,
      ),
      '}',
    ];
  }

  checkpoint(call: string): string {
    return `(${[
      this.commit(),
      this.clearDirty,
      'F.time = shardTime',
      `checkpointResult = ${call}`,
      'shardTime = F.time',
      ...this.reload(),
      'checkpointResult',
    ].join(', ')})`;
  }

  sharedPause(call: string, pcIndex: number, stepInside: string | undefined): string[] {
    return [
      `${this.commit()};`,
      `${this.clearDirty};`,
      'F.time = shardTime;',
      `checkpointResult = ${call};`,
      'shardTime = F.time;',
      'if (checkpointResult !== undefined) return checkpointResult;',
      ...this.reload().map((line) => `${line};`),
      `pc = ${this.slot(pcIndex) ?? `S[${pcIndex}]`};`,
      'if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);',
      ...(stepInside ? [`if (${stepInside}) continue;`] : []),
      'return pc;',
    ];
  }

  dirty(slot: number): string {
    const local = this.locals.get(slot);
    return local ? `${local.word} |= ${local.bit};` : dirty('SD', slot);
  }

  call(line: string, effects?: CallEffects): string[] {
    if (!effects)
      return [
        ...this.exit(),
        this.clearDirty + ';',
        line,
        'shardTime = F.time;',
        ...this.reload().map((s) => s + ';'),
      ];
    return [
      ...(effects.usesTime ? ['F.time = shardTime;'] : []),
      ...this.flush(effects.slots).map((s) => s + ';'),
      line,
      ...this.reload(effects.slots).map((s) => s + ';'),
    ];
  }

  render(parts: FrameLine, entry: Instruction): string[] {
    let call = false;
    let fullHost = false;
    let effects: CallEffects | undefined;
    let mergedSlots: Set<number> | undefined;
    const line = parts
      .map((part) => {
        if (typeof part === 'string') return part;
        switch (part.kind) {
          case 'state':
            return this.slot(part.slot) ?? part.source;
          case 'dirty':
            return this.dirty(part.slot);
          case 'time':
            return 'shardTime';
          case 'host':
            call = true;
            fullHost = true;
            return part.source;
          case 'helper': {
            call = true;
            const nextEffects = entry.stateCalls.get(part.source);
            if (nextEffects === undefined) {
              fullHost = true;
            } else if (effects === undefined) {
              effects = nextEffects;
            } else if (effects !== nextEffects) {
              if (mergedSlots === undefined) mergedSlots = new Set(effects.slots);
              for (const slot of nextEffects.slots) mergedSlots.add(slot);
              effects = {
                slots: mergedSlots,
                usesTime: effects.usesTime || nextEffects.usesTime,
              };
            }
            return part.source;
          }
        }
      })
      .join('');
    return call ? this.call(line, fullHost ? undefined : effects) : [line];
  }
}

/** Emit one independent shard factory. Its function object is never edited after creation. */
export function residentShardProgram(
  shard: ResidentShard,
  binding: DirectJitBinding,
  traceHead?: number | ReadonlySet<number>,
): string[] {
  const traceHeads =
    traceHead === undefined
      ? undefined
      : typeof traceHead === 'number'
        ? new Set([traceHead])
        : traceHead.size > 0
          ? traceHead
          : undefined;
  const registers = Array.from({ length: shard.maxSlots }, (_, index) => `v${index}`);
  const stepInside = residentPcSpan(shard.entries);
  const orderedEntries = orderShardEntries(shard.entries);
  const state = ResidentState.forShard(orderedEntries, binding);
  const needsPause =
    binding.host === true &&
    orderedEntries.some(
      (entry) =>
        entry.duration !== undefined && entry.suffix.length === 0 && !entry.stop && !entry.isolated,
    );
  const sharedPause = needsPause && state !== undefined;
  const outlined: string[][] = [];
  const lines = [`function stepShard${shard.id}(F, deadline, pc, C) {`];
  appendLines(lines, prelude(registers));
  if (traceHeads !== undefined) lines.push('let enterTracePc = pc;');
  if (state !== undefined) lines.push(state.prelude(), 'try {');
  if (sharedPause) lines.push('let pauseResume = 0, pausePositive = false;');
  lines.push('while (true) {', 'switch (pc) {');
  orderedEntries.forEach((entry, index) => {
    const fallthrough = orderedEntries[index + 1];
    lines.push(`case ${entry.pc}: {`);
    if (traceHeads?.has(entry.pcValue)) {
      lines.push(`if (enterTracePc !== ${entry.pc}) return ${entry.pc}; enterTracePc = NaN;`);
    }
    appendLines(lines, entry.barrier);
    appendLines(lines, entry.render(entry.guard, state));
    lines.push(
      `${state?.slot(binding.pc.index) ?? `S[${binding.pc.index}]`} = ${entry.nextPc};`,
      state?.dirty(binding.pc.index) ?? dirty('SD', binding.pc.index),
    );
    appendLines(lines, entry.outlinePrefix(outlined, state));
    appendLines(
      lines,
      elapsed(
        entry,
        entry.resumeId,
        binding.host === true,
        state,
        needsPause ? 'H.pauseInline' : undefined,
        sharedPause,
      ),
    );
    appendLines(lines, entry.render(entry.suffix, state));
    lines.push(
      entry.isolated
        ? publish
        : residentStepFinish(entry, stepInside, binding, fallthrough, state, needsPause),
      '}',
    );
  });
  // A later shard may overlap this shard's numeric span. Falling through to the dispatcher
  // makes the range above a fast path rather than an ownership claim.
  lines.push('default: return pc;', '}');
  if (sharedPause) {
    appendLines(
      lines,
      state.sharedPause(
        'H.pauseInline(F, deadline, pauseResume, pausePositive)',
        binding.pc.index,
        stepInside,
      ),
    );
  }
  lines.push('}');
  if (state !== undefined) {
    lines.push('} finally {');
    appendLines(lines, state.exit());
    lines.push('}');
  }
  lines.push('}');
  if (state !== undefined) appendLines(lines, state.helper());
  if (shard.resumable) {
    lines.push(`function resumeShard${shard.id}(F, resume, C) {`);
    appendLines(lines, prelude(registers));
    lines.push('switch (resume) {');
    shard.entries.forEach((entry) => {
      if (entry.duration === undefined) return;
      lines.push(`case ${entry.resumeId}: {`);
      if (entry.suffix.length > 0) {
        entry.slots.forEach((slot, slotIndex) => lines.push(`${slot} = L[${slotIndex}];`));
      }
      lines.push('F.resume = 0;');
      appendLines(lines, entry.suffix);
      lines.push(
        entry.isolated ? publish : residentResumeFinish(entry.stop, binding.pc.index),
        '}',
      );
    });
    lines.push('default: throw new TypeError("Unknown direct JIT continuation");', '}', '}');
  }
  for (const helper of outlined) appendLines(lines, helper);
  return lines;
}

export function stagedEntryProgram(
  entry: Instruction,
  id: number,
  binding: DirectJitBinding,
): string[] {
  const pcIndex = binding.pc.index;
  const registers = Array.from({ length: entry.slots.length }, (_, index) => `v${index}`);
  const outlined: string[][] = [];
  const lines = [`function stepEntry${id}(F, deadline, _pc, C) {`];
  appendLines(lines, prelude(registers));
  appendLines(lines, entry.barrier);
  appendLines(lines, entry.guard);
  lines.push(`S[${pcIndex}] = ${entry.nextPc};`, dirty('SD', pcIndex));
  appendLines(lines, entry.outlinePrefix(outlined));
  appendLines(lines, elapsed(entry, entry.resumeId, binding.host === true));
  appendLines(lines, entry.suffix);
  lines.push(entry.isolated ? publish : residentStepFinish(entry, undefined, binding), '}');
  if (entry.duration !== undefined) {
    lines.push(`function resumeEntry${id}(F, resume, C) {`);
    appendLines(lines, prelude(registers));
    if (entry.suffix.length > 0) {
      entry.slots.forEach((slot, slotIndex) => lines.push(`${slot} = L[${slotIndex}];`));
    }
    lines.push('F.resume = 0;');
    appendLines(lines, entry.suffix);
    lines.push(entry.isolated ? publish : residentResumeFinish(entry.stop, pcIndex), '}');
  }
  for (const helper of outlined) appendLines(lines, helper);
  return lines;
}

/**
 * One step/resume pair for an equivalence class. The logical PC and implicit successor are
 * route data: `nextPc` is written at the same order point as an independent shard, and the
 * resume function reads the actual PC the prefix left in `S[pc]`. Every other line is the
 * representative `Instruction`, so checkpoints, publication, deadline and exception
 * behaviour stay identical to the normal shard emitter.
 */
export function sharedBodyProgram(
  variant: SharedVariant,
  binding: DirectJitBinding,
  pcIndex: number,
): string[] {
  const entry = variant.instruction;
  const registers = Array.from({ length: entry.slots.length }, (_, index) => `v${index}`);
  const outlined: string[][] = [];
  const lines = [`function stepShared${variant.id}(F, deadline, nextPc, C) {`];
  appendLines(lines, prelude(registers));
  appendLines(lines, entry.barrier);
  appendLines(lines, entry.guard);
  lines.push(`S[${pcIndex}] = nextPc;`, dirty('SD', pcIndex));
  appendLines(lines, entry.outlinePrefix(outlined));
  appendLines(lines, elapsed(entry, variant.resumeId, binding.host === true));
  appendLines(lines, entry.suffix);
  lines.push(entry.isolated ? publish : residentStepFinish(entry, undefined, binding), '}');
  if (entry.duration !== undefined) {
    lines.push(`function resumeShared${variant.id}(F, resume, C) {`);
    appendLines(lines, prelude(registers));
    entry.slots.forEach((slot, slotIndex) => lines.push(`${slot} = L[${slotIndex}];`));
    lines.push('F.resume = 0;');
    appendLines(lines, entry.suffix);
    lines.push(entry.isolated ? publish : residentResumeFinish(entry.stop, pcIndex), '}');
  }
  for (const helper of outlined) appendLines(lines, helper);
  return lines;
}

export function ensureWasmSession(
  state: DirectJitCacheState,
  binding: DirectJitBinding,
): WasmSessionRuntime | undefined {
  if (binding.wasmShards !== true || binding.host !== true) return undefined;
  if (state.wasmSession !== undefined && state.wasmBridgeRef === binding.wasmBridge) {
    return state.wasmSession;
  }
  if (state.wasmSession !== undefined || state.wasmBridgeRef !== undefined) {
    for (const shard of state.shards) {
      shard.wasmReg?.release();
      shard.wasmReg = undefined;
      if (shard.wasmCompiled === true) {
        shard.functions = undefined;
        shard.wasmCompiled = false;
        shard.wasmBytes = 0;
        shard.dirty = true;
      }
    }
  }
  const runtime = createWasmSessionRuntime(binding);
  state.wasmSession = runtime;
  state.wasmBridgeRef = runtime !== undefined ? binding.wasmBridge : undefined;
  return runtime;
}

export function compileResidentShard(
  state: DirectJitCacheState,
  shard: ResidentShard,
  binding: DirectJitBinding,
  artifact: ArtifactCacheState,
  context: ArtifactBindingContext,
  wasmSession?: WasmSessionRuntime,
  edgeTrack = false,
): number {
  shard.wasmReg?.release();
  shard.wasmReg = undefined;
  shard.edgeHits = undefined;
  shard.edgeTrackRemaining = undefined;
  const buildFallbackSource = (): string => {
    const lines = residentShardProgram(shard, binding);
    const resume = shard.resumable ? `resumeShard${shard.id}` : 'undefined';
    return `"use strict";\n${lines.join('\n')}\nreturn [stepShard${shard.id}, ${resume}];`;
  };
  if (
    wasmSession !== undefined &&
    binding.wasmShards === true &&
    binding.host === true &&
    (binding.deferShardPacking !== true || shard.hot === true) &&
    !shard.entries.some((entry) => entry.isolated) &&
    !(shard.shadowEntries?.some((entry) => entry.isolated) ?? false)
  ) {
    const wasmEntries =
      shard.shadowEntries !== undefined && shard.shadowEntries.length > 0
        ? [...shard.entries, ...shard.shadowEntries]
        : shard.entries;
    const orderedEntries = orderShardEntries(wasmEntries);
    if (shard.promotedCold === true || residentHasLoop(orderedEntries)) {
      const wasm = compileWasmResidentShard(
        shard,
        orderedEntries,
        binding,
        artifact,
        context,
        buildFallbackSource,
        wasmSession,
        edgeTrack,
      );
      if (wasm !== undefined) {
        shard.functions = wasm.functions;
        shard.wasmReg = wasm.registration;
        shard.wasmCompiled = true;
        shard.wasmBytes = wasm.bytes;
        shard.signature = Object.freeze([...shard.entries]);
        shard.dirty = false;
        state.stats.compiledShards++;
        return wasm.reused ? 0 : wasm.bytes;
      }
    }
  }
  const key = shardSourceKey(
    context,
    'shard',
    shard.id,
    shard.entries,
    binding.host === true ? 'h' : '-',
  );
  const compiled = artifactShardFactory(artifact, key, buildFallbackSource);
  const [step, resumeFunction] = compiled.functions;
  shard.functions = { step, resume: resumeFunction };
  shard.wasmCompiled = false;
  shard.wasmBytes = 0;
  shard.signature = Object.freeze([...shard.entries]);
  shard.dirty = false;
  // Legacy counters describe shard build sites; artifact stats distinguish source reuse.
  state.stats.compiledShards++;
  return compiled.reused ? 0 : compiled.source.length;
}

/** Tiny generated router over resident functions; only this source is rebuilt per program. */
function residentDispatcherProgram(
  shards: readonly ResidentShard[],
  entries: readonly Instruction[],
  binding: DirectJitBinding,
  hasWasm = false,
): string[] {
  const shardIndex = new Map<number, number>();
  shards.forEach((shard, index) => {
    for (const entry of shard.entries) shardIndex.set(entry.pcValue, index);
  });
  const sorted = [...entries].sort((left, right) => left.pcValue - right.pcValue);
  const wasmShards = new Set<number>();
  const jsShards = new Set<number>();
  const wasmEntries = new Set<Instruction>();
  for (const entry of sorted) {
    const index = shardIndex.get(entry.pcValue)!;
    const shard = shards[index]!;
    if (hasWasm && shard.wasmReg !== undefined && shard.wasmReg.wasmPcSet.has(entry.pcValue)) {
      wasmShards.add(index);
      wasmEntries.add(entry);
    } else {
      jsShards.add(index);
    }
  }
  const lines: string[] = [];
  for (let index = 0; index < shards.length; index++) {
    if (wasmShards.has(index)) lines.push(`const R${index} = WREG[${index}];`);
    if (jsShards.has(index)) lines.push(`const D${index} = SH[${index}];`);
  }
  lines.push(
    'function run(F, deadline) {',
    'const S = F.states;',
    'if (F.time >= deadline) return "deadline";',
    ...(hasWasm ? ['F.wasmStatesValid = false;', 'F.wasmMirrorsValid = false;'] : []),
    'let pc;',
    'if (F.resume !== 0) {',
    'if (F.due >= deadline) { F.time = deadline; return "deadline"; }',
    'F.time = Math.max(F.time, F.due);',
    'const resume = F.resume;',
    'const resumed = RES[resume];',
    'if (resumed === undefined) throw new TypeError("Unknown direct JIT continuation");',
    'const next = resumed(F, resume, C);',
    'if (typeof next !== "number") return next;',
    ...fenceAfterResume(entries, 'next'),
    'pc = next;',
    '} else {',
    'if (F.stopAfterInstruction) return "invalidated";',
    `pc = S[${binding.pc.index}]; if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);`,
    '}',
    'while (true) {',
    'let next;',
    'switch (pc) {',
  );
  const emitDispatch = (index: number, isWasm: boolean): void => {
    if (isWasm) {
      lines.push(`next = WASM(F, deadline, pc, R${index}, C, WLOOKUP); break;`);
    } else {
      lines.push(`next = D${index}(F, deadline, pc, C); break;`);
    }
  };
  let currentIndex = -1;
  let currentWasm = false;
  for (const entry of sorted) {
    const index = shardIndex.get(entry.pcValue)!;
    const isWasm = wasmEntries.has(entry);
    if (index !== currentIndex || isWasm !== currentWasm) {
      if (currentIndex >= 0) emitDispatch(currentIndex, currentWasm);
      currentIndex = index;
      currentWasm = isWasm;
    }
    lines.push(`case ${entry.pc}:`);
  }
  if (currentIndex >= 0) emitDispatch(currentIndex, currentWasm);
  lines.push(
    'default: return "fallback";',
    '}',
    'if (typeof next !== "number") return next;',
    'pc = next;',
    '}',
    '}',
  );
  return lines;
}

export function residentProgram(
  state: DirectJitCacheState,
  entries: readonly Instruction[],
  binding: DirectJitBinding,
  shardSize: number,
  artifact: ArtifactCacheState,
  context: ArtifactBindingContext,
): DirectJitProgram | undefined {
  syncResidentShards(state, entries, shardSize, binding);
  if (!state.shards.length) return undefined;
  const wasmSession = ensureWasmSession(state, binding);
  for (const shard of state.shards) {
    if (
      shard.functions !== undefined &&
      !shard.dirty &&
      sameInstructions(shard.signature ?? [], shard.entries)
    ) {
      state.stats.reusedShards++;
      continue;
    }
    compileResidentShard(state, shard, binding, artifact, context, wasmSession, false);
  }

  let wasmLookup: ((pc: number) => WasmRegisteredShard | undefined) | undefined;
  let wasmRegs: readonly (WasmRegisteredShard | undefined)[] | undefined;
  if (wasmSession !== undefined) {
    const pcToWasmReg = new Map<number, WasmRegisteredShard>();
    for (const shard of state.shards) {
      shard.wasmReg?.setEdgeTrack(false);
      if (shard.wasmReg !== undefined) {
        for (const entry of shard.entries) {
          if (shard.wasmReg.wasmPcSet.has(entry.pcValue)) {
            pcToWasmReg.set(entry.pcValue, shard.wasmReg);
          }
        }
      }
    }
    if (pcToWasmReg.size > 0) {
      wasmSession.invalidateDispatchCache();
      wasmLookup = (pc: number) => pcToWasmReg.get(pc);
      wasmRegs = Object.freeze(state.shards.map((shard) => shard.wasmReg));
    }
  }

  const hasWasm = wasmSession !== undefined && wasmLookup !== undefined;
  const lines = residentDispatcherProgram(state.shards, entries, binding, hasWasm);
  const factory = new Function(
    'SH',
    'RES',
    'C',
    ...(hasWasm ? ['WASM', 'WREG', 'WLOOKUP'] : []),
    `"use strict";\n${lines.join('\n')}\nreturn run;`,
  ) as (
    shards: readonly ResidentStep[],
    resumes: readonly (ResidentResume | undefined)[],
    constants: readonly unknown[],
    runChain?: WasmSessionRuntime['runChain'],
    wreg?: readonly (WasmRegisteredShard | undefined)[],
    wlookup?: (pc: number) => WasmRegisteredShard | undefined,
  ) => (frame: DirectJitFrame, deadline: number) => DirectJitReason;
  const steps = Object.freeze(state.shards.map((shard) => shard.functions!.step));
  const resumeCount = state.nextResume;
  const resumes = new Array<ResidentResume | undefined>(resumeCount);
  for (const shard of state.shards) {
    if (shard.functions!.resume === undefined) continue;
    for (const entry of shard.entries)
      if (entry.resumeId !== 0) resumes[entry.resumeId] = shard.functions!.resume;
  }
  let localCount = 0;
  for (const entry of entries) if (entry.slots.length > localCount) localCount = entry.slots.length;
  const program = {
    run: hasWasm
      ? factory(
          steps,
          Object.freeze(resumes),
          Object.freeze([...state.constants]),
          wasmSession.runChain,
          wasmRegs,
          wasmLookup,
        )
      : factory(steps, Object.freeze(resumes), Object.freeze([...state.constants])),
    shards: state.shards.length,
    pcs: Object.freeze(entries.map((entry) => entry.pcValue)),
    localCount,
    readStates: resourceNames(entries, 'readStates'),
    writeStates: resourceNames(entries, 'writeStates'),
    readMemories: resourceNames(entries, 'readMemories'),
    writeMemories: resourceNames(entries, 'writeMemories'),
  } satisfies DirectJitProgram;
  Object.defineProperty(program, 'emitStats', { value: emitStats(entries) });
  return Object.freeze(program);
}

/** Split at a deadline or publication; resident host code can keep an admitted suffix inline. */
export function elapsed(
  entry: Instruction,
  resumeId: number,
  checkpoint = false,
  state?: ResidentState,
  pauseHelper?: string,
  sharedPause = false,
): string[] {
  if (entry.duration === undefined) return [];
  // A computed duration is validated where the generic host validates it, before it is used.
  const duration = entry.dynamicDuration
    ? `(Number.isInteger(${entry.duration}) && ${entry.duration} >= 0 && ${entry.duration} <= 7200000000000000 ? ${entry.duration} : H.checkDuration(${entry.duration}))`
    : entry.duration;
  const emptyInline = checkpoint && entry.suffix.length === 0 && !entry.stop && !entry.isolated;
  const due = state === undefined ? 'F.due' : 'due';
  const time = state === undefined ? 'F.time' : 'shardTime';
  const positive = entry.dynamicDuration ? ` && ${due} > ${time}` : '';
  if (pauseHelper !== undefined && emptyInline) {
    const positiveArg = entry.dynamicDuration ? `${due} > ${time}` : 'true';
    if (sharedPause && state !== undefined) {
      return [
        `const due = ${time} + ${duration};`,
        `if (due > 7200000000000000) throw new RangeError("Time out of range");`,
        `if (F.fusedPending && due < deadline && !F.publishPending) { F.time = ${time}; if (!F.settleFused?.(${time})) F.publishPending = true; }`,
        'if (F.publishPending || F.fusedPending || due >= deadline) {',
        'F.due = due;',
        `pauseResume = ${resumeId};`,
        `pausePositive = ${positiveArg};`,
        'break;',
        '}',
        `${time} = due;`,
      ];
    }
    const call = `${pauseHelper}(F, deadline, ${resumeId}, ${positiveArg})`;
    return [
      `${state === undefined ? due : 'const due'} = ${time} + ${duration};`,
      `if (${due} > 7200000000000000) throw new RangeError("Time out of range");`,
      `if (F.publishPending || F.fusedPending || ${due} >= deadline) {`,
      ...(state === undefined ? [] : ['F.due = due;']),
      `const paused = ${state?.checkpoint(call) ?? call};`,
      'if (paused !== undefined) return paused;',
      `} else ${time} = ${due};`,
    ];
  }
  const settleFused = state?.checkpoint('F.settleFused?.(F.time)') ?? 'F.settleFused?.(F.time)';
  return [
    `${state === undefined ? due : 'const due'} = ${time} + ${duration};`,
    `if (${due} > 7200000000000000) throw new RangeError("Time out of range");`,
    `if (((F.publishPending || F.fusedPending)${positive}) || ${due} >= deadline) {`,
    ...(state === undefined ? [] : ['F.due = due;']),
    `F.resume = ${resumeId};`,
    // Inside this split, due < deadline implies a publication. The callback may
    // clear publishPending even when it rejects, so that case must still suspend.
    ...(checkpoint
      ? [
          `if (F.fusedPending${positive} && !${settleFused}) F.publishPending = true;`,
          `if (${due} < deadline && !F.publishPending) {`,
          'F.resume = 0;',
          ...(emptyInline ? [`${time} = ${due};`] : []),
          `} else if (${due} < deadline && ${state?.checkpoint('F.publishCheckpoint?.()') ?? 'F.publishCheckpoint?.()'}) {`,
          'F.resume = 0;',
          ...(emptyInline
            ? [
                `${time} = ${due};`,
                'F.stopAfterInstruction = true;',
                `if (!${state?.checkpoint('F.finishCheckpoint?.(deadline, true)') ?? 'F.finishCheckpoint?.(deadline, true)'}) return "invalidated";`,
              ]
            : ['F.stopAfterInstruction = true;']),
          '} else {',
        ]
      : []),
    ...entry.slots.map((slot, slotIndex) => `L[${slotIndex}] = ${slot};`),
    checkpoint
      ? `if (${due} < deadline || (F.publishPending${positive})) return "invalidated";`
      : `if ((F.publishPending || F.fusedPending)${positive}) return "invalidated";`,
    `${time} = deadline;`,
    'return "deadline";',
    ...(checkpoint ? ['}'] : []),
    ...(emptyInline ? [`} else ${time} = ${due};`] : ['}', `${time} = ${due};`]),
  ];
}
