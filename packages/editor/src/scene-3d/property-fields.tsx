import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { DevicePropertyDescriptor, PropertyValue } from '@mica-js/document/fused';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { IAssetProvider, IDeviceDataProvider } from '../workbench/providers';
import { ResourceField } from '../workbench/views/program';
import { Icon } from '../workbench/parts/activity-bar';
import { AXES, fromRotationDegrees, rotationDegrees } from './editing';
import type { Scene3DWorkbenchOptions } from './types';

export function WireColorInput({
  wireId,
  color,
  disabled,
  onCommit,
}: {
  readonly wireId: string;
  readonly color: string | undefined;
  readonly disabled: boolean;
  readonly onCommit: (nextColor: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string>();
  const latest = useRef({ color, onCommit });
  latest.current = { color, onCommit };

  useLayoutEffect(() => {
    setDraft(undefined);
  }, [wireId, color]);

  useLayoutEffect(() => {
    const element = inputRef.current;
    if (element === null) return;
    const handleNativeChange = () => {
      const value = element.value;
      setDraft(undefined);
      if (value !== (latest.current.color ?? '#d9d9d9')) {
        latest.current.onCommit(value);
      }
    };
    element.addEventListener('change', handleNativeChange);
    return () => element.removeEventListener('change', handleNativeChange);
  }, []);

  const displayed = draft ?? color ?? '#d9d9d9';
  return (
    <label className="mica-scene3d-wire-color" title="导线颜色">
      <span>颜色</span>
      <input
        ref={inputRef}
        type="color"
        aria-label="导线颜色"
        value={displayed}
        disabled={disabled}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          if (draft !== undefined && draft !== (color ?? '#d9d9d9')) {
            const next = draft;
            setDraft(undefined);
            onCommit(next);
          }
        }}
      />
    </label>
  );
}

export function InspectorGroup({
  title,
  icon,
  status,
  children,
}: {
  readonly title: string;
  readonly icon: string;
  readonly status?: string;
  readonly children: ReactNode;
}) {
  return (
    <details className="mica-scene3d-group" open>
      <summary>
        <Icon name="chevron-right" />
        <Icon name={icon} />
        {title}
        {status && <span>{status}</span>}
      </summary>
      <div>{children}</div>
    </details>
  );
}

export function PoseFields({
  value,
  readOnly = false,
  disabled = false,
  onChange,
}: {
  readonly value: Scene3DPose;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (next: Scene3DPose) => void;
}) {
  const fields = (
    label: string,
    values: readonly [number, number, number],
    commit: (next: [number, number, number]) => void,
  ) => (
    <div className="mica-scene3d-pose">
      <span>{label}</span>
      <div>
        {AXES.map((axis, i) => (
          <label key={axis} data-axis={axis}>
            <span>{axis}</span>
            {readOnly ? (
              <output
                className="mica-scene3d-pose-value"
                aria-label={`${label} ${axis}`}
                title={values[i]!.toFixed(1)}
              >
                {values[i]!.toFixed(1)}
              </output>
            ) : (
              <ValueInput
                key={values[i]}
                numeric
                disabled={disabled}
                label={`${label} ${axis}`}
                value={Number(values[i]!.toFixed(3))}
                commit={(number) => {
                  const next: [number, number, number] = [...values];
                  next[i] = Number(number);
                  commit(next);
                }}
              />
            )}
          </label>
        ))}
      </div>
    </div>
  );
  return (
    <>
      {fields('位置 (mm)', value.positionMm, (positionMm) => onChange({ ...value, positionMm }))}
      {fields('旋转 (°)', rotationDegrees(value), (rotation) =>
        onChange({ ...value, orientation: fromRotationDegrees(rotation) }),
      )}
    </>
  );
}

