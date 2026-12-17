/**
 * Composite board flattening for headless runtime sessions.
 *
 * Translates composite board instances into their sub-device instances and merges external
 * document nets with internal composite nets via union-find so `@mica-js/simulator` runs a
 * single flat `Board`.
 */
import type { Disposable } from '@mica-js/core/lifecycle';
import { validateDeviceIR } from '@mica-js/device-model';
import type { DeviceIR } from '@mica-js/device-model';
import type { FusedNet, Value } from '@mica-js/document/fused';
import type {
  BoardDescription,
  DeviceAdapter,
  DeviceBatch,
  DeviceContext,
  DeviceLibraryEntry,
  JitOptions,
} from '@mica-js/simulator';

type BoardNet = BoardDescription['nets'][number];
import type {
  CompositeBoardBlueprint,
  CompositeBoardDefinition,
  CompositeBoardDeviceEntry,
  CompositeBoardNetPin,
  CompositeSubModelHandle,
  ModelEventEmitter,
  ModelEvents,
} from './model.js';
import {
  validateModelDebugTargetShape,
  type MachineBreakpoint,
  type ModelDebugTarget,
} from './debug.js';
import { ModelBinding, ModelFault } from './models.js';
import type { PreparedInstance, PreparedSession } from './prepare.js';
import type { BoardPropertyValue } from './properties.js';
import { isThenable } from './values.js';

export interface CompositeAttachment {
  readonly binding: ModelBinding;
  readonly definition: CompositeBoardDefinition;
  readonly instance: PreparedInstance;
  readonly subModels: Readonly<Record<string, CompositeSubModelHandle>>;
  debugSimInstanceIds(): readonly string[];
  flushStartupEvents(): void;
  release(): void;
}

export interface FlattenedBoardPlan {
  readonly entries: readonly DeviceLibraryEntry[];
  readonly description: BoardDescription;
  readonly compositeAttachments: readonly CompositeAttachment[];
  readonly subInstanceToOuter: ReadonlyMap<string, string>;
  prepareInstanceReset(simInstanceId: string): void;
  finishInstanceReset(simInstanceId: string): void;
}

/** Exception carrying a structured runtime/net error code attributed to an outer instance. */
export class CompositeFlattenError extends Error {
  readonly code: string;
  readonly instanceId?: string;

  constructor(code: string, message: string, instanceId?: string) {
    super(message);
    this.name = 'CompositeFlattenError';
    this.code = code;
    if (instanceId !== undefined) {
      this.instanceId = instanceId;
    }
  }
}

interface SubModelController {
  readonly scopedId: string;
  readonly handle: CompositeSubModelHandle;
  hasDebug(): boolean;
  createAdapter(base: DeviceContext): DeviceAdapter;
  flushStartupEvents(): void;
  release(): void;
}

function pinKey(instance: string, pin: string): string {
  return `${instance}\0${pin}`;
}

function scopedSubId(outerId: string, subId: string): string {
  return `${outerId}\0${subId}`;
}

function isBoardPropertyValue(value: unknown): value is BoardPropertyValue {
  return (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    value instanceof Uint8Array
  );
}

function extractIrPinsAndProps(ir: DeviceIR): {
  readonly pins: ReadonlySet<string>;
  readonly props: ReadonlySet<string>;
} {
  const pins = new Set<string>();
  const props = new Set<string>();
  for (const decl of ir.declarations) {
    if (decl.kind === 'pin') {
      pins.add(decl.name);
    } else if (decl.kind === 'property') {
      props.add(decl.name);
    }
  }
  return { pins, props };
}

function pickSubBoardProps(
  rawProps: Readonly<Record<string, unknown>>,
  irProps: ReadonlySet<string>,
): Record<string, BoardPropertyValue> {
  const out: Record<string, BoardPropertyValue> = {};
  for (const name of irProps) {
    if (!Object.hasOwn(rawProps, name)) continue;
    const value = rawProps[name];
    if (isBoardPropertyValue(value)) {
      out[name] = value;
    }
  }
  return out;
}

