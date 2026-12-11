import type { Scene3DPath, Scene3DPathKind } from '@mica-js/document/scene-3d';

const MAGNETIC_STRENGTH_PRESETS: ReadonlyArray<{
  readonly label: string;
  readonly currentA: number;
}> = [
  { label: '弱', currentA: 0.5 },
  { label: '标准', currentA: 1.0 },
  { label: '强', currentA: 2.5 },
];

export function pathKindLabel(kind: Scene3DPathKind): string {
  if (kind === 'magnetic') return '电磁线';
  if (kind === 'tape') return '循迹线';
  return '围墙';
}

export function ScenePathPanel({
  path,
  disabled,
  onChange,
  onDelete,
  onDeselect,
}: {
  readonly path: Scene3DPath;
  readonly disabled: boolean;
  readonly onChange: (next: Scene3DPath) => void;
  readonly onDelete: () => void;
  readonly onDeselect: () => void;
}) {
  const isSmooth = path.smooth ?? path.kind !== 'wall';
  const isClosed = path.closed ?? false;
  const activeCurrentA = path.magnetic?.currentA ?? 1.0;

  const commitClamped = (raw: number, min: number, max: number): number | undefined => {
    if (!Number.isFinite(raw)) return undefined;
    return Math.max(min, Math.min(max, raw));
  };

  return (
    <>
      <label className="mica-scene3d-name">
        <span>名称</span>
        <input
          key={`${path.id}:${path.name ?? ''}`}
          type="text"
          aria-label="路径名称"
          defaultValue={path.name ?? ''}
          placeholder={pathKindLabel(path.kind)}
          disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.currentTarget.value = path.name ?? '';
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            const trimmed = event.currentTarget.value.trim();
            if (trimmed === (path.name ?? '')) {
              event.currentTarget.value = path.name ?? '';
              return;
            }
            if (trimmed === '') {
              const next = { ...path };
              delete (next as { name?: unknown }).name;
              onChange(next);
            } else {
              onChange({ ...path, name: trimmed });
            }
          }}
        />
      </label>

      <fieldset disabled={disabled}>
        <legend>{pathKindLabel(path.kind)}</legend>

        {path.kind === 'tape' && (
          <>
            <label className="mica-scene3d-property">
              <span>线宽 (mm)</span>
              <input
                type="number"
                step={2}
                min={4}
                max={200}
                key={`pw-${path.widthMm ?? 20}`}
                defaultValue={path.widthMm ?? 20}
                onBlur={(event) => {
                  const next = commitClamped(event.currentTarget.valueAsNumber, 4, 200);
                  if (next === undefined || next === (path.widthMm ?? 20)) {
                    event.currentTarget.value = String(path.widthMm ?? 20);
                    return;
                  }
                  onChange({ ...path, widthMm: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>
            <label className="mica-scene3d-property">
              <span>颜色</span>
              <input
                type="color"
                aria-label="路径颜色"
                value={path.color ?? '#18181b'}
                onChange={(event) => onChange({ ...path, color: event.currentTarget.value })}
              />
            </label>
          </>
        )}

        {path.kind === 'wall' && (
          <>
            <label className="mica-scene3d-property">
              <span>高度 (mm)</span>
              <input
                type="number"
                step={10}
                min={10}
                max={2000}
                key={`ph-${path.heightMm ?? 100}`}
                defaultValue={path.heightMm ?? 100}
                onBlur={(event) => {
                  const next = commitClamped(event.currentTarget.valueAsNumber, 10, 2000);
                  if (next === undefined || next === (path.heightMm ?? 100)) {
                    event.currentTarget.value = String(path.heightMm ?? 100);
                    return;
                  }
                  onChange({ ...path, heightMm: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>
            <label className="mica-scene3d-property">
              <span>厚度 (mm)</span>
              <input
                type="number"
                step={2}
                min={4}
                max={200}
                key={`pt-${path.thicknessMm ?? 12}`}
                defaultValue={path.thicknessMm ?? 12}
                onBlur={(event) => {
                  const next = commitClamped(event.currentTarget.valueAsNumber, 4, 200);
                  if (next === undefined || next === (path.thicknessMm ?? 12)) {
                    event.currentTarget.value = String(path.thicknessMm ?? 12);
                    return;
                  }
                  onChange({ ...path, thicknessMm: next });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </label>
            <label className="mica-scene3d-property">
              <span>颜色</span>
              <input
                type="color"
                aria-label="路径颜色"
                value={path.color ?? '#64748b'}
                onChange={(event) => onChange({ ...path, color: event.currentTarget.value })}
              />
            </label>
          </>
        )}

        <label className="mica-scene3d-property">
          <span>平滑弯道</span>
          <input
            type="checkbox"
            checked={isSmooth}
            onChange={(event) => onChange({ ...path, smooth: event.currentTarget.checked })}
          />
        </label>

        <label className="mica-scene3d-property">
          <span>闭合回路</span>
          <input
            type="checkbox"
            checked={isClosed}
            onChange={(event) => onChange({ ...path, closed: event.currentTarget.checked })}
          />
        </label>

        {path.kind === 'tape' && (
          <label className="mica-scene3d-property">
            <span>内置电磁线</span>
            <input
              type="checkbox"
              checked={path.magnetic !== undefined}
              onChange={(event) => {
                if (event.currentTarget.checked) {
                  onChange({ ...path, magnetic: { channel: 'ac', currentA: 1.0 } });
                } else {
                  const next = { ...path };
                  delete (next as { magnetic?: unknown }).magnetic;
                  onChange(next);
                }
              }}
            />
          </label>
        )}

        {(path.kind === 'magnetic' || path.magnetic !== undefined) && (
          <div className="mica-scene3d-pose">
            <span>信号强度</span>
            <div className="mica-scene3d-physics-presets">
              {MAGNETIC_STRENGTH_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={Math.abs(activeCurrentA - preset.currentA) < 0.05}
                  onClick={() =>
                    onChange({
                      ...path,
                      magnetic: {
                        channel: path.magnetic?.channel ?? 'ac',
                        currentA: preset.currentA,
                      },
                    })
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </fieldset>

      <p className="mica-scene3d-inspector-hint">拖动控制点调整 · 双击线段加点 · 双击控制点删点</p>

      <div className="mica-scene3d-actions">
        <button type="button" onClick={onDeselect}>
          取消选择
        </button>
        <button
          type="button"
          aria-keyshortcuts="Delete"
          title="删除 (Delete)"
          disabled={disabled}
          onClick={onDelete}
        >
          删除
        </button>
      </div>
    </>
  );
}
