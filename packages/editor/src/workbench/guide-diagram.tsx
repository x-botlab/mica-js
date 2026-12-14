import { useLayoutEffect, useRef, useState } from 'react';

const captions = {
  wire: '点起点，添加折点，再点目标触点',
  path: '依次落点，回到起点闭合',
  pan: '拖动空白处，平移画布',
  view: '平移视角，保持器件间距',
  move: '拖动器件到新位置',
  axis: '拖动轴柄，沿轴移动',
  place: '点目标位置，放置器件',
  mount: '点目标表面，放置器件',
  select: '点选器件，显示选中轮廓',
  label: '点导线，放置网标',
  run: '按住按钮，观察指示灯',
  upright: '选“扶正”，点倒下的车身',
};
export type DiagramKind = keyof typeof captions;
const duration = 5;
const cycle = { dur: `${duration}s`, repeatCount: 'indefinite' };
const surface = 'var(--mica-panel)';
const muted = 'var(--mica-muted)';

function Pointer({ touch }: { touch: boolean }) {
  return touch ? (
    <circle r="9" fill="currentColor" fillOpacity=".25" stroke="currentColor" strokeWidth="2" />
  ) : (
    <path
      d="M0 0L4 17L8 11L15 10Z"
      fill="var(--mica-text)"
      stroke="var(--mica-bg)"
      strokeWidth="1.5"
    />
  );
}

function Tap({ at }: { at: number }) {
  const keyTimes = `0;${at};${at + 0.025};${at + 0.105};1`;
  return (
    <circle fill="none" stroke="currentColor" strokeWidth="2" opacity="0">
      <animate {...cycle} attributeName="r" keyTimes={keyTimes} values="3;3;7;17;17" />
      <animate {...cycle} attributeName="opacity" keyTimes={keyTimes} values="0;0;1;0;0" />
    </circle>
  );
}

function Route({ wire, touch }: { wire: boolean; touch: boolean }) {
  const points = wire
    ? [
        [58, 27],
        [137, 27],
        [137, 64],
        [222, 64],
      ]
    : [
        [57, 66],
        [98, 22],
        [188, 22],
        [224, 66],
        [57, 66],
      ];
  const times = points.map((_, i) => 0.07 + (0.7 * i) / (points.length - 1));
  const stops = points.flatMap((p) => [p, p]);
  return (
    <>
      {wire &&
        [10, 222].map((x) => (
          <g key={x} transform={`translate(${x} 12)`}>
            <rect width="48" height="68" rx="5" fill={surface} stroke={muted} />
            <path
              d="M13 26H35V42H13Z M17 22V26M24 22V26M31 22V26M17 42V46M24 42V46M31 42V46"
              fill="none"
              stroke={muted}
            />
          </g>
        ))}
      <polyline points={points.join(' ')} fill="none" stroke={muted} strokeDasharray="4 4" />
      {points.map(([x, y], i) => {
        const next = points[i + 1];
        const at = times[i]!;
        return (
          <g key={i}>
            {next && (
              <line
                x1={x}
                y1={y}
                x2={next[0]}
                y2={next[1]}
                stroke="currentColor"
                strokeWidth="2.5"
                pathLength="1"
                strokeDasharray="1"
              >
                <animate
                  {...cycle}
                  attributeName="stroke-dashoffset"
                  keyTimes={`0;${at + 0.06};${times[i + 1]};1`}
                  values="1;1;0;0"
                />
              </line>
            )}
            <g transform={`translate(${x} ${y})`}>
              <circle r="4" stroke="currentColor" strokeWidth="2" fill={surface}>
                <animate
                  {...cycle}
                  attributeName="fill"
                  keyTimes={`0;${at};1`}
                  calcMode="discrete"
                  values={`${surface};currentColor;currentColor`}
                />
              </circle>
              <Tap at={at} />
            </g>
          </g>
        );
      })}
      <g>
        <animateTransform
          {...cycle}
          attributeName="transform"
          type="translate"
          keyTimes={[0, ...times.flatMap((t) => [t, t + 0.06]), 1].join(';')}
          values={[points[0], ...stops, points.at(-1)].join(';')}
        />
        <Pointer touch={touch} />
      </g>
    </>
  );
}

