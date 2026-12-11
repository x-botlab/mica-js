/** Reading and validation of the unified device manifest (RFC 0020). */
import { FusedDocumentError } from './diagnostics';
import type { FusedDiagnostic, FusedDiagnosticCode } from './diagnostics';
import { readGeometry2D } from './geometry';
import { readPropertyDescriptors } from './manifest-properties';
import type { Geometry2D } from './types/geometry';
import type {
  DevicePropertyDescriptor,
  HtmlViewDefinition,
  PinDeclaration,
  UnifiedDeviceEntries,
  UnifiedDeviceManifest,
  View2DDefinition,
} from './types/manifest';
import type {
  DebugAddressBits,
  DebugAddressSpace,
  DebugCapabilities,
  DebugEndianness,
  DebugExceptionFilter,
  MethodDefinition,
  ModelDebugDeclaration,
  ModelDefinition,
  ValueType,
} from './types/model';
import {
  extensionProblem,
  isCodiconName,
  isDesignatorPrefix,
  isEventKey,
  isMemberKey,
  isNameSegment,
  isPinId,
  isSemVer,
  packagePathProblem,
} from './rules';
import { readTypeDeclarations, readValueType } from './value-type';
import {
  deepFreeze,
  forbidUnknownFields,
  hasErrors,
  hasOwn,
  isRecord,
  parseJsonInput,
  readArrayField,
  readBooleanField,
  readIntegerField,
  readObjectField,
  readStringField,
  report,
} from './read';

const DEVICE_ROOT_FIELDS = [
  'publisher',
  'name',
  'version',
  'description',
  'license',
  'engines',
  'displayName',
  'icon',
  'designatorPrefix',
  'entries',
  'preview3d',
  'properties',
  'pins',
  'model',
  'view2d',
  'view',
] as const;

/**
 * Package-manager fields are tolerated because a device manifest is also a published
 * `package.json`; they never override a device field.
 */
const PACKAGE_MANAGER_FIELDS = [
  '$schema',
  'author',
  'bugs',
  'bundleDependencies',
  'bundledDependencies',
  'contributors',
  'cpu',
  'dependencies',
  'devDependencies',
  'directories',
  'exports',
  'files',
  'funding',
  'homepage',
  'imports',
  'keywords',
  'main',
  'man',
  'module',
  'optionalDependencies',
  'os',
  'packageManager',
  'peerDependencies',
  'peerDependenciesMeta',
  'private',
  'publishConfig',
  'repository',
  'scripts',
  'sideEffects',
  'type',
  'types',
  'typings',
  'workspaces',
] as const;

/**
 * Parses a unified device manifest (RFC 0020).
 *
 * Strings are parsed as JSON text; any other value is validated as-is.
 *
 * @throws {FusedDocumentError} with the diagnostic code and JSON Pointer of every violation.
 */
export function parseUnifiedManifest(input: unknown): UnifiedDeviceManifest {
  const diagnostics: FusedDiagnostic[] = [];
  const parsed = parseJsonInput(input, diagnostics);
  if (!parsed.ok) {
    throw new FusedDocumentError(diagnostics);
  }
  const manifest = readManifest(parsed.value, diagnostics);
  if (manifest === undefined || hasErrors(diagnostics)) {
    throw new FusedDocumentError(diagnostics);
  }
  return deepFreeze(manifest);
}

