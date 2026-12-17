import type { ExecutionSignal } from '@mica-js/compiler';
import type { Jit } from '../state';
import type { JitTemplate, JitTemplateDecoder, JitTemplateHost } from '../../types';
import { acceptSync } from '../errors';
import { borrowedBytesView, dataObject, finite } from '../../values';
import { time } from '../execution';
import { type JitRuntimeHost, directStats } from './stats';
import {
  codeRegionFor,
  directAdmitted,
  effectiveDelays,
  effectivePolling,
  ensureMetadataForPc,
} from './marks';
import { jitSignal, translateBlock } from './polling';

const MAX_DECODED_TEMPLATES = 4096;

const MAX_TEMPLATE_SEQUENCE = 64;

const TEMPLATE_PROMOTIONS_PER_ADVANCE = 4;

interface TemplateEntry {
  readonly block: JitTemplate | undefined;
  readonly generation: number;
  count: number;
}

interface TemplateRegistration {
  readonly decode: JitTemplateDecoder;
  readonly entries: Map<number, TemplateEntry>;
  readonly host: JitTemplateHost;
  active: boolean;
  wrote: boolean;
  promotionHorizon: number;
  promotionsLeft: number;
}

const templateRegistrations = new WeakMap<Jit, TemplateRegistration>();

export function hasJitTemplates(jit: Jit): boolean {
  return templateRegistrations.has(jit);
}

export function installJitTemplates(jit: Jit, decode: JitTemplateDecoder): void {
  if (typeof decode !== 'function' || templateRegistrations.has(jit))
    throw new TypeError('Expected one JIT template decoder');
  const registered: TemplateRegistration = {
    decode,
    entries: new Map(),
    active: false,
    wrote: false,
    promotionHorizon: -1,
    promotionsLeft: 0,
    host: Object.freeze<JitTemplateHost>({
      read(name) {
        assertActive(registered);
        return jit.host.read('state', name);
      },
      write(name, value) {
        assertActive(registered);
        registered.wrote = true;
        jit.host.write(name, value);
      },
      call(name, args) {
        assertActive(registered);
        registered.wrote = true;
        const result = jit.host.call(name, args).next();
        if (!result.done) throw new TypeError('JIT template call suspended');
        return result.value;
      },
    }),
  };
  templateRegistrations.set(jit, registered);
}

function assertActive(registration: TemplateRegistration): void {
  if (!registration.active) throw new TypeError('Expired JIT template host');
}

// Re-enter the existing completion path after the same elapse signal as BlockIR.
function* finishTemplate(): Generator<ExecutionSignal, void, unknown> {}

function tryJitTemplate(board: JitRuntimeHost, jit: Jit, pc: number): number | undefined {
  const registration = templateRegistrations.get(jit);
  if (
    registration === undefined ||
    effectiveDelays(jit).has(pc) ||
    effectivePolling(jit).has(pc) ||
    board.jits.length !== 1 ||
    board.cpuCores.length !== 0
  )
    return;

  let entry = registration.entries.get(pc);
  if (jit.cache.has(pc) && entry?.block?.resident !== true) return;
  const region = codeRegionFor(jit, pc);
  const memory = region?.memory ?? jit.options.code;
  const generation = jit.instance.codeVersion(memory);
  if (entry?.generation !== generation) {
    const source = jit.instance.memory(memory);
    const bytes = region === undefined ? source : source.subarray(0, region.size);
    const previous = board.phase;
    let valid = true;
    const borrowed = borrowedBytesView(bytes, () => {
      if (!valid) throw board.error('OBJECT_DISPOSED', 'Template code view expired', jit.instance);
    });
    const code = borrowed.view;
    board.phase = 'translate';
    try {
      const block = registration.decode({
        pc,
        code,
        codeBase: region?.base ?? 0,
        codeVersion: generation,
      });
      acceptSync(block);
      if (block !== undefined) {
        dataObject(block, ['run', 'resident']);
        if (
          typeof block.run !== 'function' ||
          (Object.hasOwn(block, 'resident') && typeof block.resident !== 'boolean')
        )
          throw new TypeError('Invalid JIT template');
      }
      entry = {
        block:
          block === undefined ? undefined : { run: block.run, resident: block.resident === true },
        generation,
        count: 0,
      };
      if (registration.entries.size >= MAX_DECODED_TEMPLATES && !registration.entries.has(pc))
        registration.entries.delete(registration.entries.keys().next().value!);
      registration.entries.set(pc, entry);
    } catch (cause) {
      throw board.wrap(cause, 'JIT_FAILED', 'translate', jit.instance);
    } finally {
      valid = false;
      borrowed.revoke();
      board.phase = previous;
    }
  }
  if (entry.block === undefined) return;
  const promoteAfter = jit.options.directTier?.promoteAfter ?? 32;
  if (!entry.block.resident && entry.count >= promoteAfter) {
    // Limit new template promotions per host advance. The selected route still
    // passes normal translation, binding and Direct admission before promotion.
    if (registration.promotionHorizon !== board.executionEnd) {
      registration.promotionHorizon = board.executionEnd;
      registration.promotionsLeft = TEMPLATE_PROMOTIONS_PER_ADVANCE;
    }
    if (registration.promotionsLeft > 0) {
      registration.promotionsLeft--;
      const [instruction] = translateBlock(board, jit, pc);
      if (
        jit.options.directTier !== undefined &&
        instruction !== undefined &&
        directAdmitted(jit, instruction)
      ) {
        jit.promotions.set(pc, {
          count: promoteAfter - 1,
          state: 'generic',
          body: instruction.body,
          nextPc: instruction.nextPc,
          codeVersion: instruction.codeVersion,
        });
      }
      return;
    }
  }

  registration.active = true;
  registration.wrote = false;
  let elapsed: number | undefined;
  try {
    elapsed = entry.block.run(registration.host);
    if (elapsed === undefined) {
      if (registration.wrote) throw new TypeError('JIT template declined after writing');
      return;
    }
  } finally {
    registration.active = false;
  }
  if (!entry.block.resident && entry.count < promoteAfter) entry.count++;
  if (board.checkpointDiagnostics) directStats(jit).templateExecutions++;
  jit.currentPc = pc;
  return time(elapsed);
}

export function runTemplateSequence(board: JitRuntimeHost, jit: Jit, startPc: number): boolean {
  let duration = tryJitTemplate(board, jit, startPc);
  if (duration === undefined) return false;
  const limit = Math.min(board.executionEnd, board.time + board.cpuQuantum);
  const canChain = jit.options.beforeInstruction === undefined;
  for (let remaining = MAX_TEMPLATE_SEQUENCE; ; remaining--) {
    if (duration !== 0) {
      const due = time(board.time + duration);
      // A settlement may introduce an event at the same time as the CPU wake.
      // Keep the normal queued wake whenever a settlement can have effects.
      if (
        !canChain ||
        due >= limit ||
        !board.boundaryIsClean() ||
        !board.canContinueDirect(jit, due)
      ) {
        jit.execution = finishTemplate();
        return jitSignal(board, jit, { kind: 'elapse', duration });
      }
      board.boundary('jitSignal');
      board.time = due;
    }
    board.boundary('runJit');
    if (
      !canChain ||
      remaining === 1 ||
      board.time >= limit ||
      !board.canContinueDirect(jit, board.time)
    )
      break;
    const pc = finite(jit.instance.states.get(jit.options.pc), 'pc');
    if (jit.metadata !== undefined) ensureMetadataForPc(board, jit, pc);
    duration = tryJitTemplate(board, jit, pc);
    if (duration === undefined) break;
  }
  board.queueJit(jit);
  return true;
}
