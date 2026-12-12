import { afterEach, describe, expect, it, vi } from 'vitest';
import type { View3DControl, View3DKnobControl } from '@mica-js/sdk/view3d';
import {
  beginWrenchGesture,
  controlHintText,
  defaultControlValue,
  formatControlValue,
  KNOB_FINE_SCALE,
  KNOB_FULL_SWEEP_PX,
  knobAngleRad,
  normalizeKnobValue,
  stepKnobDetent,
  stepKnobDrag,
} from './controls';

describe('scene-3d touch grab', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms point drag after a hold with finger jitter and suppresses the tap', () => {
    vi.useFakeTimers();
    const feedback = vi.fn();
    const grab = beginWrenchGesture(true, false, feedback);
    grab.move(5 ** 2);
    vi.advanceTimersByTime(399);
    expect(grab.tap).toBe(true);
    vi.advanceTimersByTime(1);
    expect(feedback).toHaveBeenCalledOnce();
    expect(grab.tap).toBe(false);
    expect(grab.moved).toBe(false);
    grab.move(20 ** 2);
    expect(grab.mode).toBe('point');
    expect(grab.moved).toBe(true);
  });

  it('cancels the hold on direct drag or release and preserves mouse Shift', () => {
    vi.useFakeTimers();
    const feedback = vi.fn();
    const drag = beginWrenchGesture(true, false, feedback);
    drag.move(12 ** 2);
    const tap = beginWrenchGesture(true, false, feedback);
    tap.dispose();
    vi.advanceTimersByTime(500);
    expect(feedback).not.toHaveBeenCalled();
    expect(drag.mode).toBe('stable');
    expect(drag.tap).toBe(false);
    expect(tap.tap).toBe(true);
    expect(beginWrenchGesture(false, true, feedback).mode).toBe('point');
  });
});

describe('scene-3d interactive controls math', () => {
  const pot: View3DKnobControl = {
    id: 'rv1',
    kind: 'knob',
    node: 'KNOB',
    defaultValue: 0.5,
  };

  const stepped: View3DKnobControl = {
    id: 'band',
    kind: 'knob',
    node: 'SW',
    steps: 5,
    defaultValue: 0.25,
  };

  const encoder: View3DKnobControl = {
    id: 'ec11',
    kind: 'knob',
    node: 'ENC',
    continuous: true,
    steps: 20,
    defaultValue: 0,
  };

  it('normalizes bounded, stepped, and continuous knob values', () => {
    expect(normalizeKnobValue(pot, -0.5)).toBe(0);
    expect(normalizeKnobValue(pot, 1.5)).toBe(1);
    expect(normalizeKnobValue(pot, Number.NaN)).toBe(0);
    expect(normalizeKnobValue(stepped, 0.24)).toBe(0.25);
    expect(normalizeKnobValue(stepped, 0.7)).toBe(0.75);
    expect(normalizeKnobValue(encoder, -3.4)).toBe(-3);
    expect(normalizeKnobValue(encoder, 2.6)).toBe(3);
    expect(defaultControlValue(pot)).toBe(0.5);
  });

  it('computes bounded and continuous knob rotation angles cleanly', () => {
    expect(knobAngleRad(pot, 0)).toBeCloseTo((-135 * Math.PI) / 180, 6);
    expect(knobAngleRad(pot, 0.5)).toBeCloseTo(0, 6);
    expect(knobAngleRad(pot, 1)).toBeCloseTo((135 * Math.PI) / 180, 6);
    expect(knobAngleRad(encoder, 10)).toBeCloseTo(Math.PI, 6);
    expect(knobAngleRad(encoder, 20)).toBeCloseTo(Math.PI * 2, 6);
  });

  it('supports linear up/right drag with Shift fine-tuning and no jumps mid-drag', () => {
    // Upward drag (-dy) increases, rightward (+dx) increases
    const up = stepKnobDrag(pot, 0.5, 0, -KNOB_FULL_SWEEP_PX * 0.25, false);
    expect(up.value).toBeCloseTo(0.75, 6);

    const right = stepKnobDrag(pot, up.nextRaw, KNOB_FULL_SWEEP_PX * 0.5, 0, false);
    expect(right.value).toBe(1);

    // Toggle Shift fine-tuning mid-drag from 0.5 upward
    const fine = stepKnobDrag(pot, 0.5, 0, -KNOB_FULL_SWEEP_PX * 0.25, true);
    expect(fine.value).toBeCloseTo(0.5 + 0.25 * KNOB_FINE_SCALE, 6);
    const resumeNormal = stepKnobDrag(pot, fine.nextRaw, 0, -16, false);
    expect(resumeNormal.value).toBeCloseTo(fine.value + 0.1, 6);

    // Stepped snapping accumulates smoothly
    const s1 = stepKnobDrag(stepped, 0.25, 0, -16, false);
    expect(s1.nextRaw).toBeCloseTo(0.35, 6);
    expect(s1.value).toBe(0.25);
    const s2 = stepKnobDrag(stepped, s1.nextRaw, 0, -16, false);
    expect(s2.value).toBe(0.5);

    // Continuous encoder emits integer steps in both directions
    const e1 = stepKnobDrag(encoder, 0, 8, -8, false);
    expect(e1.value).toBe(2);
    const e2 = stepKnobDrag(encoder, e1.nextRaw, -24, 0, false);
    expect(e2.value).toBe(-1);
  });

  it('steps detents cleanly on wheel ticks and formats values/hints', () => {
    expect(stepKnobDetent(pot, 0.5, 1, false)).toBeCloseTo(0.55, 6);
    expect(stepKnobDetent(pot, 0.5, -1, true)).toBeCloseTo(0.49, 6);
    expect(stepKnobDetent(stepped, 0.25, 1, false)).toBeCloseTo(0.5, 6);
    expect(stepKnobDetent(encoder, 0, -1, false)).toBe(-1);

    const btn: View3DControl = { id: 'rst', kind: 'button', node: 'BTN' };
    const sw: View3DControl = { id: 'pwr', kind: 'toggle', node: 'SW' };
    const custom: View3DControl = {
      id: 'gain',
      kind: 'knob',
      node: 'GAIN',
      formatValue: (v) => `${(v * 10).toFixed(1)} kΩ`,
    };

    expect(formatControlValue(pot, 0.5)).toBe('50%');
    expect(formatControlValue(stepped, 0.5)).toBe('3/5');
    expect(formatControlValue(encoder, -4)).toBe('-4');
    expect(formatControlValue(btn, 1)).toBe('按下');
    expect(formatControlValue(btn, 0)).toBe('松开');
    expect(formatControlValue(sw, 1)).toBe('开');
    expect(formatControlValue(sw, 0)).toBe('关');
    expect(formatControlValue(custom, 0.25)).toBe('2.5 kΩ');

    expect(controlHintText(pot)).toContain('双击复位');
    expect(controlHintText(encoder)).not.toContain('双击复位');
    expect(controlHintText(btn)).toBe('按住触发');
    expect(controlHintText(sw)).toBe('点击切换');
  });
});
