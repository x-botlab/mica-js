import { isUuidV4 } from '../format/uuid';
import type { FusedDiagnostic } from '../fused/diagnostics';
import { readViewLayout } from '../fused/document';
import { readDependencies, readProperties } from '../fused/instance-data';
import {
  deepFreeze,
  forbidUnknownFields,
  hasOwn,
  isRecord,
  parseJsonInput,
  readArrayField,
  readBooleanField as readRequiredBooleanField,
  readIntegerField,
  readNumberField,
  readObjectField,
  readStringField,
  report,
} from '../fused/read';
import type { FloatingBounds } from '../fused/types/document';
import { deviceIdProblem, isColor } from '../fused/rules';
import {
  SCENE_3D_VERSION,
  type Scene3DBodyRegistry,
  type Scene3DConnection,
  type Scene3DContactEndpoint,
  type Scene3DDiagnostic,
  type Scene3DDocument,
  type Scene3DEditorCamera,
  type Scene3DEditorCameraMode,
  type Scene3DEditorCameraPreview,
  type Scene3DEditorDebugLayers,
  type Scene3DEditorState,
  type Scene3DFriction,
  type Scene3DGeoOrigin,
  type Scene3DGroundConfig,
  type Scene3DGroundTexture,
  type Scene3DInstance,
  type Scene3DMount,
  type Scene3DOpenResult,
  type Scene3DPath,
  type Scene3DPathKind,
  type Scene3DPathMagneticOptions,
  type Scene3DPhysicsConfig,
  type Scene3DPose,
  type Scene3DScreenFilter,
  type Scene3DScreenLayout,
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
    ['version', 'physics', 'dependencies', 'instances', 'mounts', 'connections', 'paths', 'editor'],
    [],
    diagnostics,
  );
  const physicsDiagnostics: Scene3DDiagnostic[] = [];
  const physics = hasOwn(value, 'physics')
    ? readPhysicsField(value['physics'], ['physics'], diagnostics, physicsDiagnostics)
    : undefined;
  const dependencies = readDependencies(
    readObjectField(value, 'dependencies', [], diagnostics),
    ['dependencies'],
    diagnostics,
  );
  const instances = readCollection(value, 'instances', diagnostics, readInstance);
  const mounts = readCollection(value, 'mounts', diagnostics, readMount);
  const connections = readCollection(value, 'connections', diagnostics, readConnection);
  const paths = hasOwn(value, 'paths')
    ? readCollection(value, 'paths', diagnostics, readScenePath)
    : undefined;
  const editor = hasOwn(value, 'editor')
    ? readEditorState(value['editor'], ['editor'], diagnostics)
    : undefined;
  if (dependencies === undefined || diagnostics.length > 0 || physicsDiagnostics.length > 0) {
    return { ok: false, diagnostics: [...diagnostics, ...physicsDiagnostics] };
  }

  const document = deepFreeze<Scene3DDocument>({
    version,
    ...(physics === undefined ? {} : { physics }),
    dependencies,
    instances,
    mounts,
    connections,
    ...(paths === undefined ? {} : { paths }),
    ...(editor === undefined ? {} : { editor }),
  });
  return { ok: true, document, diagnostics: validateScene3D(document, bodies) };
}

/** Runtime gate after device scripts have registered their bodies. */
export function prepareScene3DRun(input: unknown, bodies: Scene3DBodyRegistry): Scene3DOpenResult {
  const opened = openScene3D(input, bodies);
  return opened.diagnostics.length === 0 ? opened : { ok: false, diagnostics: opened.diagnostics };
}

