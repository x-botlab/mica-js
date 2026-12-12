import type { DirectJitBinding } from '../types.js';
import type { ResidentStep } from './artifacts.js';
import { appendLines, helpers, maxSlots, registersOf, renameLabels } from './helpers.js';
import type { Instruction } from './instruction.js';
import { ResidentState } from './shards.js';

export const FUSION_CODE_BUDGET = 8_000;
export const MAX_FUSION_CHAIN = 4;
export const MAX_FUSION_RING_WITH_FEEDER = 5;
export const MAX_FUSED_ROUTES = 32;
export const EDGE_PROBE_SAMPLES = 24;
export const EDGE_MIN_HITS = 6;

export const DIRECT_FUSION_PROBE = Symbol.for('mica-js.compiler/direct-fusion');

export function fusionBudgetForLength(length: number): number {
  return Math.min(20_000, FUSION_CODE_BUDGET + Math.max(0, length - 2) * 4_000);
}

export interface FusedRoute {
  readonly id: number;
  readonly headPc: number;
  readonly entryPcs: readonly number[];
  readonly memberPcs: readonly number[];
  readonly closed: boolean;
  readonly normalHeads: ReadonlyMap<number, ResidentStep>;
  readonly step: ResidentStep;
  readonly sourceSize: number;
}

export interface FusedCounters {
  probes: number;
  installed: number;
  detaches: number;
  sourceBytes: number;
}

export interface DirectFusionReport {
  readonly probes: number;
  readonly installed: number;
  readonly active: number;
  readonly detaches: number;
  readonly sourceBytes: number;
  readonly routes: readonly {
    readonly id: number;
    readonly headPc: number;
    readonly entryPcs: readonly number[];
    readonly memberPcs: readonly number[];
    readonly closed: boolean;
    readonly sourceSize: number;
  }[];
}

export function canFuseInstruction(entry: Instruction): boolean {
  if (
    entry.isolated ||
    entry.stop ||
    entry.guard.length > 0 ||
    entry.suffix.length > 0 ||
    entry.readMemories.size > 0 ||
    entry.writeMemories.size > 0
  ) {
    return false;
  }
  if (entry.guardedFastPath !== undefined) {
    const fast = entry.guardedFastPath.fast;
    return fast.duration === undefined || entry.resumeId !== 0;
  }
  return !entry.hasHostCall && entry.stateCalls.size === 0 && !entry.hasConditionalExit;
}

function durationCheck(body: Instruction): string {
  return body.dynamicDuration
    ? `(Number.isInteger(${body.duration}) && ${body.duration} >= 0 && ${body.duration} <= 7200000000000000 ? ${body.duration} : H.checkDuration(${body.duration}))`
    : body.duration!;
}

function coalescedBsCheck(
  bodies: readonly Instruction[],
  binding: DirectJitBinding,
): string | undefined {
  const words = new Map<number, number>();
  const add = (index: number): void => {
    const word = index >>> 5;
    words.set(word, ((words.get(word) ?? 0) | (1 << (index & 31))) >>> 0);
  };
  add(binding.pc.index);
  for (const body of bodies) {
    for (const name of body.writeStates) {
      const slot = binding.states.get(name);
      if (slot !== undefined) add(slot);
    }
  }
  if (words.size === 0) return undefined;
  return [...words]
    .sort(([left], [right]) => left - right)
    .map(([word, mask]) => `(BS[${word}] & ${mask >>> 0})`)
    .join(' || ');
}

function bodyWriteSlots(body: Instruction, binding: DirectJitBinding): Set<number> {
  const slots = new Set<number>([binding.pc.index]);
  for (const name of body.writeStates) {
    const slot = binding.states.get(name);
    if (slot !== undefined) slots.add(slot);
  }
  return slots;
}

function disjointSets(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  for (const x of a) if (b.has(x)) return false;
  return true;
}

