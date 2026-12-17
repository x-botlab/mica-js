import type { DirectJitFrame, DirectJitSession } from '@mica-js/compiler';
import type { JitRuntimeHost } from './jit';
import type { PollLoops } from './poll-loops';
import type { DirectJitLayout, Jit } from './state';
import { decline, recordLoopPath } from './direct-trace.mjs';
import { hasActiveDirectBatchMember } from './jit/direct-batch';

type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;

interface HotHeadEntry {
  lease: Lease;
  promoted: boolean;
  readonly installedAt: number;
  lastHitAt: number;
}

export function hotLoopsFor(
  board: JitRuntimeHost,
  jit: Jit,
  layout: DirectJitLayout,
): HotLoops | undefined {
  if (
    board.execution !== 'throughput' ||
    board.jits.length !== 1 ||
    board.cpuCores.length !== 0 ||
    jit.options.beforeInstruction
  )
    return undefined;
  return new HotLoops(
    board,
    jit,
    layout.states.get(jit.options.pc)!,
    jit.traceHints?.timing?.blocked ? layout.states.get(jit.traceHints.timing.blocked) : undefined,
  );
}

/** Automatic hot-loop tracer for multi-block compute and write loops proven from IR. */
export class HotLoops {
  nextSample = 0;
  readonly stats = { recordings: 0, promoted: 0, retired: 0, rounds: 0 };
  private previous: number | undefined;
  private readonly heads = new Map<number, HotHeadEntry>();
  private readonly retryAt = new Map<number, number>();
  private revision = -1;
  private nextRefill = 0;
  private budget = 0;
  private suspendedByWriteLoops = false;
  private phaseBreakAt = Infinity;
  private nextPhaseBreak = 0;
  private phaseBreakNudges = 0;

  constructor(
    private readonly board: JitRuntimeHost,
    private readonly jit: Jit,
    private readonly pcSlot: number,
    private readonly blockedSlot: number | undefined,
  ) {}

  private hasPromoted(): boolean {
    const reviewCutoff = this.board.time - this.board.directTracePolicy.reviewPs;
    for (const entry of this.heads.values()) {
      if (entry.promoted && entry.lease.active && entry.lastHitAt > reviewCutoff) return true;
    }
    return false;
  }

  sampleDeadline(now: number): number {
    if (this.suspendedByWriteLoops || this.hasPromoted() || this.phaseBreakAt === Infinity) {
      return Infinity;
    }
    return this.phaseBreakAt > now ? this.phaseBreakAt : now + 1;
  }

  setSuspendedByWriteLoops(suspended: boolean): void {
    this.suspendedByWriteLoops = suspended;
    if (!suspended) return;
    this.phaseBreakAt = Infinity;
    this.phaseBreakNudges = 0;
    for (const entry of this.heads.values()) entry.lease.dispose();
    this.heads.clear();
  }

  sample(
    session: DirectJitSession,
    frame: DirectJitFrame,
    elapsedPs: number,
    pollLoops?: PollLoops,
  ): boolean {
    const { board, jit } = this;
    const pc = frame.states[this.pcSlot] as number;
    this.nextSample = board.time + 1;
    if (jit.cache.get(pc)?.codeRegion?.memory !== jit.options.code || !session.has(pc)) {
      if (this.phaseBreakAt !== Infinity && board.time >= this.phaseBreakAt) {
        if (this.phaseBreakNudges < 4) {
          this.phaseBreakNudges++;
          this.phaseBreakAt = board.time + 1;
        } else {
          this.phaseBreakAt = Infinity;
          this.phaseBreakNudges = 0;
        }
      }
      return false;
    }
    const policy = board.directTracePolicy;
    const fromPhaseBreak = this.phaseBreakAt !== Infinity && board.time >= this.phaseBreakAt;
    if (fromPhaseBreak) {
      this.phaseBreakAt = Infinity;
      this.phaseBreakNudges = 0;
    }
    this.nextSample = board.time + policy.samplePs;
    if (this.suspendedByWriteLoops) return true;
    if (this.revision !== jit.revision) {
      this.retryAt.clear();
      this.revision = jit.revision;
    }
    if (hasActiveDirectBatchMember(jit, pc)) {
      this.previous = undefined;
      return true;
    }
    let expiredSamePc = false;
    for (const [head, entry] of this.heads) {
      if (!entry.lease.active) {
        this.heads.delete(head);
      } else if (!entry.promoted && entry.installedAt + policy.samplePs <= board.time) {
        if (head === pc) expiredSamePc = true;
        entry.lease.dispose();
        this.heads.delete(head);
      }
    }
    const previous = this.previous;
    this.previous = pc;
    const armPhaseBreak = (): void => {
      if (
        !fromPhaseBreak &&
        !this.hasPromoted() &&
        policy.samplePs >= 1_000_000 &&
        board.time >= this.nextPhaseBreak
      ) {
        const offPhase = board.time + Math.max(1, Math.round(policy.samplePs * 0.37));
        this.phaseBreakAt = offPhase;
        this.nextSample = offPhase;
        this.phaseBreakNudges = 0;
        this.nextPhaseBreak = board.time + policy.reviewPs;
      }
    };
    if (!this.heads.has(pc) && this.heads.size >= policy.maxPollingHeads) {
      const reviewCutoff = board.time - policy.reviewPs;
      let evictHead: number | undefined;
      let evictEntry: HotHeadEntry | undefined;
      for (const [head, entry] of this.heads) {
        if (
          entry.lastHitAt <= reviewCutoff &&
          (!evictEntry || entry.lastHitAt < evictEntry.lastHitAt)
        ) {
          evictHead = head;
          evictEntry = entry;
        }
      }
      if (evictHead !== undefined && evictEntry) {
        evictEntry.lease.dispose();
        this.heads.delete(evictHead);
      }
    }
    if (this.heads.has(pc) || this.heads.size >= policy.maxPollingHeads) {
      if (pc === previous) armPhaseBreak();
      return true;
    }
    if ((this.retryAt.get(pc) ?? 0) > board.time) {
      if (pc === previous) armPhaseBreak();
      return true;
    }
    if (pollLoops?.hasHead(pc)) {
      if (pc === previous) armPhaseBreak();
      return true;
    }
    if (pc === previous && pollLoops && !pollLoops.isCoolingDown(pc, board.time)) {
      armPhaseBreak();
      return true;
    }
    if (pc === previous && expiredSamePc) {
      armPhaseBreak();
      return true;
    }
    if (
      !fromPhaseBreak &&
      elapsedPs * 2 < policy.samplePs &&
      !(previous !== undefined && Math.abs(pc - previous) <= 256)
    )
      return true;
    if (board.time >= this.nextRefill) {
      this.nextRefill = board.time + policy.refillPs;
      this.budget = policy.recordingBudget;
    }
    if (!this.budget) return true;
    this.budget--;
    this.probe(session, pc);
    return true;
  }

