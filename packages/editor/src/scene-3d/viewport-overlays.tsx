import type {
  Scene3DConnection,
  Scene3DContactEndpoint,
  Scene3DDocument,
  Scene3DMount,
  Scene3DPathKind,
} from '@mica-js/document/scene-3d';
import type { DebugStopEvent } from '@mica-js/sdk/fused';
import type { View3DContact } from '@mica-js/sdk/view3d';
import { Icon } from '../workbench/parts/activity-bar';
import { FramePicker } from './frame-picker';
import type { PlacementKind } from './placement';
import type { RenderScene } from './render-scene';
import type { Scene3DElectricalPinState } from './types';
import type { Scene3DCamera, Scene3DControlHover, Scene3DSnapStatus } from './viewport';

const CALLOUT_WIDTH = 220;
const CALLOUT_HEIGHT = 76;

/** Positions a floating callout tooltip near the cursor, flipping cleanly near edges. */
export function calloutLayout(x: number, y: number, host: HTMLElement | null) {
  const width = host?.clientWidth ?? 0;
  const height = host?.clientHeight ?? 0;
  const placeRight = width <= 0 || x + 14 + CALLOUT_WIDTH <= width - 8;
  const left = placeRight ? x + 14 : Math.max(8, x - CALLOUT_WIDTH - 12);
  const placeBelow = height <= 0 || y + 14 + CALLOUT_HEIGHT <= height - 8;
  const top = placeBelow ? y + 14 : Math.max(8, y - CALLOUT_HEIGHT - 12);
  return { left, top };
}

export function formatPinVoltage(sample: Scene3DElectricalPinState | undefined): string {
  if (sample === undefined) return '未采集';
  if (sample.status === 'floating' || sample.voltage === null) return '浮空 (Z)';
  const lvl = sample.level === 'high' ? ' · HIGH' : sample.level === 'low' ? ' · LOW' : '';
  return `${sample.voltage.toFixed(2)} V${lvl}`;
}

export function Scene3DPlacementBanner({
  title,
  document,
  scene,
  label,
  target,
  kind,
  busy,
  onSelectTarget,
  onCancel,
}: {
  readonly title: string;
  readonly document: Scene3DDocument;
  readonly scene: RenderScene;
  readonly label: (id: string) => string;
  readonly target: Scene3DMount['parent'] | undefined;
  readonly kind: PlacementKind | undefined;
  readonly busy: boolean;
  readonly onSelectTarget: (target: Scene3DMount['parent'] | undefined) => void;
  readonly onCancel: () => void;
}) {
  return (
    <div className="mica-scene3d-placement" aria-label="器件放置">
      <strong>{title}</strong>
      <FramePicker
        title="放置目标"
        rootLabel="世界"
        document={document}
        scene={scene}
        label={label}
        value={target}
        disabled={busy}
        onSelect={onSelectTarget}
      />
      <button type="button" disabled={busy} onClick={onCancel}>
        取消
      </button>
      <span role="status">
        <span className="mica-scene3d-key-hint">
          {kind === 'snap' ? '已对齐吸附面' : kind === 'free' ? '自由放置' : '移动光标预览'}
          {' · 点击视口确认 · Alt 自由放置 · Esc 取消'}
        </span>
        <span className="mica-scene3d-touch-hint">选择放置目标后，轻点视口确认</span>
      </span>
    </div>
  );
}

