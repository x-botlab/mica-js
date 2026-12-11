/**
 * Instance property resolution of the headless runtime (RFC 0020 / RFC 0026).
 *
 * Every declared property is resolved from the document override or the manifest default before a
 * model factory runs: resources become independent byte snapshots, firmware becomes a parsed
 * read-only image, `disk` images are captured from `deviceData/` or the asset resolver, and scalar
 * values are checked against the descriptor constraints. The same resolution feeds the board
 * (IR-declared plain properties) and the model snapshot.
 */
import { deviceDataPathProblem } from '@mica-js/document/fused';
import type {
  DeviceDataReference,
  DevicePropertyDescriptor,
  FirmwareAddressSpace,
  FirmwareFileReference,
  FirmwareImage,
  ProgramProjectReference,
  ProgramReference,
  MemoryProgram,
  ProgramFiles,
  PropertyValue,
  ResourceReference,
} from '@mica-js/document/fused';
import type { ValueTypeIR } from '@mica-js/device-model';
import { cloneProgramReference } from './debug.js';
import { PreparationError, problem } from './diagnostics.js';
import type { PreparationProblem } from './diagnostics.js';
import {
  binFirmwareImage,
  firmwareFormatOf,
  isDecodedFormat,
  readonlyBytes,
  type FirmwareFormat,
} from './firmware.js';
import { isPackagePath, type VerifiedPackage } from './package.js';
import {
  checkProgramPath,
  createProgramFiles,
  readProgramArchive,
  PROGRAM_LIMITS,
  ProgramError,
  type ProgramArtifact,
  type ProgramFile,
  type ProgramSources,
  type ProgramTarget,
} from './program.js';
import { decodeMemoryProgram } from './program-memory.js';

/** Property value handed to the simulator board; IR properties only. */
export type BoardPropertyValue = number | boolean | string | null | Uint8Array;

/** One external asset read the host must answer. */
export interface ResourceRequest {
  readonly instanceId: string;
  readonly property: string;
  readonly reference: ResourceReference;
}

/** Explicit resolver of asset-library property resources. */
export type ResourceResolver = (request: ResourceRequest) => Promise<Uint8Array>;

/** Reads one raw image from the document's `deviceData/` directory (RFC 0029). */
export type DiskReader = (path: string, signal?: AbortSignal) => Promise<Uint8Array>;

/** Replaces one `deviceData/` file with the final session image (RFC 0029). */
export type DiskWriter = (path: string, bytes: Uint8Array) => Promise<void>;

export interface WritableDisk {
  readonly property: string;
  readonly path: string;
  readonly initial: Uint8Array;
  readonly bytes: Uint8Array;
}

export interface ResolvedProgramMetadata {
  readonly reference: ProgramReference;
  readonly fingerprint?: string;
}

export interface PropertyResolution {
  /** Independent read-only snapshot handed to the model factory. */
  readonly props: Readonly<Record<string, unknown>>;
  /** IR-declared plain properties handed to the board. */
  readonly boardProps: Readonly<Record<string, BoardPropertyValue>>;
  readonly writableDisks: readonly WritableDisk[];
  /** Captured program reference and artifact fingerprint per non-null `program` property. */
  readonly programs?: Readonly<Record<string, ResolvedProgramMetadata>>;
}

export interface PropertyResolutionInput {
  readonly instanceId: string;
  /** Device package the instance locks; `package` references resolve inside it. */
  readonly package: VerifiedPackage;
  readonly descriptors: Readonly<Record<string, DevicePropertyDescriptor>>;
  readonly overrides: Readonly<Record<string, PropertyValue>>;
  /** Resolved binary bytes for this run, independent of the document. */
  readonly binaryOverrides?: ReadonlyMap<string, Uint8Array>;
  /** Property declarations of the model IR, keyed by name. */
  readonly irProperties: ReadonlyMap<string, ValueTypeIR>;
  readonly resolveResource?: ResourceResolver;
  /** Reads the document's `deviceData/` images; required for `deviceData` disk references. */
  readonly readDisk?: DiskReader;
  readonly programs?: ProgramSources;
  readonly signal?: AbortSignal;
  /** JSON Pointer of the instance properties, used for preparational diagnostics. */
  readonly pointer: readonly string[];
}

