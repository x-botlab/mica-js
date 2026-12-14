import type { MjData, MjModel } from '@mujoco/mujoco';
import type { PhysicsExternalWrench, View3DPoint } from '@mica-js/sdk/view3d';
import { micaPointToMujoco, type QuaternionXyzw } from './coords.js';
import { conjugateQuat, multiplyQuats } from './sensors.js';

function orientation(data: MjData, body: number): QuaternionXyzw {
  const q = data.xquat as Float64Array;
  const i = body * 4;
  return [q[i + 1]!, q[i + 2]!, q[i + 3]!, q[i]!];
}

function worldPoint(data: MjData, body: number, [x, y, z]: View3DPoint): View3DPoint {
  const p = body * 3;
  const m = body * 9;
  const pos = data.xpos as Float64Array;
  const mat = data.xmat as Float64Array;
  return [
    pos[p]! + mat[m]! * x + mat[m + 1]! * y + mat[m + 2]! * z,
    pos[p + 1]! + mat[m + 3]! * x + mat[m + 4]! * y + mat[m + 5]! * z,
    pos[p + 2]! + mat[m + 6]! * x + mat[m + 7]! * y + mat[m + 8]! * z,
  ];
}

function smooth(t: number) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function supported(model: MjModel, data: MjData, root: number) {
  if (!data.ncon) return false;
  const contacts = data.contact;
  const roots = model.body_rootid as Int32Array;
  const bodies = model.geom_bodyid as Int32Array;
  try {
    for (let i = 0; i < data.ncon; i++) {
      const contact = contacts.get(i);
      if (!contact) continue;
      try {
        const first = roots[bodies[contact.geom1]!] === root;
        const second = roots[bodies[contact.geom2]!] === root;
        if (first !== second && contact.frame[2] * (second ? 1 : -1) > 0.5) return true;
      } finally {
        contact.delete();
      }
    }
  } finally {
    contacts.delete();
  }
  return false;
}

export function beginRighting(
  model: MjModel,
  data: MjData,
  root: number,
  design: QuaternionXyzw,
  freeJointType: number,
  hingeType: number,
  gravity: View3DPoint,
) {
  const grip = beginDrag(model, data, root, 'stable', [0, 0, 0], freeJointType, gravity);
  const [x, y, z] = grip.target;
  const initial = grip.targetOrientation;
  // Strip tilt in instance space, retaining the heading about MuJoCo's vertical axis.
  const [rx, ry, rz, rw] = multiplyQuats(initial, conjugateQuat(design));
  const norm = Math.hypot(rz, rw);
  const yaw = norm > 1e-5 ? Math.atan2(rz, rw) : Math.atan2(ry, rx);
  const target = multiplyQuats([0, 0, Math.sin(yaw), Math.cos(yaw)], design);
  const sign = initial.reduce((sum, v, i) => sum + v * target[i]!, 0) < 0 ? -1 : 1;
  const com = data.subtree_com as Float64Array;
  const c = root * 3;
  const comStartHeight = com[c + 2]!;
  const geomPos = data.geom_xpos as Float64Array;
  let clearance = 0.02;
  for (let g = 0; g < model.ngeom; g++) {
    if (model.body_rootid[model.geom_bodyid[g]] !== root) continue;
    const distance = Math.hypot(
      geomPos[3 * g]! - com[c]!,
      geomPos[3 * g + 1]! - com[c + 1]!,
      geomPos[3 * g + 2]! - com[c + 2]!,
    );
    clearance = Math.max(clearance, distance + model.geom_rbound[g]);
  }
  const axles: number[] = [];
  for (let j = 0; j < model.njnt; j++) {
    if (
      model.body_rootid[model.jnt_bodyid[j]] === root &&
      model.jnt_type[j] === hingeType &&
      !model.jnt_limited[j]
    ) {
      axles.push(model.jnt_dofadr[j] as number);
    }
  }
  const speed = Math.min(0.8, 4 * clearance);
  const liftEnd = 0.1 + Math.max(0.2, clearance / 0.8);
  const turnDuration = 0.25;
  const turnEnd = liftEnd + turnDuration;
  let lowerStart: number | undefined;
  let elapsed = 0;
  let landed: number | undefined;
  let height = z;
  return (dt: number) => {
    elapsed += dt;
    const t = smooth((elapsed - liftEnd) / turnDuration);
    const a = 1 - t,
      b = t * sign;
    const q = [0, 1, 2, 3].map((i) => a * initial[i]! + b * target[i]!);
    const length = Math.hypot(...q);
    grip.targetOrientation = [q[0]! / length, q[1]! / length, q[2]! / length, q[3]! / length];
    if (elapsed >= turnEnd && lowerStart === undefined) {
      // The body trails the interpolated target. Keep it clear of the floor until it settles.
      const [ex, ey] = multiplyQuats(target, conjugateQuat(orientation(data, root)));
      const v = root * 6;
      const tiltRate = Math.hypot(data.cvel[v], data.cvel[v + 1]);
      if (Math.hypot(ex, ey) < Math.sin(Math.PI / 360) && tiltRate < 0.25) {
        lowerStart = elapsed;
      } else if (elapsed > turnEnd + 0.4) {
        lowerStart = elapsed;
      }
    }
    if (lowerStart === undefined) {
      height = z + clearance * smooth((elapsed - 0.1) / (liftEnd - 0.1));
    } else if (landed === undefined) {
      // Stop lowering at the first supporting surface, including ramps and platforms.
      if (supported(model, data, root) || elapsed - lowerStart > 1 + clearance / speed) {
        landed = elapsed;
        height = z + data.subtree_com[c + 2] - comStartHeight - 0.003;
      } else {
        height -= speed * dt;
      }
    }
    const strength = landed === undefined ? 1 : 1 - smooth((elapsed - landed - 0.3) / 0.2);
    grip.target = [x, y, height];
    grip.apply(strength, Math.min(72, 0.4 / dt));
    // Brake freely spinning wheels before touchdown without resetting the motor controller.
    for (const dof of axles) {
      data.qfrc_applied[dof] -=
        strength * model.dof_M0[dof] * Math.min(250, 0.5 / dt) * data.qvel[dof];
    }
    return strength > 0;
  };
}

