import type { PropertyValue } from '@mica-js/document/fused';
import {
  openScene3D,
  type Scene3DDocument,
  type Scene3DPath,
  type Scene3DPhysicsConfig,
  type Scene3DPose,
} from '@mica-js/document/scene-3d';
import {
  composeQuat,
  normalizeQuat,
  quatFromEulerYxzDeg,
  type QuatXyzw,
  type Vec3,
} from './math.js';

export interface Scene3DInitialPoseOverride {
  readonly positionMm?: Vec3;
  readonly orientation?: QuatXyzw;
  readonly offsetMm?: Vec3;
  readonly pitchDeg?: number;
  readonly yawDeg?: number;
  readonly rollDeg?: number;
}

export interface Scene3DDisconnectSelector {
  readonly id?: string;
  readonly instance?: string;
  readonly contact?: string;
  readonly connector?: string;
}

export interface Scene3DTestOverrides {
  readonly properties?: Readonly<Record<string, Readonly<Record<string, PropertyValue>>>>;
  readonly initialPoses?: Readonly<Record<string, Scene3DInitialPoseOverride>>;
  readonly physics?: Scene3DPhysicsConfig;
  readonly disconnect?: readonly Scene3DDisconnectSelector[];
  readonly paths?: readonly Scene3DPath[];
}

export function createScene3DOverrideError(message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), {
    name: 'Scene3DTestbenchError',
    code: 'testing/invalid-override',
  });
}

function mergePhysicsConfig(
  base: Scene3DPhysicsConfig | undefined,
  override: Scene3DPhysicsConfig,
): Scene3DPhysicsConfig {
  const mergedGround =
    override.ground === undefined
      ? base?.ground
      : typeof override.ground === 'boolean'
        ? override.ground
        : typeof base?.ground === 'object'
          ? { ...base.ground, ...override.ground }
          : { ...override.ground };
  const mergedGeo =
    override.geoOrigin === undefined
      ? base?.geoOrigin
      : base?.geoOrigin === undefined
        ? { ...override.geoOrigin }
        : { ...base.geoOrigin, ...override.geoOrigin };

  return {
    ...(base ?? {}),
    ...override,
    ...(mergedGround === undefined ? {} : { ground: mergedGround }),
    ...(mergedGeo === undefined ? {} : { geoOrigin: mergedGeo }),
  };
}

function applyPoseOverride(
  base: Scene3DPose | undefined,
  patch: Scene3DInitialPoseOverride,
): Scene3DPose {
  const startPos: Vec3 = patch.positionMm ?? base?.positionMm ?? [0, 0, 0];
  const offset = patch.offsetMm ?? [0, 0, 0];
  const nextPositionMm: Vec3 = [
    startPos[0] + offset[0],
    startPos[1] + offset[1],
    startPos[2] + offset[2],
  ];
  let nextOrientation: QuatXyzw = normalizeQuat(
    patch.orientation ?? base?.orientation ?? [0, 0, 0, 1],
  );
  if (patch.pitchDeg !== undefined || patch.yawDeg !== undefined || patch.rollDeg !== undefined) {
    const delta = quatFromEulerYxzDeg(patch.pitchDeg ?? 0, patch.yawDeg ?? 0, patch.rollDeg ?? 0);
    nextOrientation = composeQuat(nextOrientation, delta);
  }
  return { positionMm: nextPositionMm, orientation: nextOrientation };
}

/**
 * Applies declarative scenario overrides onto a deep clone of a `.scene3d` v2 document and
 * validates the resulting document with `openScene3D`.
 */
