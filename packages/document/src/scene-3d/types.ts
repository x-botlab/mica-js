import type { FusedDiagnostic } from '../fused/diagnostics';
import type { DeviceDependency, InstanceViewLayout } from '../fused/types/document';
import type { PropertyValue } from '../fused/types/property';

export const SCENE_3D_VERSION = 2;

export interface Scene3DPose {
  readonly positionMm: readonly [x: number, y: number, z: number];
  readonly orientation: readonly [x: number, y: number, z: number, w: number];
}

export interface Scene3DInstance {
  readonly id: string;
  readonly device: string;
  /** User-facing display name. Distinct instances may omit it and fall back to the manifest name. */
  readonly name?: string;
  readonly properties?: Readonly<Record<string, PropertyValue>>;
  readonly pose?: Scene3DPose;
  readonly viewLayout?: InstanceViewLayout;
}

export interface Scene3DMount {
  readonly child: string;
  readonly parent: { readonly instance: string; readonly body?: string };
  readonly localPose: Scene3DPose;
}

export interface Scene3DContactEndpoint {
  readonly instance: string;
  /** Physical connector ID; omitted for contacts registered directly on the instance. */
  readonly connector?: string;
  readonly contact: string;
}

export interface Scene3DWaypoint {
  /** Manual bend point in millimetres, relative to the `from` instance root frame. */
  readonly positionMm: readonly [number, number, number];
}

export interface Scene3DConnection {
  readonly id: string;
  readonly from: Scene3DContactEndpoint;
  readonly to: Scene3DContactEndpoint;
  readonly color?: string;
  /** Manual route; omitted or empty keeps automatic routing. */
  readonly waypoints?: readonly Scene3DWaypoint[];
}

export type Scene3DFriction =
  | readonly [sliding: number]
  | readonly [sliding: number, torsional: number]
  | readonly [sliding: number, torsional: number, rolling: number];

export interface Scene3DGroundConfig {
  readonly enabled?: boolean;
  readonly yMm?: number;
  readonly friction?: Scene3DFriction;
  readonly restitution?: number;
}

export interface Scene3DPhysicsConfig {
  readonly gravityMmS2?: readonly [x: number, y: number, z: number];
  readonly stepMs?: number;
  readonly substeps?: number;
  readonly ground?: boolean | Scene3DGroundConfig;
}

export interface ResolvedScene3DGroundConfig {
  readonly enabled: boolean;
  readonly yMm: number;
  readonly friction: readonly [sliding: number, torsional: number, rolling: number];
  readonly restitution: number;
}

export interface ResolvedScene3DPhysicsConfig {
  readonly gravityMmS2: readonly [x: number, y: number, z: number];
  readonly stepMs: number;
  readonly substeps: number;
  readonly ground: ResolvedScene3DGroundConfig;
}

export const DEFAULT_SCENE_3D_PHYSICS: ResolvedScene3DPhysicsConfig = {
  gravityMmS2: [0, -9806.65, 0],
  stepMs: 1,
  substeps: 1,
  ground: {
    enabled: true,
    yMm: 0,
    friction: [0.8, 0.005, 0.0001],
    restitution: 0,
  },
};

export function resolveScene3DPhysics(config?: Scene3DPhysicsConfig): ResolvedScene3DPhysicsConfig {
  if (config === undefined) return DEFAULT_SCENE_3D_PHYSICS;
  const defaultGround = DEFAULT_SCENE_3D_PHYSICS.ground;
  let ground: ResolvedScene3DGroundConfig;
  if (config.ground === false) {
    ground = { ...defaultGround, enabled: false };
  } else if (config.ground === undefined || config.ground === true) {
    ground = defaultGround;
  } else {
    const rawFriction = config.ground.friction;
    const friction: readonly [number, number, number] =
      rawFriction === undefined
        ? defaultGround.friction
        : [
            rawFriction[0],
            rawFriction[1] ?? defaultGround.friction[1],
            rawFriction[2] ?? defaultGround.friction[2],
          ];
    ground = {
      enabled: config.ground.enabled ?? defaultGround.enabled,
      yMm: config.ground.yMm ?? defaultGround.yMm,
      friction,
      restitution: config.ground.restitution ?? defaultGround.restitution,
    };
  }
  return {
    gravityMmS2: config.gravityMmS2 ?? DEFAULT_SCENE_3D_PHYSICS.gravityMmS2,
    stepMs: config.stepMs ?? DEFAULT_SCENE_3D_PHYSICS.stepMs,
    substeps: config.substeps ?? DEFAULT_SCENE_3D_PHYSICS.substeps,
    ground,
  };
}

export interface Scene3DDocument {
  readonly version: typeof SCENE_3D_VERSION;
  readonly physics?: Scene3DPhysicsConfig;
  readonly dependencies: Readonly<Record<string, DeviceDependency>>;
  readonly instances: readonly Scene3DInstance[];
  readonly mounts: readonly Scene3DMount[];
  readonly connections: readonly Scene3DConnection[];
}

export interface Scene3DDiagnostic extends Pick<
  FusedDiagnostic,
  'severity' | 'pointer' | 'message'
> {
  readonly code:
    | FusedDiagnostic['code']
    | 'scene/legacy-format'
    | 'scene/dependency-conflict'
    | 'mount/unknown-instance'
    | 'mount/multiple-parents'
    | 'mount/cycle'
    | 'mount/invalid-root-pose'
    | 'mount/bodies-unregistered'
    | 'mount/unknown-body'
    | 'instance/invalid-name'
    | 'instance/duplicate-name'
    | 'physics/invalid-config';
}

export type Scene3DOpenResult =
  | {
      readonly ok: true;
      readonly document: Scene3DDocument;
      readonly diagnostics: readonly Scene3DDiagnostic[];
    }
  | { readonly ok: false; readonly diagnostics: readonly Scene3DDiagnostic[] };

/** Instantiated packages register their public body IDs under the corresponding scene instance ID. */
export type Scene3DBodyRegistry = ReadonlyMap<string, ReadonlySet<string>>;
