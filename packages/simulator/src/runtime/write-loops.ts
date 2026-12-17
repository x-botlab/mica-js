import type { DirectJitFrame, DirectJitSession } from '@mica-js/compiler';
import type { RegionIR } from '@mica-js/device-model';
import type { JitRuntimeHost } from './jit';
import type { DirectJitLayout, Jit, JitInstruction } from './state';
import { decline, recordWritePath, writesState } from './direct-trace.mjs';

type Trace = (frame: DirectJitFrame, limit: number) => number;
type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;

export function writeLoopsFor(
  board: JitRuntimeHost,
  jit: Jit,
  layout: DirectJitLayout,
  onProbingChange?: (probing: boolean) => void,
): WriteLoops | undefined {
  const hints = jit.traceHints?.writes;
  if (
    !hints ||
    board.execution !== 'throughput' ||
    board.jits.length !== 1 ||
    board.cpuCores.length !== 0 ||
    jit.options.beforeInstruction
  )
    return undefined;
  return new WriteLoops(
    board,
    jit,
    hints.entryState,
    layout.states.get(hints.activity)!,
    jit.traceHints?.timing?.blocked ? layout.states.get(jit.traceHints.timing.blocked) : undefined,
    hints.when && { slot: layout.states.get(hints.when.state)!, equals: hints.when.equals },
    onProbingChange,
  );
}

/** Model-declared memory-write loops. The recorder proves all effects from translated IR. */
class WriteLoops {
  nextReview = 0;
  private stores = 0;
  private busyReviews = 0;
  private quietReviews = 0;
  private probing = false;
  private readonly entryWrites = new WeakMap<RegionIR, boolean>();
  private nextRefill = 0;
  private budget = 0;
  private revision = -1;
  private version = -1;
  private heads = new Map<number, { body: RegionIR; lease?: Lease; retired?: boolean }>();
  // Diagnostic totals, also used by the browser conformance benchmark.
  readonly stats = { recordings: 0, promoted: 0, retired: 0, rounds: 0 };

  constructor(
    private readonly board: JitRuntimeHost,
    private readonly jit: Jit,
    private readonly entryState: string,
    private readonly storeSlot: number,
    private readonly blockedSlot: number | undefined,
    private readonly when?: { slot: number; equals: number | boolean },
    private readonly onProbingChange?: (probing: boolean) => void,
  ) {}

  hasHead(instructions: readonly JitInstruction[]): boolean {
    return instructions.some((entry) => this.isHead(entry));
  }

  review(session: DirectJitSession, frame: DirectJitFrame): void {
    this.nextReview = this.board.time + this.board.directTracePolicy.reviewPs;
    const stores = frame.states[this.storeSlot];
    if (typeof stores !== 'number') return;
    const produced = stores - this.stores;
    this.stores = stores;
    if (produced < this.board.directTracePolicy.activeWrites) {
      this.busyReviews = 0;
      if (this.probing && ++this.quietReviews >= this.board.directTracePolicy.activeWindows) {
        for (const head of this.heads.values()) head.lease?.dispose();
        this.probing = false;
        this.onProbingChange?.(false);
      }
      return;
    }
    this.quietReviews = 0;
    if (!this.probing && ++this.busyReviews < this.board.directTracePolicy.activeWindows) return;
    if (!this.probing) {
      this.probing = true;
      this.onProbingChange?.(true);
    }
    const version = this.jit.instance.codeVersion(this.jit.options.code);
    if (this.version !== version || this.revision !== this.jit.revision) {
      const previous = this.heads;
      this.heads = new Map();
      for (const [pc, entry] of this.jit.cache) {
        const old = previous.get(pc);
        if (this.version === version && old?.body === entry.body) {
          this.heads.set(pc, old);
        } else if (this.isHead(entry)) {
          this.heads.set(pc, { body: entry.body });
        }
      }
      this.revision = this.jit.revision;
      this.version = version;
    }
    for (const [pc, head] of this.heads) {
      if (head.retired || head.lease?.active) continue;
      const lease = this.probe(session, pc, () => {
        head.retired = true;
      });
      if (lease) head.lease = lease;
    }
  }

