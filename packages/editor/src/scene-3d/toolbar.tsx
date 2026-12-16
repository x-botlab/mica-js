import { useEffect, useId, useState, type CSSProperties, type RefObject } from 'react';
import type { Scene3DPathKind } from '@mica-js/document/scene-3d';
import type { ContributionRegistry } from '../workbench/contributions/registry';
import type { IWorkbenchToolbarItem } from '../workbench/types';
import { Icon } from '../workbench/parts/activity-bar';
import { VirtualTimeLimit } from '../workbench/parts/virtual-time-limit';
import { SpeedPicker } from './speed-picker';
import type { Scene3DWorkbenchExtensionContext, Scene3DWorkbenchState } from './types';
import type { Scene3DTool } from './viewport';

export const TOOLS = [
  { id: 'select', title: '选择', icon: 'cursor' },
  { id: 'translate', title: '移动', icon: 'move' },
  { id: 'rotate', title: '旋转', icon: 'discard' },
  { id: 'wire', title: '接线', icon: 'plug' },
  { id: 'path', title: '铺设', icon: 'edit' },
] as const;

export function groupSceneTools(tool: Scene3DTool, short: boolean) {
  const rail = TOOLS.filter(
    ({ id }) => !short || id === 'select' || id === 'translate' || id === tool,
  );
  return { rail, overflow: TOOLS.filter((item) => !rail.includes(item)) };
}

export type RunTool = 'select' | 'push' | 'upright' | 'probe';

