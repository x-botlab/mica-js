import type { DirectJitFrame, DirectJitSession } from '@mica-js/compiler';
import type { JitRuntimeHost } from './jit';
import type { Jit } from './state';
import { decline, recordPollingPath } from './direct-trace.mjs';
import { hasActiveDirectBatchMember } from './jit/direct-batch';

type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;

export class PollLoops {
  nextSample = 0;
  readonly stats = { recordings: 0, rounds: 0 };
  private previous: number | undefined;
  private readonly heads = new Map<number, Lease>();
  private readonly retryAt = new Map<number, number>();
  private revision = -1;

  constructor(
    private readonly board: JitRuntimeHost,
    private readonly jit: Jit,
    private readonly pcSlot: number,
  ) {}

  hasHead(pc: number): boolean {
    return this.heads.get(pc)?.active === true;
  }

  isCoolingDown(pc: number, time: number): boolean {
    return (this.retryAt.get(pc) ?? 0) > time;
  }

  sample(session: DirectJitSession, frame: DirectJitFrame): void {
    const { board, jit } = this;
    const pc = frame.states[this.pcSlot] as number;
    // A periodic peripheral service can fall on every sampling tick. Take the
    // next guest-code entry in that case, irrespective of the host step size.
    this.nextSample = board.time + 1;
    if (jit.cache.get(pc)?.codeRegion?.memory !== jit.options.code || !session.has(pc)) return;
    this.nextSample = board.time + board.directTracePolicy.samplePs;
    if (this.revision !== jit.revision) {
      this.retryAt.clear();
      this.revision = jit.revision;
    }
    if (hasActiveDirectBatchMember(jit, pc)) {
      this.previous = undefined;
      return;
    }
    const previous = this.previous;
    this.previous = pc;
    if (pc !== previous || (this.retryAt.get(pc) ?? 0) > board.time) return;
    for (const [head, lease] of this.heads) if (!lease.active) this.heads.delete(head);
    if (this.heads.has(pc) || this.heads.size >= board.directTracePolicy.maxPollingHeads) return;
    this.probe(session, pc);
  }

  private probe(session: DirectJitSession, pc: number): void {
    const { board, jit } = this;
    const revision = jit.revision;
    const version = jit.instance.codeVersion(jit.options.code);
    let path: ReturnType<typeof recordPollingPath> | undefined;
    let misses = 0;
    let promoted = false;
    let lease: Lease | undefined;
    const attempt = (frame: DirectJitFrame, end: number): number | undefined => {
      if (
        jit.directStale ||
        revision !== jit.revision ||
        version !== jit.instance.codeVersion(jit.options.code)
      ) {
        lease?.dispose();
        return;
      }
      if (
        frame.resume ||
        frame.stopAfterInstruction ||
        frame.publishPending ||
        frame.fusedPending ||
        !board.boundaryIsClean() ||
        !board.canContinueDirect(jit, frame.time)
      )
        return;
      if (!path) {
        this.stats.recordings++;
        try {
          path = recordPollingPath(jit, frame, pc, board.directTracePolicy);
        } catch (cause) {
          if (cause !== decline) throw cause;
        }
      }
      const rounds = path?.(frame, Math.min(end, board.events.time)) ?? 0;
      if (rounds) {
        misses = 0;
        this.stats.rounds += rounds;
        // Ordinary dispatch first proves a fold. Only then pay to intercept
        // internal shard back edges, including the first quiet round after an IRQ.
        if (!promoted) {
          promoted = true;
          lease?.dispose();
          lease = session.installTrace(pc, attempt, true) ?? session.installTrace(pc, attempt);
          if (lease) this.heads.set(pc, lease);
        }
        return pc;
      }
      if (!path || ++misses >= board.directTracePolicy.missLimit) {
        lease?.dispose();
        this.retryAt.set(pc, frame.time + board.directTracePolicy.retryPs);
      }
    };
    lease = session.installTrace(pc, attempt);
    if (lease) this.heads.set(pc, lease);
  }
}
