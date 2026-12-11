import { useEffect, useId, useRef, useState, type DragEvent } from 'react';
import {
  DEFAULT_SCENE_3D_PHYSICS_ACCURACY,
  resolveScene3DPhysics,
  type Scene3DPhysicsConfig,
} from '@mica-js/document/scene-3d';
import { Icon } from '../fused/parts/activity-bar-part';
import type { IAssetProvider } from '../fused/providers';
import { ResourcePopover } from '../fused/views/program';

const GRAVITY_PRESETS: ReadonlyArray<{
  readonly label: string;
  readonly value: readonly [number, number, number];
}> = [
  { label: '地球', value: [0, -9806.65, 0] },
  { label: '月球', value: [0, -1620, 0] },
  { label: '零重力', value: [0, 0, 0] },
];

const GROUND_IMAGE_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'svg'] as const;

function isSameGravity(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean {
  return (
    Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01 && Math.abs(a[2] - b[2]) < 0.01
  );
}

export function ScenePhysicsPanel({
  physics,
  disabled,
  assets,
  previewUrl,
  assetReplacement,
  onAssetUpdated,
  onError,
  onChange,
}: {
  readonly physics: Scene3DPhysicsConfig | undefined;
  readonly disabled: boolean;
  readonly assets?: IAssetProvider | undefined;
  readonly previewUrl?: string | undefined;
  readonly assetReplacement?: ((assetId: string | undefined) => string | undefined) | undefined;
  readonly onAssetUpdated?: (() => void) | undefined;
  readonly onError?: ((cause: unknown) => void) | undefined;
  readonly onChange: (next: Scene3DPhysicsConfig | undefined) => void;
}) {
  const accuracy = physics?.accuracy ?? DEFAULT_SCENE_3D_PHYSICS_ACCURACY;
  const resolved = {
    ...resolveScene3DPhysics(physics),
    ...(physics?.accuracy === undefined ? {} : { accuracy: physics.accuracy }),
  };
  const tex = resolved.ground.texture;
  const menuId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef<AbortController | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  useEffect(() => () => pendingRef.current?.abort(), []);
  useEffect(() => {
    setMenuOpen(false);
  }, [disabled, tex?.assetId, tex?.src]);

  const commitNumber = (raw: number, clampMin: number, clampMax: number): number | undefined => {
    if (!Number.isFinite(raw)) return undefined;
    return Math.max(clampMin, Math.min(clampMax, raw));
  };

  const runAssetAction = async (task: (signal: AbortSignal) => Promise<void>) => {
    if (disabled || uploading) return;
    pendingRef.current?.abort();
    const controller = new AbortController();
    pendingRef.current = controller;
    setMenuOpen(false);
    setUploading(true);
    try {
      await task(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) onError?.(cause);
    } finally {
      if (!controller.signal.aborted) setUploading(false);
    }
  };

  const canUpload = !disabled && assets?.upload !== undefined;
  const acceptsDrop = (event: DragEvent<HTMLDivElement>): boolean =>
    canUpload && event.dataTransfer.types.includes('Files');

  const handleUpload = (file: File) => {
    if (!canUpload || assets?.upload === undefined) return;
    void runAssetAction(async (signal) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      signal.throwIfAborted();
      const sizeMm = await measureImageBytes(bytes, file.name);
      signal.throwIfAborted();
      const prevTex = resolved.ground.texture;
      const asset = await assets.upload!({
        kind: 'image',
        formats: [...GROUND_IMAGE_FORMATS],
        designator: undefined,
        property: 'groundTexture',
        name: file.name,
        bytes,
        replace: assetReplacement?.(prevTex?.assetId),
        signal,
      });
      if (asset === undefined || signal.aborted) return;
      onAssetUpdated?.();
      onChange({
        ...resolved,
        ground: {
          ...resolved.ground,
          enabled: true,
          texture: {
            assetId: asset.id,
            name: asset.name,
            sizeMm,
            repeat: prevTex?.repeat ?? false,
          },
        },
      });
    });
  };

  const handleSelectAsset = () => {
    if (assets === undefined) return;
    void runAssetAction(async (signal) => {
      const asset = await assets.select({
        kind: 'image',
        formats: [...GROUND_IMAGE_FORMATS],
        signal,
      });
      if (asset === undefined || signal.aborted) return;
      const bytes = await assets.read(asset.id, signal);
      signal.throwIfAborted();
      const sizeMm = await measureImageBytes(bytes, asset.name);
      signal.throwIfAborted();
      const prevTex = resolved.ground.texture;
      onChange({
        ...resolved,
        ground: {
          ...resolved.ground,
          enabled: true,
          texture: {
            assetId: asset.id,
            name: asset.name,
            sizeMm,
            repeat: prevTex?.repeat ?? false,
          },
        },
      });
    });
  };

  const showGroundImage = assets !== undefined || tex !== undefined;
  const displayName = tex === undefined ? undefined : (tex.name ?? tex.assetId ?? tex.src);

  return (
    <fieldset disabled={disabled || uploading}>
      <legend>场景设置</legend>
      <label className="mica-scene3d-property">
        <span>仿真精度</span>
        <select
          value={accuracy}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value === 'fast' || value === 'precise') onChange({ ...physics, accuracy: value });
          }}
        >
          <option value="fast">快速</option>
          <option value="precise">精确</option>
        </select>
      </label>
      <div className="mica-scene3d-pose">
        <span>重力</span>
        <div className="mica-scene3d-physics-presets">
          {GRAVITY_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              aria-pressed={isSameGravity(resolved.gravityMmS2, preset.value)}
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
      </div>
      <label className="mica-scene3d-property">
        <span>地面摩擦</span>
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
                friction: [next, resolved.ground.friction[1], resolved.ground.friction[2]],
              },
            });
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
      </label>
      <label className="mica-scene3d-property">
        <span>地面弹性</span>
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
      {showGroundImage && (
        <>
          <div
            className={`mica-wb-property mica-wb-resource-field${dragging ? ' is-drop-target' : ''}`}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && menuOpen) {
                setMenuOpen(false);
                menuButtonRef.current?.focus();
              }
            }}
            onDragEnter={(event) => {
              if (!acceptsDrop(event)) return;
              event.preventDefault();
              setDragging(true);
            }}
            onDragOver={(event) => {
              if (!acceptsDrop(event)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (!canUpload) return;
              const file = event.dataTransfer.files[0];
              if (file !== undefined) handleUpload(file);
            }}
          >
            <label>地面图片</label>
            <div className="mica-wb-property-control">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                disabled={!canUpload}
                aria-label={tex === undefined ? '上传图片' : '上传替换当前图片'}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file !== undefined) handleUpload(file);
                }}
              />
              {dragging && (
                <span className="mica-wb-resource-drop">
                  {tex === undefined ? '松开以上传图片' : '松开以替换当前图片'}
                </span>
              )}
              <div className="mica-wb-program-control">
                <div className="mica-wb-resource-control">
                  {previewUrl && (
                    <img className="mica-wb-resource-preview" src={previewUrl} alt="地面贴图预览" />
                  )}
                  <div className="mica-wb-resource-summary">
                    {tex?.assetId !== undefined && (
                      <span className="mica-wb-resource-source" title="资产库" aria-label="资产库">
                        <Icon name="cloud" />
                      </span>
                    )}
                    <span className="mica-wb-resource-name" title={displayName}>
                      {displayName ?? (canUpload ? '未设置 · 可拖入文件' : '未设置')}
                    </span>
                  </div>
                  <button
                    ref={menuButtonRef}
                    type="button"
                    className="mica-wb-resource-action"
                    aria-label={`${tex === undefined ? '选择' : '更换'}地面图片`}
                    title={`${tex === undefined ? '选择' : '更换'}来源`}
                    aria-controls={menuId}
                    aria-expanded={menuOpen}
                    disabled={disabled || uploading}
                    onClick={() => setMenuOpen((prev) => !prev)}
                  >
                    <Icon name="chevron-down" />
                  </button>
                </div>
                <ResourcePopover
                  id={menuId}
                  anchor={menuButtonRef}
                  open={menuOpen}
                  onClose={() => setMenuOpen(false)}
                  className="mica-wb-resource-menu"
                  label="地面图片来源"
                >
                  {canUpload && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setMenuOpen(false);
                        fileInputRef.current?.click();
                      }}
                    >
                      {tex === undefined ? '上传图片…' : '上传替换当前图片…'}
                    </button>
                  )}
                  {assets !== undefined && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        handleSelectAsset();
                      }}
                    >
                      从资产库选择…
                    </button>
                  )}
                  {tex !== undefined && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        const { enabled, yMm, friction, restitution } = resolved.ground;
                        onChange({
                          ...resolved,
                          ground: { enabled, yMm, friction, restitution },
                        });
                      }}
                    >
                      清除
                    </button>
                  )}
                </ResourcePopover>
              </div>
            </div>
          </div>
          {tex !== undefined && (
            <label className="mica-scene3d-property">
              <span>平铺重复</span>
              <input
                type="checkbox"
                checked={tex.repeat}
                onChange={(event) => {
                  onChange({
                    ...resolved,
                    ground: {
                      ...resolved.ground,
                      texture: { ...tex, repeat: event.currentTarget.checked },
                    },
                  });
                }}
              />
            </label>
          )}
        </>
      )}
    </fieldset>
  );
}

async function measureImageBytes(
  bytes: Uint8Array,
  name?: string,
): Promise<readonly [number, number]> {
  const lower = name?.toLowerCase();
  const type = lower?.endsWith('.svg')
    ? 'image/svg+xml'
    : lower?.endsWith('.jpg') || lower?.endsWith('.jpeg')
      ? 'image/jpeg'
      : lower?.endsWith('.webp')
        ? 'image/webp'
        : lower?.endsWith('.gif')
          ? 'image/gif'
          : 'image/png';
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('无法解析地面图片'));
      element.src = url;
    });
    return [
      Math.max(10, Math.min(100_000, Math.round(img.naturalWidth))),
      Math.max(10, Math.min(100_000, Math.round(img.naturalHeight))),
    ];
  } finally {
    URL.revokeObjectURL(url);
  }
}