function readManifest(
  value: unknown,
  diagnostics: FusedDiagnostic[],
): UnifiedDeviceManifest | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'json/not-object', 'Manifest must be a JSON object.', []);
    return undefined;
  }
  forbidUnknownFields(value, [...DEVICE_ROOT_FIELDS, ...PACKAGE_MANAGER_FIELDS], [], diagnostics);

  const publisher = readIdentity(value, 'publisher', diagnostics);
  const name = readIdentity(value, 'name', diagnostics);
  const version = readVersion(value, diagnostics);
  const description = readStringField(value, 'description', [], diagnostics, false);
  const license = readStringField(value, 'license', [], diagnostics, false);
  const engines = readEngines(value, [], diagnostics);
  const displayName = readStringField(value, 'displayName', [], diagnostics, true, {
    nonEmpty: true,
  });
  const icon = readIcon(value, [], diagnostics);
  const designatorPrefix = readDesignatorPrefix(value, [], diagnostics);
  const entries = hasOwn(value, 'entries')
    ? readEntries(value['entries'], ['entries'], diagnostics)
    : undefined;
  const preview = hasOwn(value, 'preview3d')
    ? readObjectField(value, 'preview3d', [], diagnostics)
    : undefined;
  const previewSrc =
    preview === undefined
      ? undefined
      : readPackageFilePath(
          preview,
          'src',
          ['preview3d'],
          diagnostics,
          ['.glb'],
          'package/invalid-path',
        );
  if (preview !== undefined) forbidUnknownFields(preview, ['src'], ['preview3d'], diagnostics);
  const hasProperties = hasOwn(value, 'properties');
  const properties = hasProperties
    ? readPropertyDescriptors(value['properties'], ['properties'], diagnostics)
    : undefined;
  const pins = hasOwn(value, 'pins') ? readPins(value['pins'], ['pins'], diagnostics) : undefined;
  const modelDeclared = hasOwn(value, 'model');
  const model = modelDeclared
    ? readModel(value['model'], ['model'], diagnostics, properties, hasProperties)
    : undefined;
  const pinIds = Object.keys(pins ?? {});
  const view2d = hasOwn(value, 'view2d')
    ? readView2d(value['view2d'], ['view2d'], diagnostics, pinIds)
    : undefined;
  const view = hasOwn(value, 'view')
    ? readViewMap(value['view'], ['view'], diagnostics)
    : undefined;

  if (pinIds.length > 0 && !modelDeclared) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'A device that declares pins must declare its model.',
      ['model'],
    );
  }

  if (
    publisher === undefined ||
    name === undefined ||
    version === undefined ||
    engines === undefined ||
    displayName === undefined ||
    (hasOwn(value, 'icon') && icon === undefined) ||
    (hasOwn(value, 'designatorPrefix') && designatorPrefix === undefined) ||
    (hasOwn(value, 'entries') && entries === undefined) ||
    (hasOwn(value, 'properties') && properties === undefined) ||
    (hasOwn(value, 'pins') && pins === undefined) ||
    (modelDeclared && model === undefined) ||
    (hasOwn(value, 'view2d') && view2d === undefined) ||
    (hasOwn(value, 'view') && view === undefined)
  ) {
    return undefined;
  }

  return {
    publisher,
    name,
    version,
    ...(description === undefined ? {} : { description }),
    ...(license === undefined ? {} : { license }),
    engines,
    displayName,
    ...(icon === undefined ? {} : { icon }),
    ...(designatorPrefix === undefined ? {} : { designatorPrefix }),
    ...(entries === undefined ? {} : { entries }),
    ...(previewSrc === undefined ? {} : { preview3d: { src: previewSrc } }),
    ...(properties === undefined ? {} : { properties }),
    ...(pins === undefined ? {} : { pins }),
    ...(model === undefined ? {} : { model }),
    ...(view2d === undefined ? {} : { view2d }),
    ...(view === undefined ? {} : { view }),
  };
}

function readIdentity(
  value: Record<string, unknown>,
  key: 'publisher' | 'name',
  diagnostics: FusedDiagnostic[],
): string | undefined {
  const identity = readStringField(value, key, [], diagnostics, true, { nonEmpty: true });
  if (identity === undefined) {
    return undefined;
  }
  if (!isNameSegment(identity)) {
    report(
      diagnostics,
      'package/invalid-manifest',
      `Field "${key}" must match [a-z0-9]+(?:-[a-z0-9]+)*.`,
      [key],
    );
    return undefined;
  }
  return identity;
}

function readVersion(
  value: Record<string, unknown>,
  diagnostics: FusedDiagnostic[],
): string | undefined {
  const version = readStringField(value, 'version', [], diagnostics, true, { nonEmpty: true });
  if (version === undefined) {
    return undefined;
  }
  if (!isSemVer(version)) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "version" must be a full SemVer version.',
      ['version'],
    );
    return undefined;
  }
  return version;
}

