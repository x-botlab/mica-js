import {
  defaultTracePolicy,
  decline,
  recordWritePath,
  writesState,
} from '../../src/runtime/direct-trace.mjs';

export function installGpioRegions(board, { loops = false, hints } = {}) {
  const [jit] = board.jits;
  if (
    board.execution !== 'throughput' ||
    board.jits.length !== 1 ||
    !jit.direct ||
    jit.options.beforeInstruction
  )
    throw Error('Expected the fused CT117E throughput board');
  const routes = jit.direct.session.routes;
  const recordingJit = jit.traceHints ? jit : { ...jit, traceHints: hints };
  const { timing, writes } = recordingJit.traceHints;
  const policy = board.directTracePolicy ?? defaultTracePolicy;
  const version = jit.instance.codeVersion(jit.options.code),
    revision = jit.revision,
    layout = jit.directLayout.states;
  const [pcSlot, active, tick, pending, services] = [
    jit.options.pc,
    timing.active,
    timing.deadline,
    timing.elapsed,
    timing.blocked,
  ].map((name) => layout.get(name));
  if ([pcSlot, active, tick, pending, services].some((slot) => slot === undefined))
    throw Error('Missing CT117E timing state');

  const indexSlot = layout.get(writes.when?.state);
  // Account in guest time so replay and promotion are identical on faster hosts.
  // Both tiers and all heads share recording attempts in each window.
  let refillAt = 0,
    remaining = 0;
  function admitSample(time) {
    if (!loops) return true;
    if (time >= refillAt) {
      remaining = policy.recordingBudget;
      refillAt = time + policy.refillPs;
    }
    if (!remaining) return false;
    remaining--;
    return true;
  }
  const makeStats = () => ({
    recordings: 0,
    recordMs: 0,
    paths: 0,
    hits: 0,
    misses: 0,
    entries: 0,
  });
  const stats = { ...makeStats(), heads: 0 };
  if (loops) stats.pixel = makeStats();
  for (const [pc, entry] of jit.cache) {
    if (
      entry.codeRegion?.memory !== jit.options.code ||
      !routes.has(pc) ||
      !writesState(entry.body, writes.entryState)
    )
      continue;
    const ordinary = routes.get(pc);
    const fallback =
      typeof ordinary === 'function'
        ? ordinary
        : (f, end) => ordinary.step(f, end, ordinary.nextPc);
    function createTier(repeat, counters) {
      const paths = [];
      let misses = 0,
        nextSample = 1,
        recordings = 0;
      return (frame, limit) => {
        let rounds = 0;
        for (const run of paths) {
          rounds = run(frame, limit);
          if (rounds) break;
        }
        if (!rounds) {
          misses++;
          // The optional model predicate admits samples. Replay guards every branch.
          if (
            misses >= nextSample &&
            recordings < policy.maxRecordings &&
            paths.length < policy.maxPaths &&
            (!loops || indexSlot === undefined || frame.states[indexSlot] === writes.when.equals) &&
            admitSample(frame.time)
          ) {
            recordings++;
            counters.recordings++;
            nextSample = misses + Math.min(2 ** (recordings - 1), policy.reviewCalls);
            const started = globalThis.performance.now();
            try {
              const run = recordWritePath(recordingJit, frame, pc, repeat, policy);
              rounds = run(frame, limit);
              if (rounds) {
                paths.push(run);
                counters.paths++;
              }
            } catch (error) {
              if (error !== decline) throw error;
            } finally {
              counters.recordMs += globalThis.performance.now() - started;
            }
          }
        }
        if (rounds) {
          counters.entries++;
          counters.hits += rounds;
        } else counters.misses++;
        return rounds;
      };
    }
    const pixel = createTier(false, loops ? stats.pixel : stats);
    const repeat = loops ? createTier(true, stats) : undefined;
    stats.heads++;
    routes.set(pc, (f, end, at) => {
      if (
        jit.directStale ||
        jit.revision !== revision ||
        jit.instance.codeVersion(jit.options.code) !== version ||
        f.states[services] ||
        f.resume ||
        f.stopAfterInstruction ||
        f.publishPending ||
        !board.boundaryIsClean() ||
        !board.canContinueDirect(jit, f.time)
      )
        return fallback(f, end, at);
      let limit = Math.min(end, board.events.time, f.time + board.cpuQuantum);
      if (f.states[active]) limit = Math.min(limit, f.time + (f.states[tick] - f.states[pending]));
      if (repeat?.(f, limit) || pixel(f, limit)) return f.states[pcSlot];
      return fallback(f, end, at);
    });
  }
  return stats;
}