/** Validates and freezes an optional `editor` block without re-parsing the rest of a scene document. */
export function parseScene3DEditor(
  input: unknown,
):
  | { readonly ok: true; readonly editor: Scene3DEditorState | undefined }
  | { readonly ok: false; readonly diagnostics: readonly Scene3DDiagnostic[] } {
  if (input === undefined) return { ok: true, editor: undefined };
  const diagnostics: FusedDiagnostic[] = [];
  const editor = readEditorState(input, ['editor'], diagnostics);
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  return { ok: true, editor: editor === undefined ? undefined : deepFreeze(editor) };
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
  forbidUnknownFields(
    value,
    ['id', 'device', 'name', 'properties', 'pose', 'viewLayout'],
    path,
    diagnostics,
  );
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
  const viewLayout = hasOwn(value, 'viewLayout')
    ? readViewLayout(value['viewLayout'], [...path, 'viewLayout'], diagnostics)
    : undefined;
  if (id === undefined || device === undefined) return undefined;
  return {
    id,
    device,
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(properties === undefined ? {} : { properties }),
    ...(pose === undefined ? {} : { pose }),
    ...(viewLayout === undefined ? {} : { viewLayout }),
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

function readPhysicsField(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
  physicsDiagnostics: Scene3DDiagnostic[],
): Scene3DPhysicsConfig | undefined {
  const reportPhysics = (subpath: Path, message: string) => {
    physicsDiagnostics.push(sceneDiagnostic('physics/invalid-config', subpath, message));
  };
  if (!isRecord(raw)) {
    reportPhysics(path, 'Physics configuration must be an object.');
    return undefined;
  }
  forbidUnknownFields(
    raw,
    [
      'accuracy',
      'gravityMmS2',
      'stepMs',
      'substeps',
      'ground',
      'geoOrigin',
      'earthMagneticFieldUt',
    ],
    path,
    diagnostics,
  );

  let accuracy: Scene3DPhysicsConfig['accuracy'];
  if (hasOwn(raw, 'accuracy')) {
    const value = raw['accuracy'];
    if (value === 'precise' || value === 'fast') accuracy = value;
    else reportPhysics([...path, 'accuracy'], 'Physics accuracy must be precise or fast.');
  }

  let gravityMmS2: readonly [number, number, number] | undefined;
  if (hasOwn(raw, 'gravityMmS2')) {
    const value = raw['gravityMmS2'];
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !finite(value[0]) ||
      !finite(value[1]) ||
      !finite(value[2])
    ) {
      reportPhysics(
        [...path, 'gravityMmS2'],
        'Expected three finite gravity acceleration components in mm/s².',
      );
    } else {
      gravityMmS2 = [value[0], value[1], value[2]];
    }
  }

  let stepMs: number | undefined;
  if (hasOwn(raw, 'stepMs')) {
    const value = raw['stepMs'];
    if (!finite(value) || value < 0.1 || value > 20) {
      reportPhysics([...path, 'stepMs'], 'Physics stepMs must be within [0.1, 20] ms.');
    } else {
      stepMs = value;
    }
  }

  let substeps: number | undefined;
  if (hasOwn(raw, 'substeps')) {
    const value = raw['substeps'];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 16) {
      reportPhysics([...path, 'substeps'], 'Physics substeps must be an integer in [1, 16].');
    } else {
      substeps = value;
    }
  }

  let ground: boolean | Scene3DGroundConfig | undefined;
  if (hasOwn(raw, 'ground')) {
    const groundPath = [...path, 'ground'];
    const groundRaw = raw['ground'];
    if (typeof groundRaw === 'boolean') {
      ground = groundRaw;
    } else if (!isRecord(groundRaw)) {
      reportPhysics(groundPath, 'Physics ground must be a boolean or an object.');
    } else {
      forbidUnknownFields(
        groundRaw,
        ['enabled', 'yMm', 'friction', 'restitution', 'texture'],
        groundPath,
        diagnostics,
      );
      let enabled: boolean | undefined;
      if (hasOwn(groundRaw, 'enabled')) {
        if (typeof groundRaw['enabled'] !== 'boolean') {
          reportPhysics([...groundPath, 'enabled'], 'Ground enabled must be a boolean.');
        } else {
          enabled = groundRaw['enabled'];
        }
      }
      let yMm: number | undefined;
      if (hasOwn(groundRaw, 'yMm')) {
        if (!finite(groundRaw['yMm'])) {
          reportPhysics([...groundPath, 'yMm'], 'Ground yMm must be a finite number.');
        } else {
          yMm = groundRaw['yMm'];
        }
      }
      let friction: Scene3DFriction | undefined;
      if (hasOwn(groundRaw, 'friction')) {
        const value = groundRaw['friction'];
        if (
          !Array.isArray(value) ||
          value.length < 1 ||
          value.length > 3 ||
          value.some((entry) => !finite(entry) || entry < 0)
        ) {
          reportPhysics(
            [...groundPath, 'friction'],
            'Ground friction must be 1 to 3 finite non-negative numbers.',
          );
        } else if (value.length === 1) {
          friction = [value[0]!];
        } else if (value.length === 2) {
          friction = [value[0]!, value[1]!];
        } else {
          friction = [value[0]!, value[1]!, value[2]!];
        }
      }
      let restitution: number | undefined;
      if (hasOwn(groundRaw, 'restitution')) {
        const value = groundRaw['restitution'];
        if (!finite(value) || value < 0 || value > 1) {
          reportPhysics(
            [...groundPath, 'restitution'],
            'Ground restitution must be a finite number in [0, 1].',
          );
        } else {
          restitution = value;
        }
      }
      let texture: Scene3DGroundTexture | undefined;
      if (hasOwn(groundRaw, 'texture')) {
        const texPath = [...groundPath, 'texture'];
        const texRaw = groundRaw['texture'];
        if (!isRecord(texRaw)) {
          reportPhysics(texPath, 'Ground texture must be an object.');
        } else {
          forbidUnknownFields(
            texRaw,
            ['assetId', 'name', 'src', 'sizeMm', 'repeat'],
            texPath,
            diagnostics,
          );
          const hasAssetId = hasOwn(texRaw, 'assetId');
          const hasSrc = hasOwn(texRaw, 'src');
          let assetId: string | undefined;
          let name: string | undefined;
          let src: string | undefined;
          if (hasAssetId) {
            if (typeof texRaw['assetId'] !== 'string' || texRaw['assetId'].trim() === '') {
              reportPhysics(
                [...texPath, 'assetId'],
                'Ground texture assetId must be a non-empty string.',
              );
            } else {
              assetId = texRaw['assetId'];
            }
          }
          if (hasOwn(texRaw, 'name')) {
            if (typeof texRaw['name'] !== 'string' || texRaw['name'].trim() === '') {
              reportPhysics(
                [...texPath, 'name'],
                'Ground texture name must be a non-empty string.',
              );
            } else {
              name = texRaw['name'];
            }
          }
          if (hasSrc) {
            if (typeof texRaw['src'] !== 'string' || texRaw['src'].trim() === '') {
              reportPhysics([...texPath, 'src'], 'Ground texture src must be a non-empty string.');
            } else {
              src = texRaw['src'];
            }
          }
          if (hasAssetId === hasSrc) {
            reportPhysics(
              texPath,
              'Ground texture must provide exactly one of "assetId" or "src".',
            );
          }
          let sizeMm: readonly [number, number] | undefined;
          if (hasOwn(texRaw, 'sizeMm')) {
            const val = texRaw['sizeMm'];
            if (
              !Array.isArray(val) ||
              val.length !== 2 ||
              !finite(val[0]) ||
              val[0] <= 0 ||
              !finite(val[1]) ||
              val[1] <= 0
            ) {
              reportPhysics(
                [...texPath, 'sizeMm'],
                'Ground texture sizeMm must be 2 positive finite numbers.',
              );
            } else {
              sizeMm = [val[0], val[1]];
            }
          }
          let repeat: boolean | undefined;
          if (hasOwn(texRaw, 'repeat')) {
            if (typeof texRaw['repeat'] !== 'boolean') {
              reportPhysics([...texPath, 'repeat'], 'Ground texture repeat must be a boolean.');
            } else {
              repeat = texRaw['repeat'];
            }
          }
          if ((assetId !== undefined) !== (src !== undefined)) {
            texture = {
              ...(assetId === undefined ? {} : { assetId }),
              ...(name === undefined ? {} : { name }),
              ...(src === undefined ? {} : { src }),
              ...(sizeMm === undefined ? {} : { sizeMm }),
              ...(repeat === undefined ? {} : { repeat }),
            };
          }
        }
      }
      ground = {
        ...(enabled === undefined ? {} : { enabled }),
        ...(yMm === undefined ? {} : { yMm }),
        ...(friction === undefined ? {} : { friction }),
        ...(restitution === undefined ? {} : { restitution }),
        ...(texture === undefined ? {} : { texture }),
      };
    }
  }

  let geoOrigin: Scene3DGeoOrigin | undefined;
  if (hasOwn(raw, 'geoOrigin')) {
    const geoPath = [...path, 'geoOrigin'];
    const geoRaw = raw['geoOrigin'];
    if (!isRecord(geoRaw)) {
      reportPhysics(geoPath, 'Geo origin must be an object.');
    } else {
      forbidUnknownFields(geoRaw, ['latDeg', 'lonDeg', 'altM', 'headingDeg'], geoPath, diagnostics);
      const lat = geoRaw['latDeg'];
      const lon = geoRaw['lonDeg'];
      let valid = true;
      if (!finite(lat) || lat < -90 || lat > 90) {
        reportPhysics([...geoPath, 'latDeg'], 'Latitude latDeg must be within [-90, 90] degrees.');
        valid = false;
      }
      if (!finite(lon) || lon < -180 || lon > 180) {
        reportPhysics(
          [...geoPath, 'lonDeg'],
          'Longitude lonDeg must be within [-180, 180] degrees.',
        );
        valid = false;
      }
      let altM: number | undefined;
      if (hasOwn(geoRaw, 'altM')) {
        if (!finite(geoRaw['altM'])) {
          reportPhysics([...geoPath, 'altM'], 'Geo origin altM must be a finite number.');
          valid = false;
        } else {
          altM = geoRaw['altM'];
        }
      }
      let headingDeg: number | undefined;
      if (hasOwn(geoRaw, 'headingDeg')) {
        if (!finite(geoRaw['headingDeg'])) {
          reportPhysics(
            [...geoPath, 'headingDeg'],
            'Geo origin headingDeg must be a finite number.',
          );
          valid = false;
        } else {
          headingDeg = geoRaw['headingDeg'];
        }
      }
      if (valid) {
        geoOrigin = {
          latDeg: lat as number,
          lonDeg: lon as number,
          ...(altM === undefined ? {} : { altM }),
          ...(headingDeg === undefined ? {} : { headingDeg }),
        };
      }
    }
  }

  let earthMagneticFieldUt: readonly [number, number, number] | undefined;
  if (hasOwn(raw, 'earthMagneticFieldUt')) {
    const value = raw['earthMagneticFieldUt'];
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !finite(value[0]) ||
      !finite(value[1]) ||
      !finite(value[2])
    ) {
      reportPhysics(
        [...path, 'earthMagneticFieldUt'],
        'Expected three finite magnetic field components in µT.',
      );
    } else {
      earthMagneticFieldUt = [value[0], value[1], value[2]];
    }
  }

  return {
    ...(accuracy === undefined ? {} : { accuracy }),
    ...(gravityMmS2 === undefined ? {} : { gravityMmS2 }),
    ...(stepMs === undefined ? {} : { stepMs }),
    ...(substeps === undefined ? {} : { substeps }),
    ...(ground === undefined ? {} : { ground }),
    ...(geoOrigin === undefined ? {} : { geoOrigin }),
    ...(earthMagneticFieldUt === undefined ? {} : { earthMagneticFieldUt }),
  };
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function readPointListField(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
  required: boolean,
): readonly (readonly [number, number, number])[] | undefined {
  if (!hasOwn(value, key)) {
    if (required) {
      report(diagnostics, 'schema/missing-field', `Field "${key}" is required.`, [...path, key]);
    }
    return undefined;
  }
  const raw = readArrayField(value, key, path, diagnostics);
  if (raw === undefined) return undefined;
  const fieldPath = [...path, key];
  if (raw.length < 2) {
    report(
      diagnostics,
      'schema/invalid-value',
      `Field "${key}" must contain at least 2 3D points.`,
      fieldPath,
    );
    return undefined;
  }
  const points: (readonly [number, number, number])[] = [];
  raw.forEach((entry, index) => {
    const ptPath = [...fieldPath, String(index)];
    if (
      !Array.isArray(entry) ||
      entry.length !== 3 ||
      !finite(entry[0]) ||
      !finite(entry[1]) ||
      !finite(entry[2])
    ) {
      report(
        diagnostics,
        'schema/invalid-value',
        'Expected three finite millimetre coordinates.',
        ptPath,
      );
      return;
    }
    points.push([entry[0], entry[1], entry[2]]);
  });
  return points.length === raw.length ? points : undefined;
}

