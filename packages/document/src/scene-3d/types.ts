import type { FusedDiagnostic } from '../fused/diagnostics';
import type { DeviceDependency, FloatingBounds, InstanceViewLayout } from '../fused/types/document';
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

export interface Scene3DGroundTexture {
  readonly assetId?: string;
  readonly name?: string;
  readonly src?: string;
  readonly sizeMm?: readonly [widthMm: number, depthMm: number];
  readonly repeat?: boolean;
}

export interface ResolvedScene3DGroundTexture {
  readonly assetId?: string;
  readonly name?: string;
  readonly src?: string;
  readonly sizeMm: readonly [widthMm: number, depthMm: number];
  readonly repeat: boolean;
}

export interface Scene3DGroundConfig {
  readonly enabled?: boolean;
  readonly yMm?: number;
  readonly friction?: Scene3DFriction;
  readonly restitution?: number;
  readonly texture?: Scene3DGroundTexture;
}

export interface Scene3DGeoOrigin {
  readonly latDeg: number;
  readonly lonDeg: number;
  readonly altM?: number;
  readonly headingDeg?: number;
}

export interface ResolvedScene3DGeoOrigin {
  readonly latDeg: number;
  readonly lonDeg: number;
  readonly altM: number;
  readonly headingDeg: number;
}

export interface Scene3DPhysicsConfig {
  readonly accuracy?: 'precise' | 'fast';
  readonly gravityMmS2?: readonly [x: number, y: number, z: number];
  readonly stepMs?: number;
  readonly substeps?: number;
  readonly ground?: boolean | Scene3DGroundConfig;
  readonly geoOrigin?: Scene3DGeoOrigin;
  readonly earthMagneticFieldUt?: readonly [x: number, y: number, z: number];
}

export const DEFAULT_SCENE_3D_PHYSICS_ACCURACY = 'fast';

export interface ResolvedScene3DGroundConfig {
  readonly enabled: boolean;
  readonly yMm: number;
  readonly friction: readonly [sliding: number, torsional: number, rolling: number];
  readonly restitution: number;
  readonly texture?: ResolvedScene3DGroundTexture;
}

export interface ResolvedScene3DPhysicsConfig {
  readonly gravityMmS2: readonly [x: number, y: number, z: number];
  readonly stepMs: number;
  readonly substeps: number;
  readonly ground: ResolvedScene3DGroundConfig;
  readonly geoOrigin: ResolvedScene3DGeoOrigin;
  readonly earthMagneticFieldUt: readonly [x: number, y: number, z: number];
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
  geoOrigin: {
    latDeg: 31.2304,
    lonDeg: 121.4737,
    altM: 0,
    headingDeg: 0,
  },
  earthMagneticFieldUt: [0, -35, -30],
};

export function resolveScene3DPhysics(config?: Scene3DPhysicsConfig): ResolvedScene3DPhysicsConfig {
  if (config === undefined) return DEFAULT_SCENE_3D_PHYSICS;
  const defaultGround = DEFAULT_SCENE_3D_PHYSICS.ground;
  const defaultGeo = DEFAULT_SCENE_3D_PHYSICS.geoOrigin;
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
    const rawTex = config.ground.texture;
    const texture: ResolvedScene3DGroundTexture | undefined =
      rawTex === undefined
        ? undefined
        : {
            ...(rawTex.assetId === undefined ? {} : { assetId: rawTex.assetId }),
            ...(rawTex.name === undefined ? {} : { name: rawTex.name }),
            ...(rawTex.src === undefined ? {} : { src: rawTex.src }),
            sizeMm: rawTex.sizeMm ?? [1000, 1000],
            repeat: rawTex.repeat ?? false,
          };
    ground = {
      enabled: config.ground.enabled ?? defaultGround.enabled,
      yMm: config.ground.yMm ?? defaultGround.yMm,
      friction,
      restitution: config.ground.restitution ?? defaultGround.restitution,
      ...(texture === undefined ? {} : { texture }),
    };
  }
  const geoOrigin: ResolvedScene3DGeoOrigin =
    config.geoOrigin === undefined
      ? defaultGeo
      : {
          latDeg: config.geoOrigin.latDeg,
          lonDeg: config.geoOrigin.lonDeg,
          altM: config.geoOrigin.altM ?? defaultGeo.altM,
          headingDeg: config.geoOrigin.headingDeg ?? defaultGeo.headingDeg,
        };
  return {
    gravityMmS2: config.gravityMmS2 ?? DEFAULT_SCENE_3D_PHYSICS.gravityMmS2,
    stepMs: config.stepMs ?? DEFAULT_SCENE_3D_PHYSICS.stepMs,
    substeps: config.substeps ?? DEFAULT_SCENE_3D_PHYSICS.substeps,
    ground,
    geoOrigin,
    earthMagneticFieldUt:
      config.earthMagneticFieldUt ?? DEFAULT_SCENE_3D_PHYSICS.earthMagneticFieldUt,
  };
}

