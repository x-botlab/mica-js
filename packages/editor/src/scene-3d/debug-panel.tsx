import type { DebugOverlayLayers } from './debug-overlay';

export interface Scene3DSensorCapabilities {
  readonly hasAny: boolean;
  readonly hasRayArrays: boolean;
  readonly hasCameras: boolean;
  readonly hasMagnetic: boolean;
  readonly hasFieldsAndWelds: boolean;
  readonly hasBeaconsAndFt: boolean;
  readonly hasDynamicWelds: boolean;
  readonly hasBeaconReceivers: boolean;
  readonly hasForceTorque: boolean;
}

const BASE_DEBUG_LAYERS: ReadonlyArray<{
  readonly key: keyof DebugOverlayLayers;
  readonly label: string;
  readonly color: string;
}> = [
  { key: 'contacts', label: '接线锚点与采样', color: '#ffd57c' },
  { key: 'colliders', label: '碰撞体线框', color: '#7ee787' },
  { key: 'joints', label: '关节轴', color: '#ff7b72' },
  { key: 'com', label: '合并质心 (COM)', color: '#ffd166' },
  { key: 'contactForces', label: '接触法向力', color: '#ff5a36' },
];

export function SceneDebugPanel({
  debugLayers,
  sensorCaps,
  cameraPreviewEnabled,
  hasWrench,
  onChangeLayers,
  onChangeCameraPreview,
}: {
  readonly debugLayers: DebugOverlayLayers;
  readonly sensorCaps: Scene3DSensorCapabilities;
  readonly cameraPreviewEnabled: boolean;
  readonly hasWrench: boolean;
  readonly onChangeLayers: (updater: (current: DebugOverlayLayers) => DebugOverlayLayers) => void;
  readonly onChangeCameraPreview: (enabled: boolean) => void;
}) {
  const toggleLayer = (key: keyof DebugOverlayLayers, checked: boolean) => {
    onChangeLayers((current) => ({ ...current, [key]: checked }));
  };

  return (
    <>
      <div className="mica-scene3d-debug-layers">
        {BASE_DEBUG_LAYERS.map(({ key, label: text, color }) => (
          <label key={key} className="mica-scene3d-debug-layer">
            <input
              type="checkbox"
              checked={debugLayers[key] ?? true}
              onChange={(event) => toggleLayer(key, event.currentTarget.checked)}
            />
            <span className="mica-scene3d-debug-swatch" style={{ backgroundColor: color }} />
            <span>{text}</span>
          </label>
        ))}
      </div>
      {sensorCaps.hasAny && (
        <>
          <div className="mica-scene3d-debug-section-title">高阶传感器调试</div>
          <div className="mica-scene3d-debug-layers">
            {sensorCaps.hasRayArrays && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={debugLayers.rayArrays ?? true}
                  onChange={(event) => toggleLayer('rayArrays', event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#22d3ee' }}
                />
                <span>雷达射线与点云</span>
              </label>
            )}
            {sensorCaps.hasCameras && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={debugLayers.cameras ?? true}
                  onChange={(event) => toggleLayer('cameras', event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#a855f7' }}
                />
                <span>相机视锥</span>
              </label>
            )}
            {sensorCaps.hasMagnetic && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={debugLayers.magnetic ?? true}
                  onChange={(event) => toggleLayer('magnetic', event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#f59e0b' }}
                />
                <span>磁场与载流路径</span>
              </label>
            )}
            {sensorCaps.hasFieldsAndWelds && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={debugLayers.fieldsAndWelds ?? true}
                  onChange={(event) => toggleLayer('fieldsAndWelds', event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#f43f5e' }}
                />
                <span>标量场与吸盘</span>
              </label>
            )}
            {sensorCaps.hasBeaconsAndFt && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={debugLayers.beaconsAndFt ?? true}
                  onChange={(event) => toggleLayer('beaconsAndFt', event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#22c55e' }}
                />
                <span>信标与力传感</span>
              </label>
            )}
            {sensorCaps.hasCameras && (
              <label className="mica-scene3d-debug-layer">
                <input
                  type="checkbox"
                  checked={cameraPreviewEnabled}
                  onChange={(event) => onChangeCameraPreview(event.currentTarget.checked)}
                />
                <span
                  className="mica-scene3d-debug-swatch"
                  style={{ backgroundColor: '#ec4899' }}
                />
                <span>相机实时画面 (PiP)</span>
              </label>
            )}
          </div>
          {sensorCaps.hasCameras && (
            <p className="mica-scene3d-debug-note">
              勾选「相机实时画面」后，即使切换到检查器等侧栏也会在视口右下角保留预览窗。
            </p>
          )}
        </>
      )}
      {hasWrench && (
        <p className="mica-scene3d-debug-note">
          运行态切换到「推拽」模式后，左键点击轻推或拖拽车体可施加外力（右键旋转，中键平移）。
        </p>
      )}
    </>
  );
}
