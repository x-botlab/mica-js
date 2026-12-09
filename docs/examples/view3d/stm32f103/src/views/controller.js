const { model, onDidClose } = await acquireDeviceViewApi();

const powerPill = document.getElementById('power-pill');
const imuPill = document.getElementById('imu-pill');
const activePill = document.getElementById('active-pill');
const toggle = document.getElementById('balance-toggle');
const pitchEl = document.getElementById('pitch');
const rateEl = document.getElementById('rate');
const encEl = document.getElementById('encoders');
const torqueEl = document.getElementById('torque');
const traceEl = document.getElementById('pitch-trace');

const RAD_TO_DEG = 180 / Math.PI;
const history = [];
let closed = false;
let timer = 0;

function renderTrace(pitchDeg) {
  history.push(Math.max(-35, Math.min(35, pitchDeg)));
  if (history.length > 48) history.shift();
  const points = history
    .map((deg, idx) => {
      const x = history.length <= 1 ? 0 : (idx / (history.length - 1)) * 200;
      const y = 24 - (deg / 35) * 20;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  traceEl?.setAttribute('points', points || '0,24 200,24');
}

async function refresh() {
  if (closed || model === undefined) return;
  try {
    const state = await model.methods.getControllerState(null);
    if (closed || !state || typeof state !== 'object') return;
    const pitchDeg = Number(state.pitch ?? 0) * RAD_TO_DEG;
    const rateDeg = Number(state.pitchRate ?? 0) * RAD_TO_DEG;
    powerPill.textContent = state.powered ? '已供电' : '未供电';
    powerPill.classList.toggle('is-on', Boolean(state.powered));
    imuPill.textContent = state.imuValid ? 'I2C 正常' : 'IMU 等待';
    imuPill.classList.toggle('is-on', Boolean(state.imuValid));
    activePill.textContent = state.inReset ? '复位中' : state.active ? '平衡中' : '待机';
    activePill.classList.toggle('is-on', !state.inReset && Boolean(state.active));
    if (toggle instanceof HTMLInputElement && document.activeElement !== toggle) {
      toggle.checked = Boolean(state.balanceEnabled);
    }
    pitchEl.textContent = `${pitchDeg.toFixed(1)}°`;
    rateEl.textContent = `${rateDeg.toFixed(1)}°/s`;
    encEl.textContent = `${Math.round(Number(state.encLCount ?? 0))} / ${Math.round(Number(state.encRCount ?? 0))}`;
    torqueEl.textContent = `${Number(state.leftTorque ?? 0).toFixed(2)} / ${Number(state.rightTorque ?? 0).toFixed(2)}`;
    renderTrace(pitchDeg);
  } catch {
    // Model may disconnect briefly during stop/restart.
  }
}

if (toggle instanceof HTMLInputElement && model !== undefined) {
  toggle.addEventListener('change', () => {
    void model.methods.setBalanceEnabled(toggle.checked).catch(() => {});
  });
}

onDidClose(() => {
  closed = true;
  clearInterval(timer);
});

void refresh();
timer = setInterval(() => void refresh(), 100);