function Device({ solid }: { solid: boolean }) {
  return solid ? (
    <g stroke="currentColor" strokeLinejoin="round" fill={surface}>
      <path d="M-26 -10L0 -23L26 -10V14L0 27L-26 14Z" />
      <path d="M-26 -10L0 3V27L-26 14Z" fill="currentColor" fillOpacity=".24" />
      <path d="M0 3L26 -10V14L0 27Z" fill="currentColor" fillOpacity=".1" />
      <path d="M-11 -10L0 -16L11 -10L0 -4Z" fill="currentColor" />
    </g>
  ) : (
    <g stroke="currentColor" fill={surface}>
      <path d="M-30 -10H30M-30 0H30M-30 10H30" strokeWidth="3" />
      <rect x="-21" y="-19" width="42" height="38" rx="4" />
      <circle cx="-13" cy="-11" r="2" fill="currentColor" />
      <text x="0" y="5" textAnchor="middle" stroke="none" fill="currentColor">
        U1
      </text>
    </g>
  );
}

function Demo({ kind, touch }: { kind: DiagramKind; touch: boolean }) {
  if (kind === 'wire' || kind === 'path') return <Route wire={kind === 'wire'} touch={touch} />;
  if (kind === 'upright')
    return (
      <>
        <path d="M53 80H227" stroke={muted} />
        <g>
          <animateTransform
            {...cycle}
            attributeName="transform"
            type="translate"
            keyTimes="0;.2;.4;.6;.78;1"
            values="140 65;140 65;140 36;140 36;140 52;140 52"
          />
          <g>
            <animateTransform
              {...cycle}
              attributeName="transform"
              type="rotate"
              keyTimes="0;.32;.58;1"
              values="90;90;0;0"
            />
            <rect
              x="-15"
              y="-24"
              width="30"
              height="44"
              rx="5"
              fill={surface}
              stroke="currentColor"
            />
            <path d="M-8 -15H8V-8H-8Z" fill="currentColor" />
            <circle cy="17" r="11" fill={surface} stroke="currentColor" strokeWidth="2" />
          </g>
          <g stroke="#4ade80" strokeWidth="2" fill="none">
            <animate
              {...cycle}
              attributeName="opacity"
              calcMode="discrete"
              keyTimes="0;.2;.78;1"
              values="0;1;0;0"
            />
            <rect x="-34" y="-30" width="68" height="62" rx="3" />
            <path d="M49 13V-14M42 -7L49 -14L56 -7" />
          </g>
        </g>
        <g transform="translate(146 64)">
          <Tap at={0.18} />
          <Pointer touch={touch} />
        </g>
      </>
    );
  if (kind === 'run')
    return (
      <g transform="translate(80 44)">
        <path d="M0 0H120" stroke={muted} strokeWidth="2" />
        <rect x="-22" y="-22" width="44" height="44" rx="6" fill={surface} stroke={muted} />
        <circle r="14" fill="currentColor">
          <animateTransform
            {...cycle}
            attributeName="transform"
            type="scale"
            keyTimes="0;.18;.22;.7;.74;1"
            values="1;1;.8;.8;1;1"
          />
        </circle>
        <circle cx="120" r="14" stroke={muted} fill={surface} />
        <g fill="#39c984">
          <animate
            {...cycle}
            attributeName="opacity"
            keyTimes="0;.2;.72;1"
            values="0;1;0;0"
            calcMode="discrete"
          />
          <circle cx="120" r="22" opacity=".18" />
          <circle cx="120" r="13" />
        </g>
        <Tap at={0.18} />
        <Pointer touch={touch} />
      </g>
    );
  const pan = kind === 'view' || kind === 'pan';
  const drag = pan || kind === 'move' || kind === 'axis';
  const solid = ['view', 'axis', 'mount', 'select'].includes(kind);
  const axis = kind === 'axis';
  const travel = { keyTimes: '0;.2;.68;1', values: '0 0;0 0;88 0;88 0' };
  return (
    <>
      {kind === 'label' && <path d="M30 56H250" stroke={muted} strokeWidth="2" />}
      {drag ? (
        <g transform={`translate(${pan ? 63 : 90} 46)`}>
          {!pan && (
            <g opacity=".3">
              <Device solid={solid} />
              <path d="M32 0H85" stroke="currentColor" strokeDasharray="3 3" />
            </g>
          )}
          <g>
            <animateTransform {...cycle} attributeName="transform" type="translate" {...travel} />
            <Device solid={solid} />
            {pan && (
              <g transform="translate(84 0)">
                <Device solid={solid} />
              </g>
            )}
            {axis && (
              <path d="M0 0H47M39 -6L48 0L39 6" stroke="#e76b62" strokeWidth="3" fill="none" />
            )}
          </g>
        </g>
      ) : (
        <g transform="translate(140 46)">
          {kind === 'select' && <Device solid />}
          {kind === 'mount' && <path d="M-70 15L0 -15L70 15L0 44Z" stroke={muted} fill="none" />}
          <g>
            <animate
              {...cycle}
              attributeName="opacity"
              keyTimes="0;.5;.54;1"
              values={`.15;.15;1;1`}
            />
            {kind === 'select' ? (
              <rect
                x="-33"
                y="-29"
                width="66"
                height="62"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeDasharray="5 3"
              />
            ) : kind === 'label' ? (
              <g stroke="currentColor">
                <path d="M0 10V-6H48" fill="none" />
                <circle cy="10" r="4" fill="currentColor" />
                <text x="4" y="-12" stroke="none" fill="currentColor">
                  DATA
                </text>
              </g>
            ) : (
              <Device solid={solid} />
            )}
          </g>
        </g>
      )}
      <g
        transform={`translate(${drag ? (pan ? 105 : axis ? 135 : 90) : 140} ${kind === 'label' ? 56 : 46})`}
      >
        <g>
          <animateTransform
            {...cycle}
            attributeName="transform"
            type="translate"
            {...(drag ? travel : { keyTimes: '0;.12;.5;1', values: '-85 15;-85 15;0 0;0 0' })}
          />
          <Tap at={drag ? 0.17 : 0.5} />
          <Pointer touch={touch} />
          {touch && kind === 'view' && (
            <g transform="translate(0 -24)">
              <Pointer touch />
            </g>
          )}
        </g>
      </g>
    </>
  );
}