function createSubModelController(
  outerId: string,
  subId: string,
  entry: CompositeBoardDeviceEntry,
  subProps: Readonly<Record<string, unknown>>,
): SubModelController {
  const scopedId = scopedSubId(outerId, subId);
  const listeners = new Map<string, Set<(payload: Value) => void>>();
  let startupBuffer: Array<{ readonly name: string; readonly value: Value }> | undefined = [];
  let live = false;
  let methods: Record<string, (params?: Value) => Value> = {};
  let debugTarget: ModelDebugTarget | undefined;

  const requireDebug = (): ModelDebugTarget => {
    if (!live || debugTarget === undefined) {
      throw new ModelFault(
        'model/disconnected',
        `Debug target "${subId}" of composite "${outerId}" is not live.`,
      );
    }
    return debugTarget;
  };

  const stableDebugProxy: ModelDebugTarget = Object.freeze({
    describeRegisters: () => requireDebug().describeRegisters(),
    setBreakpoints: (breakpoints: readonly MachineBreakpoint[]) =>
      requireDebug().setBreakpoints(breakpoints),
    setExceptionBreakpoints: (filters: readonly string[]) =>
      requireDebug().setExceptionBreakpoints(filters),
    armStep: (mode: 'continue' | 'instruction') => requireDebug().armStep(mode),
    halt: () => requireDebug().halt(),
    resume: () => requireDebug().resume(),
    getExecutionState: () => requireDebug().getExecutionState(),
    readRegisters: (groupId?: string) =>
      groupId === undefined
        ? requireDebug().readRegisters()
        : requireDebug().readRegisters(groupId),
    readMemory: (addressSpace: string, address: number, length: number) =>
      requireDebug().readMemory(addressSpace, address, length),
    disassemble: (address: number, count: number) => requireDebug().disassemble(address, count),
  });

  const dispatchEvent = (name: string, value: Value): void => {
    if (startupBuffer !== undefined) {
      startupBuffer.push({ name, value });
      return;
    }
    const set = listeners.get(name);
    if (set === undefined) return;
    for (const listener of [...set]) {
      listener(value);
    }
  };

  const eventProxy = new Proxy(Object.create(null) as Record<string, ModelEventEmitter<Value>>, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return {
        fire(value: Value): void {
          dispatchEvent(prop, value);
        },
        fireTransferred(value: Value): void {
          dispatchEvent(prop, value);
        },
      };
    },
  }) as ModelEvents<Readonly<Record<string, Value>>>;

  const methodsProxy = new Proxy(Object.create(null) as Record<string, (params?: Value) => Value>, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return (params?: Value): Value => {
        if (!live) {
          throw new ModelFault(
            'model/disconnected',
            `Sub-model "${subId}" of composite "${outerId}" is not live.`,
          );
        }
        const fn = methods[prop];
        if (typeof fn !== 'function') {
          throw new ModelFault(
            'model/unknown-method',
            `Sub-model "${subId}" of composite "${outerId}" has no method "${prop}".`,
          );
        }
        return fn.call(methods, params as never);
      };
    },
  });

  const handle: CompositeSubModelHandle = {
    id: subId,
    methods: methodsProxy,
    get debug(): ModelDebugTarget | undefined {
      return live && debugTarget !== undefined ? stableDebugProxy : undefined;
    },
    onEvent(name: string, listener: (payload: Value) => void): Disposable {
      let set = listeners.get(name);
      if (set === undefined) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(listener);
      return {
        dispose(): void {
          set.delete(listener);
        },
      };
    },
  };

  const createAdapter = (base: DeviceContext): DeviceAdapter => {
    if (entry.create === undefined) {
      live = true;
      return {
        sync() {},
        dispose() {
          live = false;
          debugTarget = undefined;
          listeners.clear();
        },
      };
    }
    const context = Object.freeze({
      get props() {
        return subProps;
      },
      get inputs() {
        return base.inputs;
      },
      get memory() {
        return base.memory;
      },
      ...(base.debug === undefined ? {} : { debug: base.debug }),
      reportError: (error: unknown) => base.reportError(error),
      registerProcessBatch: (registration: Parameters<DeviceContext['registerProcessBatch']>[0]) =>
        base.registerProcessBatch(registration),
      attachJit: (options: JitOptions) => base.attachJit(options),
      loadBytes: (memory: string, bytes: Uint8Array, offset?: number) =>
        offset === undefined
          ? base.loadBytes(memory, bytes)
          : base.loadBytes(memory, bytes, offset),
      createClockDomain: (options: Parameters<DeviceContext['createClockDomain']>[0]) =>
        base.createClockDomain(options),
      createAddressSpace: (options: Parameters<DeviceContext['createAddressSpace']>[0]) =>
        base.createAddressSpace(options),
      attachCpu: (options: Parameters<DeviceContext['attachCpu']>[0]) => base.attachCpu(options),
      readPinLevel: (pin: string) => base.readPinLevel(pin),
      writePinDrive: (pin: string, level: 0 | 1 | -1, resistanceOhms?: number) =>
        resistanceOhms === undefined
          ? base.writePinDrive(pin, level)
          : base.writePinDrive(pin, level, resistanceOhms),
      bindState: <T extends number | boolean = number>(name: string) => base.bindState<T>(name),
      bindModelFunctions: (build?: Parameters<DeviceContext['bindModelFunctions']>[0]) =>
        base.bindModelFunctions(build),
      events: eventProxy,
    });
    const instance = entry.create(context);
    if (isThenable(instance)) {
      throw new ModelFault(
        'model/async-handler',
        `Sub-model factory "${subId}" of ${outerId} returned a thenable`,
      );
    }
    if (typeof instance !== 'object' || instance === null) {
      throw new ModelFault(
        'model/invalid-interface',
        `Sub-model factory "${subId}" of ${outerId} returned no instance`,
      );
    }
    const adapter = instance as {
      methods?: Record<string, (params?: Value) => Value>;
      sync?: (batch: DeviceBatch) => unknown;
      debug?: unknown;
      dispose?: () => unknown;
    };
    if (adapter.debug !== undefined) {
      try {
        debugTarget = validateModelDebugTargetShape(`${outerId}.${subId}`, adapter.debug);
      } catch (cause) {
        throw new ModelFault(
          'model/invalid-interface',
          cause instanceof Error ? cause.message : String(cause),
        );
      }
    } else {
      debugTarget = undefined;
    }
    methods = adapter.methods ?? {};
    live = true;
    return {
      sync: (batch: DeviceBatch) => {
        adapter.sync?.(batch);
      },
      dispose: () => {
        live = false;
        methods = {};
        debugTarget = undefined;
        adapter.dispose?.();
      },
    };
  };

  const flushStartupEvents = (): void => {
    const queued = startupBuffer;
    startupBuffer = undefined;
    if (queued === undefined || queued.length === 0) return;
    for (const item of queued) {
      const set = listeners.get(item.name);
      if (set === undefined) continue;
      for (const listener of [...set]) {
        listener(item.value);
      }
    }
  };

  return {
    scopedId,
    handle,
    hasDebug: () => debugTarget !== undefined,
    createAdapter,
    flushStartupEvents,
    release: () => {
      live = false;
      methods = {};
      debugTarget = undefined;
      listeners.clear();
      startupBuffer = undefined;
    },
  };
}