export function ValueInput({
  numeric,
  disabled,
  label,
  value,
  commit,
}: {
  readonly numeric: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly value: number | string;
  readonly commit: (value: number | string) => void;
}) {
  return (
    <input
      type={numeric ? 'number' : 'text'}
      step={numeric ? 'any' : undefined}
      disabled={disabled}
      aria-label={label}
      defaultValue={value}
      onBlur={(event) => {
        const input = event.currentTarget;
        const parsed = numeric ? input.valueAsNumber : input.value;
        input.value = String(value);
        if (
          disabled ||
          parsed === value ||
          (typeof parsed === 'number' && !Number.isFinite(parsed))
        )
          return;
        commit(parsed);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape'))
          return;
        event.preventDefault();
        if (event.key === 'Escape') event.currentTarget.value = String(value);
        event.currentTarget.blur();
      }}
    />
  );
}

export function PropertyField({
  name,
  descriptor,
  value,
  overridden,
  disabled,
  deviceId,
  designator,
  packagePaths,
  assets,
  deviceData,
  programs,
  exclusiveAsset,
  validateResource,
  overwriteDisk,
  onOpenProject,
  onError,
  reset,
  commit,
  commitResource,
}: {
  readonly name: string;
  readonly descriptor: DevicePropertyDescriptor;
  readonly value: PropertyValue | undefined;
  readonly overridden: boolean;
  readonly disabled: boolean;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly designator: string | undefined;
  readonly packagePaths: readonly string[];
  readonly assets: IAssetProvider | undefined;
  readonly deviceData: IDeviceDataProvider | undefined;
  readonly programs: Scene3DWorkbenchOptions['programs'];
  readonly exclusiveAsset: (assetId: string | undefined) => string | undefined;
  readonly validateResource: (
    value: PropertyValue,
    signal: AbortSignal,
  ) => Promise<Uint8Array | undefined>;
  readonly overwriteDisk?: ((bytes: Uint8Array, signal: AbortSignal) => Promise<void>) | undefined;
  readonly onOpenProject: (id: string) => void;
  readonly onError: (cause: unknown) => void;
  readonly reset: () => void;
  readonly commit: (value: PropertyValue) => void;
  readonly commitResource: (value: PropertyValue, signal: AbortSignal) => Promise<void>;
}) {
  if (['program', 'image', 'binary', 'disk', 'firmware'].includes(descriptor.type)) {
    return (
      <ResourceField
        name={name}
        descriptor={descriptor}
        value={value}
        overridden={overridden}
        target={{
          deviceId,
          property: name,
          loader: descriptor.type === 'program' ? descriptor.loader! : 'memory',
        }}
        sources={programs}
        assets={assets}
        deviceData={deviceData}
        designator={designator}
        assetReplacement={exclusiveAsset}
        packagePaths={packagePaths}
        snapshot={undefined}
        disabled={disabled}
        set={commit}
        reset={reset}
        validate={validateResource}
        commit={commitResource}
        overwriteDisk={overwriteDisk}
        onOpenProject={onOpenProject}
        onError={onError}
      />
    );
  }
  const title = descriptor.title ?? name;
  const unit = descriptor.unit;
  const label =
    unit && !title.endsWith(`(${unit})`) && !title.endsWith(`（${unit}）`)
      ? `${title} (${unit})`
      : title;
  return (
    <label className="mica-scene3d-device-row">
      <span title={descriptor.description ?? name}>{label}</span>
      {descriptor.type === 'boolean' ? (
        <input
          type="checkbox"
          disabled={disabled}
          checked={value === true}
          onChange={(event) => commit(event.currentTarget.checked)}
        />
      ) : descriptor.type === 'enum' ? (
        <select
          disabled={disabled}
          value={String(value ?? '')}
          onChange={(event) => commit(event.currentTarget.value)}
        >
          {value === undefined && (
            <option value="" disabled>
              未设置
            </option>
          )}
          {descriptor.options?.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      ) : (
        <ValueInput
          key={String(value)}
          label={label}
          disabled={disabled}
          numeric={descriptor.type === 'number' || descriptor.type === 'integer'}
          value={typeof value === 'number' ? value : String(value ?? '')}
          commit={commit}
        />
      )}
    </label>
  );
}