/**
 * Resolves every declared property of one instance.
 *
 * @throws {PreparationError} listing every property that cannot be prepared.
 */
export async function resolveInstanceProperties(
  input: PropertyResolutionInput,
): Promise<PropertyResolution> {
  const problems: PreparationProblem[] = [];
  const props: Record<string, unknown> = {};
  const writableDisks: WritableDisk[] = [];
  const programs: Record<string, ResolvedProgramMetadata> = {};
  // `binary` / `image` reach the model as read-only snapshots and the core as plain bytes.
  const boardBytes = new Map<string, Uint8Array>();
  const descriptors = input.descriptors;

  for (const key of Object.keys(input.overrides)) {
    if (!Object.hasOwn(descriptors, key)) {
      problems.push(
        problem(
          'schema/invalid-value',
          `Instance ${input.instanceId} sets the undeclared property "${key}".`,
          pointerOf(input.pointer, key),
        ),
      );
    }
  }

  for (const [name, descriptor] of Object.entries(descriptors)) {
    const pointer = pointerOf(input.pointer, name);
    const binary = input.binaryOverrides?.get(name);
    if (descriptor.type === 'binary' && binary !== undefined) {
      const bytes = binary.slice();
      props[name] = readonlyBytes(bytes);
      boardBytes.set(name, bytes);
      continue;
    }
    const raw: PropertyValue | undefined = Object.hasOwn(input.overrides, name)
      ? input.overrides[name]
      : descriptor.default;
    if (raw === undefined) {
      problems.push(
        problem(
          'schema/missing-field',
          `Property "${name}" of ${input.instanceId} has neither a default nor an instance value.`,
          pointer,
        ),
      );
      continue;
    }
    if (raw === null) {
      if (descriptor.nullable !== true) {
        problems.push(
          problem(
            'schema/invalid-value',
            `Property "${name}" of ${input.instanceId} is not nullable.`,
            pointer,
          ),
        );
        continue;
      }
      props[name] = null;
      continue;
    }
    if (isDeviceDataReference(raw) && descriptor.type !== 'disk') {
      problems.push(
        problem(
          'schema/invalid-value',
          `Property "${name}" is ${descriptor.type} and does not accept a deviceData reference.`,
          pointer,
        ),
      );
      continue;
    }
    if (descriptor.type === 'program') {
      const resolved = await resolveProgram(input, name, descriptor, raw, problems, pointer);
      if (resolved !== undefined) {
        props[name] = resolved.value;
        programs[name] = resolved.metadata;
      }
      continue;
    }
    if (descriptor.type === 'firmware') {
      const image = await resolveFirmware(input, name, descriptor, raw, problems, pointer);
      if (image !== undefined) {
        props[name] = image;
      }
      continue;
    }
    if (descriptor.type === 'disk') {
      const image = await resolveDisk(input, name, descriptor, raw, problems, pointer);
      if (image === undefined) continue;
      if (descriptor.access === 'read-write') {
        if (image.kind !== 'deviceData') continue;
        writableDisks.push({
          property: name,
          path: image.path,
          initial: image.bytes.slice(),
          bytes: image.bytes,
        });
        props[name] = image.bytes;
      } else {
        props[name] = readonlyBytes(image.bytes);
      }
      continue;
    }
    if (descriptor.type === 'image' || descriptor.type === 'binary') {
      const bytes = await resolveBytes(input, name, descriptor, raw, problems, pointer);
      if (bytes !== undefined) {
        props[name] = readonlyBytes(bytes);
        boardBytes.set(name, bytes);
      }
      continue;
    }
    const scalar = checkScalar(descriptor, raw, problems, pointer, input.instanceId);
    if (scalar !== undefined) {
      props[name] = scalar;
    }
  }

  const boardProps: Record<string, BoardPropertyValue> = {};
  for (const [name, type] of input.irProperties) {
    const pointer = pointerOf(input.pointer, name);
    const descriptor = descriptors[name];
    if (descriptor === undefined) {
      problems.push(
        problem(
          'model/invalid-interface',
          `The model IR declares the property "${name}" but the manifest does not.`,
          pointer,
        ),
      );
      continue;
    }
    if (
      descriptor.type === 'firmware' ||
      descriptor.type === 'program' ||
      descriptor.type === 'disk'
    ) {
      problems.push(
        problem(
          'model/invalid-interface',
          `Property "${name}" is a ${descriptor.type} property and must not be declared by the model IR.`,
          pointer,
        ),
      );
      continue;
    }
    const kind = type.kind === 'optional' ? type.inner.kind : type.kind;
    const optional = type.kind === 'optional';
    const compatible =
      (kind === 'number' && (descriptor.type === 'number' || descriptor.type === 'integer')) ||
      (kind === 'bool' && descriptor.type === 'boolean') ||
      (kind === 'string' && (descriptor.type === 'string' || descriptor.type === 'color')) ||
      (kind === 'enum' && descriptor.type === 'enum') ||
      (kind === 'bytes' && (descriptor.type === 'image' || descriptor.type === 'binary'));
    if (!compatible) {
      problems.push(
        problem(
          'model/invalid-interface',
          `Property "${name}" is ${descriptor.type} in the manifest but ${kind} in the model IR.`,
          pointer,
        ),
      );
      continue;
    }
    if (optional !== (descriptor.nullable === true)) {
      problems.push(
        problem(
          'model/invalid-interface',
          `Property "${name}" must be declared ${optional ? 'nullable' : 'non-nullable'} in the manifest.`,
          pointer,
        ),
      );
      continue;
    }
    if (!Object.hasOwn(props, name)) {
      continue;
    }
    const value = props[name];
    if (value === null) {
      boardProps[name] = value;
      continue;
    }
    if (kind === 'bytes') {
      const bytes = boardBytes.get(name);
      if (bytes === undefined) {
        problems.push(
          problem(
            'model/invalid-interface',
            `Property "${name}" is a byte property the manifest value does not provide.`,
            pointer,
          ),
        );
        continue;
      }
      boardProps[name] = bytes.slice();
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      boardProps[name] = value;
      continue;
    }
    problems.push(
      problem(
        'model/invalid-interface',
        `Property "${name}" is not a plain value the core can consume.`,
        pointer,
      ),
    );
  }

  if (problems.length > 0) {
    throw new PreparationError(problems);
  }
  return {
    props: Object.freeze(props),
    boardProps: Object.freeze(boardProps),
    writableDisks,
    ...(Object.keys(programs).length === 0 ? {} : { programs: Object.freeze(programs) }),
  };
}

