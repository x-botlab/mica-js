import { Emitter, type Disposable, type Event as LifecycleEvent } from '@mica-js/core/lifecycle';

/** Viewport rendering tier: `'low'` trades image quality for GPU load on low-end machines. */
export type Scene3DRenderQuality = 'high' | 'balanced' | 'low';

export interface Scene3DRenderQualityProfile {
  /** Upper bound applied as `Math.min(devicePixelRatio, maxPixelRatio)`. */
  readonly maxPixelRatio: number;
  readonly antialias: boolean;
  /** Whether to prefilter an image-based environment map (PMREM) for reflections. */
  readonly environmentLighting: boolean;
}

const RENDER_QUALITY_PROFILES: Readonly<Record<Scene3DRenderQuality, Scene3DRenderQualityProfile>> =
  {
    high: { maxPixelRatio: 2, antialias: true, environmentLighting: true },
    balanced: { maxPixelRatio: 1.5, antialias: true, environmentLighting: true },
    low: { maxPixelRatio: 1, antialias: false, environmentLighting: false },
  };

export function resolveRenderQuality(
  quality: Scene3DRenderQuality = 'high',
): Scene3DRenderQualityProfile {
  return RENDER_QUALITY_PROFILES[quality] ?? RENDER_QUALITY_PROFILES.high;
}

export function clampPixelRatio(devicePixelRatio: number, quality?: Scene3DRenderQuality): number {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(ratio, resolveRenderQuality(quality).maxPixelRatio);
}

/** Tracks `webglcontextlost` / `webglcontextrestored` on a canvas. */
export interface WebGLContextGuard extends Disposable {
  readonly lost: boolean;
  readonly onDidLoseContext: LifecycleEvent<void>;
  readonly onDidRestoreContext: LifecycleEvent<void>;
}

export function watchWebGLContext(canvas: EventTarget): WebGLContextGuard {
  const onDidLose = new Emitter<void>();
  const onDidRestore = new Emitter<void>();
  let lost = false;
  let disposed = false;
  const handleLost = (event: Event) => {
    // Without preventDefault the browser never fires `webglcontextrestored`.
    event.preventDefault();
    if (disposed || lost) return;
    lost = true;
    onDidLose.fire();
  };
  const handleRestored = () => {
    if (disposed || !lost) return;
    lost = false;
    onDidRestore.fire();
  };
  canvas.addEventListener('webglcontextlost', handleLost);
  canvas.addEventListener('webglcontextrestored', handleRestored);
  return {
    get lost() {
      return lost;
    },
    onDidLoseContext: onDidLose.event,
    onDidRestoreContext: onDidRestore.event,
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('webglcontextlost', handleLost);
      canvas.removeEventListener('webglcontextrestored', handleRestored);
      onDidLose.dispose();
      onDidRestore.dispose();
    },
  };
}
