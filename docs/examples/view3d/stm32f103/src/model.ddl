device Stm32F103CoreBoard() {
  pin GND;
  pin V3V3;
  pin V5V;
  pin VBAT;
  pin RST;
  pin A0;
  pin A1;
  pin A2;
  pin A3;
  pin A4;
  pin A5;
  pin A6;
  pin A7;
  pin A8;
  pin A9;
  pin A10;
  pin A11;
  pin A12;
  pin A15;
  pin B0;
  pin B1;
  pin B3;
  pin B4;
  pin B5;
  pin B6;
  pin B7;
  pin B8;
  pin B9;
  pin B10;
  pin B11;
  pin B12;
  pin B13;
  pin B14;
  pin B15;
  pin C13;
  pin C14;
  pin C15;
  pin SWCLK;
  pin SWDIO;
  pin REF_3V3;
  pin REF_0V;

  const T_HALF = 1250000;

  record HostCmd {
    outL: number;
    outR: number;
    readImu: bool;
    resetHeld: bool;
  }

  record ImuRead {
    valid: bool;
    pitchU16: number;
    gyroU16: number;
  }

  input channel hostCmd: HostCmd(capacity: 64);
  output channel powered: bool(capacity: 64, overflow: Overflow.drop_oldest);
  output channel encLCountOut: number(capacity: 64, overflow: Overflow.drop_oldest);
  output channel encRCountOut: number(capacity: 64, overflow: Overflow.drop_oldest);
  output channel imuRead: ImuRead(capacity: 64, overflow: Overflow.drop_oldest);

  state latestDrive: HostCmd = { outL: -1, outR: -1, readImu: false, resetHeld: false };
  state encLPrev: number = -1;
  state encRPrev: number = -1;
  state encLCount: number = 0;
  state encRCount: number = 0;
  state powerInit: bool = false;
  state lastPowered: bool = false;

  fn isPowered(): bool {
    const v = V5V.sample.voltage;
    const g = GND.sample.voltage;
    return v != none && g != none && (v - g) >= 4.2;
  }

  fn isHigh(v: number?): bool {
    return v != none && v >= 1.65;
  }

  fn decodeQuad(prev: number, cur: number): number {
    if (prev == 0 && cur == 2) || (prev == 2 && cur == 3) || (prev == 3 && cur == 1) || (prev == 1 && cur == 0) {
      return 1;
    }
    if (prev == 0 && cur == 1) || (prev == 1 && cur == 3) || (prev == 3 && cur == 2) || (prev == 2 && cur == 0) {
      return -1;
    }
    return 0;
  }

  fn sclLow() { B6.intent <- [resistor(to: REF_0V, resistance: 20)]; }
  fn sclRel() { B6.intent <- []; }
  fn sdaLow() { B7.intent <- [resistor(to: REF_0V, resistance: 20)]; }
  fn sdaRel() { B7.intent <- []; }

  fn updateEncL() {
    if !isPowered() || latestDrive.resetHeld {
      encLPrev = -1;
      return;
    }
    const va = A0.sample.voltage;
    const vb = A1.sample.voltage;
    if va == none || vb == none {
      return;
    }
    const cur = (va >= 1.65 ? 2 : 0) | (vb >= 1.65 ? 1 : 0);
    if encLPrev < 0 {
      encLPrev = cur;
      return;
    }
    if cur != encLPrev {
      const delta = decodeQuad(encLPrev, cur);
      encLPrev = cur;
      if delta != 0 {
        encLCount = encLCount + delta;
        encLCountOut.send(encLCount);
      }
    }
  }

  fn updateEncR() {
    if !isPowered() || latestDrive.resetHeld {
      encRPrev = -1;
      return;
    }
    const va = A2.sample.voltage;
    const vb = A3.sample.voltage;
    if va == none || vb == none {
      return;
    }
    const cur = (va >= 1.65 ? 2 : 0) | (vb >= 1.65 ? 1 : 0);
    if encRPrev < 0 {
      encRPrev = cur;
      return;
    }
    if cur != encRPrev {
      const delta = decodeQuad(encRPrev, cur);
      encRPrev = cur;
      if delta != 0 {
        encRCount = encRCount + delta;
        encRCountOut.send(encRCount);
      }
    }
  }

  fn applyMotors() {
    if !isPowered() || latestDrive.resetHeld {
      A6.intent <- [];
      A7.intent <- [];
      return;
    }
    if latestDrive.outL >= 0 {
      const rL = min(0.95, max(0.05, latestDrive.outL / 3.3));
      A6.intent <- [
        resistor(to: REF_3V3, resistance: 1000 * (1 - rL)),
        resistor(to: REF_0V, resistance: 1000 * rL),
      ];
    } else {
      A6.intent <- [];
    }
    if latestDrive.outR >= 0 {
      const rR = min(0.95, max(0.05, latestDrive.outR / 3.3));
      A7.intent <- [
        resistor(to: REF_3V3, resistance: 1000 * (1 - rR)),
        resistor(to: REF_0V, resistance: 1000 * rR),
      ];
    } else {
      A7.intent <- [];
    }
  }

  fn applyReset() {
    if !isPowered() {
      if latestDrive.resetHeld {
        RST.intent <- [resistor(to: REF_0V, resistance: 20)];
      } else {
        RST.intent <- [];
      }
      return;
    }
    if latestDrive.resetHeld {
      RST.intent <- [resistor(to: REF_0V, resistance: 20)];
      A6.intent <- [];
      A7.intent <- [];
      sclRel();
      sdaRel();
      encLPrev = -1;
      encRPrev = -1;
      if encLCount != 0 {
        encLCount = 0;
        encLCountOut.send(0);
      }
      if encRCount != 0 {
        encRCount = 0;
        encRCountOut.send(0);
      }
    } else {
      RST.intent <- [resistor(to: REF_3V3, resistance: 10000)];
    }
  }

  fn applyPower() {
    const ok = isPowered();
    if !powerInit || ok != lastPowered {
      powerInit = true;
      lastPowered = ok;
      powered.send(ok);
    }
    if ok {
      V3V3.intent <- [resistor(to: REF_3V3, resistance: 1)];
      applyReset();
      applyMotors();
      updateEncL();
      updateEncR();
    } else {
      V3V3.intent <- [];
      applyReset();
      A6.intent <- [];
      A7.intent <- [];
      sclRel();
      sdaRel();
      encLPrev = -1;
      encRPrev = -1;
    }
  }

  process start {
    applyPower();
    loop {
      latestDrive = await hostCmd.receive();
      applyReset();
      applyMotors();
      if latestDrive.readImu && isPowered() && !latestDrive.resetHeld {
        sclRel();
        sdaRel();
        if !isHigh(B6.sample.voltage) || !isHigh(B7.sample.voltage) {
          imuRead.send({ valid: false, pitchU16: 0, gyroU16: 0 });
        } else {
          // I2C START
          sdaLow();
          await ticks(T_HALF);
          sclLow();
          await ticks(T_HALF);

          // Shift out 0xD1 = (0x68 << 1) | 1 (read)
          let i: number = 0;
          while i < 8 {
            if ((209 << i) & 128) == 0 {
              sdaLow();
            } else {
              sdaRel();
            }
            await ticks(T_HALF);
            sclRel();
            await ticks(T_HALF);
            sclLow();
            await ticks(T_HALF);
            i = i + 1;
          }

          // Sample slave ACK
          sdaRel();
          await ticks(T_HALF);
          sclRel();
          await ticks(T_HALF);
          const acked = !isHigh(B7.sample.voltage);
          sclLow();
          await ticks(T_HALF);

          let b0: number = 0;
          let b1: number = 0;
          let b2: number = 0;
          let b3: number = 0;
          if acked {
            let b: number = 0;
            while b < 4 {
              let val: number = 0;
              let bit: number = 0;
              while bit < 8 {
                sclRel();
                await ticks(T_HALF);
                val = (val << 1) | (isHigh(B7.sample.voltage) ? 1 : 0);
                sclLow();
                await ticks(T_HALF);
                bit = bit + 1;
              }
              if b == 0 {
                b0 = val;
              } else if b == 1 {
                b1 = val;
              } else if b == 2 {
                b2 = val;
              } else {
                b3 = val;
              }
              // Master ACK for first 3 bytes, NACK after 4th byte
              if b < 3 {
                sdaLow();
              } else {
                sdaRel();
              }
              await ticks(T_HALF);
              sclRel();
              await ticks(T_HALF);
              sclLow();
              sdaRel();
              await ticks(T_HALF);
              b = b + 1;
            }
          }

          // I2C STOP
          sdaLow();
          await ticks(T_HALF);
          sclRel();
          await ticks(T_HALF);
          sdaRel();
          await ticks(T_HALF);

          imuRead.send({
            valid: acked,
            pitchU16: (b0 << 8) | b1,
            gyroU16: (b2 << 8) | b3,
          });
        }
      } else if latestDrive.readImu {
        imuRead.send({ valid: false, pitchU16: 0, gyroU16: 0 });
      }
    }
  }

  reaction v5Changed on V5V.sample.voltage as (previous, current) { applyPower(); }
  reaction gndChanged on GND.sample.voltage as (previous, current) { applyPower(); }
  reaction a0Changed on A0.sample.voltage as (previous, current) { updateEncL(); }
  reaction a1Changed on A1.sample.voltage as (previous, current) { updateEncL(); }
  reaction a2Changed on A2.sample.voltage as (previous, current) { updateEncR(); }
  reaction a3Changed on A3.sample.voltage as (previous, current) { updateEncR(); }
}