function validateBlueprint(
  outerId: string,
  manifestPins: readonly string[],
  blueprint: CompositeBoardBlueprint,
): {
  readonly validatedIRs: Map<string, DeviceIR>;
  readonly instanceMeta: Map<
    string,
    {
      readonly device: string;
      readonly pins: ReadonlySet<string>;
      readonly props: ReadonlySet<string>;
    }
  >;
} {
  if (typeof blueprint !== 'object' || blueprint === null) {
    throw new CompositeFlattenError(
      'model/invalid-interface',
      `Composite "${outerId}" compose() must return a blueprint object.`,
      outerId,
    );
  }
  const validatedIRs = new Map<string, DeviceIR>();
  for (const [deviceKey, entry] of Object.entries(blueprint.devices)) {
    validatedIRs.set(deviceKey, validateDeviceIR(entry.ir));
  }

  const metaByDevice = new Map<
    string,
    { readonly pins: ReadonlySet<string>; readonly props: ReadonlySet<string> }
  >();
  for (const [deviceKey, ir] of validatedIRs) {
    metaByDevice.set(deviceKey, extractIrPinsAndProps(ir));
  }

  const instanceMeta = new Map<
    string,
    {
      readonly device: string;
      readonly pins: ReadonlySet<string>;
      readonly props: ReadonlySet<string>;
    }
  >();
  for (const sub of blueprint.instances) {
    if (typeof sub.id !== 'string' || sub.id.length === 0) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" contains a sub-instance with an empty id.`,
        outerId,
      );
    }
    if (instanceMeta.has(sub.id)) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" contains duplicate sub-instance id "${sub.id}".`,
        outerId,
      );
    }
    const devMeta = metaByDevice.get(sub.device);
    if (devMeta === undefined) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" sub-instance "${sub.id}" references unknown device "${sub.device}".`,
        outerId,
      );
    }
    instanceMeta.set(sub.id, { device: sub.device, ...devMeta });
  }

  const validateEndpoint = (pin: CompositeBoardNetPin, contextLabel: string): void => {
    const meta = instanceMeta.get(pin.instance);
    if (meta === undefined) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" ${contextLabel} references unknown sub-instance "${pin.instance}".`,
        outerId,
      );
    }
    if (!meta.pins.has(pin.pin)) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" ${contextLabel} references unknown pin "${pin.instance}.${pin.pin}".`,
        outerId,
      );
    }
  };

  const extPins = blueprint.externalPins ?? {};
  for (const [outerPin, target] of Object.entries(extPins)) {
    if (!manifestPins.includes(outerPin)) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" maps undeclared external pin "${outerPin}".`,
        outerId,
      );
    }
    validateEndpoint(target, `externalPins.${outerPin}`);
  }
  for (const manifestPin of manifestPins) {
    if (!Object.hasOwn(extPins, manifestPin)) {
      throw new CompositeFlattenError(
        'model/invalid-interface',
        `Composite "${outerId}" does not map manifest external pin "${manifestPin}".`,
        outerId,
      );
    }
  }

  for (const net of blueprint.nets) {
    for (const pin of net.pins) {
      validateEndpoint(pin, `net "${net.name}"`);
    }
  }

  return { validatedIRs, instanceMeta };
}