function readEngines(
  value: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): { readonly mica: string } | undefined {
  const engines = readObjectField(value, 'engines', path, diagnostics);
  if (engines === undefined) {
    return undefined;
  }
  const mica = readStringField(engines, 'mica', [...path, 'engines'], diagnostics, true, {
    nonEmpty: true,
  });
  return mica === undefined ? undefined : { mica };
}

function readIcon(
  value: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): string | undefined {
  return readPackageFilePath(
    value,
    'icon',
    path,
    diagnostics,
    ['.png', '.svg'],
    'package/invalid-icon',
    false,
  );
}

function readDesignatorPrefix(
  value: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): string | undefined {
  const prefix = readStringField(value, 'designatorPrefix', path, diagnostics, false, {
    nonEmpty: true,
  });
  if (prefix === undefined) {
    return undefined;
  }
  if (!isDesignatorPrefix(prefix)) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "designatorPrefix" must be a non-empty alphanumeric prefix.',
      [...path, 'designatorPrefix'],
    );
    return undefined;
  }
  return prefix;
}

function readEntries(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): UnifiedDeviceEntries | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "entries" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(value, ['view3d'], path, diagnostics);
  const view3d = hasOwn(value, 'view3d')
    ? readPackageFilePath(value, 'view3d', path, diagnostics, ['.js'], 'package/invalid-path')
    : undefined;
  if (hasOwn(value, 'view3d') && view3d === undefined) {
    return undefined;
  }
  return { ...(view3d === undefined ? {} : { view3d }) };
}

function readPins(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): Readonly<Record<string, PinDeclaration>> | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "pins" must be an object.', path);
    return undefined;
  }
  const pins: Record<string, PinDeclaration> = Object.create(null) as Record<
    string,
    PinDeclaration
  >;
  let failed = false;
  for (const [pinId, raw] of Object.entries(value)) {
    const pinPath = [...path, pinId];
    if (!isPinId(pinId)) {
      report(
        diagnostics,
        'package/invalid-manifest',
        `Pin id ${JSON.stringify(pinId)} is not a legal model pin name.`,
        pinPath,
      );
      failed = true;
      continue;
    }
    if (!isRecord(raw)) {
      report(diagnostics, 'schema/invalid-type', 'Pin declaration must be an object.', pinPath);
      failed = true;
      continue;
    }
    forbidUnknownFields(raw, ['label', 'description'], pinPath, diagnostics);
    const label = readStringField(raw, 'label', pinPath, diagnostics, false, { nonEmpty: true });
    const description = readStringField(raw, 'description', pinPath, diagnostics, false, {
      nonEmpty: true,
    });
    if (hasOwn(raw, 'label') && label === undefined) {
      failed = true;
      continue;
    }
    if (hasOwn(raw, 'description') && description === undefined) {
      failed = true;
      continue;
    }
    pins[pinId] = {
      ...(label === undefined ? {} : { label }),
      ...(description === undefined ? {} : { description }),
    };
  }
  return failed ? undefined : pins;
}

