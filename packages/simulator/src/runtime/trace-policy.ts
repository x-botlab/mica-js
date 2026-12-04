import type { DeclarationIR } from '@mica-js/device-model';
import type { DirectTracePolicy, JitTraceHints } from '../types';
import { defaultTracePolicy } from './direct-trace.mjs';
import { dataObject } from '../values';

export type TracePolicy = Required<DirectTracePolicy>;
export function captureTracePolicy(value?: unknown): TracePolicy {
  if (value === undefined) return defaultTracePolicy;
  dataObject(value, Object.keys(defaultTracePolicy));
  for (const [key, n] of Object.entries(value))
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0)
      throw new TypeError('Invalid trace policy ' + key);
  return Object.freeze({ ...defaultTracePolicy, ...value });
}

export function captureTraceHints(
  hints: JitTraceHints,
  declarations: ReadonlyMap<string, DeclarationIR>,
): JitTraceHints {
  // Keep the typed declaration after validating plain own data properties at the API boundary.
  function checkFields(value: unknown, names: string[]): void {
    dataObject(value, names);
  }
  checkFields(hints, ['writes', 'timing']);
  function state(name: string, ...kinds: string[]) {
    const slot = declarations.get(name);
    if (slot?.kind !== 'state' || !kinds.includes(slot.type.kind))
      throw new TypeError('Invalid trace state ' + name);
  }
  const { timing, writes } = hints;
  if (timing !== undefined) {
    checkFields(timing, ['elapsed', 'deadline', 'active', 'blocked', 'cycle']);
    state(timing.elapsed, 'number');
    state(timing.deadline, 'number');
    if (timing.active !== undefined) state(timing.active, 'bool');
    if (timing.blocked !== undefined) state(timing.blocked, 'bool', 'number');
    if (timing.cycle !== undefined) state(timing.cycle, 'number');
  }
  if (writes !== undefined) {
    checkFields(writes, ['entryState', 'activity', 'destination', 'when']);
    state(writes.entryState, 'bool', 'number');
    state(writes.activity, 'number');
    if (declarations.get(writes.destination)?.kind !== 'memory')
      throw new TypeError('Invalid trace destination');
    if (writes.when !== undefined) {
      checkFields(writes.when, ['state', 'equals']);
      const { equals } = writes.when;
      if (typeof equals !== 'boolean' && !Number.isFinite(equals))
        throw new TypeError('Invalid trace predicate');
      state(writes.when.state, typeof equals === 'boolean' ? 'bool' : 'number');
    }
  }
  return {
    ...(timing && { timing: { ...timing } }),
    ...(writes && { writes: { ...writes, ...(writes.when && { when: { ...writes.when } }) } }),
  };
}
