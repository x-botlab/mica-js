function clamp01(v) {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
}

export function create(ctx) {
  const state = {
    grip: false,
    gain: 0.5,
    pulse: false,
    gainVoltage: 1.65,
  };

  function emitCmd() {
    state.gainVoltage = Number((clamp01(state.gain) * 3.3).toFixed(2));
    ctx.inputs.cmd.send({ grip: state.grip, gain: state.gain, pulse: state.pulse });
    ctx.events.onDidState.fire({ ...state });
  }

  return {
    methods: {
      setKnob(value) {
        const next = clamp01(value);
        if (Math.abs(next - state.gain) < 1e-4) return null;
        state.gain = next;
        emitCmd();
        return null;
      },
      setGrip(enabled) {
        const next = Boolean(enabled);
        if (next === state.grip) return null;
        state.grip = next;
        emitCmd();
        return null;
      },
      triggerPulse(active) {
        const next = Boolean(active);
        if (next === state.pulse) return null;
        state.pulse = next;
        emitCmd();
        return null;
      },
      getState() {
        return { ...state };
      },
    },
    sync() {},
    dispose() {},
  };
}