  private probe(session: DirectJitSession, pc: number): void {
    const { board, jit } = this;
    const policy = board.directTracePolicy;
    const revision = jit.revision;
    const version = jit.instance.codeVersion(jit.options.code);
    const paths: ReturnType<typeof recordLoopPath>[] = [];
    const maxPaths = Math.min(4, policy.maxPaths);
    let recordings = 0;
    let misses = 0;
    let nextRecordMisses = 4;
    let calls = 0;
    let eligible = 0;
    let completedRounds = 0;
    let hitEntries = 0;
    let promoted = false;
    let lease: Lease | undefined;
    const headEntry: HotHeadEntry = {
      lease: undefined!,
      promoted: false,
      installedAt: board.time,
      lastHitAt: board.time,
    };

    const retire = (cooldown = true) => {
      lease?.dispose();
      this.heads.delete(pc);
      if (promoted) this.stats.retired++;
      if (cooldown) this.retryAt.set(pc, board.time + policy.retryPs);
    };

    const reviewCall = (): boolean => {
      if (++calls !== policy.reviewCalls) return false;
      if (
        eligible < policy.hotVisits ||
        completedRounds * policy.callsPerRound < calls ||
        completedRounds < policy.minRoundsPerHit * hitEntries
      ) {
        retire();
        return true;
      }
      calls = 0;
      completedRounds = 0;
      eligible = 0;
      hitEntries = 0;
      return false;
    };

    const finishHit = (rounds: number, frame: DirectJitFrame): number | undefined => {
      misses = 0;
      headEntry.lastHitAt = frame.time;
      completedRounds += rounds;
      hitEntries++;
      this.stats.rounds += rounds;
      if (!promoted) {
        promoted = true;
        headEntry.promoted = true;
        this.stats.promoted++;
        lease?.dispose();
        lease = session.installTrace(pc, attempt, true) ?? session.installTrace(pc, attempt);
        if (lease) {
          headEntry.lease = lease;
          this.heads.set(pc, headEntry);
        } else {
          this.heads.delete(pc);
        }
      }
      reviewCall();
      return pc;
    };

    const attempt = (frame: DirectJitFrame, end: number): number | undefined => {
      if (
        jit.directStale ||
        revision !== jit.revision ||
        version !== jit.instance.codeVersion(jit.options.code)
      ) {
        retire(false);
        return undefined;
      }
      if (
        (this.blockedSlot !== undefined && frame.states[this.blockedSlot]) ||
        frame.resume ||
        frame.stopAfterInstruction ||
        frame.publishPending ||
        frame.fusedPending ||
        !board.boundaryIsClean() ||
        !board.canContinueDirect(jit, frame.time)
      ) {
        if (promoted) reviewCall();
        return undefined;
      }
      eligible++;
      const limit = Math.min(end, board.events.time, frame.time + board.cpuQuantum);
      if (paths.length === 0) {
        recordings++;
        this.stats.recordings++;
        let initial: ReturnType<typeof recordLoopPath>;
        try {
          initial = recordLoopPath(jit, frame, pc, policy);
        } catch (cause) {
          if (cause !== decline) throw cause;
          retire();
          return undefined;
        }
        const rounds = initial(frame, limit);
        if (rounds < policy.minRoundsPerHit) {
          retire();
          return undefined;
        }
        paths.push(initial);
        return finishHit(rounds, frame);
      }
      for (let i = 0; i < paths.length; i++) {
        const candidate = paths[i]!;
        const rounds = candidate(frame, limit);
        if (rounds >= 1) {
          if (i > 0) {
            paths.splice(i, 1);
            paths.unshift(candidate);
          }
          return finishHit(rounds, frame);
        }
      }
      misses++;
      if (
        paths.length < maxPaths &&
        recordings < policy.maxRecordings &&
        misses >= nextRecordMisses
      ) {
        recordings++;
        this.stats.recordings++;
        nextRecordMisses =
          misses + Math.min(policy.maxRetryVisits, (1 << Math.min(recordings, 10)) * 2);
        try {
          const alt = recordLoopPath(jit, frame, pc, policy);
          const rounds = alt(frame, limit);
          if (rounds >= policy.minRoundsPerHit) {
            paths.unshift(alt);
            return finishHit(rounds, frame);
          }
        } catch (cause) {
          if (cause !== decline) throw cause;
        }
      }
      reviewCall();
      return undefined;
    };

    lease = session.installTrace(pc, attempt);
    if (lease) {
      headEntry.lease = lease;
      this.heads.set(pc, headEntry);
    }
  }
}