function pointerOf(base: readonly string[], key: string): string {
  const encoded = [...base, key].map((segment) => segment.replace(/~/g, '~0').replace(/\//g, '~1'));
  return `/${encoded.join('/')}`;
}

function checkScalar(
  descriptor: DevicePropertyDescriptor,
  raw: PropertyValue,
  problems: PreparationProblem[],
  pointer: string,
  instanceId: string,
): string | number | boolean | undefined {
  const reject = (expected: string): undefined => {
    problems.push(
      problem(
        'schema/invalid-value',
        `Property "${descriptor.type}" of ${instanceId} must be ${expected}.`,
        pointer,
      ),
    );
    return undefined;
  };
  switch (descriptor.type) {
    case 'string': {
      if (typeof raw !== 'string') {
        return reject('a string');
      }
      if (descriptor.maxLength !== undefined && [...raw].length > descriptor.maxLength) {
        return reject(`at most ${descriptor.maxLength} characters`);
      }
      return raw;
    }
    case 'color': {
      if (typeof raw !== 'string') {
        return reject('a color string');
      }
      // RFC 0009: `alpha` also accepts 6 digits, which the editor normalizes to `#RRGGBBAA`.
      const pattern =
        descriptor.alpha === true ? /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/ : /^#[0-9A-Fa-f]{6}$/;
      return pattern.test(raw)
        ? raw
        : reject(descriptor.alpha === true ? '#RRGGBB or #RRGGBBAA' : '#RRGGBB');
    }
    case 'integer': {
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
        return reject('a safe integer');
      }
      return inBounds(descriptor, raw) ?? reject(bounds(descriptor));
    }
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return reject('a finite number');
      }
      if (descriptor.exclusiveMin !== undefined && !(raw > descriptor.exclusiveMin)) {
        return reject(`greater than ${descriptor.exclusiveMin}`);
      }
      return inBounds(descriptor, raw) ?? reject(bounds(descriptor));
    }
    case 'boolean':
      return typeof raw === 'boolean' ? raw : reject('a boolean');
    case 'enum': {
      const options = descriptor.options ?? [];
      if (typeof raw !== 'string' || !options.some((option) => option.value === raw)) {
        return reject(
          options.length === 0
            ? 'one of the declared options'
            : `one of ${options.map((option) => JSON.stringify(option.value)).join(', ')}`,
        );
      }
      return raw;
    }
    default:
      return reject(descriptor.type);
  }
}

