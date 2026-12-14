import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FloatingBounds } from '@mica-js/document/fused';
import type { Scene3DScreenLayout } from '@mica-js/document/scene-3d';
import type { View3DScreenFilter, View3DScreenRotationDeg } from '@mica-js/sdk/view3d';
import { Icon } from '../workbench/parts/activity-bar';
import { PanelResizer } from '../workbench/parts/html-views';
import type { Scene3DLiveScreen } from './render-scene';

export interface ScreenViewSessionLayout {
  readonly location: 'sidebar' | 'floating';
  readonly height: number;
  readonly collapsed: boolean;
  readonly floatingBounds?: FloatingBounds;
  readonly filterOverride?: View3DScreenFilter;
}

export const DEFAULT_SCREEN_SIDEBAR_HEIGHT = 180;

export function screenLayoutKey(instanceId: string, screenId: string): string {
  return `${instanceId}\u0000${screenId}`;
}

export function defaultScreenLayout(): ScreenViewSessionLayout {
  return {
    location: 'sidebar',
    height: DEFAULT_SCREEN_SIDEBAR_HEIGHT,
    collapsed: false,
  };
}

export function getScreenSessionLayout(
  layouts: Readonly<Record<string, ScreenViewSessionLayout>>,
  instanceId: string,
  screenId: string,
): ScreenViewSessionLayout {
  return layouts[screenLayoutKey(instanceId, screenId)] ?? defaultScreenLayout();
}

export function patchScreenSessionLayout(
  layouts: Readonly<Record<string, ScreenViewSessionLayout>>,
  instanceId: string,
  screenId: string,
  patch: Partial<ScreenViewSessionLayout>,
): Readonly<Record<string, ScreenViewSessionLayout>> {
  const key = screenLayoutKey(instanceId, screenId);
  return {
    ...layouts,
    [key]: { ...(layouts[key] ?? defaultScreenLayout()), ...patch },
  };
}

export function clearInstanceScreenLayouts(
  layouts: Readonly<Record<string, ScreenViewSessionLayout>>,
  instanceId: string,
): Readonly<Record<string, ScreenViewSessionLayout>> {
  const prefix = `${instanceId}\u0000`;
  let changed = false;
  const next: Record<string, ScreenViewSessionLayout> = {};
  for (const [key, value] of Object.entries(layouts)) {
    if (key.startsWith(prefix)) changed = true;
    else next[key] = value;
  }
  return changed ? next : layouts;
}

export function screenLayoutsFromDocument(
  entries: readonly Scene3DScreenLayout[] | undefined,
): Readonly<Record<string, ScreenViewSessionLayout>> {
  if (entries === undefined || entries.length === 0) return {};
  const result: Record<string, ScreenViewSessionLayout> = {};
  for (const entry of entries) {
    result[screenLayoutKey(entry.instance, entry.screen)] = {
      location: entry.location,
      height: entry.height ?? DEFAULT_SCREEN_SIDEBAR_HEIGHT,
      collapsed: entry.collapsed ?? false,
      ...(entry.floatingBounds === undefined ? {} : { floatingBounds: entry.floatingBounds }),
      ...(entry.filterOverride === undefined ? {} : { filterOverride: entry.filterOverride }),
    };
  }
  return result;
}

function roundBounds(bounds: FloatingBounds): FloatingBounds {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
  };
}

export function screenLayoutsToDocument(
  layouts: Readonly<Record<string, ScreenViewSessionLayout>>,
): readonly Scene3DScreenLayout[] | undefined {
  const entries: Scene3DScreenLayout[] = [];
  for (const [key, layout] of Object.entries(layouts)) {
    const sep = key.indexOf('\u0000');
    if (sep <= 0 || sep >= key.length - 1) continue;
    const instance = key.slice(0, sep);
    const screen = key.slice(sep + 1);
    const height = Math.max(1, Math.round(layout.height));
    const hasCustomHeight = height !== DEFAULT_SCREEN_SIDEBAR_HEIGHT;
    const hasCollapsed = layout.collapsed === true;
    const hasFloatingBounds = layout.floatingBounds !== undefined;
    const hasFilter = layout.filterOverride !== undefined;
    if (
      layout.location === 'sidebar' &&
      !hasCustomHeight &&
      !hasCollapsed &&
      !hasFloatingBounds &&
      !hasFilter
    ) {
      continue;
    }
    entries.push({
      instance,
      screen,
      location: layout.location,
      ...(hasCustomHeight ? { height } : {}),
      ...(hasCollapsed ? { collapsed: true } : {}),
      ...(hasFloatingBounds ? { floatingBounds: roundBounds(layout.floatingBounds!) } : {}),
      ...(hasFilter ? { filterOverride: layout.filterOverride } : {}),
    });
  }
  if (entries.length === 0) return undefined;
  entries.sort((a, b) =>
    a.instance !== b.instance
      ? a.instance < b.instance
        ? -1
        : 1
      : a.screen < b.screen
        ? -1
        : a.screen > b.screen
          ? 1
          : 0,
  );
  return entries;
}

