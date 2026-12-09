import { useEffect, useRef } from 'react';
import type { PhysicsSensorDebugCameraFrame } from '@mica-js/sdk/view3d';
import { Icon } from '../workbench/parts/activity-bar';

export interface Scene3DCameraDescriptor {
  readonly key: string;
  readonly instanceId: string;
  readonly cameraId: string;
  readonly label: string;
  readonly color: string;
  readonly width: number;
  readonly height: number;
  readonly format: 'gray' | 'rgb' | 'depth';
  readonly nearMm: number;
  readonly farMm: number;
}

const DEPTH_STOPS: readonly (readonly [number, number, number])[] = [
  [15, 23, 42], // far (#0f172a)
  [37, 99, 235], // mid-far (#2563eb)
  [34, 211, 238], // mid-near (#22d3ee)
  [251, 191, 36], // near (#fbbf24)
];

/** Converts a camera frame (`rgb` / `gray` / `depth`) into tightly packed RGBA pixels. */
export function cameraFrameToRgba(
  frame: PhysicsSensorDebugCameraFrame,
  out?: Uint8ClampedArray,
): Uint8ClampedArray {
  const pixelCount = frame.width * frame.height;
  const rgba =
    out !== undefined && out.length >= pixelCount * 4 ? out : new Uint8ClampedArray(pixelCount * 4);
  const { data, format, nearMm, farMm } = frame;

  if (format === 'rgb') {
    const bytes = data as Uint8Array;
    for (let i = 0; i < pixelCount; i += 1) {
      const s = i * 3;
      const d = i * 4;
      rgba[d] = bytes[s] ?? 0;
      rgba[d + 1] = bytes[s + 1] ?? 0;
      rgba[d + 2] = bytes[s + 2] ?? 0;
      rgba[d + 3] = 255;
    }
    return rgba;
  }

  if (format === 'gray') {
    const bytes = data as Uint8Array;
    for (let i = 0; i < pixelCount; i += 1) {
      const v = bytes[i] ?? 0;
      const d = i * 4;
      rgba[d] = v;
      rgba[d + 1] = v;
      rgba[d + 2] = v;
      rgba[d + 3] = 255;
    }
    return rgba;
  }

  const depths = data as Float32Array;
  const span = Math.max(1e-3, farMm - nearMm);
  const segCount = DEPTH_STOPS.length - 1;
  for (let i = 0; i < pixelCount; i += 1) {
    const dist = depths[i] ?? farMm;
    const tNorm = Math.max(0, Math.min(1, (dist - nearMm) / span));
    // Invert so closer targets read bright amber/cyan and far background reads deep slate.
    const u = 1 - tNorm;
    const scaled = u * segCount;
    const idx = Math.min(segCount - 1, Math.floor(scaled));
    const frac = scaled - idx;
    const c0 = DEPTH_STOPS[idx]!;
    const c1 = DEPTH_STOPS[idx + 1]!;
    const d = i * 4;
    rgba[d] = Math.round(c0[0] + (c1[0] - c0[0]) * frac);
    rgba[d + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * frac);
    rgba[d + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * frac);
    rgba[d + 3] = 255;
  }
  return rgba;
}

export function paintCameraCanvas(
  canvas: HTMLCanvasElement,
  frame: PhysicsSensorDebugCameraFrame,
): void {
  if (canvas.width !== frame.width) canvas.width = frame.width;
  if (canvas.height !== frame.height) canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  const image = ctx.createImageData(frame.width, frame.height);
  cameraFrameToRgba(frame, image.data);
  ctx.putImageData(image, 0, 0);
}

function CameraCanvas({
  descriptor,
  frame,
}: {
  readonly descriptor: Scene3DCameraDescriptor;
  readonly frame: PhysicsSensorDebugCameraFrame | undefined;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || frame === undefined) return;
    paintCameraCanvas(canvas, frame);
  }, [frame]);

  return (
    <div
      className="mica-scene3d-cam-stage"
      style={{ aspectRatio: `${descriptor.width} / ${descriptor.height}` }}
    >
      <canvas ref={canvasRef} width={descriptor.width} height={descriptor.height} />
      {frame === undefined && <span className="mica-scene3d-cam-empty">等待画面…</span>}
    </div>
  );
}