export function Scene3DSnapHintPill({
  snapStatus,
  pathKind,
  pathDraftCount,
  wiring,
  busy,
  onCancelWire,
  onPopPoint,
  onCancelPath,
  onFinishPath,
  label,
}: {
  readonly snapStatus: Scene3DSnapStatus | undefined;
  readonly pathKind: Scene3DPathKind | undefined;
  readonly pathDraftCount: number;
  readonly wiring: boolean;
  readonly busy: boolean;
  readonly onCancelWire: () => void;
  readonly onPopPoint: () => void;
  readonly onCancelPath: () => void;
  readonly onFinishPath: () => void;
  readonly label: (id: string) => string;
}) {
  if (snapStatus !== undefined) {
    return (
      <div className="mica-scene3d-snap-status" role="status">
        <strong>面吸附</strong>
        <span>
          {snapStatus.detachToWorld
            ? '脱离挂载 · 世界地面'
            : snapStatus.isFloor
              ? '仅贴合位姿 · 世界地面'
              : snapStatus.autoMount && snapStatus.targetInstanceId !== undefined
                ? `挂载到 ${label(snapStatus.targetInstanceId)}${
                    snapStatus.targetBodyId === undefined ? '' : ` · ${snapStatus.targetBodyId}`
                  }`
                : snapStatus.targetInstanceId !== undefined
                  ? `仅贴合位姿 · ${label(snapStatus.targetInstanceId)}`
                  : '仅贴合位姿'}
        </span>
        <span className="mica-scene3d-snap-hint mica-scene3d-key-hint">Shift 临时切换</span>
      </div>
    );
  }
  if (wiring) {
    return (
      <div className="mica-scene3d-snap-status mica-scene3d-touch-hint">
        <span role="status">点空白处落钉点，点目标触点完成接线</span>
        <button type="button" disabled={busy} onClick={onCancelWire}>
          取消
        </button>
      </div>
    );
  }
  if (pathKind === undefined) return null;
  return (
    <div className="mica-scene3d-snap-status" role="status">
      <strong>
        {pathKind === 'magnetic' ? '电磁线' : pathKind === 'tape' ? '循迹线' : '围墙'}
      </strong>
      <span className="mica-scene3d-key-hint">
        {pathDraftCount > 0
          ? `已落 ${pathDraftCount} 点 · 单击继续 · 双击/Enter 完成 · 回到起点闭合 · Shift 45° · Backspace 退回 · Esc 取消`
          : '在地面或坡道单击落点 · 双击/Enter 完成 · 回到起点闭合 · Shift 45°'}
      </span>
      <span className="mica-scene3d-touch-hint">
        {pathDraftCount === 0
          ? '轻点地面或坡道落点'
          : `已落 ${pathDraftCount} 点${pathDraftCount >= 3 ? ' · 点起点闭合' : ' · 轻点继续'}`}
      </span>
      {pathDraftCount > 0 && (
        <div className="mica-scene3d-touch-hint">
          <button type="button" disabled={busy} onClick={onPopPoint}>
            退回
          </button>
          <button type="button" disabled={busy} onClick={onCancelPath}>
            取消
          </button>
          <button type="button" disabled={busy || pathDraftCount < 2} onClick={onFinishPath}>
            完成
          </button>
        </div>
      )}
    </div>
  );
}

export function Scene3DHoverCallout({
  callout,
  running,
  hoverControl,
  hoverContact,
  hoveredContactDef,
  wireCallout,
  scene,
  pinStateMap,
  faultInstanceIds,
  haltedInstances,
  label,
}: {
  readonly callout: { readonly left: number; readonly top: number };
  readonly running: boolean;
  readonly hoverControl: Scene3DControlHover | undefined;
  readonly hoverContact: Scene3DContactEndpoint | undefined;
  readonly hoveredContactDef: View3DContact | undefined;
  readonly wireCallout: Scene3DConnection | undefined;
  readonly scene: RenderScene;
  readonly pinStateMap: ReadonlyMap<string, Scene3DElectricalPinState>;
  readonly faultInstanceIds: ReadonlySet<string>;
  readonly haltedInstances: ReadonlyMap<string, DebugStopEvent>;
  readonly label: (id: string) => string;
}) {
  const haltedHover =
    hoverContact !== undefined ? haltedInstances.get(hoverContact.instance) : undefined;
  const haltedWireFrom =
    wireCallout !== undefined ? haltedInstances.get(wireCallout.from.instance) : undefined;
  const haltedWireTo =
    wireCallout !== undefined ? haltedInstances.get(wireCallout.to.instance) : undefined;
  return (
    <div
      role="tooltip"
      className="mica-scene3d-callout"
      style={{ left: callout.left, top: callout.top }}
    >
      {hoverControl !== undefined ? (
        <>
          <strong>{`${label(hoverControl.instanceId)} · ${hoverControl.label}`}</strong>
          <span>{hoverControl.valueText}</span>
          <span>{hoverControl.hint}</span>
        </>
      ) : hoverContact !== undefined ? (
        <>
          <strong>{label(hoverContact.instance)}</strong>
          <span>
            {[hoverContact.connector, hoverContact.contact]
              .filter((part) => part !== undefined)
              .join(' · ')}
          </span>
          {hoveredContactDef?.pinId !== undefined && <span>引脚 {hoveredContactDef.pinId}</span>}
          {running && hoveredContactDef?.pinId !== undefined && (
            <span className="mica-scene3d-callout-voltage">
              {formatPinVoltage(
                pinStateMap.get(`${hoverContact.instance}\u0000${hoveredContactDef.pinId}`),
              )}
            </span>
          )}
          {running && faultInstanceIds.has(hoverContact.instance) && (
            <span className="mica-scene3d-callout-fault">存在电气故障</span>
          )}
          {running && haltedHover !== undefined && (
            <span className="mica-scene3d-callout-halted">
              {`内核已暂停${haltedHover.pc === undefined ? '' : ` · PC 0x${haltedHover.pc.toString(16)}`}`}
            </span>
          )}
        </>
      ) : wireCallout !== undefined ? (
        <>
          <strong>导线</strong>
          <span>{`${label(wireCallout.from.instance)} · ${
            wireCallout.from.connector === undefined
              ? wireCallout.from.contact
              : `${wireCallout.from.connector}/${wireCallout.from.contact}`
          }`}</span>
          <span>{`↔ ${label(wireCallout.to.instance)} · ${
            wireCallout.to.connector === undefined
              ? wireCallout.to.contact
              : `${wireCallout.to.connector}/${wireCallout.to.contact}`
          }`}</span>
          {running &&
            (() => {
              const cFrom = scene.placements
                .get(wireCallout.from.instance)
                ?.contacts.find(({ id }) => id === wireCallout.from.contact);
              const cTo = scene.placements
                .get(wireCallout.to.instance)
                ?.contacts.find(({ id }) => id === wireCallout.to.contact);
              const sFrom =
                cFrom?.pinId === undefined
                  ? undefined
                  : pinStateMap.get(`${wireCallout.from.instance}\u0000${cFrom.pinId}`);
              const sTo =
                cTo?.pinId === undefined
                  ? undefined
                  : pinStateMap.get(`${wireCallout.to.instance}\u0000${cTo.pinId}`);
              const sample = sFrom !== undefined && sFrom.voltage !== null ? sFrom : sTo;
              return (
                <span className="mica-scene3d-callout-voltage">{formatPinVoltage(sample)}</span>
              );
            })()}
          {running &&
            (faultInstanceIds.has(wireCallout.from.instance) ||
              faultInstanceIds.has(wireCallout.to.instance)) && (
              <span className="mica-scene3d-callout-fault">故障网络</span>
            )}
          {running && (haltedWireFrom !== undefined || haltedWireTo !== undefined) && (
            <span className="mica-scene3d-callout-halted">连接器件已暂停</span>
          )}
        </>
      ) : null}
    </div>
  );
}