interface RawFlatNet {
  readonly id: string;
  readonly isExternal: boolean;
  readonly pins: readonly CompositeBoardNetPin[];
  readonly voltage?: number;
}

function mergeNetsWithUnionFind(rawNets: readonly RawFlatNet[]): readonly BoardNet[] {
  const n = rawNets.length;
  const parent = new Int32Array(n);
  const rank = new Int32Array(n);
  const voltages = new Array<number | undefined>(n);
  for (let i = 0; i < n; i++) {
    parent[i] = i;
    voltages[i] = rawNets[i]!.voltage;
  }

  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) {
      root = parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };

  const union = (a: number, b: number, pinLabel: string): void => {
    let ra = find(a);
    let rb = find(b);
    if (ra === rb) return;
    const va = voltages[ra];
    const vb = voltages[rb];
    if (va !== undefined && vb !== undefined && va !== vb) {
      throw new CompositeFlattenError(
        'net/reference-conflict',
        `Merged nets connected via "${pinLabel}" disagree on reference voltage (${va} V vs ${vb} V).`,
      );
    }
    if (rank[ra]! < rank[rb]!) {
      const tmp = ra;
      ra = rb;
      rb = tmp;
    }
    parent[rb] = ra;
    if (rank[ra] === rank[rb]) {
      rank[ra]! += 1;
    }
    voltages[ra] = va ?? vb;
  };

  const pinOwner = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const pin of rawNets[i]!.pins) {
      const key = pinKey(pin.instance, pin.pin);
      const first = pinOwner.get(key);
      if (first === undefined) {
        pinOwner.set(key, i);
      } else {
        union(first, i, `${pin.instance}.${pin.pin}`);
      }
    }
  }

  const groupedPins = new Map<number, Map<string, CompositeBoardNetPin>>();
  const groupedId = new Map<number, { id: string; isExternal: boolean }>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const current = rawNets[i]!;
    const existing = groupedId.get(root);
    if (existing === undefined || (!existing.isExternal && current.isExternal)) {
      groupedId.set(root, { id: current.id, isExternal: current.isExternal });
    }
    let pinsMap = groupedPins.get(root);
    if (pinsMap === undefined) {
      pinsMap = new Map();
      groupedPins.set(root, pinsMap);
    }
    for (const pin of current.pins) {
      const key = pinKey(pin.instance, pin.pin);
      if (!pinsMap.has(key)) {
        pinsMap.set(key, pin);
      }
    }
  }

  const usedIds = new Set<string>();
  const result: BoardNet[] = [];
  for (const [root, pinsMap] of groupedPins) {
    let id = groupedId.get(root)!.id;
    if (usedIds.has(id)) {
      let suffix = 1;
      while (usedIds.has(`${id}#${suffix}`)) suffix++;
      id = `${id}#${suffix}`;
    }
    usedIds.add(id);
    const voltage = voltages[root];
    result.push({
      id,
      pins: [...pinsMap.values()],
      ...(voltage === undefined ? {} : { voltage }),
    });
  }
  return result;
}