function inBounds(descriptor: DevicePropertyDescriptor, value: number): number | undefined {
  if (descriptor.min !== undefined && value < descriptor.min) {
    return undefined;
  }
  if (descriptor.max !== undefined && value > descriptor.max) {
    return undefined;
  }
  return value;
}

function bounds(descriptor: DevicePropertyDescriptor): string {
  const parts: string[] = [];
  if (descriptor.min !== undefined) {
    parts.push(`>= ${descriptor.min}`);
  }
  if (descriptor.max !== undefined) {
    parts.push(`<= ${descriptor.max}`);
  }
  return parts.length === 0 ? 'in range' : parts.join(' and ');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResourceReference(value: unknown): value is ResourceReference {
  return (
    isRecord(value) &&
    ((value['mode'] === 'package' && typeof value['src'] === 'string') ||
      (value['mode'] === 'asset' &&
        typeof value['assetId'] === 'string' &&
        typeof value['name'] === 'string'))
  );
}

function isDeviceDataReference(value: unknown): value is DeviceDataReference {
  return (
    isRecord(value) &&
    value['mode'] === 'deviceData' &&
    typeof value['path'] === 'string' &&
    Object.keys(value).every((key) => key === 'mode' || key === 'path')
  );
}

function isAssetDiskReference(
  value: unknown,
): value is Extract<ResourceReference, { readonly mode: 'asset' }> {
  return (
    isRecord(value) &&
    value['mode'] === 'asset' &&
    typeof value['assetId'] === 'string' &&
    value['assetId'].length > 0 &&
    typeof value['name'] === 'string' &&
    value['name'].length > 0 &&
    Object.keys(value).every((key) => key === 'mode' || key === 'assetId' || key === 'name')
  );
}

function isFirmwareReference(
  value: unknown,
): value is FirmwareFileReference | ProgramProjectReference {
  if (!isRecord(value)) {
    return false;
  }
  const mode = value['mode'];
  if (mode === 'project') {
    return typeof value['projectId'] === 'string';
  }
  return isResourceReference(value);
}

function fileNameOf(src: string): string | undefined {
  const parts = src.split('/');
  return parts[parts.length - 1];
}

async function readResourceBytes(
  input: PropertyResolutionInput,
  name: string,
  descriptor: DevicePropertyDescriptor,
  reference: ResourceReference,
  problems: PreparationProblem[],
  pointer: string,
): Promise<Uint8Array | undefined> {
  const maxBytes = descriptor.maxBytes;
  const fail = (code: string, message: string): undefined => {
    problems.push(problem(code, message, pointer));
    return undefined;
  };
  let bytes: Uint8Array;
  switch (reference.mode) {
    case 'package': {
      if (!isPackagePath(reference.src)) {
        return fail(
          'package/invalid-path',
          `Property "${name}" references the non-normalized package path "${reference.src}".`,
        );
      }
      try {
        bytes = await input.package.read(reference.src, maxBytes);
      } catch (cause) {
        problems.push(...asProblems(cause, 'package/not-found'));
        return undefined;
      }
      break;
    }
    case 'asset': {
      const resolver = input.resolveResource;
      if (resolver === undefined) {
        return fail(
          'runtime/prepare-failed',
          `Property "${name}" uses a "${reference.mode}" resource but the runtime was created without a resolveResource function.`,
        );
      }
      let resolved: Uint8Array;
      try {
        resolved = await resolver({
          instanceId: input.instanceId,
          property: name,
          reference,
        });
      } catch (cause) {
        return fail(
          'package/not-found',
          `Property "${name}" could not read asset "${reference.assetId}": ${messageOf(cause)}`,
        );
      }
      if (!(resolved instanceof Uint8Array)) {
        return fail(
          'package/not-found',
          `The resolveResource function returned no bytes for property "${name}".`,
        );
      }
      bytes = resolved.slice();
      break;
    }
    default:
      return fail('schema/invalid-value', `Property "${name}" uses an unknown resource mode.`);
  }
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    return fail(
      'package/resource-limit',
      `Property "${name}" is ${bytes.length} bytes, above the declared limit of ${maxBytes}.`,
    );
  }
  return bytes.slice();
}