export function Scene3DBottomBars({
  fps,
  speedText,
  simTimeMs,
  running,
  paused,
  followCamera,
  cameraView = 'perspective',
  showStats = true,
  onSetView,
  onFit,
  onToggleFollow,
}: {
  readonly fps: number;
  readonly speedText: string;
  readonly simTimeMs: number;
  readonly running: boolean;
  readonly paused: boolean;
  readonly followCamera: boolean;
  readonly cameraView?: Scene3DCamera;
  readonly showStats?: boolean;
  readonly onSetView: (camera: Scene3DCamera) => void;
  readonly onFit: () => void;
  readonly onToggleFollow: () => void;
}) {
  return (
    <>
      {showStats && (
        <div className="mica-scene3d-stats" role="status" aria-label="性能指标">
          <span className="mica-scene3d-stat">
            <span className="mica-scene3d-stat-label">帧率</span>
            <span>{`${fps} FPS`}</span>
          </span>
          <span className="mica-scene3d-stat">
            <span className="mica-scene3d-stat-label">速度</span>
            <span>{running && paused ? '已暂停' : speedText}</span>
          </span>
          {running && (
            <span className="mica-scene3d-stat">
              <span className="mica-scene3d-stat-label">时间</span>
              <span>
                {simTimeMs < 10000
                  ? `${simTimeMs.toFixed(1)} ms`
                  : `${(simTimeMs / 1000).toFixed(2)} s`}
              </span>
            </span>
          )}
        </div>
      )}
      <div className="mica-scene3d-camera" role="group" aria-label="视口控制">
        <button
          type="button"
          aria-label={cameraView === 'top' ? '俯视视图' : '透视视图'}
          title={
            cameraView === 'top'
              ? '当前：2D 俯视（点击切换为 3D 透视）'
              : '当前：3D 透视（点击切换为 2D 俯视）'
          }
          onClick={() => onSetView(cameraView === 'top' ? 'perspective' : 'top')}
        >
          <Icon name={cameraView === 'top' ? 'map' : 'package'} />
        </button>
        <button type="button" aria-label="适应" title="适应场景范围" onClick={onFit}>
          <Icon name="screen-full" />
        </button>
        <button
          type="button"
          aria-label="跟随"
          aria-pressed={followCamera}
          title={followCamera ? '退出跟随' : '跟随选中器件（未选中时自动跟随动态刚体）'}
          onClick={onToggleFollow}
        >
          <Icon name="target" />
        </button>
      </div>
    </>
  );
}
