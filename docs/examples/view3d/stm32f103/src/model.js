const MAX_TORQUE_NM = 1.5;
const COUNTS_PER_REV = 120;
const COUNT_TO_RAD = (2 * Math.PI) / COUNTS_PER_REV;
const VEL_WINDOW_STEPS = 20;
const I2C_POLL_EVERY_STEPS = 4;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function fromI16Bits(u16) {
  return u16 >= 32768 ? u16 - 65536 : u16;
}

function encodeTorque(torqueNm) {
  return 1.65 + clamp(torqueNm / MAX_TORQUE_NM, -1, 1) * 1.45;
}

export function create(ctx) {
  // Bit 0: LED1 (PC13 blue), Bit 1: LED2 (PWR green, default 2 for standalone non-powered demos).
  let led = 2;
  let manualLed = false;
  let powered = false;
  let hasPowerUpdate = false;
  let balanceEnabled = true;
  let active = false;
  let imuValid = false;
  let pitch = 0;
  let pitchRate = 0;
  let encLCount = 0;
  let encRCount = 0;
  let countHistory = new Float64Array(VEL_WINDOW_STEPS);
  let histIdx = 0;
  let histFilled = 0;
  let smoothVel = 0;
  let leftTorque = 0;
  let rightTorque = 0;
  let lastSentOutL = -1;
  let lastSentOutR = -1;
  let resetHeld = false;
  let stepIndex = 0;

  function setLedMask(next) {
    if (next === led) return;
    led = next;
    ctx.events.onDidLed.fire(led);
  }

  function resetMotionState() {
    active = false;
    imuValid = false;
    smoothVel = 0;
    histIdx = 0;
    histFilled = 0;
    countHistory.fill(0);
    leftTorque = 0;
    rightTorque = 0;
  }

  function updateVelocityFromQuadrature() {
    const avgCount = 0.5 * (encLCount + encRCount);
    const prevCount = histFilled < VEL_WINDOW_STEPS ? countHistory[0] : countHistory[histIdx];
    const windowSteps = histFilled < VEL_WINDOW_STEPS ? Math.max(1, histFilled) : VEL_WINDOW_STEPS;
    const rawVel = ((avgCount - prevCount) * COUNT_TO_RAD) / (windowSteps * 0.001);
    countHistory[histIdx] = avgCount;
    histIdx = (histIdx + 1) % VEL_WINDOW_STEPS;
    if (histFilled < VEL_WINDOW_STEPS) histFilled += 1;
    smoothVel = 0.75 * smoothVel + 0.25 * rawVel;
    return {
      avgVel: smoothVel,
      wheelPos: clamp(avgCount * COUNT_TO_RAD, -6, 6),
    };
  }

  function stepControl(allowI2cPoll) {
    const readImu =
      allowI2cPoll && powered && balanceEnabled && stepIndex % I2C_POLL_EVERY_STEPS === 0;
    stepIndex += 1;

    if (resetHeld) {
      resetMotionState();
      if (lastSentOutL !== -1 || lastSentOutR !== -1) {
        lastSentOutL = -1;
        lastSentOutR = -1;
      }
      if (!manualLed && hasPowerUpdate) setLedMask(powered ? 2 : 0);
      return;
    }

    if (!powered) {
      resetMotionState();
      if (lastSentOutL !== -1 || lastSentOutR !== -1) {
        lastSentOutL = -1;
        lastSentOutR = -1;
        ctx.inputs.hostCmd.send({ outL: -1, outR: -1, readImu: false, resetHeld: false });
      }
      if (!manualLed && hasPowerUpdate) setLedMask(0);
      return;
    }

    const { avgVel, wheelPos } = updateVelocityFromQuadrature();
    if (balanceEnabled && imuValid) {
      if (Math.abs(pitch) > 0.78) {
        active = false;
        leftTorque = 0;
        rightTorque = 0;
      } else {
        active = true;
        const tau = clamp(
          0.62 * pitch + 0.075 * pitchRate + 0.015 * avgVel + 0.005 * wheelPos,
          -MAX_TORQUE_NM,
          MAX_TORQUE_NM,
        );
        leftTorque = tau;
        rightTorque = tau;
      }
      const nextOut = encodeTorque(leftTorque);
      if (
        readImu ||
        Math.abs(nextOut - lastSentOutL) > 2e-4 ||
        Math.abs(nextOut - lastSentOutR) > 2e-4
      ) {
        lastSentOutL = nextOut;
        lastSentOutR = nextOut;
        ctx.inputs.hostCmd.send({ outL: nextOut, outR: nextOut, readImu, resetHeld: false });
      }
      setLedMask(active ? 3 : 2);
    } else {
      active = false;
      leftTorque = 0;
      rightTorque = 0;
      if (readImu || lastSentOutL !== 1.65 || lastSentOutR !== 1.65) {
        lastSentOutL = 1.65;
        lastSentOutR = 1.65;
        ctx.inputs.hostCmd.send({ outL: 1.65, outR: 1.65, readImu, resetHeld: false });
      }
      setLedMask(2);
    }
  }

  return {
    methods: {
      getLedState: () => led,
      setLedState(value) {
        manualLed = true;
        setLedMask(value | 2);
        return null;
      },
      setBalanceEnabled(value) {
        balanceEnabled = Boolean(value);
        stepControl(false);
        return null;
      },
      setResetPressed(value) {
        const next = Boolean(value);
        if (next === resetHeld) return null;
        resetHeld = next;
        stepIndex = 0;
        lastSentOutL = -1;
        lastSentOutR = -1;
        if (next) {
          resetMotionState();
          encLCount = 0;
          encRCount = 0;
          if (!manualLed) setLedMask(powered ? 2 : 0);
        }
        ctx.inputs.hostCmd.send({ outL: -1, outR: -1, readImu: false, resetHeld: next });
        return null;
      },
      getControllerState: () => ({
        powered,
        balanceEnabled,
        active,
        imuValid,
        pitch,
        pitchRate,
        encLCount,
        encRCount,
        leftTorque,
        rightTorque,
        inReset: resetHeld,
      }),
    },
    sync(batch) {
      const powerMsgs = batch.outputs['powered'];
      if (powerMsgs && powerMsgs.length > 0) {
        hasPowerUpdate = true;
        powered = Boolean(powerMsgs[powerMsgs.length - 1].value);
        if (powered) manualLed = false;
      }
      const encLMsgs = batch.outputs['encLCountOut'];
      if (encLMsgs && encLMsgs.length > 0) {
        encLCount = Number(encLMsgs[encLMsgs.length - 1].value);
      }
      const encRMsgs = batch.outputs['encRCountOut'];
      if (encRMsgs && encRMsgs.length > 0) {
        encRCount = Number(encRMsgs[encRMsgs.length - 1].value);
      }
      const imuMsgs = batch.outputs['imuRead'];
      if (imuMsgs && imuMsgs.length > 0) {
        const latest = imuMsgs[imuMsgs.length - 1].value;
        imuValid = Boolean(latest.valid);
        if (imuValid) {
          pitch = fromI16Bits(Number(latest.pitchU16)) / 10000;
          pitchRate = fromI16Bits(Number(latest.gyroU16)) / 1000;
        }
      }
    },
    syncPhysics() {
      stepControl(true);
    },
    dispose() {},
  };
}
