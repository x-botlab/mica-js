import type { DirectJitBinding } from '../types.js';
import type { ResidentStep } from './artifacts.js';
import {
  appendLines,
  dirty,
  helpers,
  maxSlots,
  prelude,
  registersOf,
  renameLabels,
} from './helpers.js';
import type { Instruction } from './instruction.js';
import { elapsed, residentStepFinish } from './shards.js';

export const FUSION_CODE_BUDGET = 8_000;
export const MAX_FUSED_ROUTES = 32;
export const EDGE_PROBE_SAMPLES = 24;
export const EDGE_MIN_HITS = 6;

export const DIRECT_FUSION_PROBE = Symbol.for('mica-js.compiler/direct-fusion');

export interface FusedRoute {
  readonly id: number;
  readonly headPc: number;
  readonly memberPcs: readonly number[];
  normalHead: ResidentStep;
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
    readonly memberPcs: readonly number[];
    readonly sourceSize: number;
  }[];
}

export function canFuseInstruction(entry: Instruction): boolean {
  return (
    !entry.isolated &&
    !entry.stop &&
    entry.guard.length === 0 &&
    entry.suffix.length === 0 &&
    entry.readMemories.size === 0 &&
    entry.writeMemories.size === 0
  );
}

export function canFusePair(a: Instruction, b: Instruction, budget = FUSION_CODE_BUDGET): boolean {
  return (
    a.pcValue !== b.pcValue &&
    canFuseInstruction(a) &&
    canFuseInstruction(b) &&
    a.residentSize + b.residentSize <= budget
  );
}

function stepContinueCheck(a: Instruction, targetPc: string, binding: DirectJitBinding): string {
  const host = binding.host === true;
  const pcIndex = binding.pc.index;
  let checkpoint = '';
  if (a.duration === undefined) {
    checkpoint = host
      ? 'if (F.stopAfterInstruction) return "invalidated"; if (F.fusedPending && !F.settleFused?.(F.time)) F.publishPending = true; if (F.publishPending && F.finishCheckpoint?.(deadline, false) !== true) return "invalidated"; '
      : 'if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return "invalidated"; ';
  }
  return `${checkpoint}const nextPc = S[${pcIndex}]; if (!(typeof nextPc === "number" && nextPc < Infinity && nextPc > -Infinity)) H.checkPc(nextPc); if (nextPc !== ${targetPc}) return nextPc;`;
}

export function compileFusedPair(
  id: number,
  a: Instruction,
  b: Instruction,
  binding: DirectJitBinding,
): { readonly step: ResidentStep; readonly sourceSize: number } {
  const host = binding.host === true;
  const pcIndex = binding.pc.index;
  const needsPauseA = host && a.duration !== undefined && a.suffix.length === 0;
  const needsPauseB = host && b.duration !== undefined && b.suffix.length === 0;
  const outlined: string[][] = [];
  const slots = maxSlots([a, b]);
  const lines = [
    `function stepFused${id}(F, deadline, pc, C) {`,
    ...prelude(registersOf(slots)),
    '{',
    ...a.barrier,
    ...a.guard,
    `S[${pcIndex}] = ${a.nextPc};`,
    dirty('SD', pcIndex),
    ...renameLabels(a.outlinePrefix(outlined), 'f0'),
    ...elapsed(a, a.resumeId, host, undefined, needsPauseA ? 'H.pauseInline' : undefined),
    stepContinueCheck(a, b.pc, binding),
    '}',
    '{',
    ...b.barrier,
    ...b.guard,
    `S[${pcIndex}] = ${b.nextPc};`,
    dirty('SD', pcIndex),
    ...renameLabels(b.outlinePrefix(outlined), 'f1'),
    ...elapsed(b, b.resumeId, host, undefined, needsPauseB ? 'H.pauseInline' : undefined),
    residentStepFinish(b, undefined, binding, undefined, undefined, needsPauseB),
    '}',
    '}',
  ];
  for (const helper of outlined) appendLines(lines, helper);
  const source = `"use strict";\n${lines.join('\n')}\nreturn stepFused${id};`;
  const factory = new Function('H', source) as (runtime: typeof helpers) => ResidentStep;
  return { step: factory(helpers), sourceSize: source.length };
}