type ResolvedDiskImage =
  | { readonly kind: 'deviceData'; readonly bytes: Uint8Array; readonly path: string }
  | { readonly kind: 'asset'; readonly bytes: Uint8Array };

async function resolveDisk(
  input: PropertyResolutionInput,
  name: string,
  descriptor: DevicePropertyDescriptor,
  raw: PropertyValue,
  problems: PreparationProblem[],
  pointer: string,
): Promise<ResolvedDiskImage | undefined> {
  const writable = descriptor.access === 'read-write';
  let resolved: Uint8Array;
  let kind: ResolvedDiskImage['kind'];
  let deviceDataPath: string | undefined;

  if (isDeviceDataReference(raw)) {
    const pathProblem = deviceDataPathProblem(raw.path);
    if (pathProblem !== undefined) {
      problems.push(problem('schema/invalid-value', `A disk path ${pathProblem}.`, pointer));
      return undefined;
    }
    const reader = input.readDisk;
    if (reader === undefined) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `Property "${name}" uses a deviceData reference but the runtime was created without a readDisk function.`,
          pointer,
        ),
      );
      return undefined;
    }
    try {
      resolved = await reader(raw.path, input.signal);
    } catch (cause) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `Property "${name}" could not read deviceData "${raw.path}": ${messageOf(cause)}`,
          pointer,
        ),
      );
      return undefined;
    }
    if (!(resolved instanceof Uint8Array)) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `The readDisk function returned no bytes for property "${name}".`,
          pointer,
        ),
      );
      return undefined;
    }
    kind = 'deviceData';
    deviceDataPath = raw.path;
  } else if (!writable && isAssetDiskReference(raw)) {
    const resolver = input.resolveResource;
    if (resolver === undefined) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `Property "${name}" uses an asset reference but the runtime was created without a resolveResource function.`,
          pointer,
        ),
      );
      return undefined;
    }
    try {
      resolved = await resolver({
        instanceId: input.instanceId,
        property: name,
        reference: raw,
      });
    } catch (cause) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `Property "${name}" could not read asset "${raw.assetId}": ${messageOf(cause)}`,
          pointer,
        ),
      );
      return undefined;
    }
    if (!(resolved instanceof Uint8Array)) {
      problems.push(
        problem(
          'disk/source-resolve-failed',
          `The resolveResource function returned no bytes for property "${name}".`,
          pointer,
        ),
      );
      return undefined;
    }
    kind = 'asset';
  } else {
    problems.push(
      problem(
        'schema/invalid-value',
        writable
          ? 'A writable disk requires a {"mode": "deviceData", "path": ...} reference.'
          : 'A read-only disk requires a {"mode": "deviceData", "path": ...} or {"mode": "asset", "assetId": ..., "name": ...} reference.',
        pointer,
      ),
    );
    return undefined;
  }

  const bytes = resolved.slice();
  if (descriptor.maxBytes !== undefined && bytes.length > descriptor.maxBytes) {
    problems.push(
      problem(
        'package/resource-limit',
        `Property "${name}" is ${bytes.length} bytes, above the declared limit of ${descriptor.maxBytes}.`,
        pointer,
      ),
    );
    return undefined;
  }
  if (bytes.byteLength === 0) {
    problems.push(
      problem('disk/empty-image', 'A ROM image must contain at least one byte.', pointer),
    );
    return undefined;
  }
  return kind === 'deviceData'
    ? { kind: 'deviceData', bytes, path: deviceDataPath! }
    : { kind: 'asset', bytes };
}

