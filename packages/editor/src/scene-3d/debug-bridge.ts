import type { TimePs } from '@mica-js/core';
import { Emitter, type Disposable } from '@mica-js/core/lifecycle';
import type {
  DebugResetOptions,
  DebugStepOptions,
  DebugStopEvent,
  DebugTargetDescriptor,
  IWorkbenchDebugService,
  MachineBreakpoint,
} from '@mica-js/sdk/fused';

export interface Scene3DDebugBridge {
  readonly service: IWorkbenchDebugService;
  attach(debug: IWorkbenchDebugService | undefined): void;
  detach(): void;
  dispose(): void;
}

const EMPTY_TARGETS: readonly DebugTargetDescriptor[] = Object.freeze([]);

function debugError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'Scene3DDebugError', code });
}

/**
 * Bridges `Scene3DWorkbench.debug` to the active `Scene3DRun.debug` (RFC 0034).
 *
 * In edit mode (detached), `getTargets()` returns `[]` and async debug operations reject with
 * `debug/unavailable-state`. When a run does not provide `debug`, async operations reject with
 * `debug/unsupported-capability`. Returning to edit mode or disposing rejects any in-flight call
 * with `debug/disconnected` and emits `onDidChangeTargets([])` when targets were active.
 */
export function createScene3DDebugBridge(): Scene3DDebugBridge {
  const targets = new Emitter<readonly DebugTargetDescriptor[]>();
  const stop = new Emitter<DebugStopEvent>();
  const continued = new Emitter<{ readonly simTime: TimePs }>();
  const inFlight = new Set<(err: Error) => void>();
  let subscriptions: Disposable[] = [];
  let inRun = false;
  let active: IWorkbenchDebugService | undefined;
  let lastEmitted: readonly DebugTargetDescriptor[] = EMPTY_TARGETS;
  let disposed = false;

  function abortInFlight(message: string): void {
    const err = debugError('debug/disconnected', message);
    for (const abort of [...inFlight]) abort(err);
    inFlight.clear();
  }

  function clearSubscriptions(): void {
    for (const sub of subscriptions.splice(0)) sub.dispose();
  }

  function emitTargets(next: readonly DebugTargetDescriptor[]): void {
    lastEmitted = next;
    targets.fire(next);
  }

  function trackCall<T>(invoke: (debug: IWorkbenchDebugService) => Promise<T>): Promise<T> {
    if (disposed) {
      return Promise.reject(debugError('debug/disconnected', 'Workbench is disposed.'));
    }
    if (!inRun) {
      return Promise.reject(debugError('debug/unavailable-state', 'Debugging requires run mode.'));
    }
    const debug = active;
    if (debug === undefined) {
      return Promise.reject(
        debugError('debug/unsupported-capability', 'Active backend does not support debugging.'),
      );
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const abort = (err: Error): void => {
        if (settled) return;
        settled = true;
        inFlight.delete(abort);
        reject(err);
      };
      inFlight.add(abort);
      Promise.resolve()
        .then(() => invoke(debug))
        .then(
          (value) => {
            if (settled) return;
            settled = true;
            inFlight.delete(abort);
            resolve(value);
          },
          (cause: unknown) => {
            if (settled) return;
            settled = true;
            inFlight.delete(abort);
            reject(cause);
          },
        );
    });
  }

  const service: IWorkbenchDebugService = {
    getTargets: () =>
      disposed || !inRun || active === undefined ? EMPTY_TARGETS : active.getTargets(),
    onDidChangeTargets: targets.event,
    onDidStop: stop.event,
    onDidContinue: continued.event,
    setBreakpoints: (instanceId: string, breakpoints: readonly MachineBreakpoint[]) =>
      trackCall((debug) => debug.setBreakpoints(instanceId, breakpoints)),
    setExceptionBreakpoints: (instanceId: string, filters: readonly string[]) =>
      trackCall((debug) => debug.setExceptionBreakpoints(instanceId, filters)),
    pause: () => trackCall((debug) => debug.pause()),
    continue: () => trackCall((debug) => debug.continue()),
    stepInstruction: (instanceId: string, options?: DebugStepOptions) =>
      trackCall((debug) => debug.stepInstruction(instanceId, options)),
    reset: (options?: DebugResetOptions) => trackCall((debug) => debug.reset(options)),
    getExecutionState: (instanceId: string) =>
      trackCall((debug) => debug.getExecutionState(instanceId)),
    readRegisters: (instanceId: string, groupId?: string) =>
      trackCall((debug) => debug.readRegisters(instanceId, groupId)),
    readMemory: (instanceId: string, addressSpace: string, address: number, length: number) =>
      trackCall((debug) => debug.readMemory(instanceId, addressSpace, address, length)),
    disassemble: (instanceId: string, address: number, count: number) =>
      trackCall((debug) => debug.disassemble(instanceId, address, count)),
  };

  return {
    service,
    attach(debug: IWorkbenchDebugService | undefined): void {
      if (disposed) return;
      if (inRun && active === debug) return;
      if (inRun) {
        clearSubscriptions();
        abortInFlight('Debug session replaced.');
      }
      inRun = true;
      active = debug;
      if (debug === undefined) {
        if (lastEmitted.length > 0) emitTargets(EMPTY_TARGETS);
        return;
      }
      subscriptions = [
        debug.onDidChangeTargets((next) => {
          if (disposed || !inRun || active !== debug) return;
          emitTargets(next);
        }),
        debug.onDidStop((event) => {
          if (disposed || !inRun || active !== debug) return;
          stop.fire(event);
        }),
        debug.onDidContinue((event) => {
          if (disposed || !inRun || active !== debug) return;
          continued.fire(event);
        }),
      ];
      const current = debug.getTargets();
      if (current.length > 0) {
        emitTargets(current);
      } else if (lastEmitted.length > 0) {
        emitTargets(EMPTY_TARGETS);
      }
    },
    detach(): void {
      const wasInRun = inRun;
      inRun = false;
      active = undefined;
      clearSubscriptions();
      if (wasInRun) {
        abortInFlight('Debug session disconnected.');
      }
      if (lastEmitted.length > 0) {
        emitTargets(EMPTY_TARGETS);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      inRun = false;
      active = undefined;
      clearSubscriptions();
      abortInFlight('Workbench is disposed.');
      if (lastEmitted.length > 0) {
        emitTargets(EMPTY_TARGETS);
      }
      targets.dispose();
      stop.dispose();
      continued.dispose();
    },
  };
}