  private isHead({ codeRegion, body }: JitInstruction): boolean {
    if (codeRegion?.memory !== this.jit.options.code) return false;
    const cached = this.entryWrites.get(body);
    if (cached !== undefined) return cached;
    const writes = writesState(body, this.entryState);
    this.entryWrites.set(body, writes);
    return writes;
  }

  private probe(session: DirectJitSession, pc: number, retire: () => void): Lease | undefined {
    const { jit, board } = this;
    const policy = board.directTracePolicy;
    const revision = jit.revision,
      version = this.version;
    const paths: Trace[] = [];
    let visits = 0,
      nextSample = policy.hotVisits,
      recordings = 0;
    let calls = 0,
      completedRounds = 0,
      eligible = 0;
    const stats = this.stats;
    let firstVisit: number | undefined,
      hitEntries = 0,
      bursts = 0;

    function retireHead() {
      lease?.dispose();
      retire();
      stats.retired++;
    }
    const tryWriteLoop = (frame: DirectJitFrame, end: number): number => {
      if (
        (this.blockedSlot !== undefined && frame.states[this.blockedSlot]) ||
        (this.when && frame.states[this.when.slot] !== this.when.equals) ||
        frame.resume ||
        frame.stopAfterInstruction ||
        frame.publishPending ||
        !board.boundaryIsClean() ||
        !board.canContinueDirect(jit, frame.time)
      )
        return 0;
      eligible++;
      const limit = Math.min(end, board.events.time, frame.time + board.cpuQuantum);
      for (const path of paths) {
        const rounds = path(frame, limit);
        if (rounds) return rounds;
      }
      firstVisit ??= frame.time;
      if (
        ++visits < nextSample ||
        recordings >= policy.maxRecordings ||
        paths.length >= policy.maxPaths
      )
        return 0;
      // Ignore isolated writes. Require a burst at the same head within the sampling window.
      if (recordings === 0 && frame.time - firstVisit > policy.samplePs) {
        visits = 0;
        firstVisit = frame.time;
        return 0;
      }
      bursts++;
      if (frame.time >= this.nextRefill) {
        this.nextRefill = frame.time + policy.refillPs;
        this.budget = policy.recordingBudget;
      }
      if (!this.budget) return 0;
      this.budget--;
      recordings++;
      stats.recordings++;
      // Space failures apart and avoid sampling the same phase of a power-of-two loop.
      nextSample = visits + Math.min(policy.maxRetryVisits, 2 ** recordings - 1);
      try {
        const path = recordWritePath(jit, frame, pc, true, policy);
        const rounds = path(frame, limit);
        if (rounds >= policy.minRoundsPerHit) {
          paths.push(path);
          stats.promoted++;
        }
        return rounds;
      } catch (cause) {
        if (cause !== decline) throw cause;
        return 0;
      }
    };
    const attempt = (frame: DirectJitFrame, end: number): number | undefined => {
      if (
        jit.directStale ||
        revision !== jit.revision ||
        version !== jit.instance.codeVersion(jit.options.code)
      ) {
        lease?.dispose();
        return undefined;
      }
      const rounds = tryWriteLoop(frame, end);
      if (rounds) {
        completedRounds += rounds;
        stats.rounds += rounds;
        hitEntries++;
      }
      if (++calls === policy.reviewCalls) {
        // Retire a head if the completed rounds no longer repay probing ordinary exits.
        if (
          eligible < policy.hotVisits ||
          (!recordings && !bursts) ||
          (recordings >= Math.min(policy.retireAfterRecordings, policy.maxRecordings) &&
            (completedRounds * policy.callsPerRound < calls ||
              completedRounds < policy.minRoundsPerHit * hitEntries))
        )
          retireHead();
        calls = 0;
        completedRounds = 0;
        eligible = 0;
        bursts = 0;
        hitEntries = 0;
      }
      return rounds ? pc : undefined;
    };
    const lease = session.installTrace(pc, attempt, true) ?? session.installTrace(pc, attempt);
    return lease;
  }
}