async function resolveBytes(
  input: PropertyResolutionInput,
  name: string,
  descriptor: DevicePropertyDescriptor,
  raw: PropertyValue,
  problems: PreparationProblem[],
  pointer: string,
): Promise<Uint8Array | undefined> {
  if (isResourceReference(raw)) {
    return readResourceBytes(input, name, descriptor, raw, problems, pointer);
  }
  problems.push(
    problem(
      'schema/invalid-type',
      `Property "${name}" of ${input.instanceId} must be a resource reference ({"src": ..., "mode": ...}).`,
      pointer,
    ),
  );
  return undefined;
}

interface ResolvedProgramResult {
  readonly value: MemoryProgram | ProgramFiles;
  readonly metadata: ResolvedProgramMetadata;
}

async function resolveProgram(
  input: PropertyResolutionInput,
  name: string,
  descriptor: DevicePropertyDescriptor,
  raw: PropertyValue,
  problems: PreparationProblem[],
  pointer: string,
): Promise<ResolvedProgramResult | undefined> {
  const fail = (code: string, message: string): undefined => {
    problems.push(problem(code, message, pointer));
    return undefined;
  };
  if (
    !isFirmwareReference(raw) ||
    (descriptor.loader !== 'memory' && descriptor.loader !== 'filesystem')
  )
    return fail('schema/invalid-value', 'A program requires a valid reference and loader.');
  const target: ProgramTarget = {
    deviceId: input.package.lock.id,
    property: name,
    loader: descriptor.loader,
  };
  const sourceFailure = (cause: unknown, fallback: string): undefined => {
    const code =
      isRecord(cause) &&
      typeof cause['code'] === 'string' &&
      ['program/resource-limit', 'program/invalid-path'].includes(cause['code'])
        ? cause['code']
        : fallback;
    return fail(code, messageOf(cause));
  };
  let artifact: ProgramArtifact;
  try {
    if (raw.mode === 'project') {
      const projects = input.programs?.projects;
      if (projects === undefined)
        return fail('program/project-resolve-failed', 'No program project provider is configured.');
      let resolved: unknown;
      try {
        resolved =
          input.signal === undefined
            ? await projects.resolve(raw.projectId, target)
            : await projects.resolve(raw.projectId, target, input.signal);
      } catch (cause) {
        return sourceFailure(cause, 'program/project-resolve-failed');
      }
      if (
        !isRecord(resolved) ||
        (resolved['kind'] !== 'memory' && resolved['kind'] !== 'filesystem')
      )
        return fail(
          'program/project-resolve-failed',
          'The program project returned no valid artifact.',
        );
      if (resolved['kind'] !== descriptor.loader)
        return fail(
          'program/loader-mismatch',
          'The project artifact does not match the program loader.',
        );
      const fingerprint =
        typeof resolved['fingerprint'] === 'string' ? resolved['fingerprint'] : undefined;
      if (resolved['kind'] === 'filesystem') {
        if (!Array.isArray(resolved['files']))
          return fail(
            'program/project-resolve-failed',
            'The program project returned no file set.',
          );
        artifact = {
          kind: 'filesystem',
          files: resolved['files'],
          ...(fingerprint === undefined ? {} : { fingerprint }),
        };
      } else {
        const format = resolved['format'];
        const data = resolved['data'];
        if (
          (format !== 'bin' && format !== 'hex' && format !== 'elf') ||
          !(data instanceof Uint8Array)
        )
          return fail(
            'program/project-resolve-failed',
            'The program project returned an invalid memory artifact.',
          );
        artifact = {
          kind: 'memory',
          format,
          data,
          ...(fingerprint === undefined ? {} : { fingerprint }),
        };
      }
    } else {
      if (descriptor.loader === 'filesystem') {
        let files: readonly ProgramFile[];
        if (raw.mode === 'package') {
          checkProgramPath(raw.src);
          const prefix = `${raw.src}/`;
          const entries = Object.entries(input.package.files).filter(([path]) =>
            path.startsWith(prefix),
          );
          if (entries.length === 0)
            return fail(
              'package/not-found',
              `Package program directory ${raw.src} does not exist.`,
            );
          if (entries.length > PROGRAM_LIMITS.maxFiles)
            throw new ProgramError(
              'program/resource-limit',
              'Program file count exceeds the fixed limit.',
            );
          let total = 0;
          for (const [path, record] of entries) {
            checkProgramPath(path.slice(prefix.length));
            total += record.size;
            if (record.size > PROGRAM_LIMITS.maxFileBytes || total > PROGRAM_LIMITS.maxTotalBytes)
              throw new ProgramError(
                'program/resource-limit',
                'Package program bytes exceed the fixed limits.',
              );
          }
          const captured: ProgramFile[] = [];
          for (const [path] of entries)
            captured.push({
              path: path.slice(prefix.length),
              data: await input.package.read(path, PROGRAM_LIMITS.maxFileBytes),
            });
          files = captured;
        } else {
          const bytes = await readResourceBytes(input, name, descriptor, raw, problems, pointer);
          if (bytes === undefined) return undefined;
          files = readProgramArchive(bytes);
        }
        artifact = { kind: 'filesystem', files };
      } else {
        const sourceName = raw.mode === 'package' ? raw.src : raw.name;
        const format = firmwareFormatOf(sourceName);
        if (format === undefined)
          return fail('program/unknown-format', `Unknown program file format: ${sourceName}.`);
        if (!descriptor.formats?.includes(format))
          return fail(
            'program/unsupported-format',
            `The program property does not accept ${format}.`,
          );
        const data = await readResourceBytes(input, name, descriptor, raw, problems, pointer);
        if (data === undefined) return undefined;
        if (!(data instanceof Uint8Array))
          return fail(
            'program/source-resolve-failed',
            'The program file resolver returned no bytes.',
          );
        artifact = { kind: 'memory', format, data };
      }
    }
    let value: MemoryProgram | ProgramFiles;
    if (artifact.kind === 'filesystem') {
      if (raw.addressSpace !== undefined || raw.loadAddress !== undefined)
        return fail('schema/invalid-value', 'Filesystem programs do not accept address overrides.');
      value = createProgramFiles(artifact.files);
    } else {
      value = decodeMemoryProgram(artifact.format, artifact.data, descriptor, raw);
    }
    return {
      value,
      metadata: Object.freeze({
        reference: cloneProgramReference(raw),
        ...(artifact.fingerprint === undefined ? {} : { fingerprint: artifact.fingerprint }),
      }),
    };
  } catch (cause) {
    if (cause instanceof ProgramError) {
      const code =
        raw.mode === 'project' && cause.code === 'program/source-resolve-failed'
          ? 'program/project-resolve-failed'
          : cause.code;
      return fail(code, cause.message);
    }
    if (cause instanceof PreparationError) {
      for (const item of cause.problems)
        problems.push(
          problem(
            item.code === 'package/resource-limit' ? 'program/resource-limit' : item.code,
            item.message,
            pointer,
          ),
        );
      return undefined;
    }
    throw cause;
  }
}

