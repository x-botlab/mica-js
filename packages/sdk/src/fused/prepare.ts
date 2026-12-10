/**
 * Preparation of one headless fused session (RFC 0025).
 *
 * Everything here happens before the first model factory: the document is snapshotted, every locked
 * package is verified, the topology and its voltage constraints are derived, model modules are
 * loaded and their IR is checked against the manifest, and all instance properties (including
 * resources and firmware) are captured as independent snapshots.
 */
import { deriveFusedTopology, parseFusedDocument } from '@mica-js/document/fused';
import type {
  DeviceLock,
  DeviceRegistry,
  FusedDocument,
  FusedNet,
  ModelKind,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import { validateDeviceIR } from '@mica-js/device-model';
import type { DeviceIR, ValueTypeIR } from '@mica-js/device-model';
import { checkModelAgreement } from './agreement.js';
import {
  DiagnosticBatch,
  FusedPreparationError,
  PreparationError,
  problem,
} from './diagnostics.js';
import type { DiagnosticSink, RuntimeDiagnostic } from './diagnostics.js';
import type { CompositeBoardDefinition } from './model.js';
import type { FusedModelFactory } from './models.js';
import { openDevicePackage, type VerifiedPackage } from './package.js';
import type { ProgramSources } from './program.js';
import {
  resolveInstanceProperties,
  type BoardPropertyValue,
  type DiskReader,
  type ResolvedProgramMetadata,
  type ResourceResolver,
  type WritableDisk,
} from './properties.js';

export interface PrepareInput {
  /** Document to snapshot; the caller's object is never mutated or retained. */
  readonly document: FusedDocument;
  readonly registry: DeviceRegistry;
  /** Loads one declared entry of a verified package; the module namespace is validated here. */
  readonly loadModule: (files: PackageFiles, path: string) => Promise<unknown>;
  readonly resolveResource?: ResourceResolver;
  /** Reads `deviceData/` images of the document sibling directory (RFC 0029). */
  readonly readDisk?: DiskReader;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly writableDisks?: boolean;
  readonly programs?: ProgramSources;
  readonly onDiagnostic?: DiagnosticSink;
  readonly hostApiVersion?: string;
}

export type PreparedModel =
  | {
      readonly kind: 'device';
      readonly ir: DeviceIR;
      readonly create: FusedModelFactory;
    }
  | {
      readonly kind: 'composite';
      readonly definition: CompositeBoardDefinition;
    };

export interface PreparedDevice {
  readonly deviceId: string;
  readonly lock: DeviceLock;
  readonly package: VerifiedPackage;
  /** Present when the device declares a model; display-only devices are skipped headless. */
  readonly model?: PreparedModel;
}

export interface PreparedInstance {
  readonly instanceId: string;
  readonly designator?: string;
  readonly deviceId: string;
  /** Resolved read-only property snapshot handed to the model factory. */
  readonly props: Readonly<Record<string, unknown>>;
  /** IR-declared plain properties handed to the board. */
  readonly boardProps: Readonly<Record<string, BoardPropertyValue>>;
  readonly writableDisks: readonly WritableDisk[];
  readonly programs?: Readonly<Record<string, ResolvedProgramMetadata>>;
}

export interface PreparedSession {
  readonly document: FusedDocument;
  readonly devices: ReadonlyMap<string, PreparedDevice>;
  /** Modeled instances in document order. */
  readonly instances: readonly PreparedInstance[];
  readonly nets: readonly FusedNet[];
}

/**
 * Prepares one headless session.
 *
 * @throws {FusedPreparationError} after reporting every problem through `onDiagnostic`.
 */
export async function prepareFusedSession(input: PrepareInput): Promise<PreparedSession> {
  const batch = new DiagnosticBatch();
  const failure = (): FusedPreparationError => {
    const diagnostics: RuntimeDiagnostic[] = batch.drain();
    for (const entry of diagnostics) {
      input.onDiagnostic?.(entry);
    }
    return new FusedPreparationError(diagnostics);
  };

  let document: FusedDocument;
  try {
    document = parseFusedDocument(input.document);
  } catch (cause) {
    batch.add(cause, 'schema/invalid-value');
    throw failure();
  }

  const deviceIds: string[] = [];
  for (const instance of document.instances) {
    if (!deviceIds.includes(instance.device)) {
      deviceIds.push(instance.device);
    }
  }

  const devices = new Map<string, PreparedDevice>();
  const manifests = new Map<string, UnifiedDeviceManifest>();
  for (const deviceId of deviceIds) {
    const dependency = document.dependencies[deviceId];
    if (dependency === undefined) {
      batch.addProblem(
        problem('document/unlocked-device', `Instance device "${deviceId}" is not locked.`),
      );
      continue;
    }
    let verified: VerifiedPackage;
    try {
      verified = await openDevicePackage(
        input.registry,
        { id: deviceId, version: dependency.version, integrity: dependency.integrity },
        input.hostApiVersion,
      );
    } catch (cause) {
      batch.add(cause, 'package/not-found');
      continue;
    }
    manifests.set(deviceId, verified.manifest);
    devices.set(deviceId, {
      deviceId,
      lock: verified.lock,
      package: verified,
    });
  }
  if (!batch.empty) {
    throw failure();
  }

  // View layout identities need the device manifest, so they are checked here and not by the
  // document parser; a layout that names an undeclared view would otherwise only fail on display.
  for (const [index, instance] of document.instances.entries()) {
    const layout = instance.viewLayout;
    const manifest = manifests.get(instance.device);
    if (layout === undefined || manifest === undefined) {
      continue;
    }
    const declared = manifest.view ?? {};
    const seen = new Set<string>();
    layout.views.forEach((entry, at) => {
      const pointer = `/instances/${index}/viewLayout/views/${at}/viewId`;
      if (seen.has(entry.viewId)) {
        batch.addProblem(
          problem(
            'document/invalid-view-layout',
            `Instance "${instance.id}" lists the view "${entry.viewId}" more than once.`,
            pointer,
          ),
          instance.id,
        );
        return;
      }
      seen.add(entry.viewId);
      if (!Object.hasOwn(declared, entry.viewId)) {
        batch.addProblem(
          problem(
            'document/invalid-view-layout',
            `Instance "${instance.id}" references the view "${entry.viewId}", which ${instance.device} does not declare.`,
            pointer,
          ),
          instance.id,
        );
      }
    });
  }
  if (!batch.empty) {
    throw failure();
  }

  let nets: readonly FusedNet[];
  try {
    nets = deriveFusedTopology(document, manifests).nets;
  } catch (cause) {
    batch.add(cause, 'net/reference-conflict');
    throw failure();
  }

  for (const [deviceId, device] of devices) {
    const definition = device.package.manifest.model;
    if (definition === undefined) {
      continue;
    }
    const loaded = await loadModelModule(device, definition.entry, definition.kind, input, batch);
    if (loaded === undefined) {
      continue;
    }
    devices.set(deviceId, { ...device, model: loaded });
  }
  if (!batch.empty) {
    throw failure();
  }

  const instances: PreparedInstance[] = [];
  const diskPaths = new Set<string>();
  for (const [index, instance] of document.instances.entries()) {
    const device = devices.get(instance.device);
    const model = device?.model;
    if (device === undefined || model === undefined) {
      continue;
    }
    try {
      const binaryOverrides = input.binaryOverrides?.get(instance.id);
      const irProperties =
        model.kind === 'device' ? propertyDeclarations(model.ir) : new Map<string, ValueTypeIR>();
      for (const name of binaryOverrides?.keys() ?? []) {
        if (model.kind === 'device') {
          const type = irProperties.get(name);
          if ((type?.kind === 'optional' ? type.inner.kind : type?.kind) !== 'bytes') {
            throw new Error(
              `Runtime binary override "${name}" does not name a byte property of the model.`,
            );
          }
        } else {
          const descriptor = device.package.manifest.properties?.[name];
          if (descriptor?.type !== 'binary' && descriptor?.type !== 'image') {
            throw new Error(
              `Runtime binary override "${name}" does not name a byte property of the model.`,
            );
          }
        }
      }
      const resolution = await resolveInstanceProperties({
        instanceId: instance.id,
        package: device.package,
        descriptors: device.package.manifest.properties ?? {},
        overrides: instance.properties ?? {},
        ...(binaryOverrides === undefined ? {} : { binaryOverrides }),
        irProperties,
        pointer: ['instances', String(index), 'properties'],
        ...(input.resolveResource === undefined ? {} : { resolveResource: input.resolveResource }),
        ...(input.readDisk === undefined ? {} : { readDisk: input.readDisk }),
        ...(input.programs === undefined ? {} : { programs: input.programs }),
      });
      for (const disk of resolution.writableDisks) {
        const pointer = `/instances/${index}/properties/${disk.property}`;
        if (input.writableDisks !== true) {
          batch.add(
            new PreparationError([
              problem('disk/write-unavailable', 'No disk writer is configured.', pointer),
            ]),
            'disk/write-unavailable',
            instance.id,
          );
        } else if (diskPaths.has(disk.path)) {
          batch.add(
            new PreparationError([
              problem(
                'disk/duplicate-target',
                'A writable disk already targets this deviceData path in the session.',
                pointer,
              ),
            ]),
            'disk/duplicate-target',
            instance.id,
          );
        }
        diskPaths.add(disk.path);
      }
      instances.push({
        instanceId: instance.id,
        ...(instance.designator === undefined ? {} : { designator: instance.designator }),
        deviceId: instance.device,
        props: resolution.props,
        boardProps: resolution.boardProps,
        writableDisks: resolution.writableDisks,
        ...(resolution.programs === undefined ? {} : { programs: resolution.programs }),
      });
    } catch (cause) {
      batch.add(cause, 'runtime/prepare-failed', instance.id);
    }
  }
  if (!batch.empty) {
    throw failure();
  }

  const modeled = new Set(instances.map((instance) => instance.instanceId));
  const boardNets = nets
    .map((net) => ({
      ...net,
      pins: net.pins.filter((pin) => modeled.has(pin.instance)),
    }))
    .filter((net) => net.pins.length > 0);

  return Object.freeze({
    document,
    devices,
    instances: Object.freeze(instances),
    nets: Object.freeze(boardNets),
  });
}

async function loadModelModule(
  device: PreparedDevice,
  entry: string,
  kind: ModelKind | undefined,
  input: PrepareInput,
  batch: DiagnosticBatch,
): Promise<PreparedModel | undefined> {
  let namespace: unknown;
  try {
    namespace = await input.loadModule(device.package.source, entry);
  } catch (cause) {
    batch.addProblem(
      problem(
        'model/execution-failed',
        `Cannot load ${device.deviceId}/${entry}: ${messageOf(cause)}`,
      ),
    );
    return undefined;
  }
  const candidate = namespace as {
    model?: unknown;
    create?: unknown;
    composite?: unknown;
  } | null;
  if (typeof namespace !== 'object' && typeof namespace !== 'function') {
    batch.add(
      problem(
        'model/invalid-interface',
        kind === 'composite'
          ? `${device.deviceId}/${entry} must export a composite board definition.`
          : `${device.deviceId}/${entry} must export the model IR and a create factory.`,
      ),
      'model/invalid-interface',
    );
    return undefined;
  }
  if (kind === 'composite') {
    const raw = candidate?.composite as {
      kind?: unknown;
      pins?: unknown;
      compose?: unknown;
      bind?: unknown;
    } | null;
    if (
      typeof raw !== 'object' ||
      raw === null ||
      raw.kind !== 'composite' ||
      typeof raw.compose !== 'function' ||
      typeof raw.bind !== 'function'
    ) {
      batch.add(
        problem(
          'model/invalid-interface',
          `${device.deviceId}/${entry} must export "composite" with kind "composite", "compose", and "bind".`,
        ),
        'model/invalid-interface',
      );
      return undefined;
    }
    if (
      raw.pins !== undefined &&
      (!Array.isArray(raw.pins) || raw.pins.some((p) => typeof p !== 'string'))
    ) {
      batch.addProblem(
        problem(
          'model/invalid-interface',
          `Composite pins of ${device.deviceId} must be an array of pin names.`,
          '/pins',
        ),
      );
      return undefined;
    }
    const declaredPins: readonly string[] = (raw.pins as readonly string[] | undefined) ?? [];
    const manifestPins = Object.keys(device.package.manifest.pins ?? {});
    const missing = declaredPins.filter((pin) => !manifestPins.includes(pin));
    const undeclared = manifestPins.filter((pin) => !declaredPins.includes(pin));
    if (missing.length > 0 || undeclared.length > 0) {
      batch.addProblem(
        problem(
          'model/invalid-interface',
          `Pins of composite board ${device.deviceId} differ between manifest and composite definition ` +
            `(composite only: ${missing.join(', ') || 'none'}; manifest only: ${undeclared.join(', ') || 'none'}).`,
          '/pins',
        ),
      );
      return undefined;
    }
    return {
      kind: 'composite',
      definition: raw as CompositeBoardDefinition,
    };
  }
  if (candidate?.model === undefined || candidate.create === undefined) {
    batch.add(
      problem(
        'model/invalid-interface',
        `${device.deviceId}/${entry} must export "model" and "create".`,
      ),
      'model/invalid-interface',
    );
    return undefined;
  }
  if (typeof candidate.create !== 'function') {
    batch.add(
      problem(
        'model/invalid-interface',
        `${device.deviceId}/${entry} exports a non-function "create".`,
      ),
      'model/invalid-interface',
    );
    return undefined;
  }

  let ir: DeviceIR;
  try {
    ir = validateDeviceIR(candidate.model);
  } catch (cause) {
    batch.add(cause, 'model/invalid-interface');
    return undefined;
  }

  // Same rules as the SDK build: pins, property types, nullability, enum members and literal
  // defaults must agree before any factory sees the module.
  const disagreements = checkModelAgreement(device.package.manifest, ir);
  if (disagreements.length > 0) {
    for (const entry of disagreements) {
      batch.addProblem(entry);
    }
    return undefined;
  }

  return { kind: 'device', ir, create: candidate.create as FusedModelFactory };
}

function propertyDeclarations(ir: DeviceIR): ReadonlyMap<string, ValueTypeIR> {
  const declarations = new Map<string, ValueTypeIR>();
  for (const declaration of ir.declarations) {
    if (declaration.kind === 'property') {
      declarations.set(declaration.name, declaration.type);
    }
  }
  return declarations;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
