import { Emitter } from '@mica-js/core/lifecycle';
import {
  findReplayElectricalSnapshot,
  findReplaySensorDebugSnapshot,
  interpolateReplayPoseFrame,
  parseScene3DReplayBundle,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorldPoseFrame,
  type Scene3DElectricalSnapshot,
  type Scene3DReplayBundle,
} from '@mica-js/sdk/view3d';
import type { Scene3DRun } from './types';

export interface Scene3DReplayRunOptions {
  readonly autoPlay?: boolean;
  readonly tickIntervalMs?: number;
  readonly now?: () => number;
}

function hasActiveSensorDebug(req: PhysicsSensorDebugRequest | undefined): boolean {
  return (
    req !== undefined &&
    Boolean(
      req.rayArrays ||
      req.dynamicWelds ||
      req.beacons ||
      req.forceTorque ||
      (req.cameras?.length ?? 0) > 0,
    )
  );
}

/**
 * Adapts a `Scene3DReplayBundle` (RFC 0035 v1) to the workbench `Scene3DRun` contract so the
 * read-only 3D workbench can scrub, step, play back, and inspect recorded trajectories.
 */
export function createScene3DReplayRun(
  input: Scene3DReplayBundle | string,
  options: Scene3DReplayRunOptions = {},
): Scene3DRun {
  const bundle = parseScene3DReplayBundle(input);
  const durationMs = bundle.meta.durationMs;
  const bodyOrder = bundle.bodyOrder.map((ref) => ({ ...ref }));
  const markers = (bundle.markers ?? []).map((marker) => ({ ...marker }));
  const nowFn = options.now ?? (() => performance.now());

  const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
  const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
  const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
  const pausedEmitter = new Emitter<boolean>();

  let currentTimeMs = 0;
  let timeScale = 1;
  let paused = options.autoPlay === false || durationMs === 0;
  let debugTelemetry = true;
  let electricalProbe = true;
  let sensorDebugWanted: PhysicsSensorDebugRequest | undefined;
  let disposed = false;

  let rafHandle: number | undefined;
  let intervalHandle: ReturnType<typeof setInterval> | undefined;
  let lastWallMs = nowFn();

  const stopTimer = () => {
    if (rafHandle !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafHandle);
      rafHandle = undefined;
    }
    if (intervalHandle !== undefined) {
      clearInterval(intervalHandle);
      intervalHandle = undefined;
    }
  };

  const emitAt = (targetMs: number, forceSnapshots = true) => {
    if (disposed) return;
    currentTimeMs = Number.isFinite(targetMs) ? Math.max(0, Math.min(durationMs, targetMs)) : 0;
    const interpolated = interpolateReplayPoseFrame(bundle, currentTimeMs);
    const poseFrame: PhysicsWorldPoseFrame = debugTelemetry
      ? interpolated
      : {
          bodyPoses: interpolated.bodyPoses,
          ...(interpolated.bodyFlags === undefined ? {} : { bodyFlags: interpolated.bodyFlags }),
          ...(interpolated.simTimeMs === undefined ? {} : { simTimeMs: interpolated.simTimeMs }),
        };
    poseEmitter.fire(poseFrame);

    const elec = findReplayElectricalSnapshot(bundle, currentTimeMs);
    if (elec !== undefined && (electricalProbe || elec.faults.length > 0 || forceSnapshots)) {
      electricalEmitter.fire(elec);
    }

    if (hasActiveSensorDebug(sensorDebugWanted) || forceSnapshots) {
      const sdbg = findReplaySensorDebugSnapshot(bundle, currentTimeMs);
      if (sdbg !== undefined) {
        sensorDebugEmitter.fire(sdbg);
      }
    }
  };

  const setPausedState = (nextPaused: boolean) => {
    if (paused === nextPaused) return;
    paused = nextPaused;
    if (nextPaused) stopTimer();
    pausedEmitter.fire(nextPaused);
  };

  const advanceTick = () => {
    if (disposed || paused) {
      stopTimer();
      return;
    }
    const wallNow = nowFn();
    const elapsedWallMs = Math.max(0, wallNow - lastWallMs);
    lastWallMs = wallNow;
    const nextMs = currentTimeMs + elapsedWallMs * timeScale;
    if (nextMs >= durationMs) {
      emitAt(durationMs, true);
      setPausedState(true);
      return;
    }
    emitAt(nextMs, true);
  };

  const startTimer = () => {
    stopTimer();
    if (disposed || paused) return;
    lastWallMs = nowFn();
    if (options.tickIntervalMs === undefined && typeof requestAnimationFrame === 'function') {
      const frameLoop = () => {
        if (disposed || paused) {
          rafHandle = undefined;
          return;
        }
        advanceTick();
        if (!disposed && !paused) {
          rafHandle = requestAnimationFrame(frameLoop);
        }
      };
      rafHandle = requestAnimationFrame(frameLoop);
      return;
    }
    const ms = Math.max(4, options.tickIntervalMs ?? 16);
    intervalHandle = setInterval(advanceTick, ms);
  };

  if (!paused) {
    startTimer();
  }

  return {
    getModel() {
      return undefined;
    },
    bodyOrder,
    durationMs,
    markers,
    replayMeta: {
      outcome: bundle.meta.outcome,
      ...(bundle.meta.failureMessage === undefined
        ? {}
        : { failureMessage: bundle.meta.failureMessage }),
    },
    get paused() {
      return paused;
    },
    onDidPoseFrame: poseEmitter.event,
    onDidElectricalSnapshot: electricalEmitter.event,
    onDidSensorDebugSnapshot: sensorDebugEmitter.event,
    onDidChangePaused: pausedEmitter.event,
    setDebugTelemetry(enabled) {
      debugTelemetry = enabled;
      emitAt(currentTimeMs, true);
    },
    setElectricalProbe(enabled) {
      electricalProbe = enabled;
      emitAt(currentTimeMs, true);
    },
    setSensorDebug(request) {
      sensorDebugWanted = request;
      emitAt(currentTimeMs, true);
    },
    pause() {
      if (disposed) return;
      setPausedState(true);
    },
    resume() {
      if (disposed) return;
      if (durationMs === 0) {
        emitAt(0, true);
        setPausedState(true);
        return;
      }
      if (currentTimeMs >= durationMs) {
        currentTimeMs = 0;
      }
      setPausedState(false);
      emitAt(currentTimeMs, true);
      startTimer();
    },
    step(steps = 1) {
      if (disposed) return;
      setPausedState(true);
      emitAt(currentTimeMs + steps * bundle.meta.stepMs, true);
    },
    seek(timeMs) {
      if (disposed) return;
      emitAt(timeMs, true);
      if (!paused) {
        lastWallMs = nowFn();
      }
    },
    setTimeScale(scale) {
      if (!Number.isFinite(scale) || scale <= 0) {
        throw new Error('回放倍速必须是大于 0 的有限数值');
      }
      timeScale = scale;
      if (!paused) {
        lastWallMs = nowFn();
      }
    },
    reset() {
      if (disposed) return;
      stopTimer();
      currentTimeMs = 0;
      const shouldAutoPlay = options.autoPlay !== false && durationMs > 0;
      paused = !shouldAutoPlay;
      pausedEmitter.fire(paused);
      emitAt(0, true);
      if (!paused) {
        startTimer();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopTimer();
      poseEmitter.dispose();
      electricalEmitter.dispose();
      sensorDebugEmitter.dispose();
      pausedEmitter.dispose();
    },
  };
}
