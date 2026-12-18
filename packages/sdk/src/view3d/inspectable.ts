import { Emitter } from '@mica-js/core/lifecycle';
import type { HeadlessView3DRenderScene } from './electrical.js';
import { checkRasterTexture } from './registration.js';
import type {
  View3DAudio,
  View3DAudioEndReason,
  View3DAudioEnded,
  View3DAudioFormat,
  View3DAudioHandle,
  View3DAudioRampOptions,
  View3DAudioState,
  View3DAudioStream,
  View3DAudioStreamOptions,
  View3DAudioStreamState,
  View3DAudioStreamStatus,
  View3DAudioTone,
  View3DAudioToneOptions,
  View3DAudioVoiceSettings,
  View3DControl,
  View3DControlChangeEvent,
  View3DControlHandle,
  View3DGlb,
  View3DKnobControl,
  View3DLed,
  View3DLedHandle,
  View3DMesh,
  View3DNodeHandle,
  View3DOscillatorType,
  View3DPlacement,
  View3DRasterTexture,
  View3DScreen,
  View3DScreenDescriptor,
  View3DScreenHandle,
  View3DTouchEvent,
  View3DTouchSurface,
  View3DTouchSurfaceHandle,
} from './types.js';

function normalizeKnobValue(control: View3DKnobControl, value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (control.continuous) {
    const rounded = Math.round(value);
    return rounded === 0 ? 0 : rounded;
  }
  const clamped = Math.min(1, Math.max(0, value));
  if (control.steps !== undefined && control.steps >= 2) {
    const intervals = control.steps - 1;
    const snapped = Math.round(clamped * intervals) / intervals;
    return snapped === 0 ? 0 : snapped;
  }
  return clamped;
}

function normalizeControlValue(control: View3DControl, value: number): number {
  if (control.kind === 'knob') return normalizeKnobValue(control, value);
  if (!Number.isFinite(value)) return 0;
  return value >= 0.5 ? 1 : 0;
}

function cloneRasterTexture(texture: View3DRasterTexture): View3DRasterTexture {
  return {
    width: texture.width,
    height: texture.height,
    format: texture.format,
    data: Uint8Array.from(texture.data),
  };
}

function parseHexColorRgba(hex: string | undefined): readonly [number, number, number, number] {
  if (hex === undefined || !/^#[0-9a-f]{6}$/i.test(hex)) return [11, 17, 27, 255];
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
    255,
  ];
}

function fillRgbaBackground(
  target: Uint8Array,
  rgba: readonly [number, number, number, number],
): void {
  const [r, g, b, a] = rgba;
  for (let i = 0; i < target.length; i += 4) {
    target[i] = r;
    target[i + 1] = g;
    target[i + 2] = b;
    target[i + 3] = a;
  }
}

function toRgbaBytes(texture: View3DRasterTexture): Uint8Array {
  if (texture.format === 'rgba') return Uint8Array.from(texture.data);
  const out = new Uint8Array(texture.width * texture.height * 4);
  for (let i = 0, p = 0; i < texture.width * texture.height; i += 1, p += 4) {
    const g = texture.data[i] ?? 0;
    out[p] = g;
    out[p + 1] = g;
    out[p + 2] = g;
    out[p + 3] = 255;
  }
  return out;
}

function blitRasterRect(
  dst: Uint8Array,
  dstWidth: number,
  x: number,
  y: number,
  src: View3DRasterTexture,
): void {
  const srcWidth = src.width;
  const srcHeight = src.height;
  if (src.format === 'rgba') {
    for (let row = 0; row < srcHeight; row += 1) {
      const srcStart = row * srcWidth * 4;
      const dstStart = ((y + row) * dstWidth + x) * 4;
      dst.set(src.data.subarray(srcStart, srcStart + srcWidth * 4), dstStart);
    }
    return;
  }
  for (let row = 0; row < srcHeight; row += 1) {
    const srcRow = row * srcWidth;
    const dstRow = ((y + row) * dstWidth + x) * 4;
    for (let col = 0; col < srcWidth; col += 1) {
      const g = src.data[srcRow + col] ?? 0;
      const p = dstRow + col * 4;
      dst[p] = g;
      dst[p + 1] = g;
      dst[p + 2] = g;
      dst[p + 3] = 255;
    }
  }
}

