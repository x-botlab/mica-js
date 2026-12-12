import type { Scene3DConnection, Scene3DContactEndpoint } from '@mica-js/document/scene-3d';
import { WireColorInput } from './property-fields';

export function ScenePendingWirePanel({
  fromLabel,
  onCancel,
}: {
  readonly fromLabel: string;
  readonly onCancel: () => void;
}) {
  return (
    <>
      <fieldset className="mica-scene3d-wire-info">
        <legend>正在接线</legend>
        <div className="mica-scene3d-wire-row">
          <span>起点</span>
          <span>{fromLabel}</span>
        </div>
      </fieldset>
      <p className="mica-scene3d-inspector-hint">
        点击空白处落钉点，点击目标触点完成接线。
        <span className="mica-scene3d-key-hint">Esc 取消。</span>
      </p>
      <div className="mica-scene3d-actions">
        <button type="button" onClick={onCancel}>
          取消接线
        </button>
      </div>
    </>
  );
}

export function SceneWirePanel({
  wire,
  busy,
  formatEndpoint,
  onSetColor,
  onResetRoute,
  onDeselect,
  onDelete,
}: {
  readonly wire: Scene3DConnection;
  readonly busy: boolean;
  readonly formatEndpoint: (endpoint: Scene3DContactEndpoint) => string;
  readonly onSetColor: (wireId: string, color?: string) => void;
  readonly onResetRoute: (wireId: string) => void;
  readonly onDeselect: () => void;
  readonly onDelete: (wireId: string) => void;
}) {
  return (
    <>
      <fieldset className="mica-scene3d-wire-info">
        <legend>导线</legend>
        <div className="mica-scene3d-wire-row">
          <span>起点</span>
          <span>{formatEndpoint(wire.from)}</span>
        </div>
        <div className="mica-scene3d-wire-row">
          <span>终点</span>
          <span>{formatEndpoint(wire.to)}</span>
        </div>
        {(wire.waypoints?.length ?? 0) > 0 && (
          <div className="mica-scene3d-wire-row">
            <span>钉点</span>
            <span>{`${wire.waypoints!.length} 个`}</span>
          </div>
        )}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>外观</legend>
        <div className="mica-scene3d-wire-color-row">
          <WireColorInput
            wireId={wire.id}
            color={wire.color}
            disabled={busy}
            onCommit={(nextColor) => onSetColor(wire.id, nextColor)}
          />
          {wire.color !== undefined && (
            <button type="button" disabled={busy} onClick={() => onSetColor(wire.id)}>
              默认色
            </button>
          )}
        </div>
      </fieldset>
      <p className="mica-scene3d-inspector-hint">拖动钉点理线 · 双击钉点删除 · 双击导线加钉点</p>
      <div className="mica-scene3d-actions">
        {wire.waypoints !== undefined && wire.waypoints.length > 0 && (
          <button type="button" disabled={busy} onClick={() => onResetRoute(wire.id)}>
            自动布线
          </button>
        )}
        <button type="button" onClick={onDeselect}>
          取消选择
        </button>
        <button
          type="button"
          aria-keyshortcuts="Delete"
          title="删除 (Delete)"
          disabled={busy}
          onClick={() => onDelete(wire.id)}
        >
          删除
        </button>
      </div>
    </>
  );
}