export function resolveWorkbenchScreenState({
  running,
  activeId,
  allScreens,
  layouts,
}: {
  readonly running: boolean;
  readonly activeId: string | undefined;
  readonly allScreens: readonly Scene3DLiveScreen[];
  readonly layouts: Readonly<Record<string, ScreenViewSessionLayout>>;
}) {
  if (!running) {
    return {
      activeScreens: [] as readonly Scene3DLiveScreen[],
      sidebarScreens: [] as readonly Scene3DLiveScreen[],
      floatingScreens: [] as readonly Scene3DLiveScreen[],
      hasExpandedSidebarScreens: false,
    };
  }
  const activeScreens =
    activeId === undefined ? [] : allScreens.filter((item) => item.instanceId === activeId);
  const sidebarScreens = activeScreens.filter(
    (item) =>
      getScreenSessionLayout(layouts, item.instanceId, item.screen.id).location === 'sidebar',
  );
  const floatingScreens = allScreens.filter(
    (item) =>
      getScreenSessionLayout(layouts, item.instanceId, item.screen.id).location === 'floating',
  );
  const hasExpandedSidebarScreens = sidebarScreens.some(
    (item) => !getScreenSessionLayout(layouts, item.instanceId, item.screen.id).collapsed,
  );
  return { activeScreens, sidebarScreens, floatingScreens, hasExpandedSidebarScreens };
}

export function effectiveScreenAspectRatio(live: Scene3DLiveScreen): number {
  if (live.screen.aspectRatio !== undefined && live.screen.aspectRatio > 0) {
    return live.screen.aspectRatio;
  }
  const base =
    live.screen.sizeMm !== undefined && live.screen.sizeMm[1] > 0
      ? live.screen.sizeMm[0] / live.screen.sizeMm[1]
      : live.width / Math.max(1, live.height);
  const rot = live.screen.rotationDeg ?? 0;
  return rot === 90 || rot === 270 ? 1 / Math.max(1e-3, base) : Math.max(1e-3, base);
}

function rotatedDimensions(
  width: number,
  height: number,
  rotationDeg: View3DScreenRotationDeg,
): readonly [number, number] {
  return rotationDeg === 90 || rotationDeg === 270 ? [height, width] : [width, height];
}

function writeRotatedRgba(
  dst: Uint8ClampedArray,
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  rotationDeg: View3DScreenRotationDeg,
): void {
  if (rotationDeg === 0) {
    if (dst.length === src.length) dst.set(src);
    return;
  }
  if (rotationDeg === 90) {
    const dstW = srcH;
    for (let sy = 0; sy < srcH; sy += 1) {
      for (let sx = 0; sx < srcW; sx += 1) {
        const s = (sy * srcW + sx) * 4;
        const dx = srcH - 1 - sy;
        const dy = sx;
        const d = (dy * dstW + dx) * 4;
        dst[d] = src[s] ?? 0;
        dst[d + 1] = src[s + 1] ?? 0;
        dst[d + 2] = src[s + 2] ?? 0;
        dst[d + 3] = src[s + 3] ?? 255;
      }
    }
    return;
  }
  if (rotationDeg === 180) {
    for (let sy = 0; sy < srcH; sy += 1) {
      for (let sx = 0; sx < srcW; sx += 1) {
        const s = (sy * srcW + sx) * 4;
        const dx = srcW - 1 - sx;
        const dy = srcH - 1 - sy;
        const d = (dy * srcW + dx) * 4;
        dst[d] = src[s] ?? 0;
        dst[d + 1] = src[s + 1] ?? 0;
        dst[d + 2] = src[s + 2] ?? 0;
        dst[d + 3] = src[s + 3] ?? 255;
      }
    }
    return;
  }
  const dstW = srcH;
  for (let sy = 0; sy < srcH; sy += 1) {
    for (let sx = 0; sx < srcW; sx += 1) {
      const s = (sy * srcW + sx) * 4;
      const dx = sy;
      const dy = srcW - 1 - sx;
      const d = (dy * dstW + dx) * 4;
      dst[d] = src[s] ?? 0;
      dst[d + 1] = src[s + 1] ?? 0;
      dst[d + 2] = src[s + 2] ?? 0;
      dst[d + 3] = src[s + 3] ?? 255;
    }
  }
}