/**
 * Expands any `kind: 'composite'` instances inside `prepared` into a single flat `BoardDescription`
 * and `DeviceLibraryEntry[]` while preserving plain single-device instances unchanged.
 */
export function buildFlattenedBoardPlan(
  prepared: PreparedSession,
  directBindings: ReadonlyMap<string, ModelBinding>,
  createCompositeBinding: (instance: PreparedInstance) => ModelBinding,
): FlattenedBoardPlan {
  const pendingDirect = new Map<string, ModelBinding[]>();
  const pendingSub = new Map<string, SubModelController[]>();
  const directResetMap = new Map<
    string,
    { readonly deviceId: string; readonly binding: ModelBinding }
  >();
  const subResetMap = new Map<
    string,
    { readonly scopedTypeId: string; readonly controller: SubModelController }
  >();
  const deviceEntries = new Map<string, DeviceLibraryEntry>();
  const flatInstances: Array<{
    readonly id: string;
    readonly type: string;
    readonly props: Record<string, BoardPropertyValue>;
  }> = [];
  const compositeAttachments: CompositeAttachment[] = [];
  const subInstanceToOuter = new Map<string, string>();
  const compositeOuterIds = new Set<string>();
  const externalPinMap = new Map<string, CompositeBoardNetPin>();
  const rawInternalNets: RawFlatNet[] = [];

  for (const instance of prepared.instances) {
    const device = prepared.devices.get(instance.deviceId);
    const model = device?.model;
    if (device === undefined || model === undefined) continue;

    if (model.kind === 'device') {
      const binding = directBindings.get(instance.instanceId);
      if (binding === undefined) continue;
      let queue = pendingDirect.get(instance.deviceId);
      if (queue === undefined) {
        queue = [];
        pendingDirect.set(instance.deviceId, queue);
      }
      queue.push(binding);
      directResetMap.set(instance.instanceId, { deviceId: instance.deviceId, binding });

      if (!deviceEntries.has(instance.deviceId)) {
        const deviceId = instance.deviceId;
        deviceEntries.set(deviceId, {
          id: deviceId,
          model: model.ir,
          create: (context: DeviceContext) => {
            const next = pendingDirect.get(deviceId)?.shift();
            if (next === undefined) {
              throw new Error(`Unexpected model factory call for "${deviceId}"`);
            }
            return next.create(context);
          },
        });
      }

      flatInstances.push({
        id: instance.instanceId,
        type: instance.deviceId,
        props: { ...instance.boardProps },
      });
      continue;
    }

    compositeOuterIds.add(instance.instanceId);
    const outerBinding = createCompositeBinding(instance);
    let blueprint: CompositeBoardBlueprint;
    try {
      blueprint = model.definition.compose(instance.props);
    } catch (cause) {
      throw new CompositeFlattenError(
        'model/execution-failed',
        `Composite "${instance.instanceId}" compose() failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        instance.instanceId,
      );
    }

    const manifestPins = Object.keys(device.package.manifest.pins ?? {});
    const { validatedIRs, instanceMeta } = validateBlueprint(
      instance.instanceId,
      manifestPins,
      blueprint,
    );

    const scopedDeviceTypes = new Map<string, string>();
    for (const [subDeviceKey] of Object.entries(blueprint.devices)) {
      const scopedTypeId = `${instance.instanceId}\0${subDeviceKey}`;
      scopedDeviceTypes.set(subDeviceKey, scopedTypeId);
      const ir = validatedIRs.get(subDeviceKey)!;
      deviceEntries.set(scopedTypeId, {
        id: scopedTypeId,
        model: ir,
        create: (context: DeviceContext) => {
          const next = pendingSub.get(scopedTypeId)?.shift();
          if (next === undefined) {
            throw new Error(`Unexpected sub-model factory call for "${scopedTypeId}"`);
          }
          return next.createAdapter(context);
        },
      });
    }

    const subModels: Record<string, CompositeSubModelHandle> = {};
    const controllers: SubModelController[] = [];

    for (const sub of blueprint.instances) {
      const scopedTypeId = scopedDeviceTypes.get(sub.device)!;
      const scopedId = scopedSubId(instance.instanceId, sub.id);
      const subEntry = blueprint.devices[sub.device]!;
      const meta = instanceMeta.get(sub.id)!;
      const subProps = Object.freeze({ ...(sub.props ?? {}) });

      subInstanceToOuter.set(scopedId, instance.instanceId);
      const boardProps = pickSubBoardProps(subProps, meta.props);
      flatInstances.push({ id: scopedId, type: scopedTypeId, props: boardProps });

      const controller = createSubModelController(instance.instanceId, sub.id, subEntry, subProps);
      subModels[sub.id] = controller.handle;
      controllers.push(controller);
      let queue = pendingSub.get(scopedTypeId);
      if (queue === undefined) {
        queue = [];
        pendingSub.set(scopedTypeId, queue);
      }
      queue.push(controller);
      subResetMap.set(scopedId, { scopedTypeId, controller });
    }

    for (const [outerPin, target] of Object.entries(blueprint.externalPins ?? {})) {
      externalPinMap.set(pinKey(instance.instanceId, outerPin), {
        instance: scopedSubId(instance.instanceId, target.instance),
        pin: target.pin,
      });
    }

    for (const net of blueprint.nets) {
      rawInternalNets.push({
        id: net.name,
        isExternal: false,
        pins: net.pins.map((p) => ({
          instance: scopedSubId(instance.instanceId, p.instance),
          pin: p.pin,
        })),
        ...(net.reference === undefined ? {} : { voltage: net.reference.voltage }),
      });
    }

    compositeAttachments.push({
      binding: outerBinding,
      definition: model.definition,
      instance,
      subModels: Object.freeze(subModels),
      debugSimInstanceIds: () =>
        controllers.filter((controller) => controller.hasDebug()).map((c) => c.scopedId),
      flushStartupEvents() {
        for (const controller of controllers) {
          controller.flushStartupEvents();
        }
      },
      release() {
        for (const controller of controllers) {
          controller.release();
        }
      },
    });
  }

  const allRawNets: RawFlatNet[] = [];
  for (const net of prepared.nets as readonly FusedNet[]) {
    const mappedPins = net.pins.map((pin) => {
      if (!compositeOuterIds.has(pin.instance)) {
        return { instance: pin.instance, pin: pin.pin };
      }
      const mapped = externalPinMap.get(pinKey(pin.instance, pin.pin));
      if (mapped === undefined) {
        throw new CompositeFlattenError(
          'model/invalid-interface',
          `Composite "${pin.instance}" does not map external pin "${pin.pin}".`,
          pin.instance,
        );
      }
      return mapped;
    });
    allRawNets.push({
      id: net.id,
      isExternal: true,
      pins: mappedPins,
      ...(net.voltage === undefined ? {} : { voltage: net.voltage }),
    });
  }
  allRawNets.push(...rawInternalNets);

  const flattenedNets = mergeNetsWithUnionFind(allRawNets);

  return {
    entries: [...deviceEntries.values()],
    description: {
      instances: flatInstances,
      nets: flattenedNets,
    },
    compositeAttachments,
    subInstanceToOuter,
    prepareInstanceReset(simInstanceId: string): void {
      const direct = directResetMap.get(simInstanceId);
      if (direct !== undefined) {
        let queue = pendingDirect.get(direct.deviceId);
        if (queue === undefined) {
          queue = [];
          pendingDirect.set(direct.deviceId, queue);
        }
        queue.push(direct.binding);
        return;
      }
      const sub = subResetMap.get(simInstanceId);
      if (sub !== undefined) {
        let queue = pendingSub.get(sub.scopedTypeId);
        if (queue === undefined) {
          queue = [];
          pendingSub.set(sub.scopedTypeId, queue);
        }
        queue.push(sub.controller);
      }
    },
    finishInstanceReset(simInstanceId: string): void {
      const direct = directResetMap.get(simInstanceId);
      if (direct !== undefined) {
        const queue = pendingDirect.get(direct.deviceId);
        if (queue !== undefined) {
          const idx = queue.indexOf(direct.binding);
          if (idx >= 0) queue.splice(idx, 1);
        }
        return;
      }
      const sub = subResetMap.get(simInstanceId);
      if (sub !== undefined) {
        const queue = pendingSub.get(sub.scopedTypeId);
        if (queue !== undefined) {
          const idx = queue.indexOf(sub.controller);
          if (idx >= 0) queue.splice(idx, 1);
        }
      }
    },
  };
}