function readModel(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  properties: Readonly<Record<string, DevicePropertyDescriptor>> | undefined,
  hasProperties: boolean,
): ModelDefinition | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "model" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(
    value,
    ['entry', 'kind', 'types', 'methods', 'events', 'debug'],
    path,
    diagnostics,
  );
  const entry = readPackageFilePath(
    value,
    'entry',
    path,
    diagnostics,
    ['.js'],
    'package/invalid-path',
  );
  const rawKind = readStringField(value, 'kind', path, diagnostics, false, { nonEmpty: true });

  const declared = new Set<string>();
  let types: Readonly<Record<string, ValueType>> | undefined;
  let failed = false;
  let kind: ModelDefinition['kind'];
  if (rawKind !== undefined) {
    if (rawKind === 'device' || rawKind === 'composite') {
      kind = rawKind;
    } else {
      report(
        diagnostics,
        'package/invalid-manifest',
        'Field "kind" must be "device" or "composite".',
        [...path, 'kind'],
      );
      failed = true;
    }
  }
  const rawTypes = hasOwn(value, 'types')
    ? readObjectField(value, 'types', path, diagnostics)
    : undefined;
  if (hasOwn(value, 'types') && rawTypes === undefined) {
    failed = true;
  } else if (rawTypes !== undefined) {
    const declarations = readTypeDeclarations(rawTypes, [...path, 'types'], diagnostics);
    types = declarations.types;
    for (const typeName of declarations.names) {
      declared.add(typeName);
    }
  }

  const methods = hasOwn(value, 'methods')
    ? readMethods(value['methods'], [...path, 'methods'], diagnostics, declared)
    : undefined;
  if (hasOwn(value, 'methods') && methods === undefined) {
    failed = true;
  }
  const events = hasOwn(value, 'events')
    ? readEvents(value['events'], [...path, 'events'], diagnostics, declared)
    : undefined;
  if (hasOwn(value, 'events') && events === undefined) {
    failed = true;
  }
  const debug = hasOwn(value, 'debug')
    ? readModelDebug(value['debug'], [...path, 'debug'], diagnostics, properties, hasProperties)
    : undefined;
  if (hasOwn(value, 'debug') && debug === undefined) {
    failed = true;
  }

  if (failed || entry === undefined) {
    return undefined;
  }
  return {
    entry,
    ...(kind === undefined ? {} : { kind }),
    ...(types === undefined ? {} : { types }),
    ...(methods === undefined ? {} : { methods }),
    ...(events === undefined ? {} : { events }),
    ...(debug === undefined ? {} : { debug }),
  };
}

function readModelDebug(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  properties: Readonly<Record<string, DevicePropertyDescriptor>> | undefined,
  hasProperties: boolean,
): ModelDebugDeclaration | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "debug" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(
    value,
    [
      'kind',
      'architecture',
      'chip',
      'programProperty',
      'endianness',
      'addressBits',
      'addressSpaces',
      'exceptionFilters',
      'capabilities',
    ],
    path,
    diagnostics,
  );

  let failed = false;
  const rawKind = readStringField(value, 'kind', path, diagnostics, true, { nonEmpty: true });
  if (rawKind === undefined) {
    failed = true;
  } else if (rawKind !== 'machine') {
    report(diagnostics, 'package/invalid-manifest', 'Field "kind" must be "machine".', [
      ...path,
      'kind',
    ]);
    failed = true;
  }

  const architecture = readStringField(value, 'architecture', path, diagnostics, true, {
    nonEmpty: true,
  });
  if (architecture === undefined) {
    failed = true;
  } else if (!isNameSegment(architecture)) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "architecture" must match [a-z0-9]+(?:-[a-z0-9]+)*.',
      [...path, 'architecture'],
    );
    failed = true;
  }

  const chip = readStringField(value, 'chip', path, diagnostics, false, { nonEmpty: true });
  if (hasOwn(value, 'chip') && chip === undefined) {
    failed = true;
  } else if (chip !== undefined && !isNameSegment(chip)) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "chip" must match [a-z0-9]+(?:-[a-z0-9]+)*.',
      [...path, 'chip'],
    );
    failed = true;
  }

  const programProperty = readStringField(value, 'programProperty', path, diagnostics, false, {
    nonEmpty: true,
  });
  if (hasOwn(value, 'programProperty') && programProperty === undefined) {
    failed = true;
  } else if (programProperty !== undefined && (properties !== undefined || !hasProperties)) {
    const descriptor = properties?.[programProperty];
    if (descriptor?.type !== 'program') {
      report(
        diagnostics,
        'package/invalid-manifest',
        `Field "programProperty" must name a declared "program" property.`,
        [...path, 'programProperty'],
      );
      failed = true;
    }
  }

  const rawEndianness = readStringField(value, 'endianness', path, diagnostics, true, {
    nonEmpty: true,
  });
  let endianness: DebugEndianness | undefined;
  if (rawEndianness === undefined) {
    failed = true;
  } else if (rawEndianness === 'little' || rawEndianness === 'big') {
    endianness = rawEndianness;
  } else {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "endianness" must be "little" or "big".',
      [...path, 'endianness'],
    );
    failed = true;
  }

  const rawAddressBits = readIntegerField(value, 'addressBits', path, diagnostics, true);
  let addressBits: DebugAddressBits | undefined;
  if (rawAddressBits === undefined) {
    failed = true;
  } else if (rawAddressBits === 16 || rawAddressBits === 32 || rawAddressBits === 53) {
    addressBits = rawAddressBits;
  } else {
    report(diagnostics, 'package/invalid-manifest', 'Field "addressBits" must be 16, 32 or 53.', [
      ...path,
      'addressBits',
    ]);
    failed = true;
  }

  const addressSpaces = readDebugAddressSpaces(value, [...path, 'addressSpaces'], diagnostics);
  if (addressSpaces === undefined) {
    failed = true;
  }

  const capabilities = readDebugCapabilities(value, [...path, 'capabilities'], diagnostics);
  if (capabilities === undefined) {
    failed = true;
  }

  const exceptionFilters = hasOwn(value, 'exceptionFilters')
    ? readDebugExceptionFilters(value, [...path, 'exceptionFilters'], diagnostics)
    : undefined;
  if (hasOwn(value, 'exceptionFilters') && exceptionFilters === undefined) {
    failed = true;
  }

  if (
    capabilities !== undefined &&
    !capabilities.exceptionBreakpoints &&
    exceptionFilters !== undefined &&
    exceptionFilters.length > 0
  ) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "exceptionFilters" must be empty when "capabilities.exceptionBreakpoints" is false.',
      [...path, 'exceptionFilters'],
    );
    failed = true;
  }

  if (
    failed ||
    architecture === undefined ||
    endianness === undefined ||
    addressBits === undefined ||
    addressSpaces === undefined ||
    capabilities === undefined
  ) {
    return undefined;
  }

  return {
    kind: 'machine',
    architecture,
    ...(chip === undefined ? {} : { chip }),
    ...(programProperty === undefined ? {} : { programProperty }),
    endianness,
    addressBits,
    addressSpaces,
    ...(exceptionFilters === undefined ? {} : { exceptionFilters }),
    capabilities,
  };
}

