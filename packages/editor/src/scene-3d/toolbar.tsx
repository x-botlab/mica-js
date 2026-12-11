import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { Scene3DPathKind } from '@mica-js/document/scene-3d';
import type { ContributionRegistry } from '../workbench/contributions/registry';
import type { IWorkbenchToolbarItem } from '../workbench/types';
import { Icon } from '../workbench/parts/activity-bar';
import { SpeedPicker } from './speed-picker';
import type { Scene3DWorkbenchExtensionContext } from './types';
import type { Scene3DTool } from './viewport';

export const TOOLS = [
  { id: 'select', title: '选择', icon: 'cursor' },
  { id: 'translate', title: '移动', icon: 'move' },
  { id: 'rotate', title: '旋转', icon: 'discard' },
  { id: 'wire', title: '接线', icon: 'plug' },
  { id: 'path', title: '铺设', icon: 'edit' },
] as const;

export function Scene3DToolbar({
  viewRef,
  running,
  busy,
  readOnly = false,
  placing,
  paused,
  timeScale,
  muted,
  hasStartRun,
  hasTimeControls,
  hasAudio,
  hasWrench,
  hasElectricalProbe,
  tool,
  runTool,
  moveSnap,
  pathToolKind,
  extraItems,
  registry,
  context,
  onStart,
  onStop,
  onRestart,
  onPause,
  onResume,
  onStep,
  onSetTimeScale,
  onSetMuted,
  onSetTool,
  onSetRunTool,
  onToggleMoveSnap,
  onSetPathToolKind,
  onReportError,
}: {
  readonly viewRef: RefObject<HTMLDivElement | null>;
  readonly running: boolean;
  readonly busy: boolean;
  readonly readOnly?: boolean;
  readonly placing: boolean;
  readonly paused: boolean;
  readonly timeScale: number;
  readonly muted: boolean;
  readonly hasStartRun: boolean;
  readonly hasTimeControls: boolean;
  readonly hasAudio: boolean;
  readonly hasWrench: boolean;
  readonly hasElectricalProbe: boolean;
  readonly tool: Scene3DTool;
  readonly runTool: 'select' | 'push' | 'probe';
  readonly moveSnap: boolean;
  readonly pathToolKind: Scene3DPathKind;
  readonly extraItems: readonly IWorkbenchToolbarItem<Scene3DWorkbenchExtensionContext>[];
  readonly registry: ContributionRegistry<Scene3DWorkbenchExtensionContext>;
  readonly context: Scene3DWorkbenchExtensionContext;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onRestart: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onStep: (steps: number) => void;
  readonly onSetTimeScale: (scale: number) => void;
  readonly onSetMuted: (muted: boolean) => void;
  readonly onSetTool: (tool: Scene3DTool) => void;
  readonly onSetRunTool: (tool: 'select' | 'push' | 'probe') => void;
  readonly onToggleMoveSnap: () => void;
  readonly onSetPathToolKind: (kind: Scene3DPathKind) => void;
  readonly onReportError: (cause: unknown) => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const showSnapButton = !running && !readOnly && tool === 'translate';
  const showPathKinds = !running && !readOnly && tool === 'path';

  useLayoutEffect(() => {
    const viewEl = viewRef.current;
    const toolbarEl = toolbarRef.current;
    if (viewEl === null || toolbarEl === null) return;
    const updateToolbarLayout = () => {
      const left = Number.parseFloat(getComputedStyle(toolbarEl).left) || 12;
      const available = Math.max(0, viewEl.clientWidth - left * 2);
      toolbarEl.dataset.compact = 'false';
      toolbarEl.dataset.stacked = 'false';
      if (toolbarEl.scrollWidth <= available) return;
      toolbarEl.dataset.compact = 'true';
      if (toolbarEl.scrollWidth > available) {
        toolbarEl.dataset.stacked = 'true';
      }
    };
    const observer = new ResizeObserver(updateToolbarLayout);
    observer.observe(viewEl);
    updateToolbarLayout();
    return () => observer.disconnect();
  }, [
    viewRef,
    running,
    hasTimeControls,
    hasWrench,
    hasElectricalProbe,
    hasStartRun,
    hasAudio,
    showSnapButton,
    showPathKinds,
    paused,
    muted,
    extraItems.length,
  ]);

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="3D 场景工具"
      data-compact="false"
      data-stacked="false"
      className="mica-wb-toolbar mica-scene3d-tools"
    >
      {hasStartRun && (
        <>
          <div className="mica-wb-mode" role="group" aria-label="仿真控制">
            <button
              type="button"
              className="is-primary"
              onClick={running ? onStop : onStart}
              disabled={busy || placing}
            >
              <Icon name={running ? 'debug-stop' : 'play'} />
              {running ? '停止' : '运行'}
            </button>
            {hasTimeControls && (
              <>
                <button
                  type="button"
                  aria-label={paused ? '继续' : '暂停'}
                  title={paused ? '继续仿真' : '暂停仿真'}
                  onClick={paused ? onResume : onPause}
                  disabled={busy}
                >
                  <Icon name={paused ? 'debug-continue' : 'debug-pause'} />
                  <span className="mica-scene3d-mode-label">{paused ? '继续' : '暂停'}</span>
                </button>
                <button
                  type="button"
                  aria-label="单步"
                  title="单步推进 1 步（Shift+点击 推进 10 步）"
                  onClick={(event) => onStep(event.shiftKey ? 10 : 1)}
                  disabled={busy}
                >
                  <Icon name="debug-step-over" />
                  <span className="mica-scene3d-mode-label">单步</span>
                </button>
                <SpeedPicker value={timeScale} disabled={busy} onSelect={onSetTimeScale} />
              </>
            )}
            {running && (
              <button
                type="button"
                aria-label="重启"
                title="重启仿真"
                onClick={onRestart}
                disabled={busy}
              >
                <Icon name="debug-restart" />
                <span className="mica-scene3d-mode-label">重启</span>
              </button>
            )}
            {running && hasAudio && (
              <button
                type="button"
                title={muted ? '取消静音' : '静音'}
                aria-label={muted ? '取消静音' : '静音'}
                aria-pressed={muted}
                onClick={() => onSetMuted(!muted)}
                disabled={busy}
              >
                <Icon name={muted ? 'mute' : 'unmute'} />
                <span className="mica-scene3d-mode-label">{muted ? '已静音' : '声音'}</span>
              </button>
            )}
          </div>
          <span className="mica-wb-toolbar-divider mica-scene3d-tools-divider" />
        </>
      )}
      <div className="mica-wb-tools-inline">
        {running ? (
          <>
            <button
              type="button"
              title="选择器件：左键点击选中器件并在检查器查看信息"
              aria-label="选择"
              aria-pressed={runTool === 'select'}
              disabled={busy}
              onClick={() => onSetRunTool('select')}
            >
              <Icon name="cursor" />
              <span className="mica-scene3d-tool-label">选择</span>
            </button>
            {hasWrench && (
              <button
                type="button"
                title="推拽刚体：左键点击轻推，左键拖拽施力"
                aria-label="推拽"
                aria-pressed={runTool === 'push'}
                disabled={busy}
                onClick={() => onSetRunTool('push')}
              >
                <Icon name="move" />
                <span className="mica-scene3d-tool-label">推拽</span>
              </button>
            )}
            {hasElectricalProbe && (
              <button
                type="button"
                title="电气探针：悬停查看实时电压与逻辑电平，连线按电位着色"
                aria-label="探针"
                aria-pressed={runTool === 'probe'}
                disabled={busy}
                onClick={() => onSetRunTool('probe')}
              >
                <Icon name="pulse" />
                <span className="mica-scene3d-tool-label">探针</span>
              </button>
            )}
          </>
        ) : (
          TOOLS.map(({ id, title, icon }) => (
            <button
              type="button"
              key={id}
              title={title}
              aria-label={title}
              aria-pressed={tool === id}
              disabled={busy || placing || (readOnly && id !== 'select')}
              onClick={() => onSetTool(id)}
            >
              <Icon name={icon} />
              <span className="mica-scene3d-tool-label">{title}</span>
            </button>
          ))
        )}
        {showSnapButton && (
          <>
            <span className="mica-wb-toolbar-divider" />
            <button
              type="button"
              title={
                moveSnap
                  ? '面吸附已开启（拖拽自动贴合表面，按住 Shift 临时关闭）'
                  : '面吸附（开启后拖拽贴合表面，也可拖拽时按住 Shift 临时开启）'
              }
              aria-label="吸附"
              aria-pressed={moveSnap}
              disabled={busy || placing}
              onClick={onToggleMoveSnap}
            >
              <Icon name="magnet" />
              <span className="mica-scene3d-tool-label">吸附</span>
            </button>
          </>
        )}
        {showPathKinds && (
          <>
            <span className="mica-wb-toolbar-divider" />
            <div className="mica-scene3d-path-kinds" role="group" aria-label="铺设类型">
              {(
                [
                  { kind: 'magnetic', label: '电磁线' },
                  { kind: 'tape', label: '循迹线' },
                  { kind: 'wall', label: '围墙' },
                ] as const
              ).map(({ kind, label: kindText }) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={pathToolKind === kind}
                  disabled={busy || placing}
                  onClick={() => onSetPathToolKind(kind)}
                >
                  {kindText}
                </button>
              ))}
            </div>
          </>
        )}
        {extraItems.map((item) => (
          <button
            type="button"
            key={item.id}
            title={item.title}
            aria-label={item.title}
            disabled={busy || placing || !registry.enabled(item)}
            onClick={() => {
              void Promise.resolve(item.execute(context)).catch(onReportError);
            }}
          >
            {item.icon !== undefined && <Icon name={item.icon} />}
            <span className={item.icon === undefined ? undefined : 'mica-scene3d-tool-label'}>
              {item.title}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