export function Scene3DCameraPreview({
  cameras,
  activeKey,
  mode,
  frames,
  onSelectCamera,
  onToggleMode,
  onClose,
}: {
  readonly cameras: readonly Scene3DCameraDescriptor[];
  readonly activeKey: string;
  readonly mode: 'single' | 'grid';
  readonly frames: ReadonlyMap<string, PhysicsSensorDebugCameraFrame>;
  readonly onSelectCamera: (key: string, lockSelection: boolean) => void;
  readonly onToggleMode: () => void;
  readonly onClose: () => void;
}) {
  if (cameras.length === 0) return null;
  const multi = cameras.length > 1;
  const active = cameras.find(({ key }) => key === activeKey) ?? cameras[0]!;
  const effectiveMode = multi ? mode : 'single';
  const gridCameras = cameras.slice(0, 4);

  return (
    <div
      className={`mica-scene3d-cam-pip${effectiveMode === 'grid' ? ' is-grid' : ''}`}
      role="region"
      aria-label="相机实时画面"
    >
      <div className="mica-scene3d-cam-header">
        <span
          className="mica-scene3d-debug-swatch"
          style={{ backgroundColor: active.color }}
          aria-hidden="true"
        />
        {effectiveMode === 'single' && multi ? (
          <select
            className="mica-scene3d-cam-select"
            aria-label="选择预览相机"
            value={active.key}
            onChange={(event) => onSelectCamera(event.currentTarget.value, true)}
          >
            {cameras.map((cam) => (
              <option key={cam.key} value={cam.key}>
                {cam.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="mica-scene3d-cam-title">
            {effectiveMode === 'grid' ? `多相机网格 (${cameras.length})` : active.label}
          </span>
        )}
        {multi && (
          <button
            type="button"
            className="mica-scene3d-cam-btn"
            title={effectiveMode === 'grid' ? '切换为单路放大' : '切换为多路网格'}
            aria-label={effectiveMode === 'grid' ? '切换为单路放大' : '切换为多路网格'}
            aria-pressed={effectiveMode === 'grid'}
            onClick={onToggleMode}
          >
            <Icon name={effectiveMode === 'grid' ? 'screen-full' : 'layout'} />
          </button>
        )}
        <button
          type="button"
          className="mica-scene3d-cam-btn"
          title="关闭相机预览"
          aria-label="关闭相机预览"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>

      {effectiveMode === 'single' ? (
        <>
          <CameraCanvas descriptor={active} frame={frames.get(active.key)} />
          <div className="mica-scene3d-cam-meta">
            <span>{`${active.width}×${active.height}`}</span>
            <span>
              {active.format === 'depth'
                ? `DEPTH ${active.nearMm}–${active.farMm} mm`
                : active.format.toUpperCase()}
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="mica-scene3d-cam-grid">
            {gridCameras.map((cam) => (
              <button
                key={cam.key}
                type="button"
                className="mica-scene3d-cam-cell"
                title={`点击放大 ${cam.label}`}
                onClick={() => {
                  onSelectCamera(cam.key, true);
                  if (effectiveMode === 'grid') onToggleMode();
                }}
              >
                <CameraCanvas descriptor={cam} frame={frames.get(cam.key)} />
                <span className="mica-scene3d-cam-badge">
                  <span
                    className="mica-scene3d-debug-swatch"
                    style={{ backgroundColor: cam.color }}
                  />
                  <span>{cam.cameraId}</span>
                  <span>{cam.format.toUpperCase()}</span>
                </span>
              </button>
            ))}
          </div>
          {cameras.length > 4 && (
            <div className="mica-scene3d-cam-meta">
              <span>{`网格显示前 4 / 共 ${cameras.length} 路`}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