export interface InspectableView3DAudioToneUpdate {
  readonly frequency?: number;
  readonly volume?: number;
  readonly rampMs?: number;
}

export interface InspectableView3DAudioToneRecord {
  readonly id: string;
  readonly type: View3DOscillatorType;
  readonly initialFrequency: number;
  readonly initialVolume: number;
  readonly frequency: number;
  readonly volume: number;
  readonly stopped: boolean;
  readonly endReason?: View3DAudioEndReason;
  readonly updates: readonly InspectableView3DAudioToneUpdate[];
}

export interface InspectableView3DAudioStreamRecord {
  readonly id: string;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly format: View3DAudioFormat;
  readonly volume: number;
  readonly writtenFrames: number;
  readonly clearedCount: number;
  readonly ended: boolean;
  readonly closed: boolean;
  readonly state: View3DAudioStreamState;
  readonly endReason?: View3DAudioEndReason;
}

export interface InspectableView3DAudioHandle extends View3DAudioHandle {
  readonly tones: readonly InspectableView3DAudioToneRecord[];
  readonly streams: readonly InspectableView3DAudioStreamRecord[];
  setState(state: View3DAudioState): void;
  reset(): void;
}

export interface InspectableView3DAudioOptions {
  readonly state?: View3DAudioState;
}

interface MutableToneEntry {
  readonly id: string;
  readonly type: View3DOscillatorType;
  readonly initialFrequency: number;
  readonly initialVolume: number;
  frequency: number;
  volume: number;
  stopped: boolean;
  endReason?: View3DAudioEndReason;
  readonly updates: InspectableView3DAudioToneUpdate[];
  readonly settle: (reason: View3DAudioEndReason) => void;
}

interface MutableStreamEntry {
  readonly id: string;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly format: View3DAudioFormat;
  readonly volume: number;
  writtenFrames: number;
  clearedCount: number;
  ended: boolean;
  closed: boolean;
  state: View3DAudioStreamState;
  endReason?: View3DAudioEndReason;
  readonly settle: (reason: View3DAudioEndReason, nextState: View3DAudioStreamState) => void;
}