function readDebugAddressSpaces(
  parent: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): readonly DebugAddressSpace[] | undefined {
  const rawSpaces = readArrayField(parent, 'addressSpaces', path.slice(0, -1), diagnostics, true);
  if (rawSpaces === undefined) {
    return undefined;
  }
  if (rawSpaces.length === 0) {
    report(
      diagnostics,
      'package/invalid-manifest',
      'Field "addressSpaces" must contain at least one address space.',
      path,
    );
    return undefined;
  }
  const spaces: DebugAddressSpace[] = [];
  const seenIds = new Set<string>();
  let hasDefault = false;
  let failed = false;
  for (const [index, raw] of rawSpaces.entries()) {
    const spacePath = [...path, String(index)];
    if (!isRecord(raw)) {
      report(
        diagnostics,
        'schema/invalid-type',
        'Address space declaration must be an object.',
        spacePath,
      );
      failed = true;
      continue;
    }
    forbidUnknownFields(raw, ['id', 'title', 'start', 'size', 'default'], spacePath, diagnostics);

    const id = readStringField(raw, 'id', spacePath, diagnostics, true, { nonEmpty: true });
    let idOk = id !== undefined;
    if (id !== undefined) {
      if (!isNameSegment(id)) {
        report(
          diagnostics,
          'package/invalid-manifest',
          `Address space id ${JSON.stringify(id)} must match [a-z0-9]+(?:-[a-z0-9]+)*.`,
          [...spacePath, 'id'],
        );
        idOk = false;
      } else if (seenIds.has(id)) {
        report(
          diagnostics,
          'package/invalid-manifest',
          `Duplicate address space id ${JSON.stringify(id)}.`,
          [...spacePath, 'id'],
        );
        idOk = false;
      } else {
        seenIds.add(id);
      }
    }

    const title = readStringField(raw, 'title', spacePath, diagnostics, false, { nonEmpty: true });
    const titleOk = !hasOwn(raw, 'title') || title !== undefined;

    const start = readIntegerField(raw, 'start', spacePath, diagnostics, true);
    let startOk = start !== undefined;
    if (start !== undefined && start < 0) {
      report(
        diagnostics,
        'package/invalid-manifest',
        'Field "start" must be a non-negative safe integer.',
        [...spacePath, 'start'],
      );
      startOk = false;
    }

    const size = readIntegerField(raw, 'size', spacePath, diagnostics, true);
    let sizeOk = size !== undefined;
    if (size !== undefined && size <= 0) {
      report(
        diagnostics,
        'package/invalid-manifest',
        'Field "size" must be a positive safe integer.',
        [...spacePath, 'size'],
      );
      sizeOk = false;
    }
    if (startOk && sizeOk && !Number.isSafeInteger(start! + size!)) {
      report(
        diagnostics,
        'package/invalid-manifest',
        'Address space range "start + size" must be a safe integer.',
        [...spacePath, 'size'],
      );
      sizeOk = false;
    }

    const isDefault = readBooleanField(raw, 'default', spacePath, diagnostics, false);
    let defaultOk = !hasOwn(raw, 'default') || isDefault !== undefined;
    if (isDefault === true) {
      if (hasDefault) {
        report(
          diagnostics,
          'package/invalid-manifest',
          'At most one address space may set "default" to true.',
          [...spacePath, 'default'],
        );
        defaultOk = false;
      } else {
        hasDefault = true;
      }
    }

    if (
      !idOk ||
      !titleOk ||
      !startOk ||
      !sizeOk ||
      !defaultOk ||
      id === undefined ||
      start === undefined ||
      size === undefined
    ) {
      failed = true;
      continue;
    }
    spaces.push({
      id,
      ...(title === undefined ? {} : { title }),
      start,
      size,
      ...(isDefault === undefined ? {} : { default: isDefault }),
    });
  }
  return failed ? undefined : spaces;
}

