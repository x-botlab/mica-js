const { model, onDidClose } = await acquireDeviceViewApi();

const powerPill = document.getElementById('power-pill');
const pitchEl = document.getElementById('pitch');
const rateEl = document.getElementById('rate');
const pitchBar = document.getElementById('pitch-bar');
const rateBar = document.getElementById('rate-bar');

const RAD_TO_DEG = 180 / Math.PI;
let closed = false;
let timer = 0;

function setBipolarBar(el, value, limit) {
  if (!(el instanceof HTMLElement)) return;
  const clamped = Math.max(-limit, Math.min(limit, value));
  const pct = (Math.abs(clamped) / limit) * 50;
  el.style.left = clamped >= 0 ? '50%' : `${(50 - pct).toFixed(1)}%`;
  el.style.width = `${pct.toFixed(1)}%`;
}

async function refresh() {
  if (closed || model === undefined) return;
  try {
    const state = await model.methods.getState(null);
    if (closed || !state || typeof state !== 'object') return;
    const pitchDeg = Number(state.pitch ?? 0) * RAD_TO_DEG;
    const rateDeg = Number(state.pitchRate ?? 0) * RAD_TO_DEG;
    powerPill.textContent = state.powered ? 'I2C 在线' : '未供电';
    powerPill.classList.toggle('is-on', Boolean(state.powered));
    pitchEl.textContent = `${pitchDeg.toFixed(1)}°`;
    rateEl.textContent = `${rateDeg.toFixed(1)}°/s`;
    setBipolarBar(pitchBar, pitchDeg, 45);
    setBipolarBar(rateBar, rateDeg, 200);
  } catch {
    // Ignore transient disconnection during stop/restart.
  }
}

onDidClose(() => {
  closed = true;
  clearInterval(timer);
});

void refresh();
timer = setInterval(() => void refresh(), 100);