/** Creates an in-memory, inspectable `View3DAudioHandle` for headless `view3d.js` verification. */
export function createInspectableView3DAudio(
  options: InspectableView3DAudioOptions = {},
): InspectableView3DAudioHandle {
  let state: View3DAudioState = options.state ?? 'running';
  let nextVoiceId = 1;
  let disposed = false;
  const stateEmitter = new Emitter<View3DAudioState>();
  const tones: MutableToneEntry[] = [];
  const streams: MutableStreamEntry[] = [];
  const streamEmitters: { dispose(): void }[] = [];

  function stopAll(reason: View3DAudioEndReason) {
    for (const entry of tones) {
      if (!entry.stopped) entry.settle(reason);
    }
    for (const entry of streams) {
      if (!entry.ended && !entry.closed) {
        entry.settle(reason, reason === 'disposed' ? 'closed' : 'ended');
      }
    }
  }

  const audio: View3DAudio = {
    get state() {
      return state;
    },
    onDidChangeState: stateEmitter.event,
    tone(toneOptions: View3DAudioToneOptions): View3DAudioTone {
      const id = `tone-${nextVoiceId++}`;
      let resolveEnded!: (result: View3DAudioEnded) => void;
      const ended = new Promise<View3DAudioEnded>((resolve) => {
        resolveEnded = resolve;
      });
      const entry: MutableToneEntry = {
        id,
        type: toneOptions.type ?? 'sine',
        initialFrequency: toneOptions.frequency,
        initialVolume: toneOptions.volume ?? 1,
        frequency: toneOptions.frequency,
        volume: toneOptions.volume ?? 1,
        stopped: false,
        updates: [],
        settle(reason) {
          if (entry.stopped) return;
          entry.stopped = true;
          entry.endReason = reason;
          resolveEnded({ reason });
        },
      };
      tones.push(entry);
      if (disposed || state === 'unavailable') {
        entry.settle(disposed ? 'disposed' : 'unavailable');
      }
      return {
        id,
        ended,
        set(settings: View3DAudioVoiceSettings, ramp?: View3DAudioRampOptions) {
          if (entry.stopped) return;
          if (settings.frequency !== undefined) entry.frequency = settings.frequency;
          if (settings.volume !== undefined) entry.volume = settings.volume;
          entry.updates.push({
            ...(settings.frequency === undefined ? {} : { frequency: settings.frequency }),
            ...(settings.volume === undefined ? {} : { volume: settings.volume }),
            ...(ramp?.rampMs === undefined ? {} : { rampMs: ramp.rampMs }),
          });
        },
        stop() {
          entry.settle('stopped');
        },
      };
    },
    createStream(streamOptions: View3DAudioStreamOptions): View3DAudioStream {
      const id = `stream-${nextVoiceId++}`;
      const channels = streamOptions.channels ?? 1;
      const format = streamOptions.format ?? 'f32';
      const bufferMs = streamOptions.bufferMs ?? 500;
      const startMs = streamOptions.startMs ?? Math.min(100, bufferMs);
      const capacityFrames = Math.max(1, Math.round((streamOptions.sampleRate * bufferMs) / 1000));
      const startFrames = Math.max(
        0,
        Math.min(capacityFrames, Math.round((streamOptions.sampleRate * startMs) / 1000)),
      );
      const volume = streamOptions.volume ?? 1;
      const drainEmitter = new Emitter<void>();
      const statusEmitter = new Emitter<View3DAudioStreamStatus>();
      streamEmitters.push(drainEmitter, statusEmitter);

      let resolveEnded!: (result: View3DAudioEnded) => void;
      const ended = new Promise<View3DAudioEnded>((resolve) => {
        resolveEnded = resolve;
      });
      const entry: MutableStreamEntry = {
        id,
        sampleRate: streamOptions.sampleRate,
        channels,
        format,
        volume,
        writtenFrames: 0,
        clearedCount: 0,
        ended: false,
        closed: false,
        state: 'buffering',
        settle(reason, nextState) {
          if (entry.ended || entry.closed) return;
          entry.ended = nextState === 'ended';
          entry.closed = nextState === 'closed';
          entry.state = nextState;
          entry.endReason = reason;
          statusEmitter.fire({
            state: nextState,
            underruns: 0,
            dropped: 0,
            bufferedFrames: 0,
            capacityFrames,
          });
          resolveEnded({ reason });
        },
      };
      streams.push(entry);
      if (disposed || state === 'unavailable') {
        entry.settle(disposed ? 'disposed' : 'unavailable', disposed ? 'closed' : 'ended');
      }
      return {
        id,
        sampleRate: streamOptions.sampleRate,
        channels,
        format,
        capacityFrames,
        startFrames,
        volume,
        get bufferedFrames() {
          return 0;
        },
        get underruns() {
          return 0;
        },
        get dropped() {
          return 0;
        },
        get state() {
          return entry.state;
        },
        ended,
        async write(samples: Int16Array | Float32Array): Promise<boolean> {
          if (entry.ended || entry.closed || state === 'unavailable') return false;
          if (samples.length % channels !== 0) {
            throw new RangeError(
              `Stream block length ${samples.length} is not divisible by ${channels}`,
            );
          }
          const frames = samples.length / channels;
          entry.writtenFrames += frames;
          if (entry.state === 'buffering' && entry.writtenFrames >= startFrames) {
            entry.state = 'playing';
            statusEmitter.fire({
              state: 'playing',
              underruns: 0,
              dropped: 0,
              bufferedFrames: 0,
              capacityFrames,
            });
          }
          drainEmitter.fire();
          return true;
        },
        clear() {
          if (!entry.ended && !entry.closed) entry.clearedCount += 1;
        },
        end() {
          entry.settle('finished', 'ended');
        },
        close() {
          entry.settle('stopped', 'closed');
        },
        onDidDrain: drainEmitter.event,
        onDidChangeStatus: statusEmitter.event,
      };
    },
  };

  return {
    audio,
    get tones() {
      return tones.map((entry) => ({
        id: entry.id,
        type: entry.type,
        initialFrequency: entry.initialFrequency,
        initialVolume: entry.initialVolume,
        frequency: entry.frequency,
        volume: entry.volume,
        stopped: entry.stopped,
        ...(entry.endReason === undefined ? {} : { endReason: entry.endReason }),
        updates: [...entry.updates],
      }));
    },
    get streams() {
      return streams.map((entry) => ({
        id: entry.id,
        sampleRate: entry.sampleRate,
        channels: entry.channels,
        format: entry.format,
        volume: entry.volume,
        writtenFrames: entry.writtenFrames,
        clearedCount: entry.clearedCount,
        ended: entry.ended,
        closed: entry.closed,
        state: entry.state,
        ...(entry.endReason === undefined ? {} : { endReason: entry.endReason }),
      }));
    },
    setState(next: View3DAudioState) {
      if (disposed || next === state) return;
      state = next;
      if (next === 'unavailable') stopAll('unavailable');
      stateEmitter.fire(next);
    },
    reset() {
      if (disposed) return;
      stopAll('disposed');
      tones.length = 0;
      streams.length = 0;
      for (const emitter of streamEmitters) emitter.dispose();
      streamEmitters.length = 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopAll('disposed');
      for (const emitter of streamEmitters) emitter.dispose();
      streamEmitters.length = 0;
      stateEmitter.dispose();
    },
  };
}