function saveScreenPng(canvas: HTMLCanvasElement | null, filename: string): void {
  if (canvas === null || typeof canvas.toBlob !== 'function') return;
  canvas.toBlob((blob) => {
    if (blob === null) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

function useLiveScreenMeta(live: Scene3DLiveScreen) {
  const [meta, setMeta] = useState(() => ({
    width: live.width,
    height: live.height,
    brightness: live.brightness,
    hasFrame: live.hasFrame,
  }));
  useEffect(() => {
    const sync = () => {
      setMeta((prev) =>
        prev.width === live.width &&
        prev.height === live.height &&
        prev.brightness === live.brightness &&
        prev.hasFrame === live.hasFrame
          ? prev
          : {
              width: live.width,
              height: live.height,
              brightness: live.brightness,
              hasFrame: live.hasFrame,
            },
      );
    };
    sync();
    const sub = live.onDidUpdate(sync);
    return () => sub.dispose();
  }, [live]);
  return meta;
}

function ScreenCanvas({
  live,
  filter,
  canvasRef,
  brightness,
}: {
  readonly live: Scene3DLiveScreen;
  readonly filter: View3DScreenFilter;
  readonly canvasRef: React.RefObject<HTMLCanvasElement | null>;
  readonly brightness: number;
}) {
  const imageRef = useRef<ImageData | undefined>(undefined);
  const rotationDeg = live.screen.rotationDeg ?? 0;
  const [canvasWidth, canvasHeight] = rotatedDimensions(live.width, live.height, rotationDeg);

  useEffect(() => {
    let rafId: number | undefined;
    const paint = () => {
      rafId = undefined;
      const canvas = canvasRef.current;
      if (canvas === null) return;
      const [dstW, dstH] = rotatedDimensions(live.width, live.height, rotationDeg);
      if (canvas.width !== dstW) canvas.width = dstW;
      if (canvas.height !== dstH) canvas.height = dstH;
      const ctx = canvas.getContext('2d');
      if (ctx === null) return;
      let image = imageRef.current;
      if (image === undefined || image.width !== dstW || image.height !== dstH) {
        image = ctx.createImageData(dstW, dstH);
        imageRef.current = image;
      }
      writeRotatedRgba(image.data, live.rgba, live.width, live.height, rotationDeg);
      ctx.putImageData(image, 0, 0);
    };

    paint();
    const sub = live.onDidUpdate(() => {
      if (rafId !== undefined) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(paint);
      } else {
        paint();
      }
    });
    return () => {
      sub.dispose();
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [live, rotationDeg, canvasRef]);

  const aspectRatio = effectiveScreenAspectRatio(live);
  const off = brightness <= 0;
  const cssFilter = off
    ? 'brightness(0.18)'
    : brightness < 1
      ? `brightness(${Math.max(0.25, brightness).toFixed(2)})`
      : undefined;

  return (
    <div className="mica-scene3d-screen-stage-wrap">
      <div
        className={`mica-scene3d-screen-stage${off ? ' is-off' : ''}`}
        data-filter={filter}
        style={{
          aspectRatio: String(aspectRatio),
          backgroundColor: live.screen.backgroundColor ?? '#0b111b',
        }}
      >
        <canvas
          ref={canvasRef}
          width={canvasWidth}
          height={canvasHeight}
          style={cssFilter === undefined ? undefined : { filter: cssFilter }}
        />
        {off && <span className="mica-scene3d-screen-off-badge">息屏</span>}
      </div>
    </div>
  );
}

function SidebarScreenPanel({
  live,
  layout,
  heightOverride,
  isFill,
  onPreviewHeight,
  onChangeLayout,
}: {
  readonly live: Scene3DLiveScreen;
  readonly layout: ScreenViewSessionLayout;
  readonly heightOverride: number | undefined;
  readonly isFill: boolean;
  readonly onPreviewHeight: (height: number | undefined) => void;
  readonly onChangeLayout: (
    instanceId: string,
    screenId: string,
    patch: Partial<ScreenViewSessionLayout>,
  ) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const meta = useLiveScreenMeta(live);
  const title = live.screen.label ?? live.screen.id;
  const effectiveFilter = layout.filterOverride ?? live.screen.filter ?? 'nearest';
  const nextFilter: View3DScreenFilter = effectiveFilter === 'nearest' ? 'linear' : 'nearest';

  return (
    <section
      className={`mica-wb-html-view mica-scene3d-screen-view${isFill ? ' is-fill' : ''}`}
      aria-label={`屏幕 · ${title}`}
      data-screen-id={live.screen.id}
    >
      <div className="mica-wb-panel-title">
        <button
          type="button"
          aria-expanded={!layout.collapsed}
          onClick={() =>
            onChangeLayout(live.instanceId, live.screen.id, { collapsed: !layout.collapsed })
          }
        >
          <Icon name={layout.collapsed ? 'chevron-right' : 'chevron-down'} />
          <span className="mica-scene3d-screen-title">{title}</span>
          <span className="mica-scene3d-screen-res">{`${meta.width}×${meta.height}`}</span>
        </button>
        <span className="mica-wb-panel-actions">
          <button
            type="button"
            title={effectiveFilter === 'nearest' ? '切换为平滑采样' : '切换为像素锐化'}
            aria-label={
              effectiveFilter === 'nearest' ? `切换${title}为平滑采样` : `切换${title}为像素锐化`
            }
            aria-pressed={effectiveFilter === 'nearest'}
            onClick={() =>
              onChangeLayout(live.instanceId, live.screen.id, { filterOverride: nextFilter })
            }
          >
            <Icon name="filter" />
          </button>
          <button
            type="button"
            title="保存屏幕截图"
            aria-label={`保存${title}截图`}
            onClick={() =>
              saveScreenPng(canvasRef.current, `${live.instanceId}-${live.screen.id}.png`)
            }
          >
            <Icon name="desktop-download" />
          </button>
          <button
            type="button"
            title="浮动视图"
            aria-label={`浮动${title}`}
            onClick={() =>
              onChangeLayout(live.instanceId, live.screen.id, {
                location: 'floating',
                collapsed: false,
              })
            }
          >
            <Icon name="link-external" />
          </button>
        </span>
      </div>
      {!layout.collapsed && (
        <div
          className="mica-scene3d-screen-slot"
          style={isFill ? undefined : { height: heightOverride ?? layout.height }}
        >
          <ScreenCanvas
            live={live}
            filter={effectiveFilter}
            canvasRef={canvasRef}
            brightness={meta.brightness}
          />
        </div>
      )}
      {!layout.collapsed && !isFill && (
        <PanelResizer
          height={layout.height}
          onPreview={onPreviewHeight}
          onCommit={(height) => onChangeLayout(live.instanceId, live.screen.id, { height })}
        />
      )}
    </section>
  );
}

export interface IDeviceScreenViewsPartProps {
  readonly screens: readonly Scene3DLiveScreen[];
  readonly getLayout: (instanceId: string, screenId: string) => ScreenViewSessionLayout;
  readonly fillLastExpanded: boolean;
  readonly onChangeLayout: (
    instanceId: string,
    screenId: string,
    patch: Partial<ScreenViewSessionLayout>,
  ) => void;
}

export function DeviceScreenViewsPart({
  screens,
  getLayout,
  fillLastExpanded,
  onChangeLayout,
}: IDeviceScreenViewsPartProps) {
  const [draft, setDraft] = useState<Readonly<Record<string, number | undefined>>>({});
  if (screens.length === 0) return null;
  const lastExpandedId = screens
    .filter((item) => !getLayout(item.instanceId, item.screen.id).collapsed)
    .at(-1)?.screen.id;

  return (
    <div className="mica-wb-html-views mica-scene3d-screen-views">
      {screens.map((live) => {
        const key = screenLayoutKey(live.instanceId, live.screen.id);
        const layout = getLayout(live.instanceId, live.screen.id);
        const isFill = fillLastExpanded && live.screen.id === lastExpandedId;
        return (
          <SidebarScreenPanel
            key={key}
            live={live}
            layout={layout}
            heightOverride={draft[key]}
            isFill={isFill}
            onPreviewHeight={(height) => setDraft((current) => ({ ...current, [key]: height }))}
            onChangeLayout={onChangeLayout}
          />
        );
      })}
    </div>
  );
}

const floatingResizeHandles = [
  ['n', '上'],
  ['ne', '右上'],
  ['e', '右'],
  ['se', '右下'],
  ['s', '下'],
  ['sw', '左下'],
  ['w', '左'],
  ['nw', '左上'],
] as const;
type FloatingResizeEdge = (typeof floatingResizeHandles)[number][0];

function FloatingScreenView({
  live,
  index,
  instanceLabel,
  layout,
  onChangeLayout,
  onDock,
  onSelectInstance,
}: {
  readonly live: Scene3DLiveScreen;
  readonly index: number;
  readonly instanceLabel: string;
  readonly layout: ScreenViewSessionLayout;
  readonly onChangeLayout: (
    instanceId: string,
    screenId: string,
    patch: Partial<ScreenViewSessionLayout>,
  ) => void;
  readonly onDock: (instanceId: string, screenId: string) => void;
  readonly onSelectInstance: (instanceId: string) => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const meta = useLiveScreenMeta(live);
  const [preview, setPreview] = useState<FloatingBounds>();
  const [area, setArea] = useState({ width: 640, height: 480 });
  const drag = useRef<
    | {
        readonly kind: 'move' | FloatingResizeEdge;
        readonly x: number;
        readonly y: number;
        readonly bounds: FloatingBounds;
        next: FloatingBounds;
      }
    | undefined
  >(undefined);

  const ratio = effectiveScreenAspectRatio(live);
  const defaultWidth = 300;
  const defaultHeight = Math.max(140, Math.min(360, Math.round(defaultWidth / ratio + 48)));
  const offset = (index % 4) * 28;
  const requested = preview ??
    layout.floatingBounds ?? {
      x: Math.max(16, area.width - defaultWidth - 24 - offset),
      y: 24 + offset,
      width: defaultWidth,
      height: defaultHeight,
    };

  const constrain = (value: FloatingBounds): FloatingBounds => {
    const width = Math.max(180, Math.min(value.width, area.width));
    const height = Math.max(100, Math.min(value.height, area.height));
    return {
      width,
      height,
      x: Math.max(0, Math.min(value.x, area.width - width)),
      y: Math.max(0, Math.min(value.y, area.height - height)),
    };
  };
  const resize = (original: FloatingBounds, edge: FloatingResizeEdge, dx: number, dy: number) => {
    const next = { ...original };
    if (edge.includes('e')) {
      next.width = Math.max(180, Math.min(original.width + dx, area.width - original.x));
    }
    if (edge.includes('s')) {
      next.height = Math.max(100, Math.min(original.height + dy, area.height - original.y));
    }
    if (edge.includes('w')) {
      const right = original.x + original.width;
      next.x = Math.max(0, Math.min(original.x + dx, right - 180));
      next.width = right - next.x;
    }
    if (edge.includes('n')) {
      const bottom = original.y + original.height;
      next.y = Math.max(0, Math.min(original.y + dy, bottom - 100));
      next.height = bottom - next.y;
    }
    return next;
  };
  const bounds = constrain(requested);
  const cancel = () => {
    drag.current = undefined;
    setPreview(undefined);
  };

  useEffect(() => {
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, []);

  useLayoutEffect(() => {
    const host = pane.current?.parentElement;
    if (host === null || host === undefined) return;
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) {
        setArea({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const commit = (value: FloatingBounds) => {
    onChangeLayout(live.instanceId, live.screen.id, { floatingBounds: constrain(value) });
  };

  const start = (event: React.PointerEvent<HTMLElement>, kind: 'move' | FloatingResizeEdge) => {
    if (event.button !== 0 || drag.current !== undefined) return;
    if (event.target instanceof Element && event.target.closest('button') !== null) return;
    event.preventDefault();
    drag.current = { kind, x: event.clientX, y: event.clientY, bounds, next: bounds };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: React.PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (active === undefined) return;
    active.next =
      active.kind === 'move'
        ? {
            ...active.bounds,
            x: active.bounds.x + event.clientX - active.x,
            y: active.bounds.y + event.clientY - active.y,
          }
        : resize(active.bounds, active.kind, event.clientX - active.x, event.clientY - active.y);
    setPreview(active.next);
  };
  const end = (event: React.PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (active !== undefined) move(event);
    drag.current = undefined;
    if (active !== undefined) commit(active.next);
    setPreview(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const title = live.screen.label ?? live.screen.id;
  const effectiveFilter = layout.filterOverride ?? live.screen.filter ?? 'nearest';
  const nextFilter: View3DScreenFilter = effectiveFilter === 'nearest' ? 'linear' : 'nearest';

  return (
    <section
      ref={pane}
      className="mica-wb-floating-view mica-scene3d-floating-screen"
      role="dialog"
      aria-label={`${instanceLabel} · ${title}`}
      data-screen-id={live.screen.id}
      style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
    >
      <div
        className="mica-wb-panel-title"
        onPointerDown={(event) => start(event, 'move')}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        <span className="mica-scene3d-screen-title">
          {instanceLabel} · {title}
        </span>
        <span className="mica-wb-panel-actions">
          <span className="mica-scene3d-screen-res">{`${meta.width}×${meta.height}`}</span>
          <button
            type="button"
            title={effectiveFilter === 'nearest' ? '切换为平滑采样' : '切换为像素锐化'}
            aria-label={
              effectiveFilter === 'nearest' ? `切换${title}为平滑采样` : `切换${title}为像素锐化`
            }
            aria-pressed={effectiveFilter === 'nearest'}
            onClick={() =>
              onChangeLayout(live.instanceId, live.screen.id, { filterOverride: nextFilter })
            }
          >
            <Icon name="filter" />
          </button>
          <button
            type="button"
            title="保存屏幕截图"
            aria-label={`保存${title}截图`}
            onClick={() =>
              saveScreenPng(canvasRef.current, `${live.instanceId}-${live.screen.id}.png`)
            }
          >
            <Icon name="desktop-download" />
          </button>
          <button
            type="button"
            title="选中所属器件"
            aria-label={`选中${instanceLabel}`}
            onClick={() => onSelectInstance(live.instanceId)}
          >
            <Icon name="eye" />
          </button>
          <button
            type="button"
            title="停靠回信息侧栏"
            aria-label={`停靠${title}`}
            onClick={() => onDock(live.instanceId, live.screen.id)}
          >
            <Icon name="layout-sidebar-right" />
          </button>
        </span>
      </div>
      <div className="mica-scene3d-screen-slot is-floating">
        <ScreenCanvas
          live={live}
          filter={effectiveFilter}
          canvasRef={canvasRef}
          brightness={meta.brightness}
        />
      </div>
      {floatingResizeHandles.map(([edge, edgeLabel]) => (
        <div
          key={edge}
          className={`mica-wb-floating-resizer mica-wb-floating-resizer-${edge}`}
          role="separator"
          aria-label={`调整浮动屏幕大小（${edgeLabel}）`}
          aria-orientation={edge === 'n' || edge === 's' ? 'horizontal' : 'vertical'}
          aria-valuetext={`${Math.round(bounds.width)} × ${Math.round(bounds.height)}`}
          tabIndex={edge === 'se' ? 0 : -1}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 40 : 10;
            const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
            const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
            if (dx === 0 && dy === 0) return;
            event.preventDefault();
            commit(resize(bounds, edge, dx, dy));
          }}
          onPointerDown={(event) => start(event, edge)}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={cancel}
          onLostPointerCapture={cancel}
        />
      ))}
    </section>
  );
}

export interface IFloatingScreenViewsPartProps {
  readonly screens: readonly Scene3DLiveScreen[];
  readonly getInstanceLabel: (instanceId: string) => string;
  readonly getLayout: (instanceId: string, screenId: string) => ScreenViewSessionLayout;
  readonly onChangeLayout: (
    instanceId: string,
    screenId: string,
    patch: Partial<ScreenViewSessionLayout>,
  ) => void;
  readonly onDock: (instanceId: string, screenId: string) => void;
  readonly onSelectInstance: (instanceId: string) => void;
}

export function FloatingScreenViewsPart({
  screens,
  getInstanceLabel,
  getLayout,
  onChangeLayout,
  onDock,
  onSelectInstance,
}: IFloatingScreenViewsPartProps) {
  if (screens.length === 0) return null;
  return (
    <div className="mica-wb-floating-layer">
      {screens.map((live, index) => (
        <FloatingScreenView
          key={screenLayoutKey(live.instanceId, live.screen.id)}
          live={live}
          index={index}
          instanceLabel={getInstanceLabel(live.instanceId)}
          layout={getLayout(live.instanceId, live.screen.id)}
          onChangeLayout={onChangeLayout}
          onDock={onDock}
          onSelectInstance={onSelectInstance}
        />
      ))}
    </div>
  );
}
