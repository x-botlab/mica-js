import { describe, expect, it, vi } from 'vitest';
import { clampPixelRatio, resolveRenderQuality, watchWebGLContext } from './webgl-guard';

function contextEvent(type: string) {
  return new Event(type, { cancelable: true });
}

describe('watchWebGLContext', () => {
  it('tracks lost → restored and notifies listeners once per transition', () => {
    const canvas = new EventTarget();
    const guard = watchWebGLContext(canvas);
    const onLost = vi.fn();
    const onRestored = vi.fn();
    guard.onDidLoseContext(onLost);
    guard.onDidRestoreContext(onRestored);
    expect(guard.lost).toBe(false);

    const lost = contextEvent('webglcontextlost');
    canvas.dispatchEvent(lost);
    expect(lost.defaultPrevented).toBe(true);
    expect(guard.lost).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);

    canvas.dispatchEvent(contextEvent('webglcontextlost'));
    expect(onLost).toHaveBeenCalledTimes(1);

    canvas.dispatchEvent(contextEvent('webglcontextrestored'));
    expect(guard.lost).toBe(false);
    expect(onRestored).toHaveBeenCalledTimes(1);

    canvas.dispatchEvent(contextEvent('webglcontextrestored'));
    expect(onRestored).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it('ignores a restore without a preceding loss', () => {
    const canvas = new EventTarget();
    const guard = watchWebGLContext(canvas);
    const onRestored = vi.fn();
    guard.onDidRestoreContext(onRestored);
    canvas.dispatchEvent(contextEvent('webglcontextrestored'));
    expect(onRestored).not.toHaveBeenCalled();
    guard.dispose();
  });

  it('removes its listeners on dispose', () => {
    const canvas = new EventTarget();
    const remove = vi.spyOn(canvas, 'removeEventListener');
    const guard = watchWebGLContext(canvas);
    const onLost = vi.fn();
    guard.onDidLoseContext(onLost);
    guard.dispose();
    expect(remove).toHaveBeenCalledWith('webglcontextlost', expect.any(Function));
    expect(remove).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function));

    const lost = contextEvent('webglcontextlost');
    canvas.dispatchEvent(lost);
    expect(lost.defaultPrevented).toBe(false);
    expect(guard.lost).toBe(false);
    expect(onLost).not.toHaveBeenCalled();
    guard.dispose();
  });
});

describe('render quality', () => {
  it('defaults to the high tier', () => {
    expect(resolveRenderQuality()).toEqual(resolveRenderQuality('high'));
    expect(resolveRenderQuality().environmentLighting).toBe(true);
  });

  it.each([
    ['high', 3, 2],
    ['high', 1.25, 1.25],
    ['balanced', 3, 1.5],
    ['balanced', 1, 1],
    ['low', 2, 1],
  ] as const)('caps %s tier at device ratio %s to %s', (quality, dpr, expected) => {
    expect(clampPixelRatio(dpr, quality)).toBe(expected);
  });

  it('uses lightweight lighting on the low tier', () => {
    const low = resolveRenderQuality('low');
    expect(low.environmentLighting).toBe(false);
    expect(low.antialias).toBe(false);
  });

  it('treats an invalid device pixel ratio as 1', () => {
    expect(clampPixelRatio(Number.NaN, 'high')).toBe(1);
    expect(clampPixelRatio(0, 'balanced')).toBe(1);
  });
});