export function applyScene3DOverrides(
  source: Scene3DDocument,
  overrides: Scene3DTestOverrides | undefined,
  resolveInstanceId: (ref: string) => string,
): Scene3DDocument {
  const cloned = structuredClone(source);
  if (overrides === undefined) {
    return cloned;
  }

  let nextPhysics = cloned.physics;
  const nextInstances = cloned.instances.map((inst) => ({ ...inst }));
  let nextConnections = [...cloned.connections];
  let nextPaths = cloned.paths === undefined ? undefined : [...cloned.paths];

  const byId = new Map(nextInstances.map((inst) => [inst.id, inst]));
  const mountedChildren = new Set(cloned.mounts.map((mount) => mount.child));

  if (overrides.properties !== undefined) {
    for (const [ref, props] of Object.entries(overrides.properties)) {
      const id = resolveInstanceId(ref);
      const instance = byId.get(id);
      if (instance === undefined) {
        throw createScene3DOverrideError(`Unknown instance "${ref}" in overrides.properties`);
      }
      instance.properties = {
        ...(instance.properties ?? {}),
        ...structuredClone(props),
      };
    }
  }

  if (overrides.initialPoses !== undefined) {
    for (const [ref, posePatch] of Object.entries(overrides.initialPoses)) {
      const id = resolveInstanceId(ref);
      const instance = byId.get(id);
      if (instance === undefined) {
        throw createScene3DOverrideError(`Unknown instance "${ref}" in overrides.initialPoses`);
      }
      if (mountedChildren.has(id)) {
        throw createScene3DOverrideError(
          `Instance "${ref}" (${id}) is mounted as a child and cannot accept a root initialPose override`,
        );
      }
      instance.pose = applyPoseOverride(instance.pose, posePatch);
    }
  }

  if (overrides.physics !== undefined) {
    nextPhysics = mergePhysicsConfig(nextPhysics, structuredClone(overrides.physics));
  }

  if (overrides.disconnect !== undefined) {
    const removedIds = new Set<string>();
    for (const selector of overrides.disconnect) {
      if (
        selector.id === undefined &&
        selector.instance === undefined &&
        selector.contact === undefined &&
        selector.connector === undefined
      ) {
        throw createScene3DOverrideError(
          'overrides.disconnect selector must specify at least one matching field',
        );
      }
      const targetInstanceId =
        selector.instance === undefined ? undefined : resolveInstanceId(selector.instance);
      const endpointMatches = (end: Scene3DDocument['connections'][number]['from']) =>
        (targetInstanceId === undefined || end.instance === targetInstanceId) &&
        (selector.contact === undefined || end.contact === selector.contact) &&
        (selector.connector === undefined || end.connector === selector.connector);

      let matched = 0;
      for (const conn of nextConnections) {
        if (selector.id !== undefined && conn.id !== selector.id) continue;
        const match =
          targetInstanceId === undefined &&
          selector.contact === undefined &&
          selector.connector === undefined
            ? true
            : endpointMatches(conn.from) || endpointMatches(conn.to);
        if (match) {
          matched += 1;
          removedIds.add(conn.id);
        }
      }
      if (matched === 0) {
        throw createScene3DOverrideError(
          `overrides.disconnect selector ${JSON.stringify(selector)} matched no connections`,
        );
      }
    }
    nextConnections = nextConnections.filter((conn) => !removedIds.has(conn.id));
  }

  if (overrides.paths !== undefined) {
    nextPaths = structuredClone(overrides.paths) as Scene3DPath[];
  }

  const candidate: Scene3DDocument = {
    version: cloned.version,
    dependencies: cloned.dependencies,
    instances: nextInstances,
    mounts: cloned.mounts,
    connections: nextConnections,
    ...(nextPhysics === undefined ? {} : { physics: nextPhysics }),
    ...(nextPaths === undefined ? {} : { paths: nextPaths }),
  };

  const checked = openScene3D(candidate);
  if (!checked.ok || checked.diagnostics.some((d) => d.severity === 'error')) {
    const detail = checked.diagnostics.map((d) => `${d.pointer}: ${d.message}`).join('; ');
    throw createScene3DOverrideError(`Invalid overridden .scene3d document: ${detail}`);
  }
  return checked.document;
}
