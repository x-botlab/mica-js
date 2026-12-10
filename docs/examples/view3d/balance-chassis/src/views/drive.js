const { model, onDidClose } = await acquireDeviceViewApi();

const powerPill = document.getElementById('power-pill');
const leftVal = document.getElementById('left-val');
const rightVal = document.getElementById('right-val');
const leftBar = document.getElementById('left-bar');
const rightBar = document.getElementById('right-bar');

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
    const telemetry = await model.methods.getTelemetry(null);
    if (closed || !telemetry || typeof telemetry !== 'object') return;
    const lv = Number(telemetry.leftVel ?? 0);
    const rv = Number(telemetry.rightVel ?? 0);
    const lt = Number(telemetry.leftTorque ?? 0);
    const rt = Number(telemetry.rightTorque ?? 0);
    powerPill.textContent = telemetry.powered ? '驱动使能' : '未供电';
    powerPill.classList.toggle('is-on', Boolean(telemetry.powered));
    leftVal.textContent = `${lv.toFixed(1)} rad/s · ${lt.toFixed(2)} N·m`;
    rightVal.textContent = `${rv.toFixed(1)} rad/s · ${rt.toFixed(2)} N·m`;
    setBipolarBar(leftBar, lt, 1.5);
    setBipolarBar(rightBar, rt, 1.5);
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
