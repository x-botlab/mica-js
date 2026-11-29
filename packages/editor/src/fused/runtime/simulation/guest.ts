/**
 * Simulation guest of the fused editor runtime (RFC 0025).
 *
 * The guest owns the production headless runtime: the document snapshot, the verified package bytes,
 * the models and the electrical solve. The editor keeps no model code on its own thread; it reaches
 * this guest through typed RPC and receives model events, state changes and diagnostics as events.
 *
 * Package bytes, host resources and firmware artifacts are pulled from host services registered on
 * the same RPC endpoint, so verification, preparation and model execution all happen here.
 */
import { timePs, toTimePs } from '@mica-js/core';
import type { TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import type { Disposable } from '@mica-js/core/lifecycle';
import { createRpc } from '@mica-js/core/rpc';
import type { RpcEndpoint } from '@mica-js/core/rpc';
import { parseFusedDocument, parseGeometry2D, parseStrictJson } from '@mica-js/document/fused';
import type {
  DeviceLock,
  DevicePropertyDescriptor,
  DeviceRegistry,
  FusedDocument,
  FusedInstance,
  PackageFiles,
  Value,
} from '@mica-js/document/fused';
import {
  createHeadlessRuntime,
  FusedPreparationError,
  openDevicePackage,
  PreparationError,
  resolveInstanceProperties,
} from '@mica-js/sdk/fused';
import type {
  ProgramSources,
  ProgramArtifact,
  ProgramFile,
  HeadlessRuntime,
  ResourceResolver,
  RuntimeDiagnostic,
  RuntimeModelEvent,
  VerifiedPackage,
} from '@mica-js/sdk/fused';
import { fusedHostResourceService, fusedSimulationService } from '../protocol';
import type {
  FusedSimulationPacing,
  IFusedInstancePresentation,
  IFusedLoadRequest,
  IFusedModelEventWire,
  IFusedPrepareRequest,
  IFusedPrepareResult,
  IFusedSessionState,
} from '../protocol';
import { decodeSource, importCode, presentationProps } from '../values';
import { FusedBridgeError, messageOf, toWireFailure, transferPresentationBytes } from '../wire';
import { createHostPackageGateway, packageLockKey } from '../packages';
import { startSimulationModelChannel } from './model-channel';
import type { IFusedSimulationModelChannel } from './model-channel';

/** Replaceable guest dependencies, so the runtime can be exercised outside a browser worker. */
export interface IFusedSimulationGuestOptions {
  /** Creates the endpoint over the startup port; tests inject a fake. */
  readonly createEndpoint?: (port: MessagePort) => RpcEndpoint;
  /**
   * Startup ports after the RPC port. The first one is the model lane (RFC 0025), the display guest
   * holds the other end of the same channel.
   */
  readonly ports?: readonly MessagePort[];
  /** Evaluates one verified package module; defaults to a blob URL plus dynamic `import()`. */
  readonly importModule?: (code: string) => Promise<unknown>;
}

/** Guest runtime plus the RPC endpoint that serves it. */
export interface IFusedSimulationGuest {
  readonly rpc: RpcEndpoint;
  dispose(): Promise<void>;
}

const IDLE: IFusedSessionState = Object.freeze({ status: 'idle', simTime: timePs(0) });
const PS_PER_MS = toTimePs(1, 'ms');
const SLICE_MS = 4;
const MAX_CATCH_UP_MS = 50;
const MAX_STEPS_PER_SLICE = 2_048;
/**
 * 首个固定步要把整段启动路径翻译成 JS，可能要数秒。长步长的首步被切成这么多份，
 * 每份之间回到事件循环：宿主可以在启动期间停止，界面也能报告进度。
 */
const BOOT_SLICES = 16;
/** 低于这个步长时首步覆盖的代码太少，切片只增加开销。 */
const BOOT_SLICE_MIN_STEP = toTimePs(1, 'ms');

interface ContinuousRun {
  wallStartMs: number;
  simStartPs: TimePs;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves the boot yield in flight, so a stop during boot does not wait for the timer. */
  waiting: (() => void) | undefined;
}

interface Session {
  readonly runtime: HeadlessRuntime;
  readonly subscriptions: Disposable[];
  readonly step: TimePs;
  readonly pacing: FusedSimulationPacing;
  run: ContinuousRun | undefined;
}

/** Starts the simulation guest on the startup port of a sandbox worker. */
export function startFusedSimulationGuest(
  port: MessagePort,
  options: IFusedSimulationGuestOptions = {},
): IFusedSimulationGuest {
  const endpoint = (options.createEndpoint ?? createRpc)(port);
  const importModule = options.importModule ?? importCode;
  const packages = createHostPackageGateway(endpoint);
  /** 已校验的器件包与已求值的模块都按发布身份缓存：同一 realm 里的下一次 load 直接复用。 */
  const openedPackages = new Map<string, Promise<VerifiedPackage>>();
  const openedModules = new Map<string, Promise<unknown>>();

  /**
   * 校验并缓存一个发布。
   *
   * 校验结论只取决于宿主交来的字节，而宿主按发布身份缓存字节，所以同一 lock 在
   * 一个 realm 里只需要校验一次。
   */
  function openVerifiedPackage(lock: DeviceLock): Promise<VerifiedPackage> {
    const key = packageLockKey(lock);
    const cached = openedPackages.get(key);
    if (cached !== undefined) return cached;
    const pending = openDevicePackage(packages, lock);
    openedPackages.set(key, pending);
    void pending.catch(() => {
      if (openedPackages.get(key) === pending) openedPackages.delete(key);
    });
    return pending;
  }

  /** 校验接口原样交给运行时，避免它把同一份发布再校验一遍。 */
  const verifiedRegistry: DeviceRegistry = {
    open: (lock) => openVerifiedPackage(lock).then((entry) => entry.source),
  };
  const resources = createResourceGateway(endpoint);
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const states = new Emitter<IFusedSessionState>();
  const events = new Emitter<IFusedModelEventWire>();
  const modelPort = options.ports?.[0];
  const modelChannel: IFusedSimulationModelChannel | undefined =
    modelPort === undefined
      ? undefined
      : startSimulationModelChannel(modelPort, {
          call: (instanceId, method, params) => callModel(instanceId, method, params),
        });

  let state: IFusedSessionState = IDLE;
  let session: Session | undefined;
  /** Identity of the live session, so events of a discarded candidate never reach a listener. */
  let sessionToken: object | undefined;
  /** Incremented by every session transition, so late results of a replaced session are dropped. */
  let sequence = 0;
  let closing = false;
  let disposal: Promise<void> | undefined;

  endpoint.register(
    fusedSimulationService,
    {
      prepare,
      load,
      step,
      resume,
      pause,
      reset,
      dispose: releaseModels,
      call: (instanceId, method, params) => callModel(instanceId, method, params),
      getState: () => state,
      onDidChangeState(listener) {
        const subscription = states.event((value) => listener(value));
        return () => subscription.dispose();
      },
      onDidReportDiagnostic(listener) {
        const subscription = diagnostics.event((value) => listener(value));
        return () => subscription.dispose();
      },
      onDidModelEvent(listener) {
        const subscription = events.event((value) => listener(value));
        return () => subscription.dispose();
      },
    },
    // Presentation byte and firmware snapshots are handed over, never cloned.
    { transfer: transferPresentationBytes },
  );

  return {
    rpc: endpoint,
    dispose,
  };

  function report(entry: RuntimeDiagnostic): void {
    diagnostics.fire(entry);
  }

  function setState(next: IFusedSessionState): void {
    if (next.status === state.status && next.simTime === state.simTime) return;
    state = next;
    states.fire(next);
  }

  function assertOpen(): void {
    if (closing) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          'The fused simulation guest is disposed.',
        ),
      );
    }
  }

  function requireSession(operation: string): Session {
    assertOpen();
    if (session === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          `${operation} requires mounted models; prepare a run session first.`,
        ),
      );
    }
    return session;
  }

  async function prepare(request: IFusedPrepareRequest): Promise<IFusedPrepareResult> {
    assertOpen();
    const document = parseFusedDocument(request.document);
    const problems: RuntimeDiagnostic[] = [];
    const instances: IFusedInstancePresentation[] = [];
    for (const [index, instance] of document.instances.entries()) {
      try {
        const described = await describeInstance(index, document, instance);
        if (described !== undefined) instances.push(described);
      } catch (cause) {
        // A presentation-only failure drops the view of that instance; the models of a run session
        // and every other presentation keep going (RFC 0025 `runtime/presentation-failed`).
        if (cause instanceof FusedBridgeError && cause.code === 'runtime/presentation-failed') {
          report({ code: cause.code, message: cause.message, instanceId: instance.id });
          continue;
        }
        problems.push({
          code: 'runtime/prepare-failed',
          message: `${instance.id}: ${messageOf(cause)}`,
          instanceId: instance.id,
        });
      }
    }
    for (const problem of problems) report(problem);
    if (problems.length > 0) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/prepare-failed',
          `${problems.length} instance(s) cannot join the 2D scene.`,
        ),
      );
    }
    return { instances };
  }

  async function describeInstance(
    index: number,
    document: FusedDocument,
    instance: FusedInstance,
  ): Promise<IFusedInstancePresentation | undefined> {
    const dependency = document.dependencies[instance.device];
    if (dependency === undefined) {
      throw new FusedBridgeError(
        'document/unlocked-device',
        `Instance "${instance.id}" uses the unlocked device "${instance.device}".`,
        { instanceId: instance.id },
      );
    }
    const lock: DeviceLock = {
      id: instance.device,
      version: dependency.version,
      integrity: dependency.integrity,
    };
    const verified = await openVerifiedPackage(lock);
    const view = verified.manifest.view2d;
    if (view === undefined) {
      report({
        code: 'view2d/unsupported',
        message: `${instance.device} declares no 2D geometry; "${instance.id}" stays out of the 2D scene.`,
        instanceId: instance.id,
      });
      return undefined;
    }
    const pins = Object.keys(verified.manifest.pins ?? {});
    const geometryValue =
      typeof view.geometry === 'string'
        ? parseStrictJson(decodeSource(await verified.read(view.geometry)))
        : view.geometry;
    const descriptors = verified.manifest.properties ?? {};
    return {
      instanceId: instance.id,
      device: instance.device,
      lock,
      geometry: parseGeometry2D(geometryValue, pins),
      view: view.entry,
      props: presentationProps(
        await resolvePresentationProps(verified, descriptors, instance, index),
        descriptors,
      ),
      methods: Object.keys(verified.manifest.model?.methods ?? {}),
      events: Object.keys(verified.manifest.model?.events ?? {}),
    };
  }

  /**
   * Resolves the declared properties a presentation reads through the SDK, so the projection is the
   * same snapshot the model receives: manifest defaults, document overrides, package and host
   * resources, and a loaded firmware image.
   *
   * @throws {FusedBridgeError} `runtime/presentation-failed` naming every property that failed.
   */
  async function resolvePresentationProps(
    verified: VerifiedPackage,
    descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
    instance: FusedInstance,
    index: number,
  ): Promise<Readonly<Record<string, unknown>>> {
    try {
      const resolution = await resolveInstanceProperties({
        instanceId: instance.id,
        package: verified,
        descriptors,
        overrides: instance.properties ?? {},
        // The model IR adds nothing to `props`: an empty map keeps this resolution identical to the
        // one the runtime performs while it builds the board, so edit mode needs no model module.
        irProperties: new Map<string, never>(),
        pointer: ['instances', String(index), 'properties'],
        resolveResource: resources.resolveResource,
        programs: resources.programs,
      });
      return resolution.props;
    } catch (cause) {
      throw new FusedBridgeError(
        'runtime/presentation-failed',
        `Presentation properties of "${instance.id}" cannot be resolved: ${describeProblems(
          cause,
          descriptors,
        )}`,
        { instanceId: instance.id },
      );
    }
  }

  async function load(request: IFusedLoadRequest): Promise<IFusedSessionState> {
    assertOpen();
    const step = request.step;
    if (!Number.isSafeInteger(step) || step <= 0) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/invalid-time',
          `\`step\` must be a positive integer number of picoseconds, received ${String(step)}.`,
        ),
      );
    }
    const pacing = request.simulationPacing;
    if (pacing !== undefined && pacing !== 'realtime' && pacing !== 'unlimited') {
      throw toWireFailure(
        new FusedBridgeError('runtime/invalid-pacing', 'Expected realtime or unlimited pacing.'),
      );
    }
    const document = parseFusedDocument(request.document);
    const attempt = ++sequence;
    const token = {};
    const superseded = (): boolean => closing || attempt !== sequence;
    /** Events of the factory phase are queued and delivered once the session is adopted. */
    const pending: RuntimeModelEvent[] = [];
    let created: HeadlessRuntime;
    try {
      created = await createHeadlessRuntime({
        document,
        registry: verifiedRegistry,
        loadModule,
        step,
        ...(request.batchExecution === undefined ? {} : { batchExecution: request.batchExecution }),
        resolveResource: resources.resolveResource,
        programs: resources.programs,
        onModelEvent: (event) => {
          if (sessionToken === token) publishModelEvent(event);
          else if (!superseded()) pending.push(event);
        },
        onDiagnostic: (entry) => {
          if (!superseded()) report(entry);
        },
      });
    } catch (cause) {
      if (cause instanceof FusedPreparationError) {
        for (const entry of cause.diagnostics) report(entry);
      }
      throw toWireFailure(cause);
    }
    if (superseded()) {
      await created.dispose().catch(() => undefined);
      return state;
    }
    const previous = session;
    session = undefined;
    sessionToken = undefined;
    if (previous !== undefined) {
      // The candidate session exists before the running one is released, so a failed load keeps it.
      await releaseSession(previous, false);
    }
    // The model lane keeps the display subscriptions of the presentation prepared before this load.
    sessionToken = token;
    const adopted: Session = {
      runtime: created,
      step,
      pacing: pacing ?? 'unlimited',
      run: undefined,
      subscriptions: [
        created.onDidChangeState((next) => {
          if (sessionToken !== token) return;
          // The SDK stays paused between explicit steps. A continuous run publishes once per slice.
          if (next.status === 'paused' && adopted.run !== undefined) return;
          stopRun(adopted);
          setState(next);
        }),
        created.onDidReportDiagnostic((entry) => {
          if (sessionToken === token) report(entry);
        }),
      ],
    };
    session = adopted;
    for (const event of pending.splice(0)) publishModelEvent(event);
    const initial = created.getState();
    setState({ status: initial.status, simTime: initial.simTime });
    return state;
  }

  async function step(): Promise<IFusedSessionState> {
    const target = requireSession('step');
    if (target.run !== undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          'step requires the paused state; pause the runtime first.',
        ),
      );
    }
    await mapGuestCall(() => target.runtime.step());
    return state;
  }

  async function resume(): Promise<void> {
    const target = requireSession('resume');
    if (target.run !== undefined) return;
    const current = target.runtime.getState();
    if (current.status === 'faulted') {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/model-failed',
          'resume is not allowed while the runtime is faulted; call reset first.',
        ),
      );
    }
    const run: ContinuousRun = {
      wallStartMs: performance.now(),
      simStartPs: current.simTime,
      timer: undefined,
      waiting: undefined,
    };
    target.run = run;
    // 首步覆盖整段启动代码的翻译，可能要几秒。这里只 ACK「已开始推进」：
    // 宿主据此结束准备界面，运行状态在首步落地后转为 running。
    setState({ status: 'starting', simTime: current.simTime });
    run.timer = setTimeout(() => {
      run.timer = undefined;
      void bootRun(target, run);
    }, 0);
  }

  /** 把首个固定步拆开执行，让启动期间的停止请求能在切片之间生效。 */
  async function bootRun(target: Session, run: ContinuousRun): Promise<void> {
    const slices = target.step >= BOOT_SLICE_MIN_STEP ? BOOT_SLICES : 1;
    const slice = Math.floor(target.step / slices);
    for (let index = 1; index <= slices; index++) {
      if (target.run !== run) return;
      const amount = index === slices ? target.step - slice * (slices - 1) : slice;
      try {
        await target.runtime.step(timePs(amount));
      } catch {
        // The SDK already reported the diagnostic. A faulted or over-range step ends this run.
        if (target.run === run) pause();
        return;
      }
      if (target.run !== run) return;
      if (index < slices) await yieldToSlice(run);
    }
    if (target.run !== run) return;
    // Start pacing after the first step so cold initialization does not build up lag.
    run.wallStartMs = performance.now();
    run.simStartPs = target.runtime.getState().simTime;
    setState({ status: 'running', simTime: run.simStartPs });
    scheduleSlice(target, run, run.wallStartMs);
  }

  /** Returns to the event loop; `stopRun` resolves the same promise so a stop is immediate. */
  function yieldToSlice(run: ContinuousRun): Promise<void> {
    return new Promise<void>((resolve) => {
      run.waiting = resolve;
      run.timer = setTimeout(() => {
        run.timer = undefined;
        run.waiting = undefined;
        resolve();
      }, 0);
    });
  }

  function scheduleSlice(target: Session, run: ContinuousRun, lastStartedAt: number): void {
    let delay = 0;
    if (target.pacing === 'realtime') {
      const nextPs = target.runtime.getState().simTime + target.step;
      const due = run.wallStartMs + (nextPs - run.simStartPs) / PS_PER_MS;
      // One browser timer can cover many fixed steps, including the default 10 µs steps.
      delay = Math.max(0, Math.ceil(Math.max(due, lastStartedAt + SLICE_MS) - performance.now()));
    }
    run.timer = setTimeout(() => {
      run.timer = undefined;
      void advanceSlice(target, run);
    }, delay);
  }

  async function advanceSlice(target: Session, run: ContinuousRun): Promise<void> {
    if (target.run !== run) return;
    const startedAt = performance.now();
    const from = target.runtime.getState().simTime;
    let limit = from + target.step;
    if (target.pacing === 'realtime') {
      let elapsedMs = startedAt - run.wallStartMs;
      const maxLagMs = Math.max(MAX_CATCH_UP_MS, target.step / PS_PER_MS);
      if (elapsedMs - (from - run.simStartPs) / PS_PER_MS > maxLagMs) {
        // Rebase after a long stall, such as a throttled browser tab.
        run.wallStartMs = startedAt - maxLagMs;
        run.simStartPs = from;
        elapsedMs = maxLagMs;
      }
      limit = run.simStartPs + Math.floor(elapsedMs * PS_PER_MS);
    }
    let simTime: number = from;
    try {
      for (let step = 0; step < MAX_STEPS_PER_SLICE && simTime + target.step <= limit; step++) {
        if (target.run !== run) return;
        await target.runtime.step();
        simTime += target.step;
        if (performance.now() - startedAt >= SLICE_MS) break;
      }
    } catch {
      // The SDK already reported the diagnostic. A time-range error also ends this run.
      if (target.run === run) pause();
      return;
    }
    if (target.run !== run) return;
    setState({ status: 'running', simTime: target.runtime.getState().simTime });
    scheduleSlice(target, run, startedAt);
  }

  function stopRun(target: Session): void {
    const run = target.run;
    target.run = undefined;
    if (run === undefined) return;
    clearTimeout(run.timer);
    run.timer = undefined;
    const waiting = run.waiting;
    run.waiting = undefined;
    waiting?.();
  }

  function pause(): void {
    if (session === undefined) return;
    stopRun(session);
    setState(session.runtime.getState());
  }

  async function reset(): Promise<void> {
    const target = requireSession('reset');
    pause();
    await mapGuestCall(() => target.runtime.reset());
  }

  async function callModel(instanceId: string, method: string, params: Value): Promise<Value> {
    const target = session;
    if (closing || target === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'model/disconnected',
          'No model is mounted; prepare a run session first.',
          {
            instanceId,
          },
        ),
      );
    }
    try {
      const client = target.runtime.getModel(instanceId);
      const invoke = client.methods[method];
      if (invoke === undefined) {
        throw new FusedBridgeError(
          'model/unknown-method',
          `The model of "${instanceId}" declares no method "${method}".`,
          { instanceId },
        );
      }
      return await invoke(params);
    } catch (cause) {
      throw toWireFailure(cause);
    }
  }

  async function releaseModels(): Promise<void> {
    assertOpen();
    await releaseCurrent(true);
  }

  async function releaseCurrent(strict: boolean): Promise<void> {
    const target = session;
    session = undefined;
    sessionToken = undefined;
    sequence += 1;
    modelChannel?.reset();
    setState(IDLE);
    if (target !== undefined) await releaseSession(target, strict);
  }

  async function releaseSession(target: Session, strict: boolean): Promise<void> {
    stopRun(target);
    for (const subscription of target.subscriptions.splice(0)) subscription.dispose();
    try {
      await target.runtime.dispose();
    } catch (cause) {
      report({
        code: 'runtime/model-failed',
        message: `Releasing the models failed: ${messageOf(cause)}`,
      });
      if (strict) throw toWireFailure(cause);
    }
  }

  function publishModelEvent(event: RuntimeModelEvent): void {
    const wire: IFusedModelEventWire = {
      instanceId: event.instanceId,
      event: event.event,
      payload: event.payload,
    };
    modelChannel?.deliver(wire);
    events.fire(wire);
  }

  /**
   * 求值一个器件包模块，并按发布身份缓存结果。
   *
   * 每个模块都是一次 blob + `import()`，V8 要重新解析整份源码；同一 realm 里重复求值
   * 同一个发布没有意义，模块命名空间按 URL 缓存本来就是 ESM 的常规行为。
   */
  async function loadModule(files: PackageFiles, path: string) {
    const key = `${packageLockKey(files.lock)}\u0000${path}`;
    const cached = openedModules.get(key);
    if (cached !== undefined) return await cached;
    const pending = files.read(path).then((bytes) => importModule(decodeSource(bytes)));
    openedModules.set(key, pending);
    void pending.catch(() => {
      if (openedModules.get(key) === pending) openedModules.delete(key);
    });
    return await pending;
  }

  function dispose(): Promise<void> {
    if (disposal !== undefined) return disposal;
    closing = true;
    disposal = (async () => {
      sequence += 1;
      modelChannel?.dispose();
      const target = session;
      session = undefined;
      sessionToken = undefined;
      const problems: unknown[] = [];
      if (target !== undefined) {
        try {
          await releaseSession(target, true);
        } catch (cause) {
          problems.push(cause);
        }
      }
      endpoint.dispose();
      diagnostics.dispose();
      states.dispose();
      events.dispose();
      if (problems.length > 0) throw problems[0];
    })();
    return disposal;
  }
}

