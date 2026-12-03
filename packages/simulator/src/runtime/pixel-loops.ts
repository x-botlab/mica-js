import type { DirectJitFrame, DirectJitSession } from '@mica-js/compiler';
import type { RegionIR } from '@mica-js/device-model';
import type { JitRuntimeHost } from './jit';
import type { DirectJitLayout, Jit, JitInstruction } from './state';
import { decline, recordPixelPath, writesChipSelect } from './direct-trace.mjs';

type Trace = (frame: DirectJitFrame, limit: number) => number;
type Lease = NonNullable<ReturnType<DirectJitSession['installTrace']>>;

// Sample guest activity, not wall clock or the number of host runUntil calls.
const REVIEW_INTERVAL = 25_000_000_000; // 25 ms
const SAMPLE_INTERVAL = 5_000_000_000; // 5 ms
// Two busy reviews separate a sustained stream from an occasional short UI refresh.
const BUSY_STORES = 4096;
const WINDOW = 4096;
const HOT_VISITS = 64;
const MAX_RECORDINGS = 48;
const MAX_PATHS = 10;

export function pixelLoopsFor(
  board: JitRuntimeHost,
  jit: Jit,
  layout: DirectJitLayout,
): PixelLoops | undefined {
  if (
    board.execution !== 'throughput' ||
    board.jits.length !== 1 ||
    jit.options.beforeInstruction ||
    jit.model.name !== 'Ct117eM4' ||
    jit.options.pc !== 'pc' ||
    !layout.memories.has('gram') ||
    !['tickPs', 'tickActive', 'pendingPs', 'cpuCyclePs', 'fusedWire18'].every((name) =>
      layout.states.has(name),
    )
  )
    return undefined;
  const index = layout.states.get('index'),
    services = layout.states.get('serviceMask');
  const stores = layout.states.get('fusedGramStores');
  if (index === undefined || services === undefined || stores === undefined) return undefined;
  return new PixelLoops(board, jit, index, services, stores);
}

/** Instance-local CT117E LCD trace policy. The recorder proves all effects from translated IR. */
class PixelLoops {
  nextReview = 0;
  private stores = 0;
  private busyReviews = 0;
  private quietReviews = 0;
  private probing = false;
  private readonly chipSelectWrites = new WeakMap<RegionIR, boolean>();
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
    private readonly indexSlot: number,
    private readonly serviceSlot: number,
    private readonly storeSlot: number,
  ) {}

  hasHead(instructions: readonly JitInstruction[]): boolean {
    return instructions.some((entry) => this.isHead(entry));
  }

  review(session: DirectJitSession, frame: DirectJitFrame): void {
    this.nextReview = this.board.time + REVIEW_INTERVAL;
    const stores = frame.states[this.storeSlot];
    if (typeof stores !== 'number') return;
    const produced = stores - this.stores;
    this.stores = stores;
    if (produced < BUSY_STORES) {
      this.busyReviews = 0;
      if (this.probing && ++this.quietReviews >= 2) {
        for (const head of this.heads.values()) head.lease?.dispose();
        this.probing = false;
      }
      return;
    }
    this.quietReviews = 0;
    if (!this.probing && ++this.busyReviews < 2) return;
    this.probing = true;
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
    const cached = this.chipSelectWrites.get(body);
    if (cached !== undefined) return cached;
    const writes = writesChipSelect(body);
    this.chipSelectWrites.set(body, writes);
    return writes;
  }

  private probe(session: DirectJitSession, pc: number, retire: () => void): Lease | undefined {
    const { jit, board } = this;
    const revision = jit.revision,
      version = this.version;
    const paths: Trace[] = [];
    let visits = 0,
      nextSample = HOT_VISITS,
      recordings = 0;
    let calls = 0,
      pixels = 0,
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
    const tryPixelLoop = (frame: DirectJitFrame, end: number): number => {
      if (
        frame.states[this.indexSlot] !== 0x22 ||
        frame.states[this.serviceSlot] ||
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
      if (++visits < nextSample || recordings >= MAX_RECORDINGS || paths.length >= MAX_PATHS)
        return 0;
      // Ignore isolated writes. A burst has to reach this head 64 times in a guest millisecond.
      if (recordings === 0 && frame.time - firstVisit > 1_000_000_000) {
        visits = 0;
        firstVisit = frame.time;
        return 0;
      }
      bursts++;
      if (frame.time >= this.nextRefill) {
        this.nextRefill = frame.time + SAMPLE_INTERVAL;
        this.budget = 4;
      }
      if (!this.budget) return 0;
      this.budget--;
      recordings++;
      stats.recordings++;
      // Space failures apart and avoid sampling the same phase of a power-of-two loop.
      nextSample = visits + Math.min(1021, 2 ** Math.min(recordings, 10) - 1);
      try {
        const path = recordPixelPath(jit, frame, pc, true);
        const rounds = path(frame, limit);
        if (rounds >= 2) {
          paths.push(path);
          stats.promoted++;
        }
        return rounds;
      } catch (cause) {
        if (cause !== decline) throw cause;
        return 0;
      }
    };
    const lease = session.installTrace(pc, (frame, end) => {
      if (
        jit.directStale ||
        revision !== jit.revision ||
        version !== jit.instance.codeVersion(jit.options.code)
      ) {
        lease?.dispose();
        return undefined;
      }
      const rounds = tryPixelLoop(frame, end);
      if (rounds) {
        pixels += rounds;
        stats.rounds += rounds;
        hitEntries++;
      }
      if (++calls === WINDOW) {
        // Keep a path only when it folds multiple pixels per hit and covers enough calls
        // to repay the probes on ordinary exits. A cold head returns to its native route.
        if (
          eligible < HOT_VISITS ||
          (!recordings && !bursts) ||
          (recordings >= 16 && (pixels < calls / 4 || pixels < 2 * hitEntries))
        )
          retireHead();
        calls = 0;
        pixels = 0;
        eligible = 0;
        bursts = 0;
        hitEntries = 0;
      }
      return rounds ? pc : undefined;
    });
    return lease;
  }
}