export function GuideDiagram({ kind, touch }: { kind: DiagramKind; touch: boolean }) {
  const svg = useRef<SVGSVGElement>(null);
  const [paused, setPaused] = useState(false);
  useLayoutEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const respectMotion = () => {
      if (!media.matches) return;
      svg.current!.pauseAnimations();
      svg.current!.setCurrentTime(duration * 0.89);
      setPaused(true);
    };
    respectMotion();
    media.addEventListener('change', respectMotion);
    return () => media.removeEventListener('change', respectMotion);
  }, []);
  const title =
    kind === 'pan' && !touch
      ? '按住中键拖动，平移画布'
      : kind === 'view'
        ? touch
          ? '双指同向拖动，平移视角'
          : '按住中键拖动，平移视角'
        : captions[kind];
  const toggle = paused ? '播放演示' : '暂停演示';
  return (
    <figure className="mica-guide-demo">
      <svg
        ref={svg}
        className="mica-guide-diagram"
        viewBox="0 0 280 92"
        role="img"
        aria-label={title}
      >
        <Demo kind={kind} touch={touch} />
      </svg>
      <figcaption>
        {title}
        <button
          type="button"
          title={toggle}
          aria-label={toggle}
          onClick={() => {
            if (paused) svg.current!.unpauseAnimations();
            else svg.current!.pauseAnimations();
            setPaused(!paused);
          }}
        >
          <span className={`codicon codicon-${paused ? 'play' : 'debug-pause'}`} />
        </button>
        <button
          type="button"
          title="重播演示"
          aria-label="重播演示"
          onClick={() => {
            svg.current!.setCurrentTime(0);
            svg.current!.unpauseAnimations();
            setPaused(false);
          }}
        >
          <span className="codicon codicon-refresh" />
        </button>
      </figcaption>
    </figure>
  );
}