async function resolveFirmware(
  input: PropertyResolutionInput,
  name: string,
  descriptor: DevicePropertyDescriptor,
  raw: PropertyValue,
  problems: PreparationProblem[],
  pointer: string,
): Promise<FirmwareImage | undefined> {
  const fail = (code: string, message: string): undefined => {
    problems.push(problem(code, message, pointer));
    return undefined;
  };
  if (!isFirmwareReference(raw) || raw.mode === 'project') {
    return fail(
      'schema/invalid-type',
      `Property "${name}" of ${input.instanceId} must be a firmware reference.`,
    );
  }
  const maxBytes = descriptor.maxBytes;
  const spaces = descriptor.addressSpaces ?? {};
  const sourceName = raw.mode === 'package' ? raw.src : raw.name;
  const format: FirmwareFormat | undefined = firmwareFormatOf(fileNameOf(sourceName) ?? '');
  if (format === undefined) {
    return fail(
      'firmware/unknown-format',
      `Property "${name}" names "${sourceName}" whose extension is not a known firmware format.`,
    );
  }
  const bytes = await readResourceBytes(input, name, descriptor, raw, problems, pointer);

  if (bytes === undefined || format === undefined) {
    return undefined;
  }
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    return fail(
      'package/resource-limit',
      `Property "${name}" is ${bytes.length} bytes, above the declared limit of ${maxBytes}.`,
    );
  }

  const spaceId = raw.addressSpace ?? descriptor.addressSpace;
  const space: FirmwareAddressSpace | undefined =
    spaceId === undefined ? undefined : spaces[spaceId];
  if (spaceId === undefined || space === undefined) {
    return fail(
      'schema/invalid-value',
      `Property "${name}" selects the unknown address space ${JSON.stringify(spaceId)}.`,
    );
  }
  if (format !== 'bin' && raw.loadAddress !== undefined) {
    return fail(
      'schema/invalid-value',
      `Property "${name}" sets loadAddress, which only BIN firmware supports.`,
    );
  }
  if (format === 'elf' && raw.addressSpace !== undefined) {
    return fail(
      'schema/invalid-value',
      `Property "${name}" sets addressSpace, which ELF firmware does not support.`,
    );
  }
  if (!isDecodedFormat(format)) {
    return fail(
      'firmware/unsupported-format',
      `${format.toUpperCase()} firmware of property "${name}" is not decoded by this runtime yet; provide a BIN source.`,
    );
  }
  const address = raw.loadAddress ?? descriptor.loadAddress;
  if (address === undefined) {
    return fail(
      'firmware/out-of-range',
      `Property "${name}" has no load address for its BIN firmware.`,
    );
  }
  try {
    return binFirmwareImage(bytes, spaceId, space, address);
  } catch (cause) {
    return fail('firmware/out-of-range', `Property "${name}": ${messageOf(cause)}`);
  }
}

function asProblems(cause: unknown, fallbackCode: string): PreparationProblem[] {
  if (cause instanceof PreparationError) {
    return [...cause.problems];
  }
  return [problem(fallbackCode, messageOf(cause))];
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