export type Scene3DPathKind = 'magnetic' | 'tape' | 'wall';

export interface Scene3DPathMagneticOptions {
  /** Magnetic channel (defaults to `'ac'`). */
  readonly channel?: string;
  /** Carrying current in Amperes (defaults to `1.0`). */
  readonly currentA?: number;
}

export interface Scene3DPath {
  readonly id: string;
  readonly name?: string;
  readonly kind: Scene3DPathKind;
  /** World-space Mica control points `[x, y, z]` (mm); at least 2 points. */
  readonly pointsMm: readonly (readonly [number, number, number])[];
  /** Closes back to the first control point (defaults to `false`). */
  readonly closed?: boolean;
  /** Applies Catmull-Rom curve smoothing (defaults to `true` for magnetic/tape, `false` for wall). */
  readonly smooth?: boolean;
  /** Optional pre-draped 3D surface polyline (mm) computed by the editor across ramps/terrains. */
  readonly sampledPointsMm?: readonly (readonly [number, number, number])[];
  /** Optical tape width in mm (used when `kind === 'tape'`, defaults to `20`). */
  readonly widthMm?: number;
  /** Wall height in mm (used when `kind === 'wall'`, defaults to `100`). */
  readonly heightMm?: number;
  /** Wall thickness in mm (used when `kind === 'wall'`, defaults to `12`). */
  readonly thicknessMm?: number;
  /** `#rrggbb` color override. */
  readonly color?: string;
  /** Diffuse reflectance `[0, 1]` override for `tape`. */
  readonly reflectance?: number;
  /** Magnetic field config (active by default for `magnetic`, opt-in for `tape`). */
  readonly magnetic?: Scene3DPathMagneticOptions;
}

export type Scene3DEditorCameraMode = 'perspective' | 'top';

export interface Scene3DEditorCamera {
  readonly mode: Scene3DEditorCameraMode;
  readonly targetMm: readonly [x: number, y: number, z: number];
  /**
   * World camera position in mm.
   * Required when `mode === 'perspective'`; optionally retained in `mode === 'top'` so switching back
   * to perspective restores the prior 3D view direction.
   */
  readonly positionMm?: readonly [x: number, y: number, z: number];
  /** Visible orthographic world height in mm (`(top - bottom) / zoom`). Required when `mode === 'top'`. */
  readonly orthoHeightMm?: number;
  readonly follow?: boolean;
}

export type Scene3DScreenFilter = 'nearest' | 'linear';

export interface Scene3DScreenLayout {
  readonly instance: string;
  readonly screen: string;
  readonly location: 'sidebar' | 'floating';
  readonly height?: number;
  readonly collapsed?: boolean;
  readonly floatingBounds?: FloatingBounds;
  readonly filterOverride?: Scene3DScreenFilter;
}

export interface Scene3DEditorCameraPreview {
  readonly enabled: boolean;
  readonly mode?: 'single' | 'grid';
  readonly camera?: { readonly instance: string; readonly id: string };
}

export interface Scene3DEditorDebugLayers {
  readonly contacts?: boolean;
  readonly colliders?: boolean;
  readonly joints?: boolean;
  readonly com?: boolean;
  readonly contactForces?: boolean;
  readonly rayArrays?: boolean;
  readonly cameras?: boolean;
  readonly magnetic?: boolean;
  readonly fieldsAndWelds?: boolean;
  readonly beaconsAndFt?: boolean;
}

export interface Scene3DEditorState {
  readonly camera?: Scene3DEditorCamera;
  readonly screens?: readonly Scene3DScreenLayout[];
  readonly cameraPreview?: Scene3DEditorCameraPreview;
  readonly debugLayers?: Scene3DEditorDebugLayers;
}

export interface Scene3DDocument {
  readonly version: typeof SCENE_3D_VERSION;
  readonly physics?: Scene3DPhysicsConfig;
  readonly dependencies: Readonly<Record<string, DeviceDependency>>;
  readonly instances: readonly Scene3DInstance[];
  readonly mounts: readonly Scene3DMount[];
  readonly connections: readonly Scene3DConnection[];
  readonly paths?: readonly Scene3DPath[];
  readonly editor?: Scene3DEditorState;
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
