import type { FusedDiagnostic } from '../fused/diagnostics';
import type { DeviceDependency } from '../fused/types/document';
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

export interface Scene3DDocument {
  readonly version: typeof SCENE_3D_VERSION;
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
    | 'instance/duplicate-name';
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