export interface InspectableView3DControlHandle {
  readonly id: string;
  readonly definition: View3DControl;
  readonly value: number;
  readonly history: readonly View3DControlChangeEvent[];
  set(value: number): number;
  press(): number;
  release(): number;
  toggle(): number;
}

export interface InspectableView3DLedChange {
  readonly intensity: number;
  readonly color: string;
}

export interface InspectableView3DLedHandle {
  readonly id: string;
  readonly definition: View3DLed;
  readonly intensity: number;
  readonly color: string;
  readonly history: readonly InspectableView3DLedChange[];
}

export interface InspectableView3DMeshHandle {
  readonly id: string;
  readonly kind: 'mesh' | 'glb';
  readonly definition: View3DMesh | View3DGlb;
  readonly emissive: number;
  readonly nodeEmissive: Readonly<Record<string, number>>;
  readonly textureUpdateCount: number;
  readonly lastTexture: View3DRasterTexture | undefined;
}

export interface InspectableView3DScreenHandle {
  readonly id: string;
  readonly definition: View3DScreenDescriptor;
  readonly width: number;
  readonly height: number;
  readonly brightness: number;
  readonly presentCount: number;
  readonly lastFrame: View3DRasterTexture | undefined;
}

export interface InspectableView3DTouchSurfaceHandle {
  readonly id: string;
  readonly definition: View3DTouchSurface;
  readonly events: readonly View3DTouchEvent[];
  trigger(event: View3DTouchEvent): void;
}

export interface InspectableView3DInstance {
  readonly instanceId: string;
  readonly placement: View3DPlacement | undefined;
  control(id: string): InspectableView3DControlHandle;
  controls(): readonly InspectableView3DControlHandle[];
  led(id: string): InspectableView3DLedHandle;
  leds(): readonly InspectableView3DLedHandle[];
  mesh(id: string): InspectableView3DMeshHandle;
  meshes(): readonly InspectableView3DMeshHandle[];
  screen(id: string): InspectableView3DScreenHandle;
  screens(): readonly InspectableView3DScreenHandle[];
  touchSurface(id: string): InspectableView3DTouchSurfaceHandle;
  touchSurfaces(): readonly InspectableView3DTouchSurfaceHandle[];
}

export interface InspectableView3DRenderScene extends HeadlessView3DRenderScene {
  addLed(instanceId: string, led: View3DLed): View3DLedHandle;
  addControl(instanceId: string, control: View3DControl): View3DControlHandle;
  addScreen(instanceId: string, screen: View3DScreen): View3DScreenHandle;
  addTouchSurface(instanceId: string, surface: View3DTouchSurface): View3DTouchSurfaceHandle;
  instance(instanceId: string): InspectableView3DInstance;
  hasInstance(instanceId: string): boolean;
  instanceIds(): readonly string[];
}

interface InstanceInspectableState {
  readonly controls: Map<string, InspectableView3DControlHandle>;
  readonly controlEmitters: Emitter<View3DControlChangeEvent>[];
  readonly leds: Map<string, InspectableView3DLedHandle>;
  readonly meshes: Map<string, InspectableView3DMeshHandle>;
  readonly screens: Map<string, InspectableView3DScreenHandle>;
  readonly touchSurfaces: Map<string, InspectableView3DTouchSurfaceHandle>;
  readonly touchEmitters: Emitter<View3DTouchEvent>[];
}