export function beginDrag(
  model: MjModel,
  data: MjData,
  picked: number,
  mode: NonNullable<PhysicsExternalWrench['drag']>['mode'],
  localPointMm: View3DPoint,
  freeJointType: number,
  gravity: View3DPoint,
) {
  const root = model.body_rootid[picked] as number;
  const joint = model.body_jntadr[root] as number;
  const stable = mode === 'stable' && joint >= 0 && model.jnt_type[joint] === freeJointType;
  const body = stable ? root : picked;
  const mass = model.body_subtreemass[body] as number;
  const local = micaPointToMujoco(localPointMm);
  const c = root * 3;
  const b = body * 6;
  const p = body * 3;
  // Freeze the grab offset in world space so a spinning wheel cannot steer the target.
  const start = worldPoint(data, picked, local);
  const initial = orientation(data, root);
  const com = data.subtree_com as Float64Array;
  const offset = [start[0] - com[c]!, start[1] - com[c + 1]!, start[2] - com[c + 2]!] as const;

  return {
    picked,
    mode,
    target: start,
    targetOrientation: initial,
    apply(strength = 1, angularOmega = 36) {
      const center = data.subtree_com as Float64Array;
      const vel = data.cvel as Float64Array;
      const xipos = data.xipos as Float64Array;
      const wrench = data.xfrc_applied as Float64Array;
      const [x, y, z] = stable
        ? [center[c]!, center[c + 1]!, center[c + 2]!]
        : worldPoint(data, picked, local);
      // MuJoCo spatial velocities are expressed at the root subtree COM.
      const wx = vel[b]!;
      const wy = vel[b + 1]!;
      const wz = vel[b + 2]!;
      const dx = x - center[c]!;
      const dy = y - center[c + 1]!;
      const dz = z - center[c + 2]!;
      const vx = vel[b + 3]! + wy * dz - wz * dy;
      const vy = vel[b + 4]! + wz * dx - wx * dz;
      const vz = vel[b + 5]! + wx * dy - wy * dx;
      // Critically damped spring, bounded acceleration even for large pointer jumps.
      const omega = stable ? 28 : 14;
      const ax = omega * omega * (this.target[0] - x - (stable ? offset[0] : 0)) - 2 * omega * vx;
      const ay = omega * omega * (this.target[1] - y - (stable ? offset[1] : 0)) - 2 * omega * vy;
      const az = omega * omega * (this.target[2] - z - (stable ? offset[2] : 0)) - 2 * omega * vz;
      const scale = Math.min(1, 24 / Math.hypot(ax, ay, az));
      const fx = strength * mass * (ax * scale - (stable ? gravity[0] : 0));
      const fy = strength * mass * (ay * scale - (stable ? gravity[1] : 0));
      const fz = strength * mass * (az * scale - (stable ? gravity[2] : 0));
      const rx = x - xipos[p]!;
      const ry = y - xipos[p + 1]!;
      const rz = z - xipos[p + 2]!;
      wrench[b]! += fx;
      wrench[b + 1]! += fy;
      wrench[b + 2]! += fz;
      wrench[b + 3]! += ry * fz - rz * fy;
      wrench[b + 4]! += rz * fx - rx * fz;
      wrench[b + 5]! += rx * fy - ry * fx;
      if (stable) {
        // Twice the shortest-arc quaternion vector approximates the rotation error in radians.
        const [qx, qy, qz, qw] = multiplyQuats(
          this.targetOrientation,
          conjugateQuat(orientation(data, root)),
        );
        const gain = (qw < 0 ? -2 : 2) * angularOmega * angularOmega;
        const tx = strength * (gain * qx - 2 * angularOmega * wx);
        const ty = strength * (gain * qy - 2 * angularOmega * wy);
        const tz = strength * (gain * qz - 2 * angularOmega * wz);
        // Composite rotational inertia in world axes, packed as xx, yy, zz, xy, xz, yz.
        const inertia = data.crb as Float64Array;
        const i = root * 10;
        wrench[b + 3]! += inertia[i]! * tx + inertia[i + 3]! * ty + inertia[i + 4]! * tz;
        wrench[b + 4]! += inertia[i + 3]! * tx + inertia[i + 1]! * ty + inertia[i + 5]! * tz;
        wrench[b + 5]! += inertia[i + 4]! * tx + inertia[i + 5]! * ty + inertia[i + 2]! * tz;
      }
    },
  };
}
