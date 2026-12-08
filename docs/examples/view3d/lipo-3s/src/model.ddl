device Lipo3S() {
  pin VBAT;
  pin GND;
  pin REF_VBAT;

  process start {
    VBAT.intent <- [resistor(to: REF_VBAT, resistance: 1)];
  }
}
