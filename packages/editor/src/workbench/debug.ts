import { Emitter } from '@mica-js/core/lifecycle';
import type { Disposable } from '@mica-js/core/lifecycle';
import type {
  DebugContinueEvent,
  DebugResetOptions,
  DebugStepOptions,
  DebugStopEvent,
  DebugTargetDescriptor,
  IWorkbenchDebugService,
  MachineBreakpoint,
} from '@mica-js/sdk/fused';
import { FusedBridgeError } from './runtime/wire';

/** Run session whose machine debug service the bridge forwards to. */
export interface IDebuggableRuntime {
  readonly debug: IWorkbenchDebugService;
}

export interface IWorkbenchDebugBridge {
  readonly service: IWorkbenchDebugService;
  attach(runtime: IDebuggableRuntime): void;
  detach(): void;
  dispose(): void;
}

const EMPTY_TARGETS: readonly DebugTargetDescriptor[] = Object.freeze([]);

/**
 * Bridges `workbench.debug` to the currently mounted run-session {@link IDebuggableRuntime}.
 *
 * In edit mode (detached), `getTargets()` returns `[]` and async debug operations reject with
 * `debug/unavailable-state`. Returning to edit mode or disposing rejects any in-flight debug call
 * with `debug/disconnected` and emits `onDidChangeTargets([])` when targets were active.
 */
export function createWorkbenchDebugBridge(): IWorkbenchDebugBridge {
  const targets = new Emitter<readonly DebugTargetDescriptor[]>();
  const stop = new Emitter<DebugStopEvent>();
  const continued = new Emitter<DebugContinueEvent>();
  const inFlight = new Set<(err: Error) => void>();
  let subscriptions: Disposable[] = [];
  let active: IDebuggableRuntime | undefined;
  let lastEmitted: readonly DebugTargetDescriptor[] = EMPTY_TARGETS;
  let disposed = false;

  function abortInFlight(message: string): void {
    const err = new FusedBridgeError('debug/disconnected', message);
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

  function trackCall<T>(invoke: (runtime: IDebuggableRuntime) => Promise<T>): Promise<T> {
    if (disposed) {
      return Promise.reject(new FusedBridgeError('debug/disconnected', 'Workbench is disposed.'));
    }
    const runtime = active;
    if (runtime === undefined) {
      return Promise.reject(
        new FusedBridgeError('debug/unavailable-state', 'Debugging requires run mode.'),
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
        .then(() => invoke(runtime))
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
      disposed || active === undefined ? EMPTY_TARGETS : active.debug.getTargets(),
    onDidChangeTargets: targets.event,
    onDidStop: stop.event,
    onDidContinue: continued.event,
    setBreakpoints: (instanceId: string, breakpoints: readonly MachineBreakpoint[]) =>
      trackCall((runtime) => runtime.debug.setBreakpoints(instanceId, breakpoints)),
    setExceptionBreakpoints: (instanceId: string, filters: readonly string[]) =>
      trackCall((runtime) => runtime.debug.setExceptionBreakpoints(instanceId, filters)),
    pause: (instanceId: string) => trackCall((runtime) => runtime.debug.pause(instanceId)),
    continue: (instanceId: string) => trackCall((runtime) => runtime.debug.continue(instanceId)),
    stepInstruction: (instanceId: string, options?: DebugStepOptions) =>
      trackCall((runtime) => runtime.debug.stepInstruction(instanceId, options)),
    reset: (instanceId: string, options?: DebugResetOptions) =>
      trackCall((runtime) => runtime.debug.reset(instanceId, options)),
    getExecutionState: (instanceId: string) =>
      trackCall((runtime) => runtime.debug.getExecutionState(instanceId)),
    readRegisters: (instanceId: string, groupId?: string) =>
      trackCall((runtime) => runtime.debug.readRegisters(instanceId, groupId)),
    readMemory: (instanceId: string, addressSpace: string, address: number, length: number) =>
      trackCall((runtime) => runtime.debug.readMemory(instanceId, addressSpace, address, length)),
    disassemble: (instanceId: string, address: number, count: number) =>
      trackCall((runtime) => runtime.debug.disassemble(instanceId, address, count)),
  };

  return {
    service,
    attach(runtime: IDebuggableRuntime): void {
      if (disposed || active === runtime) return;
      if (active !== undefined) {
        clearSubscriptions();
        abortInFlight('Debug session replaced.');
      }
      active = runtime;
      subscriptions = [
        runtime.debug.onDidChangeTargets((next) => {
          if (disposed || active !== runtime) return;
          emitTargets(next);
        }),
        runtime.debug.onDidStop((event) => {
          if (disposed || active !== runtime) return;
          stop.fire(event);
        }),
        runtime.debug.onDidContinue((event) => {
          if (disposed || active !== runtime) return;
          continued.fire(event);
        }),
      ];
      const current = runtime.debug.getTargets();
      if (current.length > 0) {
        emitTargets(current);
      } else if (lastEmitted.length > 0) {
        emitTargets(EMPTY_TARGETS);
      }
    },
    detach(): void {
      const wasActive = active !== undefined;
      active = undefined;
      clearSubscriptions();
      if (wasActive) {
        abortInFlight('Debug session disconnected.');
      }
      if (lastEmitted.length > 0) {
        emitTargets(EMPTY_TARGETS);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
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