/** One guest call whose rejection is rebuilt on the host. */
async function mapGuestCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw toWireFailure(cause);
  }
}

/** Host resources the runtime pulls while it resolves instance properties. */
function createResourceGateway(endpoint: RpcEndpoint): {
  readonly resolveResource: ResourceResolver;
  readonly programs: ProgramSources;
} {
  const host = endpoint.getProxy(fusedHostResourceService);
  // The presentation snapshot and the model snapshot resolve the same properties; the cache keeps
  // one host round trip per resource and one artifact fetch per project, and hands out copies.
  const resources = new Map<string, Uint8Array>();
  const programs = new Map<string, ProgramArtifact>();
  const copyFiles = (files: readonly ProgramFile[]) =>
    files.map((file) => ({ path: file.path, data: file.data.slice() }));
  const copyArtifact = (artifact: ProgramArtifact): ProgramArtifact =>
    artifact.kind === 'memory'
      ? { ...artifact, data: artifact.data.slice() }
      : { kind: 'filesystem', files: copyFiles(artifact.files) };
  return {
    programs: {
      projects: {
        resolve: async (id, target) => {
          const key = JSON.stringify([target.deviceId, target.property, target.loader, id]);
          let artifact = programs.get(key);
          if (!artifact) {
            artifact = await host.resolveProgramProject(id, target);
            programs.set(key, copyArtifact(artifact));
          }
          return copyArtifact(artifact);
        },
      },
    },
    resolveResource: async (request) => {
      const key = `${request.instanceId}\u0000${request.property}`;
      const cached = resources.get(key);
      if (cached !== undefined) return cached.slice();
      const bytes = await host.readResource(request);
      resources.set(key, bytes.slice());
      return bytes;
    },
  };
}

/** Flattens preparation problems, naming the property and its declared type. */
function describeProblems(
  cause: unknown,
  descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
): string {
  if (cause instanceof PreparationError) {
    return cause.problems
      .map((problem) => {
        const property = propertyOfPointer(problem.pointer, descriptors);
        const where = problem.pointer === '' ? '' : ` at ${problem.pointer}`;
        return `${problem.code}${where}${property === undefined ? '' : ` (${property})`}: ${problem.message}`;
      })
      .join('; ');
  }
  return messageOf(cause);
}

/** Names one property and its declared type from a JSON Pointer into the instance properties. */
function propertyOfPointer(
  pointer: string,
  descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
): string | undefined {
  const segments = pointer.split('/');
  const at = segments.indexOf('properties');
  const name = at < 0 ? undefined : segments[at + 1];
  if (name === undefined) return undefined;
  const type = descriptors[name]?.type;
  return type === undefined ? `property "${name}"` : `property "${name}", type ${type}`;
}
