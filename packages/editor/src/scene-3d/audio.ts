import type { Event } from '@mica-js/core/lifecycle';
import type { View3DAudio, View3DAudioHandle } from '@mica-js/sdk/view3d';
import {
  createWidgetAudioRuntime,
  type WidgetAudioApi,
  type WidgetAudioMountInfo,
  type WidgetAudioStreamStatus,
} from '@mica-js/widget/audio-guest';
import {
  WidgetAudioEngine,
  type WidgetAudioControls,
  type WidgetAudioOptions,
} from '@mica-js/widget/audio-host';

export type Scene3DAudioOptions = WidgetAudioOptions;
export type Scene3DAudioControls = WidgetAudioControls;

export interface Scene3DAudioDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly instanceId?: string;
}

export interface Scene3DAudioHost extends Scene3DAudioControls {
  readonly muted: boolean;
  open(instanceId: string): Promise<View3DAudioHandle>;
  dispose(): void;
}

/** Adapts `@mica-js/widget`'s guest audio handle to the `@mica-js/core/lifecycle` `Event<T>` convention. */
export function adaptView3DAudio(api: WidgetAudioApi): View3DAudio {
  return {
    get state() {
      return api.state;
    },
    onDidChangeState: (listener) => ({ dispose: api.onStateChange(listener) }),
    tone: (options) => api.tone(options),
    createStream(options) {
      const stream = api.createStream(options);
      return Object.assign(stream, {
        onDidDrain: ((listener) => ({ dispose: stream.onDrain(() => listener()) })) as Event<void>,
        onDidChangeStatus: ((listener) => ({
          dispose: stream.onStatus(listener),
        })) as Event<WidgetAudioStreamStatus>,
      });
    },
  };
}

/**
 * In-process audio host bridge for 3D device views: drives one `WidgetAudioEngine` connected to a
 * shared `WidgetAudioRuntime` over direct in-memory RPC channels, keeping edit/paused scenes quiet.
 */
export function createScene3DAudioHost(
  options: Scene3DAudioOptions | undefined,
  report: (diagnostic: Scene3DAudioDiagnostic) => void,
): Scene3DAudioHost {
  const guest = createWidgetAudioRuntime({
    onListenerError(guestKey, error) {
      report({
        code: 'audio/listener-failed',
        instanceId: guestKey.replace(/^\d+:/, ''),
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const engine =
    options === undefined
      ? undefined
      : new WidgetAudioEngine({
          context: options.context,
          ...(options.destination === undefined ? {} : { destination: options.destination }),
          ...(options.limits === undefined ? {} : { limits: options.limits }),
          ...(options.getAudioWorklet === undefined
            ? {}
            : {
                loadWorklet: () => options.getAudioWorklet!(options.context),
              }),
          notify: {
            emitPort: (port) => guest.attachPort(port),
            emitState: (state) => guest.setState(state),
          },
          report: (code, instanceId, message) =>
            report({
              code: code.replace('widget/audio-', 'audio/'),
              message,
              ...(instanceId === '' ? {} : { instanceId }),
            }),
        });
  engine?.suspend();

  let genCounter = 0;
  let muted = false;
  let disposed = false;

  return {
    get state() {
      return engine?.state ?? 'unavailable';
    },
    get muted() {
      return muted;
    },
    suspend() {
      if (disposed) return;
      engine?.suspend();
    },
    resume() {
      if (disposed) return;
      engine?.resume();
    },
    setMuted(next) {
      if (disposed) return;
      muted = next === true;
      engine?.setMuted(muted);
    },
    setInstanceVolume(instanceId, volume) {
      if (disposed) return;
      engine?.setInstanceVolume(instanceId, volume);
    },
    async open(instanceId) {
      const gen = ++genCounter;
      const guestKey = `${gen}:${instanceId}`;
      const info: WidgetAudioMountInfo =
        engine === undefined || disposed ? { state: 'unavailable' } : await engine.open(instanceId);
      if (disposed) {
        if (info.session !== undefined) engine?.closeSession(instanceId, info.session);
        guest.open(guestKey, { state: 'unavailable' });
      } else {
        guest.open(guestKey, info);
      }
      const audio = adaptView3DAudio(guest.api(guestKey));
      let released = false;
      return {
        audio,
        dispose() {
          if (released) return;
          released = true;
          guest.release(guestKey);
          if (info.session !== undefined) {
            engine?.closeSession(instanceId, info.session);
          }
        },
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      guest.dispose();
      engine?.dispose();
    },
  };
}
