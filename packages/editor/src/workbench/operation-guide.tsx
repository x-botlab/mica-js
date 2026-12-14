import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { GuideDiagram, type DiagramKind } from './guide-diagram.js';

export interface GuideChapter {
  id: string;
  title: string;
  icon: string;
  diagram?: DiagramKind;
  rows: readonly { label: string; action: string; touch?: string | null }[];
}

interface GuideProps {
  chapters: readonly GuideChapter[];
  context: string;
  layout: 'desktop' | 'bottom' | 'side';
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function normalize(text: string) {
  return text.toLowerCase().replace(/[\s`+]/g, '');
}

export function guideResults(chapters: readonly GuideChapter[], query: string, touch: boolean) {
  const term = normalize(query);
  return chapters.flatMap((chapter) => {
    const rows = chapter.rows.flatMap(({ label, action, touch: gesture }) => {
      const instruction = touch && gesture !== undefined ? gesture : action;
      return instruction !== null && normalize(chapter.title + label + instruction).includes(term)
        ? [{ label, action: instruction }]
        : [];
    });
    return rows.length ? [{ ...chapter, rows }] : [];
  });
}

export function OperationGuide({ open, onOpenChange, ...props }: GuideProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const toggle = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || event.isComposing || event.defaultPrevented) return;
    const inField = target.matches('input,textarea,select') || target.isContentEditable;
    const escape = open && event.key === 'Escape' && (!inField || target.closest('.mica-guide'));
    if (!escape && (inField || event.key !== '?' || event.altKey || event.metaKey || event.ctrlKey))
      return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (open) trigger.current?.focus({ preventScroll: true });
    onOpenChange(!open);
  });
  useLayoutEffect(() => {
    const root = trigger.current?.closest<HTMLElement>('.mica-wb-shell');
    root?.addEventListener('keydown', toggle, true);
    return () => root?.removeEventListener('keydown', toggle, true);
  }, []);

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="mica-guide-trigger"
        aria-label="操作指南"
        title="操作指南 (?)"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-layout={props.layout}
        onKeyDown={(event) => {
          if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
        }}
        onClick={() => onOpenChange(!open)}
      >
        <span className="codicon codicon-question" aria-hidden="true" />
      </button>
      {open && (
        <GuidePanel
          {...props}
          id={id}
          close={() => {
            trigger.current?.focus({ preventScroll: true });
            onOpenChange(false);
          }}
          dismiss={() => onOpenChange(false)}
        />
      )}
    </>
  );
}

function GuidePanel({
  chapters,
  context,
  layout,
  id,
  close,
  dismiss,
}: Omit<GuideProps, 'open' | 'onOpenChange'> & {
  id: string;
  close: () => void;
  dismiss: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [pinned, setPinned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [chapter, setChapter] = useState(context);
  const [query, setQuery] = useState('');
  const desktop = layout === 'desktop';
  const bottom = layout === 'bottom';
  const [touch, setTouch] = useState(() => !desktop || matchMedia('(pointer: coarse)').matches);
  const results = guideResults(chapters, query, touch);
  const current = results.find((item) => item.id === chapter) ?? results[0];
  const searching = query.trim() !== '';
  const visible = searching ? results : current ? [current] : [];
  useLayoutEffect(() => {
    const active = panel.current?.querySelector<HTMLElement>('nav [aria-current="true"]');
    if (!active) return;
    const nav = active.parentElement!;
    nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2;
    nav.scrollTop = active.offsetTop - (nav.clientHeight - active.offsetHeight) / 2;
  }, [layout, current?.id, searching]);
  const outside = useEffectEvent((event: PointerEvent) => {
    if (
      desktop &&
      !pinned &&
      event.target instanceof Element &&
      !event.target.closest('.mica-guide, .mica-guide-trigger')
    )
      dismiss();
  });
  useLayoutEffect(() => {
    const element = panel.current!;
    element.focus({ preventScroll: true });
    const root = element.closest('.mica-wb-shell');
    root?.addEventListener('pointerdown', outside as EventListener, true);
    return () => root?.removeEventListener('pointerdown', outside as EventListener, true);
  }, []);

  return (
    <section
      id={id}
      ref={panel}
      className="mica-guide"
      role="dialog"
      aria-label="操作指南"
      tabIndex={-1}
      data-layout={layout}
      data-expanded={expanded}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header
        onPointerDown={(event) => {
          if (
            layout === 'side' ||
            event.button !== 0 ||
            (event.target as Element).closest('button')
          )
            return;
          const element = panel.current!;
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            left: element.offsetLeft,
            top: element.offsetTop,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!desktop || !start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const style = panel.current!.style;
          style.setProperty('--guide-x', `${start.left + event.clientX - start.x}px`);
          style.setProperty('--guide-y', `${start.top + event.clientY - start.y}px`);
        }}
        onPointerUp={(event) => {
          if (!bottom || !drag.current) return;
          const delta = event.clientY - drag.current.y;
          if (delta > 36 && !expanded) close();
          else if (Math.abs(delta) > 36) setExpanded(delta < 0);
          else if (Math.abs(delta) < 6) setExpanded(!expanded);
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <span className="codicon codicon-book" aria-hidden="true" />
        <strong>操作指南</strong>
        {desktop && (
          <button
            type="button"
            aria-label="固定操作指南"
            title={pinned ? '取消固定' : '固定操作指南'}
            aria-pressed={pinned}
            onClick={() => setPinned(!pinned)}
          >
            <span className={`codicon codicon-${pinned ? 'pinned' : 'pin'}`} />
          </button>
        )}
        {bottom && (
          <button
            type="button"
            aria-label={expanded ? '收起指南' : '展开指南'}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span className={`codicon codicon-chevron-${expanded ? 'down' : 'up'}`} />
          </button>
        )}
        <button type="button" title="关闭操作指南" aria-label="关闭操作指南" onClick={close}>
          <span className="codicon codicon-close" />
        </button>
      </header>
      <div className="mica-guide-search">
        <label>
          <span className="codicon codicon-search" aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索操作"
            placeholder={touch ? '搜索操作、手势' : '搜索操作、快捷键'}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          title={touch ? '切换为键鼠说明' : '切换为触屏说明'}
          onClick={() => setTouch(!touch)}
        >
          <span className={`codicon codicon-${touch ? 'device-mobile' : 'keyboard'}`} />
          {touch ? '触屏' : '键鼠'}
        </button>
      </div>
      <div className="mica-guide-body">
        <nav aria-label="指南分类">
          {guideResults(chapters, '', touch).map((item) => (
            <button
              type="button"
              key={item.id}
              aria-current={!searching && item.id === current?.id}
              onClick={() => {
                setChapter(item.id);
                setQuery('');
              }}
            >
              <span className={`codicon codicon-${item.icon}`} aria-hidden="true" />
              {item.title}
            </button>
          ))}
        </nav>
        <div className="mica-guide-results" key={`${query}:${chapter}:${touch}`}>
          {!visible.length && <p role="status">未找到相关操作</p>}
          {visible.map((item) => (
            <div key={item.id}>
              <h3>{item.title}</h3>
              {!searching && item.diagram && <GuideDiagram kind={item.diagram} touch={touch} />}
              <dl>
                {item.rows.map(({ label, action }) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      {action
                        .split('`')
                        .map((part, i) => (i % 2 ? <kbd key={i}>{part}</kbd> : part))}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