/**
 * Creates a headless `View3DRenderScene` that tracks meshes, LEDs, dynamic textures and controls,
 * and allows tests to programmatically trigger control `onDidChange` events without WebGL/DOM.
 */
export function createInspectableView3DRenderScene(): InspectableView3DRenderScene {
  const placements = new Map<string, View3DPlacement>();
  const instances = new Map<string, InstanceInspectableState>();
  let disposed = false;

  function ensureState(instanceId: string): InstanceInspectableState {
    if (disposed) throw new Error('InspectableView3DRenderScene was disposed');
    let state = instances.get(instanceId);
    if (state === undefined) {
      state = {
        controls: new Map(),
        controlEmitters: [],
        leds: new Map(),
        meshes: new Map(),
        screens: new Map(),
        touchSurfaces: new Map(),
        touchEmitters: [],
      };
      instances.set(instanceId, state);
    }
    return state;
  }

  function addMeshRecord(
    instanceId: string,
    kind: 'mesh' | 'glb',
    definition: View3DMesh | View3DGlb,
    initialTexture?: View3DRasterTexture,
  ): View3DNodeHandle {
    const state = ensureState(instanceId);
    let emissive = 0;
    const nodeEmissive: Record<string, number> = Object.create(null);
    let textureUpdateCount = 0;
    let lastTexture = initialTexture === undefined ? undefined : cloneRasterTexture(initialTexture);

    const record: InspectableView3DMeshHandle = {
      id: definition.id,
      kind,
      definition,
      get emissive() {
        return emissive;
      },
      get nodeEmissive() {
        return { ...nodeEmissive };
      },
      get textureUpdateCount() {
        return textureUpdateCount;
      },
      get lastTexture() {
        return lastTexture === undefined ? undefined : cloneRasterTexture(lastTexture);
      },
    };
    state.meshes.set(definition.id, record);

    return {
      setEmissive(intensity: number, nodeName?: string) {
        if (disposed) return;
        const safe = Number.isFinite(intensity) ? Math.max(0, intensity) : 0;
        if (nodeName === undefined) {
          emissive = safe;
        } else {
          nodeEmissive[nodeName] = safe;
        }
      },
      updateTexture(texture: View3DRasterTexture) {
        if (disposed) return;
        lastTexture = cloneRasterTexture(texture);
        textureUpdateCount += 1;
      },
    };
  }

  return {
    placements,
    addMesh(instanceId: string, mesh: View3DMesh): View3DNodeHandle {
      return addMeshRecord(instanceId, 'mesh', mesh, mesh.texture);
    },
    async loadGlb(instanceId: string, glb: View3DGlb): Promise<View3DNodeHandle> {
      return addMeshRecord(instanceId, 'glb', glb);
    },
    addLed(instanceId: string, led: View3DLed): View3DLedHandle {
      const state = ensureState(instanceId);
      let intensity =
        led.initialIntensity !== undefined && Number.isFinite(led.initialIntensity)
          ? Math.max(0, led.initialIntensity)
          : 0;
      let color = led.color;
      const history: InspectableView3DLedChange[] = [];

      const handle: InspectableView3DLedHandle = {
        id: led.id,
        definition: led,
        get intensity() {
          return intensity;
        },
        get color() {
          return color;
        },
        get history() {
          return history.map((entry) => ({ ...entry }));
        },
      };
      state.leds.set(led.id, handle);

      return {
        set(nextIntensity: number, nextColor?: string) {
          if (disposed) return;
          intensity = Number.isFinite(nextIntensity) ? Math.max(0, nextIntensity) : 0;
          if (nextColor !== undefined) color = nextColor;
          history.push({ intensity, color });
        },
      };
    },
    addControl(instanceId: string, control: View3DControl): View3DControlHandle {
      const state = ensureState(instanceId);
      const emitter = new Emitter<View3DControlChangeEvent>();
      state.controlEmitters.push(emitter);
      let currentValue = normalizeControlValue(control, control.defaultValue ?? 0);
      const history: View3DControlChangeEvent[] = [];

      const applyInteractive = (nextRaw: number): number => {
        if (disposed) throw new Error('InspectableView3DRenderScene was disposed');
        const normalized = normalizeControlValue(control, nextRaw);
        const delta = normalized - currentValue;
        currentValue = normalized;
        if (delta !== 0) {
          const event = { value: normalized, delta };
          history.push(event);
          emitter.fire(event);
        }
        return normalized;
      };

      const inspectable: InspectableView3DControlHandle = {
        id: control.id,
        definition: control,
        get value() {
          return currentValue;
        },
        get history() {
          return history.map((entry) => ({ ...entry }));
        },
        set: applyInteractive,
        press() {
          if (control.kind === 'knob') {
            throw new Error(`Control "${control.id}" is a knob and cannot be pressed`);
          }
          return applyInteractive(1);
        },
        release() {
          if (control.kind === 'knob') {
            throw new Error(`Control "${control.id}" is a knob and cannot be released`);
          }
          return applyInteractive(0);
        },
        toggle() {
          if (control.kind === 'knob') {
            throw new Error(`Control "${control.id}" is a knob and cannot be toggled`);
          }
          return applyInteractive(currentValue >= 0.5 ? 0 : 1);
        },
      };
      state.controls.set(control.id, inspectable);

      return {
        get value() {
          return currentValue;
        },
        setValue(next: number) {
          if (disposed) return;
          currentValue = normalizeControlValue(control, next);
        },
        onDidChange: emitter.event,
      };
    },
    addScreen(instanceId: string, screen: View3DScreen): View3DScreenHandle {
      const state = ensureState(instanceId);
      const { initialFrame, ...definition } = screen;
      const bgRgba = parseHexColorRgba(screen.backgroundColor);
      let currentWidth = initialFrame?.width ?? screen.width;
      let currentHeight = initialFrame?.height ?? screen.height;
      let currentRgba: Uint8Array | undefined =
        initialFrame === undefined ? undefined : toRgbaBytes(initialFrame);
      let brightness =
        screen.brightness !== undefined && Number.isFinite(screen.brightness)
          ? Math.max(0, screen.brightness)
          : 1;
      let presentCount = 0;

      const record: InspectableView3DScreenHandle = {
        id: screen.id,
        definition,
        get width() {
          return currentWidth;
        },
        get height() {
          return currentHeight;
        },
        get brightness() {
          return brightness;
        },
        get presentCount() {
          return presentCount;
        },
        get lastFrame() {
          if (currentRgba === undefined) return undefined;
          return {
            width: currentWidth,
            height: currentHeight,
            format: 'rgba' as const,
            data: Uint8Array.from(currentRgba),
          };
        },
      };
      state.screens.set(screen.id, record);

      return {
        present(frame: View3DRasterTexture) {
          if (disposed) return;
          checkRasterTexture(`Screen ${screen.id} frame`, frame);
          currentWidth = frame.width;
          currentHeight = frame.height;
          currentRgba = toRgbaBytes(frame);
          presentCount += 1;
        },
        presentRect(x: number, y: number, frame: View3DRasterTexture) {
          if (disposed) return;
          checkRasterTexture(`Screen ${screen.id} rect`, frame);
          if (
            !Number.isInteger(x) ||
            !Number.isInteger(y) ||
            x < 0 ||
            y < 0 ||
            x + frame.width > currentWidth ||
            y + frame.height > currentHeight
          ) {
            throw new Error(
              `Screen ${screen.id} presentRect (${x}, ${y}, ${frame.width}x${frame.height}) is out of bounds (${currentWidth}x${currentHeight})`,
            );
          }
          if (currentRgba === undefined) {
            currentRgba = new Uint8Array(currentWidth * currentHeight * 4);
            fillRgbaBackground(currentRgba, bgRgba);
          }
          blitRasterRect(currentRgba, currentWidth, x, y, frame);
          presentCount += 1;
        },
        setBrightness(next: number) {
          if (disposed) return;
          brightness = Number.isFinite(next) ? Math.max(0, next) : 0;
        },
        clear() {
          if (disposed) return;
          currentRgba = undefined;
        },
      };
    },
    addTouchSurface(instanceId: string, surface: View3DTouchSurface): View3DTouchSurfaceHandle {
      const state = ensureState(instanceId);
      const emitter = new Emitter<View3DTouchEvent>();
      state.touchEmitters.push(emitter);
      const events: View3DTouchEvent[] = [];

      const record: InspectableView3DTouchSurfaceHandle = {
        id: surface.id,
        definition: surface,
        get events() {
          return events.map((entry) => ({
            phase: entry.phase,
            u: entry.u,
            v: entry.v,
            localPointMm: [...entry.localPointMm] as const,
            instancePointMm: [...entry.instancePointMm] as const,
          }));
        },
        trigger(event: View3DTouchEvent) {
          if (disposed) throw new Error('InspectableView3DRenderScene was disposed');
          const snapshot: View3DTouchEvent = {
            phase: event.phase,
            u: Math.min(1, Math.max(0, event.u)),
            v: Math.min(1, Math.max(0, event.v)),
            localPointMm: [...event.localPointMm] as const,
            instancePointMm: [...event.instancePointMm] as const,
          };
          events.push(snapshot);
          emitter.fire(snapshot);
        },
      };
      state.touchSurfaces.set(surface.id, record);
      return {
        onDidTouch: emitter.event,
      };
    },
    place(placement: View3DPlacement) {
      ensureState(placement.instanceId);
      placements.set(placement.instanceId, placement);
    },
    updatePlacement(placement: View3DPlacement) {
      if (disposed) return;
      placements.set(placement.instanceId, placement);
    },
    removeInstance(instanceId: string) {
      const state = instances.get(instanceId);
      if (state !== undefined) {
        for (const emitter of state.controlEmitters) emitter.dispose();
        state.controlEmitters.length = 0;
        for (const emitter of state.touchEmitters) emitter.dispose();
        state.touchEmitters.length = 0;
        instances.delete(instanceId);
      }
      placements.delete(instanceId);
    },
    hasInstance(instanceId: string) {
      return instances.has(instanceId) || placements.has(instanceId);
    },
    instanceIds() {
      return [...new Set([...instances.keys(), ...placements.keys()])];
    },
    instance(instanceId: string): InspectableView3DInstance {
      const state = instances.get(instanceId);
      const placement = placements.get(instanceId);
      if (state === undefined && placement === undefined) {
        throw new Error(`No inspectable 3D instance "${instanceId}"`);
      }
      const controls = state?.controls ?? new Map<string, InspectableView3DControlHandle>();
      const leds = state?.leds ?? new Map<string, InspectableView3DLedHandle>();
      const meshes = state?.meshes ?? new Map<string, InspectableView3DMeshHandle>();
      const screens = state?.screens ?? new Map<string, InspectableView3DScreenHandle>();
      const touchSurfaces =
        state?.touchSurfaces ?? new Map<string, InspectableView3DTouchSurfaceHandle>();

      return {
        instanceId,
        placement,
        control(id: string) {
          const entry = controls.get(id);
          if (entry === undefined) {
            throw new Error(`Instance "${instanceId}" has no 3D control "${id}"`);
          }
          return entry;
        },
        controls: () => [...controls.values()],
        led(id: string) {
          const entry = leds.get(id);
          if (entry === undefined) {
            throw new Error(`Instance "${instanceId}" has no 3D LED "${id}"`);
          }
          return entry;
        },
        leds: () => [...leds.values()],
        mesh(id: string) {
          const entry = meshes.get(id);
          if (entry === undefined) {
            throw new Error(`Instance "${instanceId}" has no 3D mesh "${id}"`);
          }
          return entry;
        },
        meshes: () => [...meshes.values()],
        screen(id: string) {
          const entry = screens.get(id);
          if (entry === undefined) {
            throw new Error(`Instance "${instanceId}" has no 3D screen "${id}"`);
          }
          return entry;
        },
        screens: () => [...screens.values()],
        touchSurface(id: string) {
          const entry = touchSurfaces.get(id);
          if (entry === undefined) {
            throw new Error(`Instance "${instanceId}" has no 3D touch surface "${id}"`);
          }
          return entry;
        },
        touchSurfaces: () => [...touchSurfaces.values()],
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of instances.values()) {
        for (const emitter of state.controlEmitters) emitter.dispose();
        state.controlEmitters.length = 0;
        for (const emitter of state.touchEmitters) emitter.dispose();
        state.touchEmitters.length = 0;
      }
      instances.clear();
      placements.clear();
    },
  };
}