function readDebugExceptionFilters(
  parent: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): readonly DebugExceptionFilter[] | undefined {
  const rawFilters = readArrayField(
    parent,
    'exceptionFilters',
    path.slice(0, -1),
    diagnostics,
    false,
  );
  if (rawFilters === undefined) {
    return undefined;
  }
  const filters: DebugExceptionFilter[] = [];
  const seenIds = new Set<string>();
  let failed = false;
  for (const [index, raw] of rawFilters.entries()) {
    const filterPath = [...path, String(index)];
    if (!isRecord(raw)) {
      report(
        diagnostics,
        'schema/invalid-type',
        'Exception filter declaration must be an object.',
        filterPath,
      );
      failed = true;
      continue;
    }
    forbidUnknownFields(raw, ['id', 'title', 'default'], filterPath, diagnostics);

    const id = readStringField(raw, 'id', filterPath, diagnostics, true, { nonEmpty: true });
    let idOk = id !== undefined;
    if (id !== undefined) {
      if (!isNameSegment(id)) {
        report(
          diagnostics,
          'package/invalid-manifest',
          `Exception filter id ${JSON.stringify(id)} must match [a-z0-9]+(?:-[a-z0-9]+)*.`,
          [...filterPath, 'id'],
        );
        idOk = false;
      } else if (seenIds.has(id)) {
        report(
          diagnostics,
          'package/invalid-manifest',
          `Duplicate exception filter id ${JSON.stringify(id)}.`,
          [...filterPath, 'id'],
        );
        idOk = false;
      } else {
        seenIds.add(id);
      }
    }

    const title = readStringField(raw, 'title', filterPath, diagnostics, true, { nonEmpty: true });
    const isDefault = readBooleanField(raw, 'default', filterPath, diagnostics, false);
    const defaultOk = !hasOwn(raw, 'default') || isDefault !== undefined;

    if (!idOk || title === undefined || !defaultOk || id === undefined) {
      failed = true;
      continue;
    }
    filters.push({
      id,
      title,
      ...(isDefault === undefined ? {} : { default: isDefault }),
    });
  }
  return failed ? undefined : filters;
}

