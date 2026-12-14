import { Icon } from '../workbench/parts/activity-bar';
import type { Scene3DReplayMarker } from './types';

function markerLabelPrefix(kind: Scene3DReplayMarker['kind']): string {
  switch (kind) {
    case 'wrench':
      return '施力';
    case 'fault':
      return '故障';
    case 'invariant':
      return '断言';
    case 'event':
      return '事件';
  }
}

export function Scene3DReplayTimeline({
  durationMs,
  currentTimeMs,
  paused,
  busy,
  markers,
  replayMeta,
  onPause,
  onResume,
  onStep,
  onSeek,
}: {
  readonly durationMs: number;
  readonly currentTimeMs: number;
  readonly paused: boolean;
  readonly busy: boolean;
  readonly markers: readonly Scene3DReplayMarker[];
  readonly replayMeta?: {
    readonly outcome: 'passed' | 'failed';
    readonly failureMessage?: string;
  };
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onStep: (steps: number) => void;
  readonly onSeek: (timeMs: number) => void;
}) {
  const clamped = Math.max(0, Math.min(durationMs, currentTimeMs));
  const safeMax = durationMs > 0 ? durationMs : 1;

  return (
    <div className="mica-scene3d-mount mica-scene3d-timeline" role="region" aria-label="回放时间轴">
      <div className="mica-scene3d-timeline-row">
        <div className="mica-scene3d-timeline-controls">
          <button
            type="button"
            aria-label={paused ? '播放回放' : '暂停回放'}
            title={paused ? '播放' : '暂停'}
            disabled={busy}
            onClick={paused ? onResume : onPause}
          >
            <Icon name={paused ? 'debug-continue' : 'debug-pause'} />
          </button>
          <button
            type="button"
            aria-label="后退 1 步"
            title="后退 1 步（Shift+点击 后退 10 步）"
            disabled={busy}
            onClick={(event) => onStep(event.shiftKey ? -10 : -1)}
          >
            {'-1'}
          </button>
          <button
            type="button"
            aria-label="前进 1 步"
            title="前进 1 步（Shift+点击 前进 10 步）"
            disabled={busy}
            onClick={(event) => onStep(event.shiftKey ? 10 : 1)}
          >
            {'+1'}
          </button>
        </div>

        <div className="mica-scene3d-timeline-scrubber">
          <input
            type="range"
            aria-label="回放时间"
            min={0}
            max={safeMax}
            step="any"
            value={durationMs > 0 ? clamped : 0}
            disabled={busy || durationMs <= 0}
            onChange={(event) => onSeek(Number(event.target.value))}
          />
          {durationMs > 0 && markers.length > 0 && (
            <div className="mica-scene3d-timeline-ticks" aria-hidden="true">
              {markers.map((marker, idx) => {
                const pct = Math.max(0, Math.min(100, (marker.timeMs / durationMs) * 100));
                return (
                  <button
                    key={`${marker.timeMs}-${marker.kind}-${idx}`}
                    type="button"
                    tabIndex={-1}
                    className={`mica-scene3d-timeline-tick is-${marker.kind}`}
                    style={{ left: `${pct}%` }}
                    title={`${marker.timeMs.toFixed(1)} ms · ${markerLabelPrefix(marker.kind)}: ${marker.label}`}
                    onClick={() => onSeek(marker.timeMs)}
                  />
                );
              })}
            </div>
          )}
        </div>

        <span className="mica-scene3d-timeline-readout">
          {`${clamped.toFixed(1)} / ${durationMs.toFixed(1)} ms`}
        </span>

        {replayMeta !== undefined && (
          <span
            className={`mica-scene3d-timeline-outcome ${replayMeta.outcome === 'failed' ? 'is-failed' : 'is-passed'}`}
            title={replayMeta.failureMessage}
          >
            {replayMeta.outcome === 'failed' ? 'FAIL' : 'PASS'}
          </span>
        )}
      </div>

      {replayMeta?.outcome === 'failed' && replayMeta.failureMessage !== undefined && (
        <div className="mica-scene3d-timeline-failure" title={replayMeta.failureMessage}>
          {replayMeta.failureMessage}
        </div>
      )}

      {markers.length > 0 && (
        <div className="mica-scene3d-timeline-markers" aria-label="回放事件标记">
          {markers.slice(0, 12).map((marker, idx) => (
            <button
              key={`${marker.timeMs}-${marker.label}-${idx}`}
              type="button"
              className={`mica-scene3d-timeline-marker is-${marker.kind}`}
              title={`${marker.timeMs.toFixed(1)} ms · ${marker.label}`}
              disabled={busy}
              onClick={() => onSeek(marker.timeMs)}
            >
              {`${markerLabelPrefix(marker.kind)} ${marker.timeMs.toFixed(0)}ms · ${marker.label}`}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
