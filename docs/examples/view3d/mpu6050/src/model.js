function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toI16Bits(scaled) {
  return clamp(Math.round(scaled), -32768, 32767) & 0xffff;
}

export function create(ctx) {
  let powered = false;
  let pitch = 0;
  let pitchRate = 0;
  let lastPitchU16 = -1;
  let lastGyroU16 = -1;

  return {
    methods: {
      getState: () => ({ powered, pitch, pitchRate }),
    },
    sync(batch) {
      const powerMsgs = batch.outputs['powered'];
      if (powerMsgs && powerMsgs.length > 0) {
        const next = Boolean(powerMsgs[powerMsgs.length - 1].value);
        if (next !== powered) {
          powered = next;
          ctx.events.onDidPower.fire(powered);
        }
      }
    },
    syncPhysics() {
      const sample = ctx.physics?.readImu('imu');
      if (sample === undefined) return;
      const [qx, qy, qz, qw] = sample.orientation;
      // Yaw-invariant pitch angle about local +X (+Z forward lean is positive).
      pitch = Math.atan2(2 * (qw * qx - qy * qz), 1 - 2 * (qx * qx + qz * qz));
      pitchRate = sample.gyroRadS[0];
      const pitchU16 = toI16Bits(pitch * 10000);
      const gyroU16 = toI16Bits(pitchRate * 1000);
      if (pitchU16 !== lastPitchU16 || gyroU16 !== lastGyroU16) {
        lastPitchU16 = pitchU16;
        lastGyroU16 = gyroU16;
        ctx.inputs.sensor.send({ pitchU16, gyroU16 });
      }
    },
    dispose() {},
  };
}
