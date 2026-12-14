import { useState, type ReactNode } from 'react';
import type { Scene3DDocument, Scene3DPath } from '@mica-js/document/scene-3d';
import type { DebugStopEvent } from '@mica-js/sdk/fused';
import { Icon } from '../workbench/parts/activity-bar';
import { pathKindLabel } from './path-panel';

export function ObjectTree({
  document,
  selected,
  selectedIds,
  selectedPathId,
  haltedInstances,
  label,
  select,
  selectPath,
  inspect,
}: {
  readonly document: Scene3DDocument;
  readonly selected: string | undefined;
  readonly selectedIds?: ReadonlySet<string> | undefined;
  readonly selectedPathId?: string | undefined;
  readonly haltedInstances?: ReadonlyMap<string, DebugStopEvent> | undefined;
  readonly label: (id: string) => string;
  readonly select: (id: string, additive?: boolean) => void;
  readonly selectPath?: ((id: string) => void) | undefined;
  readonly inspect: () => void;
}) {
  const { roots, children } = sceneHierarchy(document);
  const paths: readonly Scene3DPath[] = document.paths ?? [];

  function renderInstance(id: string): ReactNode {
    const name = label(id);
    const frames = children.get(id);
    return (
      <Branch
        key={id}
        name={name}
        expandable={frames !== undefined}
        row={
          <button
            type="button"
            className="mica-scene3d-row"
            aria-pressed={selectedIds !== undefined ? selectedIds.has(id) : selected === id}
            onClick={(event) => select(id, event.shiftKey)}
            onDoubleClick={inspect}
          >
            <Icon name="circuit-board" />
            {name}
            {haltedInstances?.has(id) && (
              <span className="mica-scene3d-halted-badge" title="内核已暂停">
                <Icon name="debug-pause" />
                已暂停
              </span>
            )}
          </button>
        }
      >
        {frames?.get(undefined)?.map(renderInstance)}
        {frames &&
          Array.from(frames, ([body, ids]) =>
            body === undefined ? null : (
              <Branch
                key={`body:${body}`}
                name={body}
                expandable
                row={
                  <span className="mica-scene3d-tree-frame" title="刚体">
                    <Icon name="symbol-structure" />
                    {body}
                  </span>
                }
              >
                {ids.map(renderInstance)}
              </Branch>
            ),
          )}
      </Branch>
    );
  }

  return (
    <ul className="mica-scene3d-tree" aria-label="场景层级">
      <Branch
        name="世界"
        expandable={roots.length > 0 || paths.length > 0}
        row={
          <span className="mica-scene3d-tree-frame" title="世界坐标系">
            <Icon name="globe" />
            世界
          </span>
        }
      >
        {roots.length === 0 && paths.length === 0 ? (
          <li>
            <span className="mica-scene3d-tree-empty">场景中没有器件</span>
          </li>
        ) : (
          <>
            {roots.map(renderInstance)}
            {paths.map((path, index) => {
              const title = path.name?.trim() || `${pathKindLabel(path.kind)} ${index + 1}`;
              return (
                <li key={`path:${path.id}`}>
                  <button
                    type="button"
                    className="mica-scene3d-row"
                    aria-pressed={selectedPathId === path.id}
                    onClick={() => selectPath?.(path.id)}
                    onDoubleClick={inspect}
                  >
                    <Icon name="edit" />
                    {title}
                  </button>
                </li>
              );
            })}
          </>
        )}
      </Branch>
    </ul>
  );
}

export function sceneHierarchy(document: Scene3DDocument) {
  const mounts = new Map(document.mounts.map((mount) => [mount.child, mount.parent]));
  const children = new Map<string, Map<string | undefined, string[]>>();
  const roots: string[] = [];
  for (const { id } of document.instances) {
    const parent = mounts.get(id);
    if (parent === undefined) {
      roots.push(id);
      continue;
    }
    let frames = children.get(parent.instance);
    if (frames === undefined) children.set(parent.instance, (frames = new Map()));
    const siblings = frames.get(parent.body);
    if (siblings === undefined) frames.set(parent.body, [id]);
    else siblings.push(id);
  }
  return { roots, children };
}

export function Branch({
  name,
  expandable,
  row,
  children,
}: {
  readonly name: string;
  readonly expandable: boolean;
  readonly row: ReactNode;
  readonly children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  return (
    <li>
      <div className="mica-scene3d-tree-row">
        {expandable ? (
          <button
            type="button"
            className="mica-scene3d-tree-toggle"
            aria-expanded={expanded}
            aria-label={`${expanded ? '折叠' : '展开'} ${name}`}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
          </button>
        ) : (
          <span className="mica-scene3d-tree-toggle" />
        )}
        {row}
      </div>
      {expandable && <ul hidden={!expanded}>{children}</ul>}
    </li>
  );
}
