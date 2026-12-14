import type { View3DControl, View3DKnobControl } from '@mica-js/sdk/view3d';

export const KNOB_FULL_SWEEP_PX = 160;
export const KNOB_FINE_SCALE = 0.2;
export const DEFAULT_CONTINUOUS_STEPS = 20;
export const DEFAULT_KNOB_RANGE_DEG = [-135, 135] as const;
export const DEFAULT_KNOB_AXIS = [0, 1, 0] as const;

export function beginWrenchGesture(touch: boolean, shift: boolean, onLongPress: () => void) {
  let mode: 'stable' | 'point' = shift ? 'point' : 'stable';
  let moved = false;
  let held = false;
  const timer =
    touch && !shift
      ? setTimeout(() => {
          held = true;
          mode = 'point';
          onLongPress();
        }, 400)
      : undefined;
  return {
    get mode() {
      return mode;
    },
    get moved() {
      return moved;
    },
    get tap() {
      return !moved && !held;
    },
    move(distanceSquared: number) {
      if (!moved && distanceSquared > (touch ? 8 : 4) ** 2) {
        clearTimeout(timer);
        moved = true;
      }
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function normalizeKnobValue(control: View3DKnobControl, value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (control.continuous) {
    const rounded = Math.round(value);
    return rounded === 0 ? 0 : rounded;
  }
  const clamped = clampUnit(value);
  if (control.steps !== undefined && control.steps >= 2) {
    const intervals = control.steps - 1;
    const snapped = Math.round(clamped * intervals) / intervals;
    return snapped === 0 ? 0 : snapped;
  }
  return clamped;
}

export function normalizeControlValue(control: View3DControl, value: number): number {
  if (control.kind === 'knob') return normalizeKnobValue(control, value);
  if (!Number.isFinite(value)) return 0;
  return value >= 0.5 ? 1 : 0;
}

export function defaultControlValue(control: View3DControl): number {
  if (control.defaultValue === undefined) return 0;
  return normalizeControlValue(control, control.defaultValue);
}

export function knobAngleRad(control: View3DKnobControl, value: number): number {
  if (control.continuous) {
    const stepsPerRev = control.steps ?? DEFAULT_CONTINUOUS_STEPS;
    return (value / stepsPerRev) * Math.PI * 2;
  }
  const [minDeg, maxDeg] = control.angleRangeDeg ?? DEFAULT_KNOB_RANGE_DEG;
  const clamped = clampUnit(value);
  return ((minDeg + clamped * (maxDeg - minDeg)) * Math.PI) / 180;
}

export function stepKnobDrag(
  control: View3DKnobControl,
  rawValue: number,
  dxPx: number,
  dyPx: number,
  fine: boolean,
): { readonly nextRaw: number; readonly value: number } {
  const deltaPx = (dxPx - dyPx) * (fine ? KNOB_FINE_SCALE : 1);
  if (control.continuous) {
    const stepsPerRev = control.steps ?? DEFAULT_CONTINUOUS_STEPS;
    const nextRaw = rawValue + (deltaPx / KNOB_FULL_SWEEP_PX) * stepsPerRev;
    return { nextRaw, value: normalizeKnobValue(control, nextRaw) };
  }
  const nextRaw = clampUnit(rawValue + deltaPx / KNOB_FULL_SWEEP_PX);
  return { nextRaw, value: normalizeKnobValue(control, nextRaw) };
}

export function stepKnobDetent(
  control: View3DKnobControl,
  currentValue: number,
  direction: 1 | -1,
  fine: boolean,
): number {
  if (control.continuous) {
    return normalizeKnobValue(control, currentValue + direction);
  }
  if (control.steps !== undefined && control.steps >= 2) {
    return normalizeKnobValue(control, currentValue + direction / (control.steps - 1));
  }
  const step = fine ? 0.01 : 0.05;
  return normalizeKnobValue(control, currentValue + direction * step);
}

export function formatControlValue(control: View3DControl, value: number): string {
  if (control.formatValue !== undefined) return control.formatValue(value);
  if (control.kind === 'knob') {
    if (control.continuous) return String(Math.round(value));
    if (control.steps !== undefined && control.steps >= 2) {
      const index = Math.round(clampUnit(value) * (control.steps - 1)) + 1;
      return `${index}/${control.steps}`;
    }
    return `${Math.round(clampUnit(value) * 100)}%`;
  }
  return control.kind === 'button' ? (value >= 0.5 ? '按下' : '松开') : value >= 0.5 ? '开' : '关';
}

export function controlHintText(control: View3DControl): string {
  if (control.kind === 'knob') {
    return control.continuous ? '拖动旋转 · Shift 精调' : '拖动调节 · Shift 精调 · 双击复位';
  }
  return control.kind === 'button' ? '按住触发' : '点击切换';
}
