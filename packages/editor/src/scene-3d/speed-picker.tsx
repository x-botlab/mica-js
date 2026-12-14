import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../workbench/parts/activity-bar';

const BASE_SPEED_OPTIONS = [0.1, 0.25, 0.5, 1] as const;
const FAST_SPEED_OPTIONS = [2, 4, 8, 16] as const;

export function SpeedPicker({
  value,
  maxTimeScale,
  disabled,
  onSelect,
}: {
  readonly value: number;
  readonly maxTimeScale?: number;
  readonly disabled: boolean;
  readonly onSelect: (scale: number) => void;
}) {
  const speedOptions =
    maxTimeScale !== undefined && maxTimeScale > 1
      ? [...BASE_SPEED_OPTIONS, ...FAST_SPEED_OPTIONS.filter((option) => option <= maxTimeScale)]
      : [...BASE_SPEED_OPTIONS];
  const id = useId();
  const anchor = `--speed-picker-${id.replace(/[^a-z0-9-]/gi, '')}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const el = menuRef.current;
    if (el === null) return;
    const sync = () => setOpen(el.matches(':popover-open'));
    el.addEventListener('toggle', sync);
    sync();
    return () => el.removeEventListener('toggle', sync);
  }, []);

  return (
    <div
      className="mica-scene3d-speed-picker"
      style={{ '--speed-picker-anchor': anchor } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || menuRef.current?.matches(':popover-open') !== true) return;
        event.preventDefault();
        event.stopPropagation();
        menuRef.current.hidePopover();
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="mica-scene3d-speed-trigger"
        aria-label={`仿真倍速：${value}×`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="调整仿真时间倍速"
        popoverTarget={id}
        disabled={disabled}
      >
        <span>{`${value}×`}</span>
        <Icon name="chevron-down" />
      </button>
      <div
        id={id}
        ref={menuRef}
        popover="auto"
        role="menu"
        aria-label="仿真倍速"
        className="mica-scene3d-speed-menu"
      >
        {speedOptions.map((option) => {
          const checked = Math.abs(option - value) < 1e-6;
          return (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="mica-scene3d-speed-option"
              disabled={disabled}
              onClick={() => {
                menuRef.current?.hidePopover();
                triggerRef.current?.focus();
                onSelect(option);
              }}
            >
              <span>{`${option}×`}</span>
              {checked && <Icon name="check" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
