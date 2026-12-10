device Mpu6050() {
  pin VCC;
  pin GND;
  pin SCL;
  pin SDA;
  pin REF_3V3;
  pin REF_0V;

  record ImuSample {
    pitchU16: number;
    gyroU16: number;
  }

  input channel sensor: ImuSample(capacity: 64);
  output channel powered: bool(capacity: 64, overflow: Overflow.drop_oldest);

  state latest: ImuSample = { pitchU16: 0, gyroU16: 0 };
  state snapPitch: number = 0;
  state snapGyro: number = 0;
  // 0: IDLE, 1: RX_ADDR, 2: TX_ADDR_ACK, 3: TX_BYTE, 4: RX_MASTER_ACK
  state i2cPhase: number = 0;
  state bitIdx: number = 0;
  state byteIdx: number = 0;
  state shiftReg: number = 0;
  state masterAck: bool = false;
  state sdaDriveLow: bool = false;
  state prevSclHigh: bool = false;
  state prevSdaHigh: bool = false;
  state powerInit: bool = false;
  state lastPowered: bool = false;

  fn isPowered(): bool {
    const v = VCC.sample.voltage;
    const g = GND.sample.voltage;
    return v != none && g != none && (v - g) >= 2.7;
  }

  fn isHigh(v: number?): bool {
    return v != none && v >= 1.65;
  }

  fn byteForIdx(idx: number): number {
    if idx == 0 {
      return (snapPitch >> 8) & 255;
    }
    if idx == 1 {
      return snapPitch & 255;
    }
    if idx == 2 {
      return (snapGyro >> 8) & 255;
    }
    return snapGyro & 255;
  }

  fn applyBus() {
    const ok = isPowered();
    if !powerInit || ok != lastPowered {
      powerInit = true;
      lastPowered = ok;
      powered.send(ok);
    }
    if ok {
      // Onboard 4.7k I2C pull-ups plus open-drain ACK/data pulldown on SDA
      SCL.intent <- [resistor(to: REF_3V3, resistance: 4700)];
      if sdaDriveLow {
        SDA.intent <- [
          resistor(to: REF_3V3, resistance: 4700),
          resistor(to: REF_0V, resistance: 20),
        ];
      } else {
        SDA.intent <- [resistor(to: REF_3V3, resistance: 4700)];
      }
    } else {
      i2cPhase = 0;
      bitIdx = 0;
      byteIdx = 0;
      shiftReg = 0;
      masterAck = false;
      sdaDriveLow = false;
      SCL.intent <- [];
      SDA.intent <- [];
    }
  }

  fn onPowerChanged() {
    applyBus();
    prevSclHigh = isHigh(SCL.sample.voltage);
    prevSdaHigh = isHigh(SDA.sample.voltage);
  }

  process start {
    onPowerChanged();
    loop {
      latest = await sensor.receive();
    }
  }

  reaction vccChanged on VCC.sample.voltage as (previous, current) { onPowerChanged(); }
  reaction gndChanged on GND.sample.voltage as (previous, current) { onPowerChanged(); }

  reaction sdaChanged on SDA.sample.voltage as (previous, current) {
    const sdaHigh = isHigh(SDA.sample.voltage);
    if sdaHigh == prevSdaHigh {
      return;
    }
    const sclHigh = isHigh(SCL.sample.voltage);
    if isPowered() && sclHigh {
      if prevSdaHigh && !sdaHigh {
        // I2C START: latch atomic IMU snapshot and listen for 7-bit address + R/W
        snapPitch = latest.pitchU16;
        snapGyro = latest.gyroU16;
        i2cPhase = 1;
        bitIdx = 0;
        byteIdx = 0;
        shiftReg = 0;
        sdaDriveLow = false;
        applyBus();
      } else if !prevSdaHigh && sdaHigh {
        // I2C STOP
        i2cPhase = 0;
        sdaDriveLow = false;
        applyBus();
      }
    }
    prevSdaHigh = sdaHigh;
  }

  reaction sclChanged on SCL.sample.voltage as (previous, current) {
    const sclHigh = isHigh(SCL.sample.voltage);
    if sclHigh == prevSclHigh {
      return;
    }
    if !isPowered() {
      prevSclHigh = sclHigh;
      return;
    }
    const sdaHigh = isHigh(SDA.sample.voltage);
    if !prevSclHigh && sclHigh {
      // Rising SCL edge: sample incoming bits
      if i2cPhase == 1 {
        shiftReg = (shiftReg << 1) | (sdaHigh ? 1 : 0);
        bitIdx = bitIdx + 1;
      } else if i2cPhase == 4 {
        masterAck = !sdaHigh;
      }
    } else if prevSclHigh && !sclHigh {
      // Falling SCL edge: advance slave transmitter state
      if i2cPhase == 1 && bitIdx == 8 {
        if shiftReg == 209 {
          i2cPhase = 2;
          sdaDriveLow = true;
          applyBus();
        } else {
          i2cPhase = 0;
        }
      } else if i2cPhase == 2 {
        i2cPhase = 3;
        byteIdx = 0;
        bitIdx = 0;
        shiftReg = byteForIdx(0);
        sdaDriveLow = (shiftReg & 128) == 0;
        applyBus();
      } else if i2cPhase == 3 {
        bitIdx = bitIdx + 1;
        if bitIdx < 8 {
          sdaDriveLow = ((shiftReg << bitIdx) & 128) == 0;
          applyBus();
        } else {
          i2cPhase = 4;
          sdaDriveLow = false;
          applyBus();
        }
      } else if i2cPhase == 4 {
        if masterAck && byteIdx < 3 {
          byteIdx = byteIdx + 1;
          shiftReg = byteForIdx(byteIdx);
          i2cPhase = 3;
          bitIdx = 0;
          sdaDriveLow = (shiftReg & 128) == 0;
          applyBus();
        } else {
          i2cPhase = 0;
          sdaDriveLow = false;
          applyBus();
        }
      }
    }
    prevSclHigh = sclHigh;
  }
}
