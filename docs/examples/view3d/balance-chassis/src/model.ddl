device BalanceChassis() {
  pin VBAT;
  pin GND;
  pin V5V;
  pin M_L;
  pin M_R;
  pin ENC_L_A;
  pin ENC_L_B;
  pin ENC_R_A;
  pin ENC_R_B;
  pin REF_5V;
  pin REF_3V3;
  pin REF_0V;

  record EncState {
    la: bool;
    lb: bool;
    ra: bool;
    rb: bool;
  }

  input channel enc: EncState(capacity: 64);
  output channel powered: bool(capacity: 64, overflow: Overflow.drop_oldest);
  output channel leftMotorV: number(capacity: 64, overflow: Overflow.drop_oldest);
  output channel rightMotorV: number(capacity: 64, overflow: Overflow.drop_oldest);

  state latestEnc: EncState = { la: false, lb: false, ra: false, rb: false };

  fn isPowered(): bool {
    const v = VBAT.sample.voltage;
    const g = GND.sample.voltage;
    return v != none && g != none && (v - g) >= 6.0;
  }

  fn logicLevel(high: bool): intent {
    if high {
      return [resistor(to: REF_3V3, resistance: 100)];
    }
    return [resistor(to: REF_0V, resistance: 100)];
  }

  fn apply() {
    const ok = isPowered();
    powered.send(ok);
    if ok {
      V5V.intent <- [resistor(to: REF_5V, resistance: 1)];
      ENC_L_A.intent <- logicLevel(latestEnc.la);
      ENC_L_B.intent <- logicLevel(latestEnc.lb);
      ENC_R_A.intent <- logicLevel(latestEnc.ra);
      ENC_R_B.intent <- logicLevel(latestEnc.rb);
      const ml = M_L.sample.voltage;
      const mr = M_R.sample.voltage;
      leftMotorV.send(ml != none ? ml : -1);
      rightMotorV.send(mr != none ? mr : -1);
    } else {
      V5V.intent <- [];
      ENC_L_A.intent <- [];
      ENC_L_B.intent <- [];
      ENC_R_A.intent <- [];
      ENC_R_B.intent <- [];
      leftMotorV.send(-1);
      rightMotorV.send(-1);
    }
  }

  process start {
    apply();
    loop {
      latestEnc = await enc.receive();
      apply();
    }
  }

  reaction vbatChanged on VBAT.sample.voltage as (previous, current) { apply(); }
  reaction gndChanged on GND.sample.voltage as (previous, current) { apply(); }
  reaction mlChanged on M_L.sample.voltage as (previous, current) { apply(); }
  reaction mrChanged on M_R.sample.voltage as (previous, current) { apply(); }
}