function readDebugCapabilities(
  parent: Record<string, unknown>,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): DebugCapabilities | undefined {
  const raw = readObjectField(parent, 'capabilities', path.slice(0, -1), diagnostics, true);
  if (raw === undefined) {
    return undefined;
  }
  forbidUnknownFields(
    raw,
    ['breakpoints', 'stepInstruction', 'exceptionBreakpoints', 'disassembly'],
    path,
    diagnostics,
  );
  const breakpoints = readBooleanField(raw, 'breakpoints', path, diagnostics, true);
  const stepInstruction = readBooleanField(raw, 'stepInstruction', path, diagnostics, true);
  const exceptionBreakpoints = readBooleanField(
    raw,
    'exceptionBreakpoints',
    path,
    diagnostics,
    true,
  );
  const disassembly = readBooleanField(raw, 'disassembly', path, diagnostics, true);
  if (
    breakpoints === undefined ||
    stepInstruction === undefined ||
    exceptionBreakpoints === undefined ||
    disassembly === undefined
  ) {
    return undefined;
  }
  return {
    breakpoints,
    stepInstruction,
    exceptionBreakpoints,
    disassembly,
  };
}

function readMethods(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  declared: ReadonlySet<string>,
): Readonly<Record<string, MethodDefinition>> | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "methods" must be an object.', path);
    return undefined;
  }
  const methods: Record<string, MethodDefinition> = Object.create(null) as Record<
    string,
    MethodDefinition
  >;
  let failed = false;
  for (const [key, raw] of Object.entries(value)) {
    const methodPath = [...path, key];
    if (!isMemberKey(key)) {
      report(
        diagnostics,
        'model/invalid-interface',
        `Method name ${JSON.stringify(key)} must match [A-Za-z][A-Za-z0-9]*.`,
        methodPath,
      );
      failed = true;
      continue;
    }
    if (!isRecord(raw)) {
      report(
        diagnostics,
        'schema/invalid-type',
        'Method declaration must be an object.',
        methodPath,
      );
      failed = true;
      continue;
    }
    forbidUnknownFields(raw, ['params', 'returns'], methodPath, diagnostics);
    const params = readRequiredValueType(raw, 'params', methodPath, diagnostics, declared);
    const returns = readRequiredValueType(raw, 'returns', methodPath, diagnostics, declared);
    if (params === undefined || returns === undefined) {
      failed = true;
      continue;
    }
    methods[key] = { params, returns };
  }
  return failed ? undefined : methods;
}

function readEvents(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  declared: ReadonlySet<string>,
): Readonly<Record<string, ValueType>> | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "events" must be an object.', path);
    return undefined;
  }
  const events: Record<string, ValueType> = Object.create(null) as Record<string, ValueType>;
  let failed = false;
  for (const [key, raw] of Object.entries(value)) {
    const eventPath = [...path, key];
    if (!isEventKey(key)) {
      report(
        diagnostics,
        'model/invalid-interface',
        `Event name ${JSON.stringify(key)} must use the onDidXxx form.`,
        eventPath,
      );
      failed = true;
      continue;
    }
    const type = readValueType(raw, eventPath, diagnostics, declared);
    if (type === undefined) {
      failed = true;
      continue;
    }
    events[key] = type;
  }
  return failed ? undefined : events;
}

function readRequiredValueType(
  value: Record<string, unknown>,
  key: string,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  declared: ReadonlySet<string>,
): ValueType | undefined {
  const fieldPath = [...path, key];
  if (!hasOwn(value, key)) {
    report(diagnostics, 'schema/missing-field', `Missing required field "${key}".`, fieldPath);
    return undefined;
  }
  return readValueType(value[key], fieldPath, diagnostics, declared);
}