function readPositiveNumberField(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
): number | undefined {
  if (!hasOwn(value, key)) return undefined;
  const raw = value[key];
  if (!finite(raw) || raw <= 0) {
    report(
      diagnostics,
      'schema/invalid-value',
      `Field "${key}" must be a positive finite number.`,
      [...path, key],
    );
    return undefined;
  }
  return raw;
}

function readBooleanField(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
): boolean | undefined {
  if (!hasOwn(value, key)) return undefined;
  const raw = value[key];
  if (typeof raw !== 'boolean') {
    report(diagnostics, 'schema/invalid-type', `Field "${key}" must be a boolean.`, [...path, key]);
    return undefined;
  }
  return raw;
}

function readScenePath(
  value: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DPath | undefined {
  forbidUnknownFields(
    value,
    [
      'id',
      'name',
      'kind',
      'pointsMm',
      'closed',
      'smooth',
      'sampledPointsMm',
      'widthMm',
      'heightMm',
      'thicknessMm',
      'color',
      'reflectance',
      'magnetic',
    ],
    path,
    diagnostics,
  );
  const id = readStringField(value, 'id', path, diagnostics, true, { nonEmpty: true });
  const name = hasOwn(value, 'name')
    ? readStringField(value, 'name', path, diagnostics, false, { nonEmpty: true })
    : undefined;
  const kindRaw = readStringField(value, 'kind', path, diagnostics, true, { nonEmpty: true });
  let kind: Scene3DPathKind | undefined;
  if (kindRaw !== undefined) {
    if (kindRaw === 'magnetic' || kindRaw === 'tape' || kindRaw === 'wall') {
      kind = kindRaw;
    } else {
      report(
        diagnostics,
        'schema/invalid-value',
        `Unknown path kind "${kindRaw}"; expected "magnetic", "tape", or "wall".`,
        [...path, 'kind'],
      );
    }
  }
  const pointsMm = readPointListField(value, 'pointsMm', path, diagnostics, true);
  const sampledPointsMm = readPointListField(value, 'sampledPointsMm', path, diagnostics, false);
  const closed = readBooleanField(value, 'closed', path, diagnostics);
  const smooth = readBooleanField(value, 'smooth', path, diagnostics);
  const widthMm = readPositiveNumberField(value, 'widthMm', path, diagnostics);
  const heightMm = readPositiveNumberField(value, 'heightMm', path, diagnostics);
  const thicknessMm = readPositiveNumberField(value, 'thicknessMm', path, diagnostics);

  let color: string | undefined;
  if (hasOwn(value, 'color')) {
    const rawColor = readStringField(value, 'color', path, diagnostics, false);
    if (rawColor !== undefined) {
      if (!HEX_COLOR_RE.test(rawColor)) {
        report(
          diagnostics,
          'schema/invalid-value',
          'Field "color" must be a 6-digit hex color "#rrggbb".',
          [...path, 'color'],
        );
      } else {
        color = rawColor;
      }
    }
  }

  let reflectance: number | undefined;
  if (hasOwn(value, 'reflectance')) {
    const raw = value['reflectance'];
    if (!finite(raw) || raw < 0 || raw > 1) {
      report(
        diagnostics,
        'schema/invalid-value',
        'Field "reflectance" must be a finite number in [0, 1].',
        [...path, 'reflectance'],
      );
    } else {
      reflectance = raw;
    }
  }

  let magnetic: Scene3DPathMagneticOptions | undefined;
  if (hasOwn(value, 'magnetic')) {
    const magPath = [...path, 'magnetic'];
    const magRaw = readObjectField(value, 'magnetic', path, diagnostics);
    if (magRaw !== undefined) {
      forbidUnknownFields(magRaw, ['channel', 'currentA'], magPath, diagnostics);
      const channel = hasOwn(magRaw, 'channel')
        ? readStringField(magRaw, 'channel', magPath, diagnostics, false, { nonEmpty: true })
        : undefined;
      let currentA: number | undefined;
      if (hasOwn(magRaw, 'currentA')) {
        const raw = magRaw['currentA'];
        if (!finite(raw)) {
          report(
            diagnostics,
            'schema/invalid-value',
            'Magnetic currentA must be a finite number.',
            [...magPath, 'currentA'],
          );
        } else {
          currentA = raw;
        }
      }
      magnetic = {
        ...(channel === undefined ? {} : { channel }),
        ...(currentA === undefined ? {} : { currentA }),
      };
    }
  }

  if (id === undefined || kind === undefined || pointsMm === undefined) return undefined;
  return {
    id,
    ...(name === undefined ? {} : { name }),
    kind,
    pointsMm,
    ...(closed === undefined ? {} : { closed }),
    ...(smooth === undefined ? {} : { smooth }),
    ...(sampledPointsMm === undefined ? {} : { sampledPointsMm }),
    ...(widthMm === undefined ? {} : { widthMm }),
    ...(heightMm === undefined ? {} : { heightMm }),
    ...(thicknessMm === undefined ? {} : { thicknessMm }),
    ...(color === undefined ? {} : { color }),
    ...(reflectance === undefined ? {} : { reflectance }),
    ...(magnetic === undefined ? {} : { magnetic }),
  };
}

const DEBUG_LAYER_KEYS = [
  'contacts',
  'colliders',
  'joints',
  'com',
  'contactForces',
  'rayArrays',
  'cameras',
  'magnetic',
  'fieldsAndWelds',
  'beaconsAndFt',
] as const;

function readPoint3Field(
  value: Record<string, unknown>,
  key: string,
  path: Path,
  diagnostics: FusedDiagnostic[],
  required: boolean,
): readonly [number, number, number] | undefined {
  if (!hasOwn(value, key)) {
    if (required) {
      report(diagnostics, 'schema/missing-field', `Missing required field "${key}".`, [
        ...path,
        key,
      ]);
    }
    return undefined;
  }
  const raw = readArrayField(value, key, path, diagnostics);
  if (raw === undefined) return undefined;
  const [x, y, z] = raw;
  if (raw.length !== 3 || !finite(x) || !finite(y) || !finite(z)) {
    report(diagnostics, 'schema/invalid-value', 'Expected three finite millimetre coordinates.', [
      ...path,
      key,
    ]);
    return undefined;
  }
  return [x, y, z];
}

function readFloatingBoundsField(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): FloatingBounds | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "floatingBounds" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(raw, ['x', 'y', 'width', 'height'], path, diagnostics);
  const x = readNumberField(raw, 'x', path, diagnostics);
  const y = readNumberField(raw, 'y', path, diagnostics);
  const width = readNumberField(raw, 'width', path, diagnostics);
  const height = readNumberField(raw, 'height', path, diagnostics);
  let valid = x !== undefined && y !== undefined && width !== undefined && height !== undefined;
  if (width !== undefined && width <= 0) {
    report(
      diagnostics,
      'schema/invalid-value',
      'Floating bounds "width" must be a finite positive number.',
      [...path, 'width'],
    );
    valid = false;
  }
  if (height !== undefined && height <= 0) {
    report(
      diagnostics,
      'schema/invalid-value',
      'Floating bounds "height" must be a finite positive number.',
      [...path, 'height'],
    );
    valid = false;
  }
  return valid ? { x: x!, y: y!, width: width!, height: height! } : undefined;
}

