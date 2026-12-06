import { isUuidV4 } from '../format/uuid';
import type { FusedDiagnostic } from '../fused/diagnostics';
import { readDependencies, readProperties } from '../fused/instance-data';
import {
  deepFreeze,
  forbidUnknownFields,
  hasOwn,
  isRecord,
  parseJsonInput,
  readArrayField,
  readIntegerField,
  readObjectField,
  readStringField,
  report,
} from '../fused/read';
import { deviceIdProblem, isColor } from '../fused/rules';
import {
  SCENE_3D_VERSION,
  type Scene3DBodyRegistry,
  type Scene3DConnection,
  type Scene3DContactEndpoint,
  type Scene3DDocument,
  type Scene3DInstance,
  type Scene3DMount,
  type Scene3DOpenResult,
  type Scene3DPose,
  type Scene3DWaypoint,
} from './types';
import { sceneDiagnostic, validateScene3D } from './validation';

type Path = readonly string[];

/** Opens the versioned format. Structurally valid records survive unresolved references. */
export function openScene3D(input: unknown, bodies?: Scene3DBodyRegistry): Scene3DOpenResult {
  const diagnostics: FusedDiagnostic[] = [];
  const parsed = parseJsonInput(input, diagnostics);
  if (!parsed.ok) return { ok: false, diagnostics };
  const value = parsed.value;
  if (!isRecord(value)) {
    report(diagnostics, 'json/not-object', '3D scene must be a JSON object.', []);
    return { ok: false, diagnostics };
  }
  if (value['version'] === 1 && hasOwn(value, 'entities')) {
    return {
      ok: false,
      diagnostics: [
        sceneDiagnostic(
          'scene/legacy-format',
          ['version'],
          'Legacy 3D scenes and assemblies cannot be opened as module scenes.',
        ),
      ],
    };
  }
  const version = readIntegerField(value, 'version', [], diagnostics);
  if (version !== SCENE_3D_VERSION) {
    if (version !== undefined) {
      report(
        diagnostics,
        'schema/unsupported-version',
        `Unsupported 3D scene version ${version}; expected ${SCENE_3D_VERSION}.`,
        ['version'],
      );
    }
    return { ok: false, diagnostics };
  }

  forbidUnknownFields(
    value,
    ['version', 'dependencies', 'instances', 'mounts', 'connections'],
    [],
    diagnostics,
  );
  const dependencies = readDependencies(
    readObjectField(value, 'dependencies', [], diagnostics),
    ['dependencies'],
    diagnostics,
  );
  const instances = readCollection(value, 'instances', diagnostics, readInstance);
  const mounts = readCollection(value, 'mounts', diagnostics, readMount);
  const connections = readCollection(value, 'connections', diagnostics, readConnection);
  if (dependencies === undefined || diagnostics.length > 0) return { ok: false, diagnostics };

  const document = deepFreeze<Scene3DDocument>({
    version,
    dependencies,
    instances,
    mounts,
    connections,
  });
  return { ok: true, document, diagnostics: validateScene3D(document, bodies) };
}

/** Runtime gate after device scripts have registered their bodies. */
export function prepareScene3DRun(input: unknown, bodies: Scene3DBodyRegistry): Scene3DOpenResult {
  const opened = openScene3D(input, bodies);
  return opened.diagnostics.length === 0 ? opened : { ok: false, diagnostics: opened.diagnostics };
}

function readCollection<T>(
  root: Record<string, unknown>,
  key: string,
  diagnostics: FusedDiagnostic[],
  read: (
    value: Record<string, unknown>,
    path: Path,
    diagnostics: FusedDiagnostic[],
  ) => T | undefined,
): readonly T[] {
  const values = readArrayField(root, key, [], diagnostics) ?? [];
  const items: T[] = [];
  for (const [index, value] of values.entries()) {
    const path = [key, String(index)];
    if (!isRecord(value)) {
      report(diagnostics, 'schema/invalid-type', 'Expected an object.', path);
      continue;
    }
    const item = read(value, path, diagnostics);
    if (item !== undefined) items.push(item);
  }
  return items;
}

