import { useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { SidebarPart } from '../workbench/parts/sidebar';
import type { Scene3DWorkbenchExtensionContext } from './types';

export function scenePanelLayout(width: number, height: number) {
  if (width <= 720 && width <= height) return 'sheet';
  if (width <= 720 || (width <= 960 && height <= 540)) return 'overlay';
  return 'inline';
}

export function useScenePanelLayout(root: RefObject<HTMLElement | null>) {
  const [layout, setLayout] = useState<ReturnType<typeof scenePanelLayout>>('inline');
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const update = () => setLayout(scenePanelLayout(element.clientWidth, element.clientHeight));
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, [root]);
  return layout;
}

export function SceneSidebar({
  layout,
  ...props
}: ComponentProps<typeof SidebarPart<Scene3DWorkbenchExtensionContext>> & {
  readonly layout: ReturnType<typeof scenePanelLayout>;
}) {
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<{ id: number; y: number; height: number } | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const label = expanded ? '恢复半屏' : '展开面板';
  return (
    <div className="mica-scene3d-sidebar" ref={panel} data-expanded={expanded}>
      {layout === 'sheet' && (
        <button
          type="button"
          className="mica-scene3d-grip"
          aria-label={label}
          title={label}
          aria-expanded={expanded}
          onClick={(event) => {
            if (event.detail === 0) setExpanded(!expanded);
          }}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || !panel.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              y: event.clientY,
              height: panel.current.offsetHeight,
            };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.id !== event.pointerId || !panel.current) return;
            panel.current.style.height = `${Math.max(0, start.height + start.y - event.clientY)}px`;
          }}
          onPointerUp={(event) => {
            const start = drag.current;
            if (start?.id !== event.pointerId) return;
            const delta = event.clientY - start.y;
            if (Math.abs(delta) < 6) setExpanded(!expanded);
            else if (delta < -32) setExpanded(true);
            else if (delta > 32) {
              if (expanded) setExpanded(false);
              else props.onClose();
            }
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.id !== event.pointerId) return;
            drag.current = undefined;
            panel.current?.style.removeProperty('height');
          }}
        />
      )}
      <SidebarPart {...props} placement={layout === 'overlay' ? 'overlay' : 'inline'} />
    </div>
  );
}
