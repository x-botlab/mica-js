import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Scene3DDocument, Scene3DMount } from '@mica-js/document/scene-3d';
import { Icon } from '../workbench/parts/activity-bar';
import { Branch, sceneHierarchy } from './object-tree';
import type { RenderScene } from './render-scene';

type Target = Scene3DMount['parent'];

export function FramePicker({
  title,
  rootLabel,
  document,
  scene,
  label,
  value,
  exclude,
  disabled,
  onSelect,
}: {
  readonly title: string;
  readonly rootLabel: string;
  readonly document: Scene3DDocument;
  readonly scene: RenderScene;
  readonly label: (id: string) => string;
  readonly value: Target | undefined;
  readonly exclude?: string;
  readonly disabled: boolean;
  readonly onSelect: (target: Target | undefined) => void;
}) {
  const id = useId();
  const anchor = `--frame-picker-${id.replace(/[^a-z0-9-]/gi, '')}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const { roots, children } = sceneHierarchy(document);

  useEffect(() => {
    const element = menu.current;
    if (element === null) return;
    const sync = () => setOpen(element.matches(':popover-open'));
    element.addEventListener('toggle', sync);
    sync();
    return () => element.removeEventListener('toggle', sync);
  }, []);

  function row(target: Target | undefined, name: string, icon: string) {
    const selected = value?.instance === target?.instance && value?.body === target?.body;
    return (
      <button
        type="button"
        className="mica-scene3d-row"
        aria-pressed={selected}
        title={name}
        disabled={disabled}
        onClick={() => {
          menu.current?.hidePopover();
          trigger.current?.focus();
          onSelect(target);
        }}
      >
        <Icon name={icon} />
        <span className="mica-scene3d-frame-label">{name}</span>
        {selected && <Icon name="check" />}
      </button>
    );
  }

  function instanceRow(instance: string): ReactNode {
    if (instance === exclude) return null;
    const name = label(instance);
    const frames = children.get(instance);
    const bodies = scene.placements.get(instance)?.bodies ?? [];
    const attached = frames?.get(undefined)?.filter((child) => child !== exclude) ?? [];
    return (
      <Branch
        key={instance}
        name={name}
        expandable={bodies.length > 0 || attached.length > 0}
        row={row({ instance }, name, 'circuit-board')}
      >
        {attached.map(instanceRow)}
        {bodies.map(({ id: body }) => {
          const mounted = frames?.get(body)?.filter((child) => child !== exclude) ?? [];
          return (
            <Branch
              key={body}
              name={body}
              expandable={mounted.length > 0}
              row={row({ instance, body }, body, 'symbol-structure')}
            >
              {mounted.map(instanceRow)}
            </Branch>
          );
        })}
      </Branch>
    );
  }

  const summary =
    value === undefined ? rootLabel : `${label(value.instance)} · ${value.body ?? '根节点'}`;
  return (
    <div
      className="mica-scene3d-frame-picker"
      style={{ '--frame-picker-anchor': anchor } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || menu.current?.matches(':popover-open') !== true) return;
        event.preventDefault();
        event.stopPropagation();
        menu.current.hidePopover();
        trigger.current?.focus();
      }}
    >
      <span>{title}</span>
      <button
        ref={trigger}
        type="button"
        className="mica-scene3d-frame-trigger"
        aria-label={`${title}：${summary}`}
        title={summary}
        aria-expanded={open}
        popoverTarget={id}
        disabled={disabled}
      >
        <span>{summary}</span>
        <Icon name="chevron-down" />
      </button>
      <div id={id} ref={menu} className="mica-scene3d-frame-menu" popover="auto">
        <ul className="mica-scene3d-tree" aria-label={title}>
          <Branch
            name={rootLabel}
            expandable={roots.some((root) => root !== exclude)}
            row={row(undefined, rootLabel, 'root-folder')}
          >
            {roots.map(instanceRow)}
          </Branch>
        </ul>
      </div>
    </div>
  );
}