function readEditorCamera(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DEditorCamera | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "camera" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(
    raw,
    ['mode', 'targetMm', 'positionMm', 'orthoHeightMm', 'follow'],
    path,
    diagnostics,
  );
  const modeRaw = readStringField(raw, 'mode', path, diagnostics, true, { nonEmpty: true });
  let mode: Scene3DEditorCameraMode | undefined;
  if (modeRaw !== undefined) {
    if (modeRaw === 'perspective' || modeRaw === 'top') {
      mode = modeRaw;
    } else {
      report(
        diagnostics,
        'schema/invalid-value',
        `Unknown camera mode "${modeRaw}"; expected "perspective" or "top".`,
        [...path, 'mode'],
      );
    }
  }
  const targetMm = readPoint3Field(raw, 'targetMm', path, diagnostics, true);
  const positionMm = readPoint3Field(raw, 'positionMm', path, diagnostics, mode === 'perspective');
  if (
    targetMm !== undefined &&
    positionMm !== undefined &&
    Math.hypot(
      positionMm[0] - targetMm[0],
      positionMm[1] - targetMm[1],
      positionMm[2] - targetMm[2],
    ) <= 1e-3
  ) {
    report(
      diagnostics,
      'schema/invalid-value',
      'Camera "positionMm" must be distinct from "targetMm".',
      [...path, 'positionMm'],
    );
  }
  let orthoHeightMm: number | undefined;
  if (hasOwn(raw, 'orthoHeightMm')) {
    orthoHeightMm = readPositiveNumberField(raw, 'orthoHeightMm', path, diagnostics);
  } else if (mode === 'top') {
    report(diagnostics, 'schema/missing-field', 'Missing required field "orthoHeightMm".', [
      ...path,
      'orthoHeightMm',
    ]);
  }
  const follow = readBooleanField(raw, 'follow', path, diagnostics);

  if (mode === undefined || targetMm === undefined) return undefined;
  if (mode === 'perspective' && positionMm === undefined) return undefined;
  if (mode === 'top' && orthoHeightMm === undefined) return undefined;
  return {
    mode,
    targetMm,
    ...(positionMm === undefined ? {} : { positionMm }),
    ...(orthoHeightMm === undefined ? {} : { orthoHeightMm }),
    ...(follow === undefined ? {} : { follow }),
  };
}

