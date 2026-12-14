import { useState } from 'react';

const messages = {
  starting: '仿真启动中…',
  stopping: '仿真停止中…',
  restarting: '仿真重启中…',
};

const segments = [
  ['M148 263 L499 90 L499 177 L231 308 Z', '0;0;0.105;0.73;0.87;0.96;1'],
  ['M532 90 L891 267 L805 309 L532 177 Z', '0;0.13;0.235;0.73;0.87;0.96;1'],
  [
    'M118 290 L465 469 L465 922 L118 738 Z M191 411 L191 691 L392 797 L392 515 Z',
    '0;0.26;0.365;0.73;0.87;0.96;1',
  ],
  [
    'M532 399 L604 362 L604 545 L905 395 L905 740 L532 934 Z M604 632 L604 808 L832 692 L832 518 Z',
    '0;0.39;0.495;0.73;0.87;0.96;1',
  ],
];

export function SimulationLoadingOverlay({ phase }: { phase: keyof typeof messages | undefined }) {
  const [displayed, setDisplayed] = useState(phase);
  if (phase !== undefined && phase !== displayed) setDisplayed(phase);
  if (displayed === undefined) return null;
  const leaving = phase === undefined;
  return (
    <div
      className="mica-wb-simulation-loading"
      role="status"
      aria-hidden={leaving}
      onAnimationEnd={(event) => {
        if (leaving && event.animationName === 'mica-simulation-out') setDisplayed(undefined);
      }}
    >
      <svg viewBox="0 0 1024 1024" width="72" height="72" fill="currentColor" aria-hidden="true">
        {segments.map(([path, keyTimes]) => (
          <path key={path} d={path} fillRule="evenodd" opacity="0">
            <animate
              attributeName="opacity"
              dur="3s"
              repeatCount="indefinite"
              values="0;0;1;1;1;0;0"
              keyTimes={keyTimes}
            />
          </path>
        ))}
      </svg>
      <span>{messages[displayed]}</span>
    </div>
  );
}