export function Scene3DToolbar({
  viewRef,
  running,
  busy,
  readOnly = false,
  followCamera,
  placing,
  paused,
  timeLimit,
  timeScale,
  maxTimeScale,
  muted,
  hasStartRun,
  hasTimeControls,
  hasAudio,
  hasWrench,
  hasElectricalProbe,
  showSimulationControls = true,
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
  readonly followCamera: boolean;
  readonly placing: boolean;
  readonly paused: boolean;
  readonly timeLimit: Scene3DWorkbenchState['timeLimit'];
  readonly timeScale: number;
  readonly maxTimeScale?: number;
  readonly muted: boolean;
  readonly hasStartRun: boolean;
  readonly hasTimeControls: boolean;
  readonly hasAudio: boolean;
  readonly hasWrench: boolean;
  readonly hasElectricalProbe: boolean;
  readonly showSimulationControls?: boolean;
  readonly tool: Scene3DTool;
  readonly runTool: RunTool;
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
  readonly onSetRunTool: (tool: RunTool) => void;
  readonly onToggleMoveSnap: () => void;
  readonly onSetPathToolKind: (kind: Scene3DPathKind) => void;
  readonly onReportError: (cause: unknown) => void;
}) {
  const moreId = useId();
  const moreAnchor = `--more-menu-${moreId.replace(/[^a-z0-9-]/gi, '')}`;
  const [narrow, setNarrow] = useState(false);
  const [short, setShort] = useState(false);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const update = () => {
      setNarrow(view.clientWidth < 360);
      setShort(view.clientHeight < 380);
    };
    const observer = new ResizeObserver(update);
    observer.observe(view);
    update();
    return () => observer.disconnect();
  }, [viewRef]);

  const { rail, overflow } = groupSceneTools(tool, short && !running);
  const reached = timeLimit?.phase === 'reached';
  const step = hasStartRun && hasTimeControls && (
    <button
      type="button"
      aria-label="单步"
      title="单步推进 1 步（Shift+点击 推进 10 步）"
      onClick={(event) => onStep(event.shiftKey ? 10 : 1)}
      disabled={busy || reached}
    >
      <Icon name="debug-step-over" />
      {narrow && '单步'}
    </button>
  );
  const restart = hasStartRun && running && (
    <button type="button" aria-label="重启" title="重启仿真" onClick={onRestart} disabled={busy}>
      <Icon name="debug-restart" />
      {narrow && '重启'}
    </button>
  );
  const showAudio = hasStartRun && running && hasAudio;
  const hasMore =
    showAudio || (narrow && hasStartRun && running) || overflow.length > 0 || extraItems.length > 0;

  return (
    <>
      {showSimulationControls && (hasStartRun || hasMore) && (
        <div
          className="mica-scene3d-simulation"
          role="group"
          aria-label="仿真控制"
          style={{ '--more-menu-anchor': moreAnchor } as CSSProperties}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            const menu = event.currentTarget.querySelector<HTMLElement>(
              '.mica-scene3d-more:popover-open',
            );
            if (!menu) return;
            event.preventDefault();
            event.stopPropagation();
            menu.hidePopover();
          }}
        >
          {hasStartRun && (
            <>
              <button
                type="button"
                className={running ? undefined : 'mica-scene3d-run'}
                title={running ? '停止' : '运行'}
                aria-label={running ? '停止' : '运行'}
                onClick={running ? onStop : onStart}
                disabled={busy || placing}
              >
                <Icon name={running ? 'primitive-square' : 'triangle-right'} />
                {!running && <span className="mica-scene3d-run-label">运行</span>}
              </button>
              {hasTimeControls && (
                <button
                  type="button"
                  className={paused ? 'mica-scene3d-resume' : undefined}
                  aria-label={paused ? '继续' : '暂停'}
                  title={paused ? '继续仿真' : '暂停仿真'}
                  onClick={paused ? onResume : onPause}
                  disabled={busy || reached}
                >
                  <Icon name={paused ? 'triangle-right' : 'debug-pause'} />
                </button>
              )}
              {!narrow && step}
              {!narrow && restart}
              {(!running || hasTimeControls) && (
                <SpeedPicker
                  value={timeScale}
                  {...(maxTimeScale === undefined ? {} : { maxTimeScale })}
                  disabled={busy}
                  onSelect={onSetTimeScale}
                />
              )}
              {running && timeLimit !== undefined && (
                <VirtualTimeLimit
                  maxVirtualTimePs={timeLimit.maxVirtualTimePs}
                  phase={timeLimit.phase}
                />
              )}
            </>
          )}
          {hasMore && (
            <>
              <button
                type="button"
                className="mica-scene3d-more-trigger"
                aria-label="更多操作"
                title="更多操作"
                popoverTarget={moreId}
              >
                <Icon name="ellipsis" />
              </button>
              <div
                popover="auto"
                id={moreId}
                className="mica-scene3d-more"
                role="group"
                aria-label="更多操作"
                onClick={(event) => {
                  if (event.target instanceof Element && event.target.closest('button')) {
                    event.currentTarget.hidePopover();
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') event.stopPropagation();
                }}
              >
                {narrow && step}
                {narrow && restart}
                {showAudio && (
                  <button
                    type="button"
                    title={muted ? '取消静音' : '静音'}
                    aria-label={muted ? '取消静音' : '静音'}
                    aria-pressed={muted}
                    onClick={() => onSetMuted(!muted)}
                    disabled={busy}
                  >
                    <Icon name={muted ? 'mute' : 'unmute'} />
                    {muted ? '取消静音' : '静音'}
                  </button>
                )}
                {overflow.map(({ id, title, icon }) => (
                  <button
                    key={id}
                    type="button"
                    disabled={busy || placing || readOnly}
                    onClick={() => onSetTool(id)}
                  >
                    <Icon name={icon} />
                    {title}
                  </button>
                ))}
                {extraItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    title={item.title}
                    disabled={busy || placing || !registry.enabled(item)}
                    onClick={() => {
                      void Promise.resolve(item.execute(context)).catch(onReportError);
                    }}
                  >
                    {item.icon !== undefined && <Icon name={item.icon} />}
                    {item.title}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <div
        className="mica-scene3d-tools"
        role="toolbar"
        aria-label="3D 场景工具"
        aria-orientation="vertical"
      >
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
            </button>
            {hasWrench && (
              <button
                type="button"
                title="推拽刚体：点击轻推，拖拽稳定抓取，按住 Shift 或长按 400 毫秒后拖拽按抓取点施力"
                aria-label="推拽"
                aria-pressed={runTool === 'push'}
                disabled={busy}
                onClick={() => onSetRunTool('push')}
              >
                <Icon name="move" />
              </button>
            )}
            {hasWrench && (
              <button
                type="button"
                title="扶正：点击倒下的物体，将其抬起、摆正并放回地面"
                aria-label="扶正"
                aria-pressed={runTool === 'upright'}
                disabled={busy}
                onClick={() => onSetRunTool('upright')}
              >
                <Icon name="arrow-up" />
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
              </button>
            )}
          </>
        ) : (
          rail.map(({ id, title, icon }) => (
            <div key={id} className="mica-scene3d-tool">
              <button
                type="button"
                title={title}
                aria-label={title}
                aria-pressed={!followCamera && tool === id}
                disabled={busy || placing || followCamera || (readOnly && id !== 'select')}
                onClick={() => onSetTool(id)}
              >
                <Icon name={icon} />
              </button>
              {!readOnly && tool === id && id === 'translate' && (
                <div className="mica-scene3d-options">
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
                    面吸附
                  </button>
                </div>
              )}
              {!readOnly && tool === id && id === 'path' && (
                <div className="mica-scene3d-options" role="group" aria-label="铺设类型">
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
              )}
            </div>
          ))
        )}
      </div>
    </>
  );
}
