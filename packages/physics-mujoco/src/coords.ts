import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { View3DPoint } from '@mica-js/sdk/view3d';

export type QuaternionXyzw = readonly [x: number, y: number, z: number, w: number];
export type QuaternionWxyz = readonly [w: number, x: number, y: number, z: number];

/** Maps a Mica vector (+Y up) into MuJoCo (+Z up) via proper orthogonal rotation (det = +1). */
export function micaVectorToMujoco(vector: View3DPoint): readonly [number, number, number] {
  return [vector[0], -vector[2], vector[1]];
}

/** Maps a MuJoCo vector (+Z up) back into Mica (+Y up) via proper orthogonal rotation. */
export function mujocoVectorToMica(vector: View3DPoint): readonly [number, number, number] {
  return [vector[0], vector[2], -vector[1]];
}

/** Maps a Mica position in millimetres (+Y up) into MuJoCo metres (+Z up). */
export function micaPointToMujoco(pointMm: View3DPoint): readonly [number, number, number] {
  return [pointMm[0] / 1000, -pointMm[2] / 1000, pointMm[1] / 1000];
}

/** Maps a MuJoCo position in metres (+Z up) back into Mica millimetres (+Y up). */
export function mujocoPointToMica(pointM: View3DPoint): readonly [number, number, number] {
  return [pointM[0] * 1000, pointM[2] * 1000, -pointM[1] * 1000];
}

function normalizeQuaternion([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  const norm = Math.hypot(x, y, z, w);
  if (norm === 0 || !Number.isFinite(norm)) return [0, 0, 0, 1];
  return [x / norm, y / norm, z / norm, w / norm];
}

/**
 * Conjugates a Mica unit quaternion `[x, y, z, w]` (+Y up) into the MuJoCo frame (+Z up).
 *
 * Basis rotation `q_MJ = [sqrt(1/2), 0, 0, sqrt(1/2)]` (+90 deg about +X) gives
 * `q_J = q_MJ * q_M * conj(q_MJ) = [x, -z, y, w]`.
 */
export function micaQuatToMujoco([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return normalizeQuaternion([x, -z, y, w]);
}

/** Conjugates a MuJoCo unit quaternion `[x, y, z, w]` (+Z up) back into Mica (+Y up). */
export function mujocoQuatToMica([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return normalizeQuaternion([x, z, -y, w]);
}

/** Converts `[x, y, z, w]` to MuJoCo's `[w, x, y, z]` quaternion order. */
export function xyzwToWxyz([x, y, z, w]: QuaternionXyzw): QuaternionWxyz {
  return [w, x, y, z];
}

/** Converts MuJoCo's `[w, x, y, z]` quaternion order to `[x, y, z, w]`. */
export function wxyzToXyzw([w, x, y, z]: QuaternionWxyz): QuaternionXyzw {
  return [x, y, z, w];
}

/** Maps a Mica pose (mm, +Y up, `[x, y, z, w]`) to MuJoCo units (m, +Z up, `[x, y, z, w]`). */
export function micaPoseToMujoco(pose: Scene3DPose): {
  readonly positionM: readonly [number, number, number];
  readonly orientation: QuaternionXyzw;
} {
  return {
    positionM: micaPointToMujoco(pose.positionMm),
    orientation: micaQuatToMujoco(pose.orientation),
  };
}

/** Maps a MuJoCo pose (m, +Z up, `[x, y, z, w]`) back to Mica units (mm, +Y up, `[x, y, z, w]`). */
export function mujocoPoseToMica(pose: {
  readonly positionM: readonly [number, number, number];
  readonly orientation: QuaternionXyzw;
}): Scene3DPose {
  return {
    positionMm: mujocoPointToMica(pose.positionM),
    orientation: mujocoQuatToMica(pose.orientation),
  };
}
