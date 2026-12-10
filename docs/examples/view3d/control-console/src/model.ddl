device ControlConsole() {
  pin GRIP_CTRL;
  pin GAIN_OUT;
  pin GND;
  pin REF_3V3;
  pin REF_0V;

  record ConsoleCmd {
    grip: bool;
    gain: number;
    pulse: bool;
  }

  input channel cmd: ConsoleCmd(capacity: 32);
  output channel applied: ConsoleCmd(capacity: 32, overflow: Overflow.drop_oldest);

  fn clamp(v: number, lo: number, hi: number): number {
    if v < lo {
      return lo;
    }
    if v > hi {
      return hi;
    }
    return v;
  }

  fn drive(c: ConsoleCmd) {
    if c.grip {
      GRIP_CTRL.intent <- [resistor(to: REF_3V3, resistance: 100)];
    } else {
      GRIP_CTRL.intent <- [resistor(to: REF_0V, resistance: 100)];
    }
    const g = clamp(c.gain, 0.05, 0.95);
    const rHigh = 1000 * (1 - g);
    const rLow = 1000 * g;
    GAIN_OUT.intent <- [
      resistor(to: REF_3V3, resistance: rHigh),
      resistor(to: REF_0V, resistance: rLow),
    ];
    applied.send(c);
  }

  process start {
    drive({ grip: false, gain: 0.5, pulse: false });
    loop {
      const next = await cmd.receive();
      drive(next);
    }
  }
}
