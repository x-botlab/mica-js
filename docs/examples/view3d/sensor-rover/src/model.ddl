device SensorRover() {
  pin GRIP_CMD;
  pin GAIN_IN;
  pin GND;

  record DriveSignals {
    gripOn: bool;
    gainNorm: number;
  }

  output channel signals: DriveSignals(capacity: 16, overflow: Overflow.drop_oldest);

  fn sampleAndEmit() {
    const vGrip = GRIP_CMD.sample.voltage;
    const vGain = GAIN_IN.sample.voltage;
    const grip = vGrip != none && vGrip >= 1.65;
    const rawNorm = vGain == none ? 0.5 : (vGain / 3.3);
    const clamped = rawNorm < 0 ? 0 : (rawNorm > 1 ? 1 : rawNorm);
    signals.send({ gripOn: grip, gainNorm: clamped });
  }

  process start {
    sampleAndEmit();
  }

  reaction onGrip on GRIP_CMD.sample.voltage as (previous, current) {
    sampleAndEmit();
  }

  reaction onGain on GAIN_IN.sample.voltage as (previous, current) {
    sampleAndEmit();
  }
}