function readInstance(
  value: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DInstance | undefined {
  forbidUnknownFields(value, ['id', 'device', 'name', 'properties', 'pose'], path, diagnostics);
  const id = readStringField(value, 'id', path, diagnostics, true, { nonEmpty: true });
  const device = readStringField(value, 'device', path, diagnostics, true, { nonEmpty: true });
  const name = readStringField(value, 'name', path, diagnostics, false);
  const problem = device === undefined ? undefined : deviceIdProblem(device);
  if (problem !== undefined) {
    report(diagnostics, 'schema/invalid-value', `Field "device" ${problem}.`, [...path, 'device']);
  }
  const pose = hasOwn(value, 'pose') ? readPoseField(value, 'pose', path, diagnostics) : undefined;
  const properties = hasOwn(value, 'properties')
    ? readProperties(value['properties'], [...path, 'properties'], diagnostics)
    : undefined;
  if (id === undefined || device === undefined) return undefined;
  return {
    id,
    device,
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(properties === undefined ? {} : { properties }),
    ...(pose === undefined ? {} : { pose }),
  };
}

function readMount(
  value: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DMount | undefined {
  forbidUnknownFields(value, ['child', 'parent', 'localPose'], path, diagnostics);
  const child = readStringField(value, 'child', path, diagnostics, true, { nonEmpty: true });
  const target = readObjectField(value, 'parent', path, diagnostics);
  const localPose = readPoseField(value, 'localPose', path, diagnostics);
  if (target === undefined) return undefined;
  const targetPath = [...path, 'parent'];
  forbidUnknownFields(target, ['instance', 'body'], targetPath, diagnostics);
  const instance = readStringField(target, 'instance', targetPath, diagnostics, true, {
    nonEmpty: true,
  });
  const body = readStringField(target, 'body', targetPath, diagnostics, false, { nonEmpty: true });
  if (child === undefined || instance === undefined || localPose === undefined) return undefined;
  return { child, parent: { instance, ...(body === undefined ? {} : { body }) }, localPose };
}

function readConnection(
  value: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DConnection | undefined {
  forbidUnknownFields(value, ['id', 'from', 'to', 'color', 'waypoints'], path, diagnostics);
  const id = readStringField(value, 'id', path, diagnostics, true, { nonEmpty: true });
  if (id !== undefined && !isUuidV4(id)) {
    report(diagnostics, 'schema/invalid-value', 'Connection ID must be a UUID v4.', [
      ...path,
      'id',
    ]);
  }
  const from = readContactField(value, 'from', path, diagnostics);
  const to = readContactField(value, 'to', path, diagnostics);
  const color = readStringField(value, 'color', path, diagnostics, false);
  if (color !== undefined && (color.length !== 7 || !isColor(color))) {
    report(diagnostics, 'schema/invalid-value', 'Expected a wire color in #RRGGBB format.', [
      ...path,
      'color',
    ]);
  }
  if (id === undefined || from === undefined || to === undefined) return undefined;
  const waypoints = readWaypoints(value, path, diagnostics);
  return {
    id,
    from,
    to,
    ...(color === undefined ? {} : { color }),
    ...(waypoints === undefined ? {} : { waypoints }),
  };
}

const WAYPOINT_LIMIT = 32;

function readWaypoints(
  value: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DWaypoint[] | undefined {
  const raw = readArrayField(value, 'waypoints', path, diagnostics, false);
  if (raw === undefined) return undefined;
  if (raw.length > WAYPOINT_LIMIT) {
    report(
      diagnostics,
      'schema/invalid-value',
      `At most ${WAYPOINT_LIMIT} waypoints are allowed.`,
      [...path, 'waypoints'],
    );
    return undefined;
  }
  const waypoints: Scene3DWaypoint[] = [];
  raw.forEach((item, index) => {
    const itemPath = [...path, 'waypoints', String(index)];
    if (!isRecord(item)) {
      report(diagnostics, 'schema/invalid-value', 'Expected a waypoint object.', itemPath);
      return;
    }
    forbidUnknownFields(item, ['positionMm'], itemPath, diagnostics);
    const position = readArrayField(item, 'positionMm', itemPath, diagnostics);
    const [x, y, z] = position ?? [];
    if (position?.length !== 3 || !finite(x) || !finite(y) || !finite(z)) {
      report(diagnostics, 'schema/invalid-value', 'Expected three finite millimetre coordinates.', [
        ...itemPath,
        'positionMm',
      ]);
      return;
    }
    waypoints.push({ positionMm: [x, y, z] });
  });
  return waypoints;
}

function readContactField(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DContactEndpoint | undefined {
  const endpoint = readObjectField(value, key, path, diagnostics);
  if (endpoint === undefined) return undefined;
  const endpointPath = [...path, key];
  forbidUnknownFields(endpoint, ['instance', 'connector', 'contact'], endpointPath, diagnostics);
  const instance = readStringField(endpoint, 'instance', endpointPath, diagnostics, true, {
    nonEmpty: true,
  });
  const connector = readStringField(endpoint, 'connector', endpointPath, diagnostics, false, {
    nonEmpty: true,
  });
  const contact = readStringField(endpoint, 'contact', endpointPath, diagnostics, true, {
    nonEmpty: true,
  });
  return instance === undefined || contact === undefined
    ? undefined
    : { instance, ...(connector === undefined ? {} : { connector }), contact };
}

function readPoseField(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DPose | undefined {
  const pose = readObjectField(value, key, path, diagnostics);
  if (pose === undefined) return undefined;
  const posePath = [...path, key];
  forbidUnknownFields(pose, ['positionMm', 'orientation'], posePath, diagnostics);
  const position = readArrayField(pose, 'positionMm', posePath, diagnostics);
  const rotation = readArrayField(pose, 'orientation', posePath, diagnostics);
  const [px, py, pz] = position ?? [];
  const [x, y, z, w] = rotation ?? [];
  const positionValid = position?.length === 3 && finite(px) && finite(py) && finite(pz);
  const orientationValid =
    rotation?.length === 4 &&
    finite(x) &&
    finite(y) &&
    finite(z) &&
    finite(w) &&
    Math.abs(Math.hypot(x, y, z, w) - 1) <= 1e-6;
  if (position !== undefined && !positionValid) {
    report(diagnostics, 'schema/invalid-value', 'Expected three finite millimetre coordinates.', [
      ...posePath,
      'positionMm',
    ]);
  }
  if (rotation !== undefined && !orientationValid) {
    report(diagnostics, 'schema/invalid-value', 'Expected a unit quaternion [x,y,z,w].', [
      ...posePath,
      'orientation',
    ]);
  }
  return positionValid && orientationValid
    ? { positionMm: [px, py, pz], orientation: [x, y, z, w] }
    : undefined;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
