const MAX_TORQUE_NM = 1.5;
const COUNTS_PER_REV = 120;
const RAD_TO_COUNT = COUNTS_PER_REV / (2 * Math.PI);

// Gray-code 2-bit quadrature states: 00 -> 10 -> 11 -> 01
const QUAD_A = [false, true, true, false];
const QUAD_B = [false, false, true, true];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function decodeTorque(voltage) {
  if (voltage < 0) return 0;
  return clamp((voltage - 1.65) / 1.45, -1, 1) * MAX_TORQUE_NM;
}

function stepCount(current, target) {
  if (target > current) return current + 1;
  if (target < current) return current - 1;
  return current;
}

function quadPhase(count) {
  return ((count % 4) + 4) % 4;
}

export function create(ctx) {
  let powered = false;
  let leftMotorV = -1;
  let rightMotorV = -1;
  let leftTorque = 0;
  let rightTorque = 0;
  let leftVel = 0;
  let rightVel = 0;
  let emittedL = 0;
  let emittedR = 0;
  let lastSentKey = -1;

  function recomputeTorques() {
    leftTorque = powered ? decodeTorque(leftMotorV) : 0;
    rightTorque = powered ? decodeTorque(rightMotorV) : 0;
  }

  return {
    methods: {
      getTelemetry: () => ({ powered, leftTorque, rightTorque, leftVel, rightVel }),
    },
    sync(batch) {
      const powerMsgs = batch.outputs['powered'];
      if (powerMsgs && powerMsgs.length > 0) {
        powered = Boolean(powerMsgs[powerMsgs.length - 1].value);
      }
      const leftMsgs = batch.outputs['leftMotorV'];
      if (leftMsgs && leftMsgs.length > 0) {
        leftMotorV = Number(leftMsgs[leftMsgs.length - 1].value);
      }
      const rightMsgs = batch.outputs['rightMotorV'];
      if (rightMsgs && rightMsgs.length > 0) {
        rightMotorV = Number(rightMsgs[rightMsgs.length - 1].value);
      }
      recomputeTorques();
    },
    syncPhysics() {
      const physics = ctx.physics;
      if (physics === undefined) return;
      physics.setActuator('left-motor', leftTorque);
      physics.setActuator('right-motor', rightTorque);

      const leftEnc = physics.readEncoder('left-enc');
      const rightEnc = physics.readEncoder('right-enc');
      leftVel = leftEnc.velocity;
      rightVel = rightEnc.velocity;

      const targetL = Math.round(leftEnc.position * RAD_TO_COUNT);
      const targetR = Math.round(rightEnc.position * RAD_TO_COUNT);
      emittedL = stepCount(emittedL, targetL);
      emittedR = stepCount(emittedR, targetR);

      const pL = quadPhase(emittedL);
      const pR = quadPhase(emittedR);
      const key = (pL << 2) | pR;
      if (key !== lastSentKey) {
        lastSentKey = key;
        ctx.inputs.enc.send({
          la: QUAD_A[pL],
          lb: QUAD_B[pL],
          ra: QUAD_A[pR],
          rb: QUAD_B[pR],
        });
      }
    },
    dispose() {},
  };
}