export function compileFusedChain(
  id: number,
  entries: readonly Instruction[],
  normalHeads: readonly ResidentStep[],
  closed: boolean,
  binding: DirectJitBinding,
): { readonly step: ResidentStep; readonly sourceSize: number } | undefined {
  if (entries.length < 2 || entries.length !== normalHeads.length) return undefined;
  const pcIndex = binding.pc.index;
  const bodies = entries.map((entry) => entry.guardedFastPath?.fast ?? entry);
  const state = ResidentState.forFused(bodies, closed, binding);
  const pcLocal = state.slot(pcIndex) ?? `S[${pcIndex}]`;
  const regs = registersOf(maxSlots(bodies));

  const bsCheck = coalescedBsCheck(bodies, binding);
  const entryConditions = ['F.stopAfterInstruction', 'F.publishPending', 'F.fusedPending'];
  if (bsCheck !== undefined) entryConditions.push(bsCheck);
  const entryGuard = entryConditions.join(' || ');

  // Ring-invariant guards (for closed rings) skip repeated evaluation after first pass.
  const allWriteSlots = new Set<number>([pcIndex]);
  for (const body of bodies) {
    for (const slot of bodyWriteSlots(body, binding)) allWriteSlots.add(slot);
  }
  const ringInvariantFlags = new Map<string, string>();
  if (closed) {
    for (const entry of entries) {
      const gfp = entry.guardedFastPath;
      if (gfp === undefined || ringInvariantFlags.has(gfp.guardName)) continue;
      if (disjointSets(gfp.guardReadSlots, allWriteSlots)) {
        ringInvariantFlags.set(gfp.guardName, `g${ringInvariantFlags.size}`);
      }
    }
  }

  // When running in time-only mode (no resident locals), factor duplicated guard expressions into inner helpers.
  const factoredGuards = new Map<string, { readonly name: string; readonly expr: string }>();
  if (state.slot(pcIndex) === undefined) {
    const guardCounts = new Map<string, { count: number; expr: string }>();
    for (const entry of entries) {
      const gfp = entry.guardedFastPath;
      if (gfp === undefined || gfp.guardParts === undefined) continue;
      const existing = guardCounts.get(gfp.guardName);
      if (existing !== undefined) {
        existing.count++;
      } else {
        guardCounts.set(gfp.guardName, { count: 1, expr: state.renderGuard(gfp.guardParts) });
      }
    }
    for (const [guardName, info] of guardCounts) {
      if (info.count >= 2) {
        factoredGuards.set(guardName, { name: `guard${factoredGuards.size}`, expr: info.expr });
      }
    }
  }

  const provenGuards = new Map<string, ReadonlySet<number>>();
  const outlined: string[][] = [];
  const allMemberCond = entries.map((entry) => `pc === ${entry.pc}`).join(' || ');

  const lines: string[] = [`function stepFused${id}(F, deadline, pc, C) {`];
  lines.push('const S = F.states, SD = F.stateDirty, BS = F.blockedStates ?? [];');
  if (regs.length > 0) lines.push(`let ${regs.join(',')};`);
  lines.push(`if (${entryGuard}) {`);
  if (closed) {
    for (let i = 0; i < entries.length - 1; i++) {
      lines.push(`if (pc === ${entries[i]!.pc}) return N[${i}](F, deadline, pc, C);`);
    }
    lines.push(`return N[${entries.length - 1}](F, deadline, pc, C);`);
  } else {
    lines.push('return N[0](F, deadline, pc, C);');
  }
  lines.push('}');
  lines.push(state.prelude());
  if (ringInvariantFlags.size > 0) {
    lines.push(`let ${[...ringInvariantFlags.values()].map((f) => `${f} = false`).join(', ')};`);
  }
  lines.push('let ran = false, fallbackIdx = -1, exitResult = pc;');
  lines.push('try {');
  lines.push(closed ? 'fusedLoop: for (;;) {' : 'fusedLoop: {');
  if (closed) lines.push('switch (pc) {');

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const gfp = entry.guardedFastPath;
    const body = bodies[i]!;
    const stepWriteSlots = bodyWriteSlots(body, binding);

    lines.push(closed ? `case ${entry.pc}: {` : '{');

    if (gfp !== undefined) {
      const factored = factoredGuards.get(gfp.guardName);
      const guardExpr =
        factored !== undefined
          ? `${factored.name}(S)`
          : gfp.guardParts !== undefined
            ? state.renderGuard(gfp.guardParts)
            : `${gfp.guardTarget}(F)`;
      const missFallback = closed || i === 0 ? i : -1;
      const missAction = `{ fallbackIdx = ${missFallback}; exitResult = ${entry.pc}; pc = ${entry.pc}; break fusedLoop; }`;
      if (closed) {
        const flag = ringInvariantFlags.get(gfp.guardName);
        if (flag !== undefined) {
          lines.push(`if (!${flag}) { if (!(${guardExpr})) ${missAction} ${flag} = true; }`);
        } else {
          lines.push(`if (!(${guardExpr})) ${missAction}`);
        }
      } else if (!provenGuards.has(gfp.guardName)) {
        lines.push(`if (!(${guardExpr})) ${missAction}`);
        provenGuards.set(gfp.guardName, gfp.guardReadSlots);
      }
    }

    lines.push('ran = true;');
    if (gfp === undefined) {
      lines.push(`${pcLocal} = ${entry.nextPc};`, state.dirty(pcIndex));
    }
    appendLines(lines, renameLabels(body.outlinePrefix(outlined, state), `f${i}`));

    if (body.duration !== undefined) {
      lines.push(
        `const due = shardTime + ${durationCheck(body)};`,
        'if (due > 7200000000000000) throw new RangeError("Time out of range");',
        `if (due >= deadline) { F.due = due; F.resume = ${entry.resumeId}; shardTime = deadline; exitResult = "deadline"; break fusedLoop; }`,
        'shardTime = due;',
      );
    }

    lines.push(`pc = ${pcLocal};`);
    if (gfp === undefined) {
      lines.push(
        'if (!(typeof pc === "number" && pc < Infinity && pc > -Infinity)) H.checkPc(pc);',
      );
    }

    if (!closed) {
      if (i < entries.length - 1) {
        lines.push(`if (pc !== ${entries[i + 1]!.pc}) { exitResult = pc; break fusedLoop; }`);
      } else {
        lines.push('exitResult = pc;');
      }
      for (const [name, readSlots] of [...provenGuards]) {
        if (!disjointSets(readSlots, stepWriteSlots)) provenGuards.delete(name);
      }
    } else if (i < entries.length - 1) {
      const otherCond = entries
        .filter((_, idx) => idx !== i + 1)
        .map((other) => `pc === ${other.pc}`)
        .join(' || ');
      lines.push(
        `if (pc !== ${entries[i + 1]!.pc}) { if (${otherCond}) continue fusedLoop; exitResult = pc; break fusedLoop; }`,
      );
    } else {
      lines.push(`if (${allMemberCond}) continue fusedLoop; exitResult = pc; break fusedLoop;`);
    }

    lines.push('}');
  }

  if (closed) {
    lines.push('default: exitResult = pc; break fusedLoop;', '}');
  }
  lines.push('}');
  lines.push('} finally {');
  lines.push('if (ran) {');
  lines.push(...state.exit());
  lines.push('}');
  lines.push('}');
  lines.push('if (fallbackIdx >= 0) return N[fallbackIdx](F, deadline, pc, C);');
  lines.push('return exitResult;');
  lines.push('}');
  appendLines(lines, state.helper());
  for (const { name, expr } of factoredGuards.values()) {
    lines.push(`function ${name}(S) { return ${expr}; }`);
  }
  for (const helper of outlined) appendLines(lines, helper);

  const source = `"use strict";\n${lines.join('\n')}\nreturn stepFused${id};`;
  if (source.length > fusionBudgetForLength(entries.length)) return undefined;
  const factory = new Function('H', 'N', source) as (
    runtime: typeof helpers,
    normals: readonly ResidentStep[],
  ) => ResidentStep;
  return { step: factory(helpers, normalHeads), sourceSize: source.length };
}
