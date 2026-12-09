import {
  DEFAULT_SCENE_3D_PHYSICS,
  resolveScene3DPhysics,
  type Scene3DPhysicsConfig,
} from '@mica-js/document/scene-3d';

const GRAVITY_PRESETS: ReadonlyArray<{
  readonly label: string;
  readonly value: readonly [number, number, number];
}> = [
  { label: '地球', value: [0, -9806.65, 0] },
  { label: '月球', value: [0, -1620, 0] },
  { label: '零重力', value: [0, 0, 0] },
];

const AXES = ['X', 'Y', 'Z'] as const;

export function ScenePhysicsPanel({
  physics,
  disabled,
  onChange,
}: {
  readonly physics: Scene3DPhysicsConfig | undefined;
  readonly disabled: boolean;
  readonly onChange: (next: Scene3DPhysicsConfig | undefined) => void;
}) {
  const resolved = resolveScene3DPhysics(physics);
  const enabled = physics !== undefined;

  const commitNumber = (raw: number, clampMin: number, clampMax: number): number | undefined => {
    if (!Number.isFinite(raw)) return undefined;
    return Math.max(clampMin, Math.min(clampMax, raw));
  };

  return (
    <>
      <p className="mica-scene3d-inspector-hint">点击器件查看属性，或在此配置场景物理</p>
      <fieldset disabled={disabled}>
        <legend>场景物理</legend>
        <label className="mica-scene3d-property">
          <span>启用物理仿真</span>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) =>
              onChange(event.currentTarget.checked ? DEFAULT_SCENE_3D_PHYSICS : undefined)
            }
          />
        </label>
        {enabled && (
          <>
            <div className="mica-scene3d-pose">
              <span>重力 (mm/s²)</span>
              <div className="mica-scene3d-physics-presets">
                {GRAVITY_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() =>
                      onChange({
                        ...resolved,
                        gravityMmS2: preset.value,
                      })
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <div>
                {AXES.map((axis, i) => (
                  <label key={axis}>
                    <span>{axis}</span>
                    <input
                      type="number"
                      step="any"
                      aria-label={`重力 ${axis}`}
                      key={resolved.gravityMmS2[i]}
                      defaultValue={Number(resolved.gravityMmS2[i]!.toFixed(2))}
                      onBlur={(event) => {
                        const val = event.currentTarget.valueAsNumber;
                        if (!Number.isFinite(val) || val === resolved.gravityMmS2[i]) {
                          event.currentTarget.value = String(
                            Number(resolved.gravityMmS2[i]!.toFixed(2)),
                          );
                          return;
                        }
                        const next: [number, number, number] = [...resolved.gravityMmS2];
                        next[i] = val;
                        onChange({ ...resolved, gravityMmS2: next });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') {
                          event.currentTarget.value = String(
                            Number(resolved.gravityMmS2[i]!.toFixed(2)),
                          );
                          event.currentTarget.blur();
                        }
                      }}
                    />
                  </label>
                ))}
              </div>
            </div>
            <label className="mica-scene3d-property">
              <span>步长 (ms)</span>
              <input
                type="number"
                step="0.1"
                min={0.1}
                max={20}
                key={resolved.stepMs}
                defaultValue={resolved.stepMs}
                onBlur={(event) => {
                  const next = commitNumber(event.currentTarget.valueAsNumber, 0.1, 20);
                  if (next === undefined || next === resolved.stepMs) {
                    event.currentTarget.value = String(resolved.stepMs);
                    return;
                  }
                  onChange({ ...resolved, stepMs: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>
            <label className="mica-scene3d-property">
              <span>子步数</span>
              <input
                type="number"
                step={1}
                min={1}
                max={16}
                key={resolved.substeps}
                defaultValue={resolved.substeps}
                onBlur={(event) => {
                  const raw = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(raw)) {
                    event.currentTarget.value = String(resolved.substeps);
                    return;
                  }
                  const next = Math.max(1, Math.min(16, Math.round(raw)));
                  if (next === resolved.substeps) {
                    event.currentTarget.value = String(resolved.substeps);
                    return;
                  }
                  onChange({ ...resolved, substeps: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>
            <label className="mica-scene3d-property">
              <span>启用地面</span>
              <input
                type="checkbox"
                checked={resolved.ground.enabled}
                onChange={(event) =>
                  onChange({
                    ...resolved,
                    ground: { ...resolved.ground, enabled: event.currentTarget.checked },
                  })
                }
              />
            </label>
            {resolved.ground.enabled && (
              <>
                <label className="mica-scene3d-property">
                  <span>地面高度 (mm)</span>
                  <input
                    type="number"
                    step="any"
                    key={resolved.ground.yMm}
                    defaultValue={resolved.ground.yMm}
                    onBlur={(event) => {
                      const val = event.currentTarget.valueAsNumber;
                      if (!Number.isFinite(val) || val === resolved.ground.yMm) {
                        event.currentTarget.value = String(resolved.ground.yMm);
                        return;
                      }
                      onChange({
                        ...resolved,
                        ground: { ...resolved.ground, yMm: val },
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </label>
                <label className="mica-scene3d-property">
                  <span>滑动摩擦</span>
                  <input
                    type="number"
                    step="0.05"
                    min={0}
                    key={resolved.ground.friction[0]}
                    defaultValue={resolved.ground.friction[0]}
                    onBlur={(event) => {
                      const next = commitNumber(
                        event.currentTarget.valueAsNumber,
                        0,
                        Number.POSITIVE_INFINITY,
                      );
                      if (next === undefined || next === resolved.ground.friction[0]) {
                        event.currentTarget.value = String(resolved.ground.friction[0]);
                        return;
                      }
                      onChange({
                        ...resolved,
                        ground: {
                          ...resolved.ground,
                          friction: [
                            next,
                            resolved.ground.friction[1],
                            resolved.ground.friction[2],
                          ],
                        },
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </label>
                <label className="mica-scene3d-property">
                  <span>恢复系数</span>
                  <input
                    type="number"
                    step="0.05"
                    min={0}
                    max={1}
                    key={resolved.ground.restitution}
                    defaultValue={resolved.ground.restitution}
                    onBlur={(event) => {
                      const next = commitNumber(event.currentTarget.valueAsNumber, 0, 1);
                      if (next === undefined || next === resolved.ground.restitution) {
                        event.currentTarget.value = String(resolved.ground.restitution);
                        return;
                      }
                      onChange({
                        ...resolved,
                        ground: { ...resolved.ground, restitution: next },
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </label>
              </>
            )}
          </>
        )}
      </fieldset>
    </>
  );
}