function readView2d(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  pins: readonly string[],
): View2DDefinition | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "view2d" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(value, ['geometry', 'entry'], path, diagnostics);

  let geometry: Geometry2D | string | undefined;
  if (!hasOwn(value, 'geometry')) {
    report(diagnostics, 'schema/missing-field', 'Missing required field "geometry".', [
      ...path,
      'geometry',
    ]);
  } else if (typeof value['geometry'] === 'string') {
    geometry = readPackageFilePath(
      value,
      'geometry',
      path,
      diagnostics,
      ['.json'],
      'package/invalid-path',
    );
  } else {
    geometry = readGeometry2D(value['geometry'], [...path, 'geometry'], diagnostics, pins);
  }
  const entry = hasOwn(value, 'entry')
    ? readPackageFilePath(value, 'entry', path, diagnostics, ['.js'], 'package/invalid-path')
    : undefined;

  if (geometry === undefined || (hasOwn(value, 'entry') && entry === undefined)) {
    return undefined;
  }
  return { geometry, ...(entry === undefined ? {} : { entry }) };
}

function readViewMap(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): Readonly<Record<string, HtmlViewDefinition>> | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'Field "view" must be an object.', path);
    return undefined;
  }
  const views: Record<string, HtmlViewDefinition> = Object.create(null) as Record<
    string,
    HtmlViewDefinition
  >;
  let failed = false;
  for (const [viewId, raw] of Object.entries(value)) {
    const viewPath = [...path, viewId];
    if (!isMemberKey(viewId)) {
      report(
        diagnostics,
        'package/invalid-manifest',
        `View id ${JSON.stringify(viewId)} must match [A-Za-z][A-Za-z0-9]*.`,
        viewPath,
      );
      failed = true;
      continue;
    }
    const view = readHtmlView(raw, viewPath, diagnostics);
    if (view === undefined) {
      failed = true;
      continue;
    }
    views[viewId] = view;
  }
  return failed ? undefined : views;
}

function readHtmlView(
  value: unknown,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
): HtmlViewDefinition | undefined {
  if (!isRecord(value)) {
    report(diagnostics, 'schema/invalid-type', 'HTML view declaration must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(value, ['title', 'entry', 'defaultLocation', 'icon'], path, diagnostics);
  const title = readStringField(value, 'title', path, diagnostics, true, { nonEmpty: true });
  const entry = readPackageFilePath(
    value,
    'entry',
    path,
    diagnostics,
    ['.html'],
    'package/invalid-path',
  );
  const defaultLocation = readStringField(value, 'defaultLocation', path, diagnostics, false, {
    nonEmpty: true,
  });
  const icon = readStringField(value, 'icon', path, diagnostics, false, { nonEmpty: true });

  let failed = false;
  let location: HtmlViewDefinition['defaultLocation'];
  if (defaultLocation !== undefined) {
    if (defaultLocation === 'sidebar' || defaultLocation === 'floating') {
      location = defaultLocation;
    } else {
      report(
        diagnostics,
        'package/invalid-manifest',
        'Field "defaultLocation" must be "sidebar" or "floating".',
        [...path, 'defaultLocation'],
      );
      failed = true;
    }
  }
  if (icon !== undefined && !isCodiconName(icon)) {
    report(diagnostics, 'package/invalid-manifest', 'Field "icon" must be a Codicons icon name.', [
      ...path,
      'icon',
    ]);
    failed = true;
  }
  if (failed || title === undefined || entry === undefined) {
    return undefined;
  }
  return {
    title,
    entry,
    ...(location === undefined ? {} : { defaultLocation: location }),
    ...(icon === undefined ? {} : { icon }),
  };
}

function readPackageFilePath(
  value: Record<string, unknown>,
  key: string,
  path: readonly string[],
  diagnostics: FusedDiagnostic[],
  extensions: readonly string[],
  code: FusedDiagnosticCode,
  required = true,
): string | undefined {
  const file = readStringField(value, key, path, diagnostics, required, { nonEmpty: true });
  if (file === undefined) {
    return undefined;
  }
  const pathProblem = packagePathProblem(file);
  if (pathProblem !== undefined) {
    report(diagnostics, code, `Field "${key}" ${pathProblem}.`, [...path, key]);
    return undefined;
  }
  const extensionIssue = extensionProblem(file, extensions);
  if (extensionIssue !== undefined) {
    report(diagnostics, code, `Field "${key}" ${extensionIssue}.`, [...path, key]);
    return undefined;
  }
  return file;
}