function readEditorScreenLayout(
  raw: Record<string, unknown>,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DScreenLayout | undefined {
  forbidUnknownFields(
    raw,
    ['instance', 'screen', 'location', 'height', 'collapsed', 'floatingBounds', 'filterOverride'],
    path,
    diagnostics,
  );
  const instance = readStringField(raw, 'instance', path, diagnostics, true, { nonEmpty: true });
  const screen = readStringField(raw, 'screen', path, diagnostics, true, { nonEmpty: true });
  const locationRaw = readStringField(raw, 'location', path, diagnostics, true, { nonEmpty: true });
  let location: 'sidebar' | 'floating' | undefined;
  if (locationRaw !== undefined) {
    if (locationRaw === 'sidebar' || locationRaw === 'floating') {
      location = locationRaw;
    } else {
      report(
        diagnostics,
        'schema/invalid-value',
        'Field "location" must be "sidebar" or "floating".',
        [...path, 'location'],
      );
    }
  }
  const height = readPositiveNumberField(raw, 'height', path, diagnostics);
  const collapsed = readBooleanField(raw, 'collapsed', path, diagnostics);
  const floatingBounds = hasOwn(raw, 'floatingBounds')
    ? readFloatingBoundsField(raw['floatingBounds'], [...path, 'floatingBounds'], diagnostics)
    : undefined;
  const filterRaw = hasOwn(raw, 'filterOverride')
    ? readStringField(raw, 'filterOverride', path, diagnostics, false, { nonEmpty: true })
    : undefined;
  let filterOverride: Scene3DScreenFilter | undefined;
  if (filterRaw !== undefined) {
    if (filterRaw === 'nearest' || filterRaw === 'linear') {
      filterOverride = filterRaw;
    } else {
      report(
        diagnostics,
        'schema/invalid-value',
        'Field "filterOverride" must be "nearest" or "linear".',
        [...path, 'filterOverride'],
      );
    }
  }
  if (instance === undefined || screen === undefined || location === undefined) return undefined;
  return {
    instance,
    screen,
    location,
    ...(height === undefined ? {} : { height }),
    ...(collapsed === undefined ? {} : { collapsed }),
    ...(floatingBounds === undefined ? {} : { floatingBounds }),
    ...(filterOverride === undefined ? {} : { filterOverride }),
  };
}

function readEditorScreens(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): readonly Scene3DScreenLayout[] | undefined {
  if (!Array.isArray(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "screens" must be an array.', path);
    return undefined;
  }
  const screens: Scene3DScreenLayout[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    const itemPath = [...path, String(index)];
    if (!isRecord(entry)) {
      report(diagnostics, 'schema/invalid-type', 'Expected a screen layout object.', itemPath);
      return;
    }
    const item = readEditorScreenLayout(entry, itemPath, diagnostics);
    if (item === undefined) return;
    const key = `${item.instance}\u0000${item.screen}`;
    if (seen.has(key)) {
      report(
        diagnostics,
        'schema/invalid-value',
        `Screen "${item.screen}" on instance "${item.instance}" is laid out more than once.`,
        itemPath,
      );
      return;
    }
    seen.add(key);
    screens.push(item);
  });
  return screens.length > 0 ? screens : undefined;
}

function readEditorCameraPreview(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DEditorCameraPreview | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "cameraPreview" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(raw, ['enabled', 'mode', 'camera'], path, diagnostics);
  const enabled = readRequiredBooleanField(raw, 'enabled', path, diagnostics, true);
  const modeRaw = hasOwn(raw, 'mode')
    ? readStringField(raw, 'mode', path, diagnostics, false, { nonEmpty: true })
    : undefined;
  let mode: 'single' | 'grid' | undefined;
  if (modeRaw !== undefined) {
    if (modeRaw === 'single' || modeRaw === 'grid') {
      mode = modeRaw;
    } else {
      report(diagnostics, 'schema/invalid-value', 'Field "mode" must be "single" or "grid".', [
        ...path,
        'mode',
      ]);
    }
  }
  let camera: { readonly instance: string; readonly id: string } | undefined;
  if (hasOwn(raw, 'camera')) {
    const camPath = [...path, 'camera'];
    const camRaw = readObjectField(raw, 'camera', path, diagnostics);
    if (camRaw !== undefined) {
      forbidUnknownFields(camRaw, ['instance', 'id'], camPath, diagnostics);
      const instance = readStringField(camRaw, 'instance', camPath, diagnostics, true, {
        nonEmpty: true,
      });
      const id = readStringField(camRaw, 'id', camPath, diagnostics, true, { nonEmpty: true });
      if (instance !== undefined && id !== undefined) {
        camera = { instance, id };
      }
    }
  }
  if (enabled === undefined) return undefined;
  return {
    enabled,
    ...(mode === undefined ? {} : { mode }),
    ...(camera === undefined ? {} : { camera }),
  };
}

function readEditorDebugLayers(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DEditorDebugLayers | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "debugLayers" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(raw, DEBUG_LAYER_KEYS, path, diagnostics);
  const result: Record<string, boolean> = {};
  for (const key of DEBUG_LAYER_KEYS) {
    const value = readBooleanField(raw, key, path, diagnostics);
    if (value !== undefined) result[key] = value;
  }
  return Object.keys(result).length > 0 ? (result as Scene3DEditorDebugLayers) : undefined;
}

function readEditorState(
  raw: unknown,
  path: Path,
  diagnostics: FusedDiagnostic[],
): Scene3DEditorState | undefined {
  if (!isRecord(raw)) {
    report(diagnostics, 'schema/invalid-type', 'Field "editor" must be an object.', path);
    return undefined;
  }
  forbidUnknownFields(
    raw,
    ['camera', 'screens', 'cameraPreview', 'debugLayers'],
    path,
    diagnostics,
  );
  const camera = hasOwn(raw, 'camera')
    ? readEditorCamera(raw['camera'], [...path, 'camera'], diagnostics)
    : undefined;
  const screens = hasOwn(raw, 'screens')
    ? readEditorScreens(raw['screens'], [...path, 'screens'], diagnostics)
    : undefined;
  const cameraPreview = hasOwn(raw, 'cameraPreview')
    ? readEditorCameraPreview(raw['cameraPreview'], [...path, 'cameraPreview'], diagnostics)
    : undefined;
  const debugLayers = hasOwn(raw, 'debugLayers')
    ? readEditorDebugLayers(raw['debugLayers'], [...path, 'debugLayers'], diagnostics)
    : undefined;
  if (
    camera === undefined &&
    screens === undefined &&
    cameraPreview === undefined &&
    debugLayers === undefined
  ) {
    return undefined;
  }
  return {
    ...(camera === undefined ? {} : { camera }),
    ...(screens === undefined ? {} : { screens }),
    ...(cameraPreview === undefined ? {} : { cameraPreview }),
    ...(debugLayers === undefined ? {} : { debugLayers }),
  };
}
