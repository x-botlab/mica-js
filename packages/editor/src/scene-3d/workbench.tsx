import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { createRoot } from 'react-dom/client';
import { Emitter, type Disposable, type Event } from '@mica-js/core/lifecycle';
import type {
  DeviceLock,
  DevicePropertyDescriptor,
  InstanceViewLayout,
  PropertyValue,
  Value,
} from '@mica-js/document/fused';
import type {
  Scene3DDocument,
  Scene3DContactEndpoint,
  Scene3DMount,
  Scene3DPath,
  Scene3DPathKind,
  Scene3DPhysicsConfig,
  Scene3DPoint3,
  Scene3DPose,
  Scene3DWaypoint,
} from '@mica-js/document/scene-3d';
import type {
  DiskReader,
  ModelEvent,
  ResourceResolver,
  RuntimeModelClient,
} from '@mica-js/sdk/fused';
import { openDevicePackage, resolveInstanceProperties } from '@mica-js/sdk/fused';
import {
  createView3DSession,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugCameraFrame,
  type PhysicsSensorDebugCameraRef,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
  type View3DSession,
  type View3DSessionOptions,
} from '@mica-js/sdk/view3d';
import { ActivityBarPart, Icon } from '../workbench/parts/activity-bar';
import {
  DeviceHtmlViewsPart,
  FloatingHtmlViewsPart,
  PanelResizer,
  resolveViewLayout,
} from '../workbench/parts/html-views';
import { SidebarPart } from '../workbench/parts/sidebar';
import { createContextKeyService } from '../workbench/context';
import { ContributionRegistry } from '../workbench/contributions/registry';
import {
  normalizeTheme,
  readCanvasTheme,
  resolveTheme,
  themeStyle,
  type WorkbenchTheme,
} from '../workbench/theme';
import { createHtmlViewHost, isHtmlViewError, type IHtmlViewHost } from '../fused/html';
import type { IAssetProvider, IDeviceDataProvider } from '../fused/providers';
import type { FusedPresentationProps, IFusedModelClient } from '../fused/runtime/protocol';
import { ResourceField } from '../fused/views/program';
import type {
  IWorkbenchApi,
  IWorkbenchCommand,
  IWorkbenchContributions,
  IWorkbenchDiagnostic,
  IWorkbenchExtensionContext,
  IWorkbenchOperationFailure,
  IWorkbenchStateBase,
  IWorkbenchViewContainer,
  WorkbenchCommandArgs,
  WorkbenchCommandBase,
  WorkbenchMode,
} from '../workbench/types';
import {
  openScene3DSession,
  resolveScene3DPhysics,
  SCENE_NAME_MAX_LENGTH,
  sceneNameProblem,
  uniqueSceneName,
} from '@mica-js/document/scene-3d';
import {
  AXES,
  changeMount,
  fromRotationDegrees,
  getPose,
  relativePose,
  rotationDegrees,
  withPose,
} from './editing';
import { applyPose, IDENTITY_POSE, RenderScene } from './render-scene';
import {
  createScene3DAudioHost,
  type Scene3DAudioControls,
  type Scene3DAudioOptions,
} from './audio';
import { ObjectTree } from './object-tree';
import { FramePicker } from './frame-picker';
import { ScenePathPanel } from './path-panel';
import { ScenePhysicsPanel } from './physics-panel';
import type { PlacementKind } from './placement';
import {
  createViewport,
  type Scene3DCamera,
  type Scene3DControlHover,
  type Scene3DMountCommit,
  type Scene3DSnapStatus,
  type Scene3DTool,
  type Scene3DWaypointPoint,
} from './viewport';
import { DEBUG_CAMERA_COLORS, type DebugOverlayLayers } from './debug-overlay';
import { Scene3DCameraPreview, type Scene3DCameraDescriptor } from './camera-preview';
import { contactKey, type WiringElectricalOverlay, type WiringElectricalWireStyle } from './wiring';

export interface Scene3DElectricalPinState {
  readonly instanceId: string;
  readonly pin: string;
  readonly voltage: number | null;
  readonly level: 'low' | 'high' | 'unknown';
  readonly status: 'valid' | 'floating';
}

export interface Scene3DElectricalFault {
  readonly code: string;
  readonly message: string;
  readonly instanceId?: string;
}

export interface Scene3DElectricalSnapshot {
  readonly simTimeMs: number;
  readonly pins: readonly Scene3DElectricalPinState[];
  readonly faults: readonly Scene3DElectricalFault[];
}

export interface Scene3DRun {
  getModel(instanceId: string): RuntimeModelClient | undefined;
  readonly bodyOrder?: readonly { readonly instanceId: string; readonly bodyId: string }[];
  readonly onDidPoseFrame?: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot?: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot?: Event<PhysicsSensorDebugSnapshot>;
  applyExternalWrench?(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry?(enabled: boolean): void;
  setElectricalProbe?(enabled: boolean): void;
  setSensorDebug?(request: PhysicsSensorDebugRequest | undefined): void;
  pause?(): void | Promise<void>;
  resume?(): void | Promise<void>;
  step?(steps?: number): void | Promise<void>;
  setTimeScale?(scale: number): void;
  reset?(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

/** A prebuilt scene whose devices are mounted under exactly one root instance. */
export interface Scene3DTemplate {
  readonly id: string;
  readonly title: string;
  readonly document: Scene3DDocument;
}

export interface Scene3DWorkbenchOptions extends Omit<
  View3DSessionOptions<RenderScene>,
  'createRenderScene'
> {
  readonly theme?: WorkbenchTheme;
  readonly contributions?: IWorkbenchContributions<Scene3DWorkbenchExtensionContext>;
  readonly templates?: readonly Scene3DTemplate[];
  /** Absolute HTTP(S) directory template for sandboxed device HTML views (RFC 0023). */
  readonly viewBaseUrlTemplate?: string;
  readonly assets?: IAssetProvider;
  readonly deviceData?: IDeviceDataProvider;
  readonly audio?: Scene3DAudioOptions;
  readonly onOpenProject?: (projectId: string) => void;
  readonly startRun?: (
    document: Scene3DDocument,
    placements: ReadonlyMap<string, View3DPlacement>,
  ) => Promise<Scene3DRun>;
}

export interface Scene3DWorkbenchState extends IWorkbenchStateBase {
  readonly tool: Scene3DTool;
  readonly placing: boolean;
  readonly paused: boolean;
  readonly timeScale: number;
  readonly muted: boolean;
}

export interface Scene3DCommandMap extends WorkbenchCommandBase {
  'scene3d.setTool': IWorkbenchCommand<{ readonly tool: Scene3DTool }>;
  'scene3d.connect': IWorkbenchCommand<
    {
      readonly from: Scene3DContactEndpoint;
      readonly to: Scene3DContactEndpoint;
      readonly color?: string;
    },
    string
  >;
  'scene3d.disconnect': IWorkbenchCommand<{ readonly id: string }>;
  'scene3d.setWireColor': IWorkbenchCommand<{
    readonly id: string;
    /** `#RRGGBB` wire color; an empty string or omission clears the override. */
    readonly color?: string;
  }>;
  'scene3d.addWaypoint': IWorkbenchCommand<{
    readonly id: string;
    readonly positionMm: Scene3DWaypointPoint;
    /** Insertion index along the current route; appended when omitted. */
    readonly index?: number;
  }>;
  'scene3d.moveWaypoint': IWorkbenchCommand<{
    readonly id: string;
    readonly index: number;
    readonly positionMm: Scene3DWaypointPoint;
  }>;
  'scene3d.removeWaypoint': IWorkbenchCommand<{ readonly id: string; readonly index: number }>;
  'scene3d.setWaypoints': IWorkbenchCommand<{
    readonly id: string;
    readonly waypoints: readonly Scene3DWaypointPoint[];
  }>;
  'scene3d.resetRoute': IWorkbenchCommand<{ readonly id: string }>;
  'scene3d.setCamera': IWorkbenchCommand<{ readonly camera: Scene3DCamera }>;
  'scene3d.fit': IWorkbenchCommand;
  'scene3d.select': IWorkbenchCommand<{ readonly ids: readonly string[] }>;
  'scene3d.delete': IWorkbenchCommand<{ readonly ids: readonly string[] }>;
  'scene3d.placeDevice': IWorkbenchCommand<
    { readonly lock: DeviceLock; readonly parent?: Scene3DMount['parent'] },
    string
  >;
  'scene3d.placeTemplate': IWorkbenchCommand<
    { readonly templateId: string; readonly parent?: Scene3DMount['parent'] },
    readonly string[]
  >;
  'scene3d.attach': IWorkbenchCommand<{
    readonly child: string;
    readonly parent: Scene3DMount['parent'];
    readonly localPose?: Scene3DPose;
  }>;
  'scene3d.detach': IWorkbenchCommand<{ readonly child: string }>;
  'scene3d.setPose': IWorkbenchCommand<{ readonly id: string; readonly pose: Scene3DPose }>;
  'scene3d.rename': IWorkbenchCommand<{
    readonly instanceId: string;
    /** Trimmed display name; an empty string or omission clears the override. */
    readonly name?: string;
  }>;
  'scene3d.setProperty': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly key: string;
    readonly value: PropertyValue;
  }>;
  'scene3d.setPhysics': IWorkbenchCommand<{
    readonly physics: Scene3DPhysicsConfig | undefined;
  }>;
  'scene3d.setPaths': IWorkbenchCommand<{
    readonly paths: readonly Scene3DPath[] | undefined;
  }>;
  'simulation.start': IWorkbenchCommand;
  'simulation.stop': IWorkbenchCommand;
  'simulation.restart': IWorkbenchCommand;
  'simulation.pause': IWorkbenchCommand;
  'simulation.resume': IWorkbenchCommand;
  'simulation.step': IWorkbenchCommand<{ readonly steps?: number }>;
  'simulation.setTimeScale': IWorkbenchCommand<{ readonly timeScale: number }>;
  'scene3d.setMuted': IWorkbenchCommand<{ readonly muted: boolean }>;
}

export type Scene3DWorkbenchExtensionContext = IWorkbenchExtensionContext<Scene3DWorkbench>;

export interface Scene3DWorkbench
  extends Disposable, IWorkbenchApi<Scene3DDocument, Scene3DWorkbenchState, Scene3DCommandMap> {
  readonly audio: Scene3DAudioControls;
  undo(): Promise<void>;
  redo(): Promise<void>;
  /** Serializes the current document for the host to persist. */
  save(): string;
}

type CommandHandler = (params: unknown) => unknown | Promise<unknown>;
type CommandHandlers = Readonly<Record<string, CommandHandler>>;

function sameEndpoint(a: Scene3DContactEndpoint, b: Scene3DContactEndpoint): boolean {
  return a.instance === b.instance && a.connector === b.connector && a.contact === b.contact;
}

const CALLOUT_WIDTH = 220;
const CALLOUT_HEIGHT = 76;

/** Positions a Minecraft-style floating tooltip near the mouse cursor, flipping cleanly near edges. */
function calloutLayout(x: number, y: number, host: HTMLElement | null) {
  const width = host?.clientWidth ?? 0;
  const height = host?.clientHeight ?? 0;
  const placeRight = width <= 0 || x + 14 + CALLOUT_WIDTH <= width - 8;
  const left = placeRight ? x + 14 : Math.max(8, x - CALLOUT_WIDTH - 12);
  const placeBelow = height <= 0 || y + 14 + CALLOUT_HEIGHT <= height - 8;
  const top = placeBelow ? y + 14 : Math.max(8, y - CALLOUT_HEIGHT - 12);
  return { left, top };
}

export async function createScene3DWorkbench(
  host: HTMLElement,
  options: Scene3DWorkbenchOptions,
): Promise<Scene3DWorkbench> {
  const abort = new AbortController();
  const contentChanged = new Emitter<Scene3DDocument>();
  const stateChanged = new Emitter<Scene3DWorkbenchState>();
  const reported = new Emitter<IWorkbenchDiagnostic>();
  const failed = new Emitter<IWorkbenchOperationFailure>();
  const audioHost = createScene3DAudioHost(options.audio, (diag) => {
    reported.fire({
      code: diag.code,
      message: diag.message,
      ...(diag.instanceId === undefined ? {} : { instanceId: diag.instanceId }),
      severity: 'error',
    });
    options.onDiagnostic?.(new Error(diag.message));
  });
  if (options.audio !== undefined) {
    const audioCtx = options.audio.context;
    if (audioCtx !== undefined && typeof audioCtx.resume === 'function') {
      let resuming = false;
      const unlockAudio = (event: globalThis.Event) => {
        if (!event.isTrusted || audioCtx.state !== 'suspended' || resuming) return;
        if (event.type === 'pointerdown' && 'pointerType' in event && event.pointerType !== 'mouse')
          return;
        resuming = true;
        void audioCtx
          .resume()
          .catch((reason: unknown) => {
            const message = reason instanceof Error ? reason.message : String(reason);
            reported.fire({ code: 'audio/failed', message, severity: 'error' });
            options.onDiagnostic?.(new Error(message));
          })
          .finally(() => {
            resuming = false;
          });
      };
      for (const type of ['pointerdown', 'pointerup', 'keydown']) {
        host.ownerDocument.addEventListener(type, unlockAudio, {
          capture: true,
          signal: abort.signal,
        });
      }
    }
  }
  const resolveResourceOption: ResourceResolver | undefined =
    options.resolveResource ??
    (options.assets === undefined
      ? undefined
      : (request) => {
          if (request.reference.mode !== 'asset') {
            throw new Error(`资源属性 ${request.property} 需要资产引用`);
          }
          return options.assets!.read(request.reference.assetId, abort.signal);
        });
  const readDiskOption: DiskReader | undefined =
    options.readDisk ??
    (options.deviceData === undefined
      ? undefined
      : (path, signal) => options.deviceData!.read(path, signal ?? abort.signal));
  let invalidate: (() => void) | undefined;
  let session: View3DSession<RenderScene>;
  try {
    session = await createView3DSession({
      ...options,
      ...(resolveResourceOption === undefined ? {} : { resolveResource: resolveResourceOption }),
      ...(readDiskOption === undefined ? {} : { readDisk: readDiskOption }),
      openAudio: (instanceId) => audioHost.open(instanceId),
      createRenderScene: () => new RenderScene(() => invalidate?.()),
    });
  } catch (cause) {
    abort.abort();
    audioHost.dispose();
    contentChanged.dispose();
    stateChanged.dispose();
    reported.dispose();
    failed.dispose();
    throw cause;
  }
  const contextKeys = createContextKeyService();
  const keys = {
    mode: contextKeys.createKey<WorkbenchMode>('workbench.mode', 'edit'),
    busy: contextKeys.createKey('workbench.busy', false),
    editable: contextKeys.createKey('document.editable', false),
    undo: contextKeys.createKey('history.canUndo', false),
    redo: contextKeys.createKey('history.canRedo', false),
    selection: contextKeys.createKey('selection.count', 0),
    container: contextKeys.createKey('viewContainer.active', ''),
    tool: contextKeys.createKey<Scene3DTool>('scene3d.tool', 'select'),
    placing: contextKeys.createKey('scene3d.placing', false),
  };
  const registry = new ContributionRegistry<Scene3DWorkbenchExtensionContext>(
    contextKeys,
    { containers: BUILTIN_CONTAINERS },
    options.contributions,
  );
  let htmlViews: IHtmlViewHost | undefined;
  let document = session.document;
  let activeRun: Scene3DRun | undefined;
  let activePoseSub: Disposable | undefined;
  let activeElectricalSub: Disposable | undefined;
  let activeSensorDebugSub: Disposable | undefined;
  let debugTelemetryWanted = false;
  let electricalProbeWanted = false;
  let sensorDebugWanted: PhysicsSensorDebugRequest | undefined;
  let paused = false;
  let timeScale = 1;
  let physicsSink:
    | ((
        frame: PhysicsWorldPoseFrame | undefined,
        order?: readonly { readonly instanceId: string; readonly bodyId: string }[],
      ) => void)
    | undefined;
  let electricalSink: ((snapshot: Scene3DElectricalSnapshot | undefined) => void) | undefined;
  let sensorDebugSink: ((snapshot: PhysicsSensorDebugSnapshot | undefined) => void) | undefined;
  let previewSession: View3DSession<RenderScene> | undefined;
  let disposed = false;
  let busy = false;
  let activeContainer: string | undefined;
  let tool: Scene3DTool = 'select';
  let placing = false;
  let selectionCount = 0;
  let handlers: CommandHandlers = {};

  function readState(): Scene3DWorkbenchState {
    return Object.freeze({
      mode: activeRun === undefined ? 'edit' : 'run',
      busy,
      readOnly: false,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      activeContainer,
      tool,
      placing,
      paused,
      timeScale,
      muted: audioHost.muted,
    });
  }
  let state = readState();
  const getState = () => state;

  function publishState() {
    state = readState();
    keys.mode.set(state.mode);
    keys.busy.set(state.busy);
    keys.editable.set(state.mode === 'edit' && !state.busy);
    keys.undo.set(state.canUndo);
    keys.redo.set(state.canRedo);
    keys.selection.set(selectionCount);
    keys.container.set(activeContainer ?? '');
    keys.tool.set(tool);
    keys.placing.set(placing);
    stateChanged.fire(state);
  }

  function openContainer(id: string | undefined) {
    if (id !== undefined && !registry.containers.some((container) => container.id === id))
      throw new Error(`未知容器 ${id}`);
    if (id === activeContainer) return;
    activeContainer = id;
    publishState();
  }

  function syncContext(next: {
    readonly tool?: Scene3DTool;
    readonly placing?: boolean;
    readonly selectionCount?: number;
  }) {
    if (
      (next.tool === undefined || next.tool === tool) &&
      (next.placing === undefined || next.placing === placing) &&
      (next.selectionCount === undefined || next.selectionCount === selectionCount)
    )
      return;
    if (next.tool !== undefined) tool = next.tool;
    if (next.placing !== undefined) placing = next.placing;
    if (next.selectionCount !== undefined) selectionCount = next.selectionCount;
    publishState();
  }

  const subscription = session.onDidChange(() => {
    if (document === session.document) return;
    document = session.document;
    publishState();
    contentChanged.fire(document);
  });

  async function perform(operation: () => Promise<void>) {
    if (disposed) throw new Error('工作台已关闭');
    if (busy) throw new Error('工作台正在处理另一项操作');
    busy = true;
    try {
      publishState();
      await operation();
    } finally {
      busy = false;
      if (!disposed) publishState();
    }
  }

  async function start(restart: boolean) {
    const factory = options.startRun;
    if (factory === undefined) throw new Error('宿主未提供运行会话');
    if (restart) htmlViews?.closeAll();
    if (restart && activeRun?.reset !== undefined) {
      paused = false;
      activeRun.setTimeScale?.(timeScale);
      await activeRun.reset();
      await session.restartRun((id) => activeRun?.getModel(id));
      audioHost.resume();
      publishState();
      return;
    }
    if (restart) {
      audioHost.suspend();
      activePoseSub?.dispose();
      activePoseSub = undefined;
      activeElectricalSub?.dispose();
      activeElectricalSub = undefined;
      activeSensorDebugSub?.dispose();
      activeSensorDebugSub = undefined;
      physicsSink?.(undefined);
      electricalSink?.(undefined);
      sensorDebugSink?.(undefined);
      const previous = activeRun;
      activeRun = undefined;
      await previous?.dispose();
    }
    let next: Scene3DRun;
    try {
      next = await factory(session.document, session.placements);
    } catch (cause) {
      if (restart) await session.exitRun();
      throw cause;
    }
    try {
      if (disposed) throw new Error('工作台已关闭');
      const model = (id: string) => next.getModel(id);
      if (restart) await session.restartRun(model);
      else await session.enterRun(model);
    } catch (cause) {
      audioHost.suspend();
      await next.dispose();
      if (restart) await session.exitRun();
      throw cause;
    }
    if (disposed) {
      await next.dispose();
      return;
    }
    const old = activeRun;
    activePoseSub?.dispose();
    activePoseSub = undefined;
    activeElectricalSub?.dispose();
    activeElectricalSub = undefined;
    activeSensorDebugSub?.dispose();
    activeSensorDebugSub = undefined;
    activeRun = next;
    paused = false;
    next.setTimeScale?.(timeScale);
    next.setDebugTelemetry?.(debugTelemetryWanted);
    next.setElectricalProbe?.(electricalProbeWanted);
    next.setSensorDebug?.(sensorDebugWanted);
    if (next.onDidPoseFrame !== undefined && next.bodyOrder !== undefined) {
      const order = next.bodyOrder;
      activePoseSub = next.onDidPoseFrame((frame) => {
        session.renderScene.applyBodyPoses(frame, order);
        physicsSink?.(frame, order);
      });
    }
    if (next.onDidElectricalSnapshot !== undefined) {
      activeElectricalSub = next.onDidElectricalSnapshot((snapshot) => {
        electricalSink?.(snapshot);
      });
    }
    if (next.onDidSensorDebugSnapshot !== undefined) {
      activeSensorDebugSub = next.onDidSensorDebugSnapshot((snapshot) => {
        sensorDebugSink?.(snapshot);
      });
    }
    audioHost.resume();
    publishState();
    await old?.dispose();
  }

  async function stop() {
    paused = false;
    audioHost.suspend();
    activePoseSub?.dispose();
    activePoseSub = undefined;
    activeElectricalSub?.dispose();
    activeElectricalSub = undefined;
    activeSensorDebugSub?.dispose();
    activeSensorDebugSub = undefined;
    physicsSink?.(undefined);
    electricalSink?.(undefined);
    sensorDebugSink?.(undefined);
    const old = activeRun;
    activeRun = undefined;
    htmlViews?.closeAll();
    await session.exitRun();
    await old?.dispose();
  }

  async function pauseRun() {
    if (activeRun === undefined || activeRun.pause === undefined || paused) return;
    await activeRun.pause();
    paused = true;
    audioHost.suspend();
    publishState();
  }

  async function resumeRun() {
    if (activeRun === undefined || activeRun.resume === undefined || !paused) return;
    await activeRun.resume();
    paused = false;
    audioHost.resume();
    publishState();
  }

  async function stepRun(steps = 1) {
    if (activeRun === undefined || activeRun.step === undefined) return;
    paused = true;
    audioHost.suspend();
    publishState();
    await activeRun.step(steps);
  }

  function setMuted(next: boolean) {
    if (audioHost.muted === next) return;
    audioHost.setMuted(next);
    publishState();
  }

  function setTimeScale(nextScale: number) {
    if (!Number.isFinite(nextScale) || nextScale <= 0) {
      throw new Error('仿真倍速必须是大于 0 的有限数值');
    }
    timeScale = nextScale;
    activeRun?.setTimeScale?.(nextScale);
    publishState();
  }

  async function loadPreview(document: Scene3DDocument) {
    const preview = await createView3DSession({
      ...options,
      document,
      createRenderScene: () => new RenderScene(() => invalidate?.()),
    });
    if (disposed) {
      preview.dispose();
      throw new Error('工作台已关闭');
    }
    previewSession = preview;
    preview.renderScene.makeTranslucent();
    return preview.renderScene;
  }

  function releasePreview() {
    const preview = previewSession;
    previewSession = undefined;
    preview?.dispose();
  }

  function contactAt(endpoint: Scene3DContactEndpoint) {
    const contact = session.renderScene.placements
      .get(endpoint.instance)
      ?.contacts.find(({ id }) => id === endpoint.contact);
    if (contact === undefined)
      throw new Error(`找不到触点 ${endpoint.instance}/${endpoint.contact}`);
    if (endpoint.connector !== undefined && contact.connector !== endpoint.connector)
      throw new Error(`触点 ${endpoint.contact} 不属于接插件 ${endpoint.connector}`);
    return contact;
  }

  const WAYPOINT_LIMIT = 32;

  function waypointAt(positionMm: Scene3DWaypointPoint): Scene3DWaypoint {
    if (!positionMm.every((value) => Number.isFinite(value)))
      throw new Error('拐点坐标必须是有限数值');
    return { positionMm: [positionMm[0], positionMm[1], positionMm[2]] };
  }

  function commitWaypoints(id: string, change: (waypoints: Scene3DWaypoint[]) => void) {
    const connection = session.document.connections.find((candidate) => candidate.id === id);
    if (connection === undefined) throw new Error(`找不到导线 ${id}`);
    const waypoints = (connection.waypoints ?? []).map(({ positionMm }) => waypointAt(positionMm));
    change(waypoints);
    if (waypoints.length > WAYPOINT_LIMIT) throw new Error(`导线最多 ${WAYPOINT_LIMIT} 个拐点`);
    return perform(() =>
      session.replaceDocument({
        ...session.document,
        connections: session.document.connections.map((candidate) => {
          if (candidate.id !== id) return candidate;
          if (waypoints.length === 0) {
            const rest = { ...candidate };
            delete rest.waypoints;
            return rest;
          }
          return { ...candidate, waypoints };
        }),
      }),
    );
  }

  const factoryHandlers: CommandHandlers = {
    'workbench.openContainer': (params) => openContainer((params as { readonly id: string }).id),
    'workbench.closeContainer': () => openContainer(undefined),
    'document.undo': () => perform(() => session.undo()),
    'document.redo': () => perform(() => session.redo()),
    'document.save': () => {
      session.save();
    },
    'simulation.start': () => perform(() => start(false)),
    'simulation.stop': () => perform(stop),
    'simulation.restart': () => perform(() => start(true)),
    'simulation.pause': () => perform(pauseRun),
    'simulation.resume': () => perform(resumeRun),
    'simulation.step': (params) => {
      const steps = (params as { readonly steps?: number } | undefined)?.steps;
      return perform(() => stepRun(steps));
    },
    'simulation.setTimeScale': (params) =>
      setTimeScale((params as { readonly timeScale: number }).timeScale),
    'scene3d.setMuted': (params) => setMuted((params as { readonly muted: boolean }).muted),
    'scene3d.setPhysics': (params) => {
      const physics = (params as { readonly physics: Scene3DPhysicsConfig | undefined }).physics;
      const nextDoc: Scene3DDocument =
        physics === undefined
          ? (() => {
              const rest = { ...session.document };
              delete rest.physics;
              return rest;
            })()
          : { ...session.document, physics };
      return perform(() => session.replaceDocument(nextDoc));
    },
    'scene3d.setPaths': (params) => {
      const paths = (params as { readonly paths: readonly Scene3DPath[] | undefined }).paths;
      const nextDoc: Scene3DDocument =
        paths === undefined || paths.length === 0
          ? (() => {
              const rest = { ...session.document };
              delete rest.paths;
              return rest;
            })()
          : { ...session.document, paths };
      return perform(() => session.replaceDocument(nextDoc));
    },
    'scene3d.attach': (params) => {
      const { child, parent, localPose } = params as {
        readonly child: string;
        readonly parent: Scene3DMount['parent'];
        readonly localPose?: Scene3DPose;
      };
      return perform(() =>
        session.replaceDocument(
          changeMount(
            session.document,
            child,
            localPose ?? relativePose(session.renderScene, child, parent),
            parent,
          ),
        ),
      );
    },
    'scene3d.detach': (params) => {
      const { child } = params as { readonly child: string };
      return perform(() =>
        session.replaceDocument(
          changeMount(session.document, child, relativePose(session.renderScene, child)),
        ),
      );
    },
    'scene3d.setPose': (params) => {
      const { id, pose } = params as { readonly id: string; readonly pose: Scene3DPose };
      return perform(() => session.replaceDocument(withPose(session.document, id, pose)));
    },
    'scene3d.setProperty': (params) => {
      const { instanceId, key, value } = params as {
        readonly instanceId: string;
        readonly key: string;
        readonly value: PropertyValue;
      };
      const instance = session.document.instances.find(({ id }) => id === instanceId);
      if (instance === undefined) throw new Error(`找不到器件 ${instanceId}`);
      return session.setProperties(instanceId, { ...instance.properties, [key]: value });
    },
    'scene3d.rename': (params) => {
      const { instanceId, name } = params as {
        readonly instanceId: string;
        readonly name?: string;
      };
      if (!session.document.instances.some(({ id }) => id === instanceId))
        throw new Error(`找不到器件 ${instanceId}`);
      const trimmed = name?.trim() ?? '';
      if (trimmed !== '') {
        const problem = sceneNameProblem(trimmed);
        if (problem !== undefined) throw new Error(`名称不合规：${problem}`);
        if (
          session.document.instances.some(
            (instance) => instance.id !== instanceId && instance.name === trimmed,
          )
        )
          throw new Error(`名称「${trimmed}」已被其他器件使用`);
      }
      return perform(() =>
        session.replaceDocument({
          ...session.document,
          instances: session.document.instances.map((instance) => {
            if (instance.id !== instanceId) return instance;
            if (trimmed === '') {
              const rest = { ...instance };
              delete rest.name;
              return rest;
            }
            return { ...instance, name: trimmed };
          }),
        }),
      );
    },
    'scene3d.connect': (params) => {
      const { from, to, color } = params as {
        readonly from: Scene3DContactEndpoint;
        readonly to: Scene3DContactEndpoint;
        readonly color?: string;
      };
      for (const endpoint of [from, to]) contactAt(endpoint);
      if (sameEndpoint(from, to)) throw new Error('不能把触点接到自身');
      if (
        session.document.connections.some(
          (connection) =>
            (sameEndpoint(connection.from, from) && sameEndpoint(connection.to, to)) ||
            (sameEndpoint(connection.from, to) && sameEndpoint(connection.to, from)),
        )
      )
        throw new Error('这两个触点之间已经有导线');
      const id = crypto.randomUUID();
      return perform(() =>
        session.replaceDocument({
          ...session.document,
          connections: [
            ...session.document.connections,
            { id, from, to, ...(color === undefined ? {} : { color }) },
          ],
        }),
      ).then(() => id);
    },
    'scene3d.disconnect': (params) => {
      const { id } = params as { readonly id: string };
      if (!session.document.connections.some((connection) => connection.id === id))
        throw new Error(`找不到导线 ${id}`);
      return perform(() =>
        session.replaceDocument({
          ...session.document,
          connections: session.document.connections.filter((connection) => connection.id !== id),
        }),
      );
    },
    'scene3d.setWireColor': (params) => {
      const { id, color } = params as { readonly id: string; readonly color?: string };
      if (!session.document.connections.some((connection) => connection.id === id))
        throw new Error(`找不到导线 ${id}`);
      const trimmed = color?.trim() ?? '';
      if (trimmed !== '' && !/^#[0-9a-f]{6}$/i.test(trimmed)) {
        throw new Error('导线颜色必须为 #RRGGBB 格式');
      }
      return perform(() =>
        session.replaceDocument({
          ...session.document,
          connections: session.document.connections.map((connection) => {
            if (connection.id !== id) return connection;
            if (trimmed === '') {
              const rest = { ...connection };
              delete rest.color;
              return rest;
            }
            return { ...connection, color: trimmed };
          }),
        }),
      );
    },
    'scene3d.addWaypoint': (params) => {
      const { id, positionMm, index } = params as {
        readonly id: string;
        readonly positionMm: Scene3DWaypointPoint;
        readonly index?: number;
      };
      return commitWaypoints(id, (waypoints) => {
        const at = Math.max(0, Math.min(index ?? waypoints.length, waypoints.length));
        waypoints.splice(at, 0, waypointAt(positionMm));
      });
    },
    'scene3d.moveWaypoint': (params) => {
      const { id, index, positionMm } = params as {
        readonly id: string;
        readonly index: number;
        readonly positionMm: Scene3DWaypointPoint;
      };
      return commitWaypoints(id, (waypoints) => {
        if (waypoints[index] === undefined) throw new Error(`找不到拐点 ${index}`);
        waypoints[index] = waypointAt(positionMm);
      });
    },
    'scene3d.removeWaypoint': (params) => {
      const { id, index } = params as { readonly id: string; readonly index: number };
      return commitWaypoints(id, (waypoints) => {
        if (waypoints[index] === undefined) throw new Error(`找不到拐点 ${index}`);
        waypoints.splice(index, 1);
      });
    },
    'scene3d.setWaypoints': (params) => {
      const { id, waypoints } = params as {
        readonly id: string;
        readonly waypoints: readonly Scene3DWaypointPoint[];
      };
      return commitWaypoints(id, (list) => {
        list.length = 0;
        for (const point of waypoints) list.push(waypointAt(point));
      });
    },
    'scene3d.resetRoute': (params) => {
      const { id } = params as { readonly id: string };
      return commitWaypoints(id, (waypoints) => {
        waypoints.length = 0;
      });
    },
  };

  async function executeCommand<K extends keyof Scene3DCommandMap>(
    id: K,
    ...args: WorkbenchCommandArgs<Scene3DCommandMap[K] & { readonly params: unknown }>
  ): Promise<(Scene3DCommandMap[K] & { readonly result: unknown })['result']> {
    if (disposed) throw new Error('工作台已关闭');
    const handler = handlers[id as string] ?? factoryHandlers[id as string];
    if (handler === undefined) throw new Error(`未知命令：${String(id)}`);
    try {
      const params = (args as readonly unknown[])[0];
      return (await handler(params)) as (Scene3DCommandMap[K] & {
        readonly result: unknown;
      })['result'];
    } catch (cause) {
      failed.fire({
        operation: String(id),
        code: 'scene3d/command-failed',
        error: cause,
      });
      throw cause;
    }
  }

  const workbench: Scene3DWorkbench = {
    contextKeys,
    onDidChangeContent: contentChanged.event,
    onDidChangeState: stateChanged.event,
    onDidReportDiagnostic: reported.event,
    onDidFailOperation: failed.event,
    getDocument: () => session.document,
    getState,
    executeCommand,
    audio: {
      get state() {
        return audioHost.state;
      },
      setMuted,
      setInstanceVolume: (instanceId, volume) => audioHost.setInstanceVolume(instanceId, volume),
      suspend: () => audioHost.suspend(),
      resume: () => audioHost.resume(),
    },
    undo: () => perform(() => session.undo()),
    redo: () => perform(() => session.redo()),
    save: () => session.save(),
    dispose() {
      if (disposed) return;
      disposed = true;
      abort.abort();
      subscription.dispose();
      activePoseSub?.dispose();
      activePoseSub = undefined;
      activeElectricalSub?.dispose();
      activeElectricalSub = undefined;
      activeSensorDebugSub?.dispose();
      activeSensorDebugSub = undefined;
      contentChanged.dispose();
      stateChanged.dispose();
      reported.dispose();
      failed.dispose();
      contextKeys.dispose();
      try {
        root.unmount();
        mount.remove();
        try {
          releasePreview();
        } finally {
          try {
            session.dispose();
          } finally {
            audioHost.dispose();
          }
        }
      } finally {
        void htmlViews?.dispose().catch(options.onDiagnostic ?? console.error);
        const run = activeRun;
        activeRun = undefined;
        if (run !== undefined) {
          void Promise.resolve()
            .then(() => run.dispose())
            .catch(options.onDiagnostic ?? console.error);
        }
      }
    },
  };
  const context: Scene3DWorkbenchExtensionContext = {
    workbench,
    contextKeys,
    signal: abort.signal,
  };

  const mount = host.ownerDocument.createElement('div');
  mount.className = 'mica-scene3d-mount';
  host.append(mount);
  if (options.viewBaseUrlTemplate !== undefined) {
    htmlViews = createHtmlViewHost({
      viewBaseUrlTemplate: options.viewBaseUrlTemplate,
      container: host,
      registry: options.registry,
      describe(instanceId) {
        if (disposed || busy || activeRun === undefined) return undefined;
        const instance = document.instances.find((item) => item.id === instanceId);
        const manifest = session.getManifest(instanceId);
        if (instance === undefined || manifest === undefined) return undefined;
        const dep = document.dependencies[instance.device];
        if (dep === undefined) return undefined;
        const props: Record<string, FusedPresentationProps[string]> = {};
        for (const [name, descriptor] of Object.entries(manifest.properties ?? {})) {
          const value = instance.properties?.[name] ?? descriptor.default;
          if (
            value === null ||
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean'
          ) {
            props[name] = value;
          }
        }
        return {
          device: instance.device,
          lock: { id: instance.device, version: dep.version, integrity: dep.integrity },
          props,
          methods: Object.keys(manifest.model?.methods ?? {}),
          events: Object.keys(manifest.model?.events ?? {}),
          hasModel: manifest.model !== undefined,
          views: manifest.view ?? {},
        };
      },
      model(instanceId): IFusedModelClient | undefined {
        const manifest = session.getManifest(instanceId);
        if (manifest?.model === undefined) return undefined;
        const client = activeRun?.getModel(instanceId);
        if (client === undefined) throw new Error('The view model session is disconnected');
        const events: Record<string, Event<ModelEvent<Value>>> = {};
        for (const [name, outlet] of Object.entries(client.events)) {
          if (outlet !== undefined) events[name] = outlet;
        }
        return { methods: client.methods, events };
      },
      onDiagnostic(failure) {
        const message = `${failure.title}: ${failure.message}`;
        reported.fire({
          code: failure.code,
          message,
          instanceId: failure.instanceId,
          severity: 'error',
        });
        options.onDiagnostic?.(new Error(message));
      },
    });
  }

  const root = createRoot(mount);
  root.render(
    <Workbench
      options={options}
      session={session}
      registry={registry}
      context={context}
      htmlViews={htmlViews}
      controls={{
        getState,
        onDidChangeState: stateChanged.event,
        perform,
        start,
        stop,
        pause: pauseRun,
        resume: resumeRun,
        step: stepRun,
        setTimeScale,
        setMuted,
        hasTimeControls: () => activeRun?.pause !== undefined && activeRun?.resume !== undefined,
        resolveResourceOption,
        readDiskOption,
        loadPreview,
        releasePreview,
        openContainer,
        syncContext,
        runCommand: (id, params) =>
          (executeCommand as unknown as (id: string, params?: unknown) => Promise<unknown>)(
            id,
            params,
          ),
        registerHandlers: (next) => {
          handlers = next;
        },
        hasWrench: () => activeRun?.applyExternalWrench !== undefined,
        applyWrench: (wrench) => {
          activeRun?.applyExternalWrench?.(wrench);
        },
        setDebugTelemetry: (enabled) => {
          debugTelemetryWanted = enabled;
          activeRun?.setDebugTelemetry?.(enabled);
        },
        registerPhysicsSink: (sink) => {
          physicsSink = sink;
        },
        hasElectricalProbe: () => activeRun?.setElectricalProbe !== undefined,
        setElectricalProbe: (enabled) => {
          electricalProbeWanted = enabled;
          activeRun?.setElectricalProbe?.(enabled);
        },
        registerElectricalSink: (sink) => {
          electricalSink = sink;
        },
        setSensorDebug: (request) => {
          sensorDebugWanted = request;
          activeRun?.setSensorDebug?.(request);
        },
        registerSensorDebugSink: (sink) => {
          sensorDebugSink = sink;
        },
      }}
      setInvalidation={(callback) => {
        invalidate = callback;
      }}
    />,
  );
  return workbench;
}
const BUILTIN_CONTAINERS: readonly IWorkbenchViewContainer[] = [
  { id: 'mica.inspector', title: '检查器', icon: 'info', order: -100 },
  { id: 'mica.objects', title: '对象列表', icon: 'list-tree', order: 100 },
  { id: 'mica.debug', title: '调试', icon: 'debug-alt', order: 200 },
  { id: 'mica.problems', title: '问题', icon: 'warning', order: 300 },
];
const TOOLS = [
  { id: 'select', title: '选择', icon: 'cursor' },
  { id: 'translate', title: '移动', icon: 'move' },
  { id: 'rotate', title: '旋转', icon: 'discard' },
  { id: 'wire', title: '接线', icon: 'plug' },
  { id: 'path', title: '铺设', icon: 'edit' },
] as const;

const SPEED_OPTIONS = [0.1, 0.25, 0.5, 1] as const;

function SpeedPicker({
  value,
  disabled,
  onSelect,
}: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onSelect: (scale: number) => void;
}) {
  const id = useId();
  const anchor = `--speed-picker-${id.replace(/[^a-z0-9-]/gi, '')}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const el = menuRef.current;
    if (el === null) return;
    const sync = () => setOpen(el.matches(':popover-open'));
    el.addEventListener('toggle', sync);
    sync();
    return () => el.removeEventListener('toggle', sync);
  }, []);

  return (
    <div
      className="mica-scene3d-speed-picker"
      style={{ '--speed-picker-anchor': anchor } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || menuRef.current?.matches(':popover-open') !== true) return;
        event.preventDefault();
        event.stopPropagation();
        menuRef.current.hidePopover();
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="mica-scene3d-speed-trigger"
        aria-label={`仿真倍速：${value}×`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="调整仿真时间倍速"
        popoverTarget={id}
        disabled={disabled}
      >
        <span>{`${value}×`}</span>
        <Icon name="chevron-down" />
      </button>
      <div
        id={id}
        ref={menuRef}
        popover="auto"
        role="menu"
        aria-label="仿真倍速"
        className="mica-scene3d-speed-menu"
      >
        {SPEED_OPTIONS.map((option) => {
          const checked = Math.abs(option - value) < 1e-6;
          return (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="mica-scene3d-speed-option"
              disabled={disabled}
              onClick={() => {
                menuRef.current?.hidePopover();
                triggerRef.current?.focus();
                onSelect(option);
              }}
            >
              <span>{`${option}×`}</span>
              {checked && <Icon name="check" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Workbench({
  options,
  session,
  registry,
  context,
  htmlViews,
  controls,
  setInvalidation,
}: {
  readonly options: Scene3DWorkbenchOptions;
  readonly session: View3DSession<RenderScene>;
  readonly registry: ContributionRegistry<Scene3DWorkbenchExtensionContext>;
  readonly context: Scene3DWorkbenchExtensionContext;
  readonly htmlViews: IHtmlViewHost | undefined;
  readonly controls: Pick<Scene3DWorkbench, 'getState' | 'onDidChangeState'> & {
    perform(operation: () => Promise<void>): Promise<void>;
    start(restart: boolean): Promise<void>;
    stop(): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    step(steps?: number): Promise<void>;
    setTimeScale(nextScale: number): void;
    setMuted(next: boolean): void;
    hasTimeControls(): boolean;
    readonly resolveResourceOption: ResourceResolver | undefined;
    readonly readDiskOption: DiskReader | undefined;
    loadPreview(document: Scene3DDocument): Promise<RenderScene>;
    releasePreview(): void;
    openContainer(id: string | undefined): void;
    runCommand(id: string, params?: unknown): Promise<unknown>;
    syncContext(next: {
      readonly tool?: Scene3DTool;
      readonly placing?: boolean;
      readonly selectionCount?: number;
    }): void;
    registerHandlers(handlers: Readonly<Record<string, (params: unknown) => unknown>>): void;
    hasWrench(): boolean;
    applyWrench(wrench: PhysicsExternalWrench): void;
    setDebugTelemetry(enabled: boolean): void;
    registerPhysicsSink(
      sink:
        | ((
            frame: PhysicsWorldPoseFrame | undefined,
            order?: readonly { readonly instanceId: string; readonly bodyId: string }[],
          ) => void)
        | undefined,
    ): void;
    hasElectricalProbe(): boolean;
    setElectricalProbe(enabled: boolean): void;
    registerElectricalSink(
      sink: ((snapshot: Scene3DElectricalSnapshot | undefined) => void) | undefined,
    ): void;
    setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
    registerSensorDebugSink(
      sink: ((snapshot: PhysicsSensorDebugSnapshot | undefined) => void) | undefined,
    ): void;
  };
  readonly setInvalidation: (callback: (() => void) | undefined) => void;
}) {
  const [selection, setSelection] = useState<string>();
  const [tool, setTool] = useState<Scene3DTool>('select');
  const [runTool, setRunTool] = useState<'select' | 'push' | 'probe'>('select');
  const [livePinsExpanded, setLivePinsExpanded] = useState(false);
  const [electricalSnapshot, setElectricalSnapshot] = useState<Scene3DElectricalSnapshot>();
  const [livePose, setLivePose] = useState<Scene3DPose>();
  const [debugLayers, setDebugLayers] = useState<DebugOverlayLayers>({
    contacts: true,
    colliders: true,
    joints: true,
    com: true,
    contactForces: true,
    rayArrays: true,
    cameras: true,
    magnetic: true,
    fieldsAndWelds: true,
    beaconsAndFt: true,
  });
  const [cameraPreviewEnabled, setCameraPreviewEnabled] = useState(false);
  const [cameraPreviewMode, setCameraPreviewMode] = useState<'single' | 'grid'>('single');
  const [selectedCameraKey, setSelectedCameraKey] = useState<string>();
  const [cameraUserLocked, setCameraUserLocked] = useState(false);
  const [cameraFrames, setCameraFrames] = useState<
    ReadonlyMap<string, PhysicsSensorDebugCameraFrame>
  >(() => new Map());
  const [camera, setCamera] = useState<Scene3DCamera>('perspective');
  const [followCamera, setFollowCamera] = useState(false);
  const [draftPose, setDraftPose] = useState<Scene3DPose>();
  const [placement, setPlacement] = useState<
    | {
        readonly kind: 'device';
        readonly id: string;
        readonly lock: DeviceLock;
        readonly base: Scene3DDocument;
        readonly preview: RenderScene;
        readonly anchor: string;
      }
    | {
        readonly kind: 'template';
        readonly template: Scene3DTemplate;
        readonly rootIndex: number;
        readonly base: Scene3DDocument;
        readonly preview: RenderScene;
        readonly anchor: string;
      }
  >();
  const [placementTarget, setPlacementTarget] = useState<Scene3DMount['parent']>();
  const [placementKind, setPlacementKind] = useState<PlacementKind>();
  const [moveSnap, setMoveSnap] = useState(false);
  const [snapStatus, setSnapStatus] = useState<Scene3DSnapStatus>();
  const [pendingWire, setPendingWire] = useState<Scene3DContactEndpoint>();
  const [selectedWire, setSelectedWire] = useState<string>();
  const [selectedPathId, setSelectedPathId] = useState<string>();
  const [pathToolKind, setPathToolKind] = useState<Scene3DPathKind>('magnetic');
  const [pathDraftCount, setPathDraftCount] = useState(0);
  const [hoverContact, setHoverContact] = useState<{
    readonly endpoint: Scene3DContactEndpoint;
    readonly x: number;
    readonly y: number;
  }>();
  const [hoverWireCallout, setHoverWireCallout] = useState<{
    readonly id: string;
    readonly x: number;
    readonly y: number;
  }>();
  const [hoverControlCallout, setHoverControlCallout] = useState<Scene3DControlHover>();
  const [error, setError] = useState<string>();
  const [propertyHeight, setPropertyHeight] = useState<number>();
  const [emptyPropertiesCollapsed, setEmptyPropertiesCollapsed] = useState(false);
  const [, setHtmlViewVersion] = useState(0);
  useEffect(() => {
    if (htmlViews === undefined) return;
    const sub = htmlViews.onDidChange(() => setHtmlViewVersion((n) => n + 1));
    return () => sub.dispose();
  }, [htmlViews]);
  const state = useSyncExternalStore((notify) => {
    const sub = controls.onDidChangeState(notify);
    return () => sub.dispose();
  }, controls.getState);
  const { busy, mode, activeContainer, paused, timeScale, muted } = state;
  const running = mode === 'run';
  const hasWrench = running && controls.hasWrench();
  const hasElectricalProbe = running && controls.hasElectricalProbe();
  const hasTimeControls = running && controls.hasTimeControls();
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const document = useSyncExternalStore(
    (notify) => {
      const sub = session.onDidChange(notify);
      return () => sub.dispose();
    },
    () => session.document,
  );
  const scene = useSyncExternalStore(
    (notify) => {
      const sub = session.onDidChange(notify);
      return () => sub.dispose();
    },
    () => session.renderScene,
  );
  const sceneStructure = useSyncExternalStore(
    (notify) => {
      const sub = session.onDidChange(notify);
      return () => sub.dispose();
    },
    () => session.renderScene.structureVersion,
  );
  const viewportHost = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const viewport = useRef<ReturnType<typeof createViewport>>(undefined);
  const nameInput = useRef<HTMLInputElement>(null);
  const renderFrameTimesRef = useRef<number[]>([]);
  const simSamplesRef = useRef<Array<{ readonly wallMs: number; readonly simTimeMs: number }>>([]);
  const latestSimTimeMsRef = useRef(0);
  const runningRef = useRef(running);
  runningRef.current = running;
  const [stats, setStats] = useState<{
    readonly fps: number;
    readonly speedText: string;
    readonly simTimeMs: number;
  }>({
    fps: 0,
    speedText: '—',
    simTimeMs: 0,
  });

  useEffect(() => {
    controls.registerElectricalSink((snap) => setElectricalSnapshot(snap));
    return () => controls.registerElectricalSink(undefined);
  }, [controls]);

  useEffect(() => {
    controls.registerSensorDebugSink((snapshot) => {
      viewport.current?.setSensorDebug(snapshot);
      if (snapshot === undefined) {
        setCameraFrames((prev) => (prev.size === 0 ? prev : new Map()));
        return;
      }
      if (snapshot.cameras !== undefined) {
        setCameraFrames((prev) => {
          const next = new Map(prev);
          for (const frame of snapshot.cameras!) {
            next.set(`${frame.instanceId}\u0000${frame.cameraId}`, frame);
          }
          return next;
        });
      }
    });
    return () => controls.registerSensorDebugSink(undefined);
  }, [controls]);

  useEffect(() => {
    if (!running) {
      simSamplesRef.current.length = 0;
      latestSimTimeMsRef.current = 0;
      setElectricalSnapshot(undefined);
      setCameraFrames((prev) => (prev.size === 0 ? prev : new Map()));
      viewport.current?.setSensorDebug(undefined);
      setRunTool('select');
    }
  }, [running]);

  useEffect(() => {
    const sampleInterval = window.setInterval(() => {
      const now = performance.now();
      const cutoff = now - 1000;

      const frames = renderFrameTimesRef.current;
      let pruneFrames = 0;
      while (pruneFrames < frames.length && frames[pruneFrames]! < cutoff) {
        pruneFrames += 1;
      }
      if (pruneFrames > 0) frames.splice(0, pruneFrames);
      let nextFps = 0;
      if (frames.length > 0 && now - frames[frames.length - 1]! <= 400) {
        if (frames.length < 2) {
          nextFps = 1;
        } else {
          const first = frames[0]!;
          const last = frames[frames.length - 1]!;
          const span = Math.max(16, last - first, now - first - 32);
          nextFps = Math.round(((frames.length - 1) * 1000) / span);
        }
      }

      const samples = simSamplesRef.current;
      let pruneSamples = 0;
      while (pruneSamples < samples.length && samples[pruneSamples]!.wallMs < cutoff) {
        pruneSamples += 1;
      }
      if (pruneSamples > 0) samples.splice(0, pruneSamples);
      let nextSpeedText = '—';
      if (runningRef.current && pausedRef.current) {
        nextSpeedText = '已暂停';
      } else if (runningRef.current && samples.length >= 2) {
        const first = samples[0]!;
        const last = samples[samples.length - 1]!;
        if (now - last.wallMs <= 1000) {
          const dtWall = last.wallMs - first.wallMs;
          const dtSim = last.simTimeMs - first.simTimeMs;
          if (dtWall >= 50 && dtSim >= 0) {
            nextSpeedText = `${(dtSim / dtWall).toFixed(2)}×`;
          }
        }
      }

      const nextSimTimeMs = runningRef.current ? latestSimTimeMsRef.current : 0;
      setStats((prev) =>
        prev.fps === nextFps && prev.speedText === nextSpeedText && prev.simTimeMs === nextSimTimeMs
          ? prev
          : { fps: nextFps, speedText: nextSpeedText, simTimeMs: nextSimTimeMs },
      );
    }, 250);
    return () => window.clearInterval(sampleInterval);
  }, []);

  const report = (cause: unknown) => {
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    setError(failure.message);
    options.onDiagnostic?.(failure);
  };
  const reportRef = useRef(report);
  reportRef.current = report;

  function action(operation: () => Promise<void>) {
    setError(undefined);
    void controls.perform(operation).catch(report);
  }

  function command(operation: () => Promise<void>) {
    setError(undefined);
    return controls.perform(operation).catch((cause: unknown) => {
      report(cause);
      throw cause;
    });
  }

  function select(id: string | undefined) {
    setSelection(id);
    if (id !== undefined) setSelectedWire(undefined);
    setSelectedPathId(undefined);
    setDraftPose(undefined);
    if (id !== undefined && activeContainer !== 'mica.objects' && activeContainer !== 'mica.debug')
      controls.openContainer('mica.inspector');
  }

  function hover(endpoint: Scene3DContactEndpoint | undefined, x: number, y: number) {
    if (endpoint === undefined) {
      setHoverContact(undefined);
      return;
    }
    const width = viewportHost.current?.clientWidth ?? 0;
    const height = viewportHost.current?.clientHeight ?? 0;
    setHoverContact({
      endpoint,
      x: Math.min(x, Math.max(0, width - 8)),
      y: Math.min(y, Math.max(0, height - 8)),
    });
  }

  function hoverWire(id: string | undefined, x: number, y: number) {
    setHoverWireCallout(
      id === undefined
        ? undefined
        : {
            id,
            x: Math.min(x, Math.max(0, viewportHost.current?.clientWidth ?? x)),
            y: Math.min(y, Math.max(0, viewportHost.current?.clientHeight ?? y)),
          },
    );
  }

  function selectPath(id: string | undefined) {
    setSelectedPathId(id);
    if (id !== undefined) {
      setSelection(undefined);
      setSelectedWire(undefined);
      setPendingWire(undefined);
      setDraftPose(undefined);
      if (activeContainer !== 'mica.objects' && activeContainer !== 'mica.debug')
        controls.openContainer('mica.inspector');
    }
  }

  function replacePaths(nextPaths: readonly Scene3DPath[]) {
    action(async () => {
      const nextDoc: Scene3DDocument =
        nextPaths.length === 0
          ? (() => {
              const rest = { ...session.document };
              delete rest.paths;
              return rest;
            })()
          : { ...session.document, paths: nextPaths };
      await session.replaceDocument(nextDoc);
    });
  }

  function commitPath(path: Scene3DPath) {
    if (disabled) return;
    const current = session.document.paths ?? [];
    action(async () => {
      await session.replaceDocument({
        ...session.document,
        paths: [...current, path],
      });
      selectPath(path.id);
    });
  }

  function updatePath(nextPath: Scene3DPath) {
    if (disabled) return;
    const vp = viewport.current;
    const conformed = vp === undefined ? nextPath : vp.reconformPath(nextPath);
    const current = session.document.paths ?? [];
    replacePaths(current.map((item) => (item.id === conformed.id ? conformed : item)));
  }

  function updatePathPoints(id: string, pointsMm: readonly Scene3DPoint3[]) {
    if (disabled) return;
    const current = session.document.paths ?? [];
    const existing = current.find((item) => item.id === id);
    if (existing === undefined) return;
    updatePath({ ...existing, pointsMm });
  }

  function removePath(id: string) {
    if (disabled) return;
    const current = session.document.paths ?? [];
    replacePaths(current.filter((item) => item.id !== id));
    if (selectedPathId === id) setSelectedPathId(undefined);
  }

  const handlers = useRef({
    select,
    transform,
    place,
    wire,
    selectWire,
    hover,
    hoverWire,
    addWaypoint,
    moveWaypoint,
    removeWaypoint,
    selectPath,
    commitPath,
    updatePathPoints,
  });
  handlers.current = {
    select,
    transform,
    place,
    wire,
    selectWire,
    hover,
    hoverWire,
    addWaypoint,
    moveWaypoint,
    removeWaypoint,
    selectPath,
    commitPath,
    updatePathPoints,
  };
  function samePathSamples(
    a: readonly Scene3DPoint3[] | undefined,
    b: readonly Scene3DPoint3[] | undefined,
  ): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const pa = a[i]!;
      const pb = b[i]!;
      if (
        Math.abs(pa[0] - pb[0]) > 0.2 ||
        Math.abs(pa[1] - pb[1]) > 0.2 ||
        Math.abs(pa[2] - pb[2]) > 0.2
      ) {
        return false;
      }
    }
    return true;
  }

  function transform(
    id: string,
    pose: Scene3DPose,
    commit: boolean,
    mountCommit?: Scene3DMountCommit,
  ) {
    if (!commit) {
      setDraftPose(pose);
      return;
    }
    const previous = getPose(session.document, id);
    action(async () => {
      try {
        let nextDoc =
          mountCommit !== undefined
            ? changeMount(session.document, id, pose, mountCommit.parent)
            : withPose(session.document, id, pose);
        const vp = viewport.current;
        if (
          mountCommit === undefined &&
          vp !== undefined &&
          nextDoc.paths !== undefined &&
          nextDoc.paths.length > 0
        ) {
          let anyPathChanged = false;
          const nextPaths = nextDoc.paths.map((item) => {
            const conformed = vp.reconformPath(item);
            if (!samePathSamples(item.sampledPointsMm, conformed.sampledPointsMm)) {
              anyPathChanged = true;
              return conformed;
            }
            return item;
          });
          if (anyPathChanged) {
            nextDoc = { ...nextDoc, paths: nextPaths };
          }
        }
        await session.replaceDocument(nextDoc);
      } catch (cause) {
        const object = session.renderScene.instance(id);
        if (object !== undefined) applyPose(object, previous);
        viewport.current?.invalidate();
        throw cause;
      } finally {
        setDraftPose(undefined);
      }
    });
  }

  useEffect(() => {
    const clearModifier = () => viewport.current?.setSnapModifier(false);
    window.addEventListener('blur', clearModifier);
    return () => window.removeEventListener('blur', clearModifier);
  }, []);

  useLayoutEffect(() => {
    if (viewportHost.current === null) return;
    try {
      const value = createViewport(viewportHost.current, {
        select: (id) => handlers.current.select(id),
        transform: (id, pose, commit, mountCommit) =>
          handlers.current.transform(id, pose, commit, mountCommit),
        endTransform: () => setDraftPose(undefined),
        snapStatus: setSnapStatus,
        preview: setPlacementKind,
        place: (pose) => handlers.current.place(pose),
        wire: (endpoint, waypoints) => handlers.current.wire(endpoint, waypoints),
        selectWire: (id) => handlers.current.selectWire(id),
        addWaypoint: (id, positionMm, index) => handlers.current.addWaypoint(id, positionMm, index),
        moveWaypoint: (id, index, positionMm) =>
          handlers.current.moveWaypoint(id, index, positionMm),
        removeWaypoint: (id, index) => handlers.current.removeWaypoint(id, index),
        hover: (endpoint, x, y) => handlers.current.hover(endpoint, x, y),
        hoverWire: (id, x, y) => handlers.current.hoverWire(id, x, y),
        hoverControl: (info) => setHoverControlCallout(info),
        applyWrench: (wrench) => controls.applyWrench(wrench),
        selectPath: (id) => handlers.current.selectPath(id),
        commitPath: (path) => handlers.current.commitPath(path),
        updatePathPoints: (id, pointsMm) => handlers.current.updatePathPoints(id, pointsMm),
        pathDraftStatus: setPathDraftCount,
        onRenderFrame: (nowMs) => {
          renderFrameTimesRef.current.push(nowMs);
        },
      });
      viewport.current = value;
      controls.registerPhysicsSink((frame, order) => {
        value.setPhysicsDebug(frame, order);
        if (frame === undefined) {
          simSamplesRef.current.length = 0;
          latestSimTimeMsRef.current = 0;
          return;
        }
        if (frame.simTimeMs !== undefined) {
          latestSimTimeMsRef.current = frame.simTimeMs;
          if (pausedRef.current) {
            setStats((prev) => ({
              ...prev,
              speedText: '已暂停',
              simTimeMs: frame.simTimeMs!,
            }));
          }
          const wallMs = performance.now();
          const samples = simSamplesRef.current;
          const prev = samples.length > 0 ? samples[samples.length - 1] : undefined;
          if (prev !== undefined && frame.simTimeMs < prev.simTimeMs) {
            samples.length = 0;
          }
          samples.push({ wallMs, simTimeMs: frame.simTimeMs });
        }
      });
      setInvalidation(value.invalidate);
      value.setScene(
        session.renderScene,
        session.document.connections,
        session.renderScene.structureVersion,
      );
      value.fit();
      return () => {
        controls.registerPhysicsSink(undefined);
        setInvalidation(undefined);
        viewport.current = undefined;
        value.dispose();
      };
    } catch (cause) {
      reportRef.current(cause);
    }
  }, [session, setInvalidation]);

  const selected = document.instances.find(({ id }) => id === selection);
  const activeId = selected?.id;
  const disabled = busy || running;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const wantsElectricalTelemetry =
    running && (runTool === 'probe' || (activeId !== undefined && livePinsExpanded));
  useEffect(() => {
    controls.setElectricalProbe(wantsElectricalTelemetry);
    return () => controls.setElectricalProbe(false);
  }, [controls, wantsElectricalTelemetry]);
  useEffect(() => {
    if (htmlViews === undefined) return;
    for (const view of htmlViews.views) {
      if (view.location === 'sidebar' && view.instanceId !== activeId) {
        view.close();
      }
    }
  }, [htmlViews, activeId]);
  const [groundTextureUrl, setGroundTextureUrl] = useState<string | undefined>(undefined);
  const [groundAssetRevision, setGroundAssetRevision] = useState(0);
  const groundTexture = resolveScene3DPhysics(document.physics).ground.texture;
  useEffect(() => {
    if (groundTexture === undefined) {
      setGroundTextureUrl(undefined);
      return;
    }
    if (groundTexture.src !== undefined) {
      setGroundTextureUrl(groundTexture.src);
      return;
    }
    const assetId = groundTexture.assetId;
    if (assetId === undefined || options.assets === undefined) {
      setGroundTextureUrl(undefined);
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void options.assets
      .read(assetId, controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted) return;
        const lower = groundTexture.name?.toLowerCase();
        const type = lower?.endsWith('.svg')
          ? 'image/svg+xml'
          : lower?.endsWith('.jpg') || lower?.endsWith('.jpeg')
            ? 'image/jpeg'
            : lower?.endsWith('.webp')
              ? 'image/webp'
              : lower?.endsWith('.gif')
                ? 'image/gif'
                : 'image/png';
        objectUrl = URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
        setGroundTextureUrl(objectUrl);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        reportRef.current(cause);
        setGroundTextureUrl(undefined);
      });
    return () => {
      controller.abort();
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [
    groundTexture?.assetId,
    groundTexture?.name,
    groundTexture?.src,
    options.assets,
    groundAssetRevision,
  ]);
  const placing = placement?.base === document ? placement : undefined;
  useLayoutEffect(() => {
    viewport.current?.setScene(scene, document.connections, sceneStructure);
    viewport.current?.setSelection(activeId, running ? 'select' : tool);
  }, [scene, sceneStructure, activeId, running, tool, document.connections]);
  useLayoutEffect(() => {
    viewport.current?.setWiring(pendingWire, selectedWire);
  }, [pendingWire, selectedWire, scene, sceneStructure]);
  useLayoutEffect(() => {
    viewport.current?.setGround(resolveScene3DPhysics(document.physics).ground, groundTextureUrl);
  }, [document.physics, groundTextureUrl, scene]);
  useLayoutEffect(() => {
    viewport.current?.setDebug(activeContainer === 'mica.debug' ? document.connections : undefined);
    viewport.current?.setDebugLayers(debugLayers);
    controls.setDebugTelemetry(
      activeContainer === 'mica.debug' && Boolean(debugLayers.com || debugLayers.contactForces),
    );
  }, [
    controls,
    scene,
    sceneStructure,
    activeContainer,
    document.connections,
    debugLayers,
    running,
  ]);
  useLayoutEffect(() => {
    viewport.current?.setRunInteraction(hasWrench && runTool === 'push');
    viewport.current?.setProbeMode(running && hasElectricalProbe && runTool === 'probe');
    viewport.current?.setControlsEnabled(running && !busy && runTool === 'select');
  }, [running, busy, hasWrench, hasElectricalProbe, runTool]);
  useLayoutEffect(() => {
    const active = !running && !busy && tool === 'translate' && placing === undefined;
    viewport.current?.setMoveSnap(active && moveSnap);
    if (!active) setSnapStatus(undefined);
  }, [running, busy, tool, placing, moveSnap]);
  useLayoutEffect(() => {
    viewport.current?.setPlacement(placing?.preview, placementTarget, placing?.anchor);
    if (placement !== undefined && placing === undefined) {
      setPlacement(undefined);
      setPlacementTarget(undefined);
      setPlacementKind(undefined);
      try {
        controls.releasePreview();
      } catch (cause) {
        reportRef.current(cause);
      }
    }
  }, [controls, placing, placement, placementTarget]);

  const mounted = document.mounts.find(({ child }) => child === activeId);
  const pose = activeId === undefined ? IDENTITY_POSE : (draftPose ?? getPose(document, activeId));
  const manifest = activeId === undefined ? undefined : session.getManifest(activeId);
  const getViewLayout = (instanceId: string): InstanceViewLayout | undefined => {
    const instanceManifest = session.getManifest(instanceId);
    if (instanceManifest === undefined) return undefined;
    const saved = document.instances.find((item) => item.id === instanceId)?.viewLayout;
    const availableHeight = sectionRef.current?.clientHeight ?? 640;
    return resolveViewLayout(saved, instanceManifest.view, availableHeight);
  };
  const changeViewLayout = (instanceId: string, next: InstanceViewLayout | undefined) => {
    try {
      session.setViewLayout(instanceId, next);
    } catch (cause) {
      report(cause);
      return;
    }
    const instanceManifest = session.getManifest(instanceId);
    const availableHeight = sectionRef.current?.clientHeight ?? 640;
    const resolved =
      instanceManifest === undefined
        ? undefined
        : resolveViewLayout(next, instanceManifest.view, availableHeight);
    if (resolved !== undefined) {
      for (const handle of htmlViews?.views ?? []) {
        if (handle.instanceId !== instanceId) continue;
        const target = resolved.views.find((view) => view.viewId === handle.viewId);
        if (target === undefined) handle.close();
        else {
          handle.setLocation(target.location);
          handle.setVisible(!target.collapsed || target.location === 'floating');
        }
      }
    }
  };
  const openView = (instanceId: string, viewId: string, location?: 'sidebar' | 'floating') => {
    if (!running || busy || htmlViews === undefined) return;
    const currentLayout = getViewLayout(instanceId);
    const target = currentLayout?.views.find((view) => view.viewId === viewId);
    if (currentLayout === undefined || target === undefined) return;
    const nextLocation = location ?? target.location;
    if (target.collapsed || target.location !== nextLocation) {
      changeViewLayout(instanceId, {
        ...currentLayout,
        views: currentLayout.views.map((view) =>
          view.viewId === viewId ? { ...view, collapsed: false, location: nextLocation } : view,
        ),
      });
    }
    if (nextLocation === 'sidebar') {
      setSelection(instanceId);
      setSelectedWire(undefined);
      controls.openContainer('mica.inspector');
    }
    const existing = htmlViews.get(instanceId, viewId);
    if (existing !== undefined) {
      existing.setLocation(nextLocation);
      existing.setVisible(true);
      existing.focus();
      return;
    }
    void htmlViews
      .open({ instanceId, viewId, location: nextLocation })
      .then((handle) => {
        handle.setLocation(nextLocation);
        handle.setVisible(true);
        handle.focus();
      })
      .catch((cause: unknown) => {
        if (context.signal.aborted) return;
        if (isHtmlViewError(cause) && cause.code === 'view/unavailable-mode') return;
        report(cause);
      });
  };
  const setViewLocation = (
    instanceId: string,
    viewId: string,
    location: 'sidebar' | 'floating',
  ) => {
    const currentLayout = getViewLayout(instanceId);
    if (currentLayout === undefined) return;
    changeViewLayout(instanceId, {
      ...currentLayout,
      views: currentLayout.views.map((view) =>
        view.viewId === viewId ? { ...view, location, collapsed: false } : view,
      ),
    });
    if (location === 'sidebar') {
      setSelection(instanceId);
      setSelectedWire(undefined);
      controls.openContainer('mica.inspector');
    }
    if (running && !busy && htmlViews !== undefined) {
      const existing = htmlViews.get(instanceId, viewId);
      if (existing !== undefined) {
        existing.setLocation(location);
        existing.setVisible(true);
        existing.focus();
      } else {
        openView(instanceId, viewId, location);
      }
    }
  };
  const firstDynamicId = document.instances.find(({ id }) =>
    scene.placements.get(id)?.bodies.some(({ kind }) => kind === 'dynamic'),
  )?.id;
  const followTargetId = followCamera ? (activeId ?? firstDynamicId) : undefined;
  useLayoutEffect(() => {
    viewport.current?.setFollowTarget(followTargetId);
  }, [followTargetId, scene]);

  useEffect(() => {
    if (!running || activeContainer !== 'mica.inspector' || activeId === undefined) {
      setLivePose(undefined);
      return;
    }
    setLivePose(scene.liveWorldPose(activeId));
    const timer = window.setInterval(() => {
      setLivePose(scene.liveWorldPose(activeId));
    }, 120);
    return () => window.clearInterval(timer);
  }, [running, activeContainer, activeId, scene]);
  const labels = new Map<string, string>();
  {
    const counts = new Map<string, number>();
    for (const instance of document.instances) {
      const base = instance.name ?? session.getManifest(instance.id)?.displayName ?? instance.id;
      const seen = (counts.get(base) ?? 0) + 1;
      counts.set(base, seen);
      labels.set(instance.id, seen === 1 ? base : `${base} ${seen}`);
    }
  }
  const label = (id: string) => labels.get(id) ?? id;
  const sensorCaps = useMemo(() => {
    let hasRayArrays = false;
    let hasCameras = false;
    let hasMagnetic = false;
    let hasFieldsAndWelds = false;
    let hasBeaconsAndFt = false;
    let hasDynamicWelds = false;
    let hasBeaconReceivers = false;
    let hasForceTorque = false;
    for (const p of scene.placements.values()) {
      if ((p.rayArrays?.length ?? 0) > 0) hasRayArrays = true;
      if ((p.cameras?.length ?? 0) > 0) hasCameras = true;
      if (
        (p.magneticPaths?.length ?? 0) > 0 ||
        (p.magnets?.length ?? 0) > 0 ||
        (p.magneticSensors?.length ?? 0) > 0
      ) {
        hasMagnetic = true;
      }
      if ((p.dynamicWelds?.length ?? 0) > 0) hasDynamicWelds = true;
      if (
        (p.scalarSources?.length ?? 0) > 0 ||
        (p.scalarSensors?.length ?? 0) > 0 ||
        (p.dynamicWelds?.length ?? 0) > 0
      ) {
        hasFieldsAndWelds = true;
      }
      if ((p.beaconReceivers?.length ?? 0) > 0) hasBeaconReceivers = true;
      if ((p.forceTorqueSensors?.length ?? 0) > 0) hasForceTorque = true;
      if (
        (p.beacons?.length ?? 0) > 0 ||
        (p.beaconReceivers?.length ?? 0) > 0 ||
        (p.gnssSensors?.length ?? 0) > 0 ||
        (p.forceTorqueSensors?.length ?? 0) > 0
      ) {
        hasBeaconsAndFt = true;
      }
    }
    return {
      hasAny: hasRayArrays || hasCameras || hasMagnetic || hasFieldsAndWelds || hasBeaconsAndFt,
      hasRayArrays,
      hasCameras,
      hasMagnetic,
      hasFieldsAndWelds,
      hasBeaconsAndFt,
      hasDynamicWelds,
      hasBeaconReceivers,
      hasForceTorque,
    };
  }, [scene, sceneStructure]);

  const sceneCameras = useMemo<readonly Scene3DCameraDescriptor[]>(() => {
    const list: Scene3DCameraDescriptor[] = [];
    let colorIdx = 0;
    for (const placement of scene.placements.values()) {
      for (const cam of placement.cameras ?? []) {
        const key = `${placement.instanceId}\u0000${cam.id}`;
        const color = DEBUG_CAMERA_COLORS[colorIdx % DEBUG_CAMERA_COLORS.length]!;
        colorIdx += 1;
        list.push({
          key,
          instanceId: placement.instanceId,
          cameraId: cam.id,
          label: `${label(placement.instanceId)} · ${cam.id}`,
          color,
          width: cam.width,
          height: cam.height,
          format: cam.format ?? 'gray',
          nearMm: cam.nearMm ?? 10,
          farMm: cam.farMm ?? 1000,
        });
      }
    }
    return list;
  }, [scene, sceneStructure, document]);

  const resolvedCameraKey = useMemo(() => {
    if (sceneCameras.length === 0) return '';
    if (
      selectedCameraKey !== undefined &&
      sceneCameras.some(({ key }) => key === selectedCameraKey)
    ) {
      return selectedCameraKey;
    }
    return sceneCameras[0]!.key;
  }, [sceneCameras, selectedCameraKey]);

  useEffect(() => {
    if (sceneCameras.length === 0) {
      setSelectedCameraKey(undefined);
      setCameraUserLocked(false);
      return;
    }
    if (activeId !== undefined && !cameraUserLocked) {
      const match = sceneCameras.find(({ instanceId }) => instanceId === activeId);
      if (match !== undefined && match.key !== selectedCameraKey) {
        setSelectedCameraKey(match.key);
      }
    }
  }, [activeId, cameraUserLocked, sceneCameras, selectedCameraKey]);

  const wantedCameras = useMemo<readonly PhysicsSensorDebugCameraRef[] | undefined>(() => {
    if (!running || !cameraPreviewEnabled || sceneCameras.length === 0) return undefined;
    if (cameraPreviewMode === 'grid' && sceneCameras.length > 1) {
      return sceneCameras.slice(0, 4).map(({ instanceId, cameraId }) => ({ instanceId, cameraId }));
    }
    const active = sceneCameras.find(({ key }) => key === resolvedCameraKey) ?? sceneCameras[0];
    return active === undefined
      ? undefined
      : [{ instanceId: active.instanceId, cameraId: active.cameraId }];
  }, [running, cameraPreviewEnabled, cameraPreviewMode, sceneCameras, resolvedCameraKey]);

  const activeSensorLayers = running && activeContainer === 'mica.debug';
  const sensorDebugRequest = useMemo<PhysicsSensorDebugRequest | undefined>(() => {
    if (!running) return undefined;
    const rayArrays =
      activeSensorLayers && sensorCaps.hasRayArrays && (debugLayers.rayArrays ?? true);
    const dynamicWelds =
      activeSensorLayers && sensorCaps.hasDynamicWelds && (debugLayers.fieldsAndWelds ?? true);
    const beacons =
      activeSensorLayers && sensorCaps.hasBeaconReceivers && (debugLayers.beaconsAndFt ?? true);
    const forceTorque =
      activeSensorLayers && sensorCaps.hasForceTorque && (debugLayers.beaconsAndFt ?? true);
    const cameras = wantedCameras;
    if (
      !rayArrays &&
      !dynamicWelds &&
      !beacons &&
      !forceTorque &&
      (cameras === undefined || cameras.length === 0)
    ) {
      return undefined;
    }
    return {
      ...(rayArrays ? { rayArrays: true } : {}),
      ...(dynamicWelds ? { dynamicWelds: true } : {}),
      ...(beacons ? { beacons: true } : {}),
      ...(forceTorque ? { forceTorque: true } : {}),
      ...(cameras !== undefined && cameras.length > 0 ? { cameras } : {}),
    };
  }, [running, activeSensorLayers, sensorCaps, debugLayers, wantedCameras]);

  useEffect(() => {
    controls.setSensorDebug(sensorDebugRequest);
    if (sensorDebugRequest === undefined) {
      viewport.current?.setSensorDebug(undefined);
    }
  }, [controls, sensorDebugRequest]);
  const formatEndpoint = (endpoint: Scene3DContactEndpoint) =>
    `${label(endpoint.instance)} · ${
      endpoint.connector === undefined
        ? endpoint.contact
        : `${endpoint.connector} / ${endpoint.contact}`
    }`;
  const activeWire =
    selectedWire === undefined
      ? undefined
      : document.connections.find(({ id }) => id === selectedWire);
  const activePath =
    selectedPathId === undefined
      ? undefined
      : document.paths?.find(({ id }) => id === selectedPathId);

  useLayoutEffect(() => {
    viewport.current?.setPaths(document.paths, activePath?.id, running);
  }, [document.paths, activePath?.id, running, scene, sceneStructure]);

  useLayoutEffect(() => {
    viewport.current?.setPathToolKind(pathToolKind);
  }, [pathToolKind]);

  useLayoutEffect(() => {
    if (
      selectedPathId !== undefined &&
      !(document.paths?.some(({ id }) => id === selectedPathId) ?? false)
    ) {
      setSelectedPathId(undefined);
    }
  }, [document.paths, selectedPathId]);
  const hoveredContact =
    hoverContact === undefined
      ? undefined
      : scene.placements
          .get(hoverContact.endpoint.instance)
          ?.contacts.find(({ id }) => id === hoverContact.endpoint.contact);

  async function preparePlacement(lock: DeviceLock): Promise<string> {
    const { id: device, version, integrity } = lock;
    const existing = document.dependencies[device];
    if (
      existing !== undefined &&
      (existing.version !== version || existing.integrity !== integrity)
    )
      throw new Error(`器件 ${device} 的版本与场景锁定版本不同`);
    const id = crypto.randomUUID();
    const preview = await controls.loadPreview({
      version: 2,
      dependencies: { [device]: { version, integrity } },
      instances: [{ id, device, pose: IDENTITY_POSE }],
      mounts: [],
      connections: [],
    });
    setPlacementTarget(activeId === undefined ? undefined : { instance: activeId });
    setPlacement({ kind: 'device', id, lock, base: document, preview, anchor: id });
    return id;
  }

  async function prepareTemplate(templateId: string): Promise<readonly string[]> {
    const template = options.templates?.find(({ id }) => id === templateId);
    if (template === undefined) throw new Error(`未知预置模板 ${templateId}`);
    const opened = openScene3DSession(template.document);
    if (!opened.ok) throw new Error(opened.diagnostics.map(({ message }) => message).join('\n'));
    const mounted = new Set(template.document.mounts.map(({ child }) => child));
    const rootIndex = template.document.instances.findIndex(({ id }) => !mounted.has(id));
    if (rootIndex < 0) throw new Error('预置模板必须包含一个根器件');
    if (template.document.instances.filter(({ id }) => !mounted.has(id)).length > 1)
      throw new Error('预置模板只能有一个根器件');
    const preview = await controls.loadPreview(template.document);
    const anchor = template.document.instances[rootIndex]!.id;
    setPlacementTarget(activeId === undefined ? undefined : { instance: activeId });
    setPlacement({ kind: 'template', template, rootIndex, base: document, preview, anchor });
    return [anchor];
  }

  function cancelPlacement() {
    setPlacement(undefined);
    setPlacementTarget(undefined);
    setPlacementKind(undefined);
    try {
      controls.releasePreview();
    } catch (cause) {
      report(cause);
    }
  }

  function place(pose: Scene3DPose) {
    if (placing === undefined || disabled) return;
    action(async () => {
      if (placing.kind === 'device') {
        const { id, lock } = placing;
        const { id: device, version, integrity } = lock;
        const candidate = {
          ...document,
          dependencies: { ...document.dependencies, [device]: { version, integrity } },
          instances: [...document.instances, { id, device, pose }],
        };
        await session.replaceDocument(changeMount(candidate, id, pose, placementTarget));
        cancelPlacement();
        select(id);
        return;
      }
      const opened = openScene3DSession(document);
      if (!opened.ok) throw new Error(opened.diagnostics.map(({ message }) => message).join('\n'));
      const result = opened.session.execute({
        type: 'insertTemplate',
        template: placing.template.document,
      });
      if (!result.ok) throw new Error(result.diagnostics.map(({ message }) => message).join('\n'));
      const previous = new Set(document.instances.map(({ id }) => id));
      const added = result.document.instances.filter(({ id }) => !previous.has(id));
      const root = added[placing.rootIndex];
      if (root === undefined) throw new Error('预置模板缺少根器件');
      const candidate =
        placementTarget === undefined
          ? {
              ...result.document,
              instances: result.document.instances.map((instance) =>
                instance.id === root.id ? { ...instance, pose } : instance,
              ),
            }
          : changeMount(result.document, root.id, pose, placementTarget);
      await session.replaceDocument(candidate);
      cancelPlacement();
      select(root.id);
    });
  }

  function duplicate(id: string) {
    action(() => applyDuplicate(id));
  }

  async function applyDuplicate(id: string) {
    const original = document.instances.find((instance) => instance.id === id);
    if (original === undefined) throw new Error(`找不到器件 ${id}`);
    const copy = crypto.randomUUID();
    const world = relativePose(scene, id);
    const [x, y, z] = world.positionMm;
    const taken = new Set(
      document.instances.flatMap(({ name }) => (name === undefined ? [] : [name])),
    );
    const name = uniqueSceneName(
      taken,
      original.name ?? session.getManifest(id)?.displayName ?? id,
    );
    await session.replaceDocument({
      ...document,
      instances: [
        ...document.instances,
        { ...original, id: copy, name, pose: { ...world, positionMm: [x + 20, y, z] } },
      ],
    });
    select(copy);
  }

  function remove(id: string) {
    action(() => applyRemove(id));
  }

  async function applyRemove(id: string) {
    let candidate = document;
    for (const { child, parent } of document.mounts) {
      if (parent.instance === id)
        candidate = changeMount(candidate, child, relativePose(scene, child));
    }
    await session.replaceDocument({
      ...candidate,
      instances: candidate.instances.filter((instance) => instance.id !== id),
      mounts: candidate.mounts.filter(({ child }) => child !== id),
      connections: candidate.connections.filter(
        ({ from, to }) => from.instance !== id && to.instance !== id,
      ),
    });
    select(undefined);
  }

  function removeWire(id: string) {
    action(() => applyRemoveWire(id));
  }

  async function applyRemoveWire(id: string) {
    await session.replaceDocument({
      ...document,
      connections: document.connections.filter((connection) => connection.id !== id),
    });
    setSelectedWire(undefined);
  }

  function wire(endpoint: Scene3DContactEndpoint, waypoints?: readonly Scene3DWaypointPoint[]) {
    if (disabled) return;
    const current = pendingWire;
    if (current === undefined) {
      setPendingWire(endpoint);
      setSelectedWire(undefined);
      setSelectedPathId(undefined);
      setSelection(undefined);
      if (activeContainer !== 'mica.objects' && activeContainer !== 'mica.debug')
        controls.openContainer('mica.inspector');
      return;
    }
    setPendingWire(undefined);
    if (sameEndpoint(current, endpoint)) return;
    for (const side of [current, endpoint]) {
      const contact = scene.placements
        .get(side.instance)
        ?.contacts.find(({ id }) => id === side.contact);
      if (contact === undefined) {
        report(new Error(`找不到触点 ${side.instance}/${side.contact}`));
        return;
      }
      if (side.connector !== undefined && contact.connector !== side.connector) {
        report(new Error(`触点 ${side.contact} 不属于接插件 ${side.connector}`));
        return;
      }
    }
    const exists = document.connections.some(
      ({ from, to }) =>
        (sameEndpoint(from, current) && sameEndpoint(to, endpoint)) ||
        (sameEndpoint(from, endpoint) && sameEndpoint(to, current)),
    );
    if (exists) {
      report(new Error('这两个触点之间已经有导线'));
      return;
    }
    const id = crypto.randomUUID();
    action(async () => {
      await session.replaceDocument({
        ...document,
        connections: [
          ...document.connections,
          {
            id,
            from: current,
            to: endpoint,
            ...(waypoints === undefined || waypoints.length === 0
              ? {}
              : { waypoints: waypoints.map((positionMm) => ({ positionMm })) }),
          },
        ],
      });
      selectWire(id);
    });
  }

  function addWaypoint(id: string, positionMm: Scene3DWaypointPoint, index: number) {
    setError(undefined);
    void controls
      .runCommand('scene3d.addWaypoint', { id, positionMm, index })
      .catch((cause: unknown) => report(cause));
  }

  function moveWaypoint(id: string, index: number, positionMm: Scene3DWaypointPoint) {
    setError(undefined);
    void controls
      .runCommand('scene3d.moveWaypoint', { id, index, positionMm })
      .catch((cause: unknown) => report(cause));
  }

  function removeWaypoint(id: string, index: number) {
    setError(undefined);
    void controls
      .runCommand('scene3d.removeWaypoint', { id, index })
      .catch((cause: unknown) => report(cause));
  }

  function resetRoute(id: string) {
    setError(undefined);
    void controls.runCommand('scene3d.resetRoute', { id }).catch((cause: unknown) => report(cause));
  }

  function selectWire(id: string | undefined) {
    setSelectedWire(id);
    if (id !== undefined) {
      setSelection(undefined);
      setSelectedPathId(undefined);
      if (activeContainer !== 'mica.objects' && activeContainer !== 'mica.debug')
        controls.openContainer('mica.inspector');
    }
  }

  useLayoutEffect(() => {
    if (tool === 'wire') {
      setSelectedPathId(undefined);
    } else {
      setPendingWire(undefined);
      setSelectedWire(undefined);
      setHoverContact(undefined);
      setHoverWireCallout(undefined);
    }
    if (tool !== 'path') {
      setPathDraftCount(0);
    }
  }, [tool]);

  useLayoutEffect(() => {
    const contactExists = (endpoint: Scene3DContactEndpoint) =>
      scene.placements.get(endpoint.instance)?.contacts.some(({ id }) => id === endpoint.contact) ??
      false;
    if (pendingWire !== undefined && !contactExists(pendingWire)) setPendingWire(undefined);
    if (hoverContact !== undefined && !contactExists(hoverContact.endpoint))
      setHoverContact(undefined);
    if (selectedWire !== undefined && !document.connections.some(({ id }) => id === selectedWire))
      setSelectedWire(undefined);
    if (
      hoverWireCallout !== undefined &&
      !document.connections.some(({ id }) => id === hoverWireCallout.id)
    )
      setHoverWireCallout(undefined);
  }, [scene, document, pendingWire, selectedWire, hoverContact, hoverWireCallout]);

  useLayoutEffect(() => {
    controls.syncContext({
      tool,
      placing: placing !== undefined,
      selectionCount: selection === undefined ? 0 : 1,
    });
  }, [controls, tool, placing, selection]);

  useLayoutEffect(() => {
    controls.registerHandlers({
      'scene3d.setTool': (params) => setTool((params as { readonly tool: Scene3DTool }).tool),
      'scene3d.setCamera': (params) =>
        setView((params as { readonly camera: Scene3DCamera }).camera),
      'scene3d.fit': () => viewport.current?.fit(),
      'scene3d.select': (params) => select((params as { readonly ids: readonly string[] }).ids[0]),
      'scene3d.delete': async (params) => {
        for (const id of (params as { readonly ids: readonly string[] }).ids)
          await command(() => applyRemove(id));
      },
      'scene3d.placeDevice': (params) =>
        preparePlacement((params as { readonly lock: DeviceLock }).lock),
      'scene3d.placeTemplate': (params) =>
        prepareTemplate((params as { readonly templateId: string }).templateId),
    });
  });

  function setView(next: Scene3DCamera) {
    setCamera(next);
    viewport.current?.setView(next);
  }

  const theme = resolveTheme(
    normalizeTheme(options.theme),
    matchMedia('(prefers-color-scheme: dark)').matches,
  );
  useLayoutEffect(() => {
    if (htmlViews === undefined || sectionRef.current === null) return;
    htmlViews.setTheme({
      appearance: theme.appearance,
      colors: readCanvasTheme(sectionRef.current),
    });
  }, [htmlViews, theme]);
  const wireCallout =
    hoverWireCallout === undefined
      ? undefined
      : document.connections.find(({ id }) => id === hoverWireCallout.id);
  const pinStateMap = useMemo(() => {
    const map = new Map<string, Scene3DElectricalPinState>();
    for (const pin of electricalSnapshot?.pins ?? []) {
      map.set(`${pin.instanceId}\u0000${pin.pin}`, pin);
    }
    return map;
  }, [electricalSnapshot]);

  const faultInstanceIds = useMemo(() => {
    const set = new Set<string>();
    for (const f of electricalSnapshot?.faults ?? []) {
      if (f.instanceId !== undefined) set.add(f.instanceId);
    }
    return set;
  }, [electricalSnapshot]);

  const probeStyleOf = (
    sample: Scene3DElectricalPinState | undefined,
    faulted: boolean,
  ): WiringElectricalWireStyle => {
    if (faulted) return { color: '#ff2d55', emissive: '#ff2d55', emissiveIntensity: 0.75 };
    if (sample === undefined || sample.status === 'floating' || sample.voltage === null) {
      return { color: '#a855f7', emissive: '#a855f7', emissiveIntensity: 0.25 };
    }
    const v = sample.voltage;
    if (Math.abs(v) < 0.15) return { color: '#64748b', emissive: '#000000', emissiveIntensity: 0 };
    if (v < 1.5) return { color: '#38bdf8', emissive: '#0ea5e9', emissiveIntensity: 0.2 };
    if (v <= 4.2) return { color: '#f59e0b', emissive: '#f59e0b', emissiveIntensity: 0.35 };
    return { color: '#ef4444', emissive: '#ef4444', emissiveIntensity: 0.45 };
  };

  const formatPinVoltage = (sample: Scene3DElectricalPinState | undefined): string => {
    if (sample === undefined) return '未采集';
    if (sample.status === 'floating' || sample.voltage === null) return '浮空 (Z)';
    const lvl = sample.level === 'high' ? ' · HIGH' : sample.level === 'low' ? ' · LOW' : '';
    return `${sample.voltage.toFixed(2)} V${lvl}`;
  };

  const electricalOverlay = useMemo<WiringElectricalOverlay | undefined>(() => {
    const showProbe = running && runTool === 'probe' && electricalSnapshot !== undefined;
    const hasFault = running && faultInstanceIds.size > 0;
    if (!showProbe && !hasFault) return undefined;
    const wireColors = new Map<string, WiringElectricalWireStyle>();
    const padColors = new Map<string, string>();

    for (const [instId, instPlacement] of scene.placements) {
      const faulted = faultInstanceIds.has(instId);
      for (const contact of instPlacement.contacts) {
        if (!showProbe && !faulted) continue;
        const sample =
          contact.pinId === undefined
            ? undefined
            : pinStateMap.get(`${instId}\u0000${contact.pinId}`);
        padColors.set(contactKey(instId, contact.id), probeStyleOf(sample, faulted).color);
      }
    }

    for (const conn of document.connections) {
      const fromContact = scene.placements
        .get(conn.from.instance)
        ?.contacts.find(({ id }) => id === conn.from.contact);
      const toContact = scene.placements
        .get(conn.to.instance)
        ?.contacts.find(({ id }) => id === conn.to.contact);
      const faulted =
        faultInstanceIds.has(conn.from.instance) || faultInstanceIds.has(conn.to.instance);
      if (!showProbe && !faulted) continue;
      const sFrom =
        fromContact?.pinId === undefined
          ? undefined
          : pinStateMap.get(`${conn.from.instance}\u0000${fromContact.pinId}`);
      const sTo =
        toContact?.pinId === undefined
          ? undefined
          : pinStateMap.get(`${conn.to.instance}\u0000${toContact.pinId}`);
      const chosen = sFrom !== undefined && sFrom.voltage !== null ? sFrom : sTo;
      wireColors.set(conn.id, probeStyleOf(chosen, faulted));
    }

    return { wireColors, padColors };
  }, [
    running,
    runTool,
    electricalSnapshot,
    faultInstanceIds,
    scene.placements,
    document.connections,
    pinStateMap,
  ]);

  useLayoutEffect(() => {
    viewport.current?.setElectricalOverlay(electricalOverlay);
  }, [electricalOverlay, scene]);

  const calloutPoint = hoverControlCallout ?? hoverContact ?? hoverWireCallout;
  const callout =
    calloutPoint === undefined
      ? undefined
      : calloutLayout(calloutPoint.x, calloutPoint.y, viewportHost.current);
  const activeLayout =
    activeId === undefined || manifest === undefined ? undefined : getViewLayout(activeId);
  const propertyCollapsed = activeLayout?.properties.collapsed ?? emptyPropertiesCollapsed;
  const toggleProperties = (collapsed: boolean) => {
    if (activeId === undefined || activeLayout === undefined)
      setEmptyPropertiesCollapsed(collapsed);
    else
      changeViewLayout(activeId, {
        ...activeLayout,
        properties: { ...activeLayout.properties, collapsed },
      });
  };
  const deviceViewIds = new Set<string>();
  const floatingViews = new Map<
    string,
    {
      readonly instanceId: string;
      readonly viewId: string;
      readonly title: string;
      readonly icon: string | undefined;
    }
  >();
  if (running && htmlViews !== undefined) {
    for (const view of activeLayout?.views ?? []) {
      const definition = manifest?.view?.[view.viewId];
      if (activeId === undefined || definition === undefined) continue;
      const key = `${activeId}/${view.viewId}`;
      deviceViewIds.add(key);
      if (view.location === 'floating')
        floatingViews.set(key, {
          instanceId: activeId,
          viewId: view.viewId,
          title: definition.title,
          icon: definition.icon,
        });
    }
    for (const handle of htmlViews.views) {
      if (handle.location !== 'floating' || handle.state === 'closed') continue;
      deviceViewIds.add(`${handle.instanceId}/${handle.viewId}`);
      floatingViews.set(`${handle.instanceId}/${handle.viewId}`, {
        instanceId: handle.instanceId,
        viewId: handle.viewId,
        title: handle.title,
        icon: undefined,
      });
    }
  }
  const multipleInfoViews =
    deviceViewIds.size > 0 ||
    registry.views.some((view) => view.containerId === 'mica.inspector' && registry.visible(view));
  const propertyActions =
    activeId === undefined || activeLayout === undefined ? undefined : (
      <button
        type="button"
        title="恢复视图布局"
        aria-label="恢复视图布局"
        onClick={() => changeViewLayout(activeId, undefined)}
      >
        <Icon name="discard" />
      </button>
    );
  const floatingActions =
    htmlViews === undefined
      ? []
      : [...floatingViews]
          .filter(([, view]) => htmlViews.get(view.instanceId, view.viewId) === undefined)
          .map(([key, view]) => (
            <button
              type="button"
              key={key}
              title={view.title}
              aria-label={`${label(view.instanceId)} ${view.title}`}
              disabled={busy}
              onClick={() => openView(view.instanceId, view.viewId, 'floating')}
            >
              <Icon name={view.icon ?? 'link-external'} />
            </button>
          ));
  const fillInspector =
    !running ||
    htmlViews === undefined ||
    !activeLayout?.views.some(
      (view) =>
        view.location === 'sidebar' &&
        !view.collapsed &&
        manifest?.view?.[view.viewId] !== undefined,
    );
  const inspectorContainer = activeContainer === 'mica.inspector';
  const toolbarExtraItems = registry.toolbar.filter((item) => registry.visible(item));
  const showStartRun = options.startRun !== undefined;
  const showAudio = options.audio !== undefined;
  const showSnapButton = !running && tool === 'translate';
  const showPathKinds = !running && tool === 'path';

  useLayoutEffect(() => {
    const viewEl = viewRef.current;
    const toolbarEl = toolbarRef.current;
    if (viewEl === null || toolbarEl === null) return;
    const updateToolbarLayout = () => {
      const left = Number.parseFloat(getComputedStyle(toolbarEl).left) || 12;
      const available = Math.max(0, viewEl.clientWidth - left * 2);
      toolbarEl.dataset.compact = 'false';
      toolbarEl.dataset.stacked = 'false';
      if (toolbarEl.scrollWidth <= available) return;
      toolbarEl.dataset.compact = 'true';
      if (toolbarEl.scrollWidth > available) {
        toolbarEl.dataset.stacked = 'true';
      }
    };
    const observer = new ResizeObserver(updateToolbarLayout);
    observer.observe(viewEl);
    updateToolbarLayout();
    return () => observer.disconnect();
  }, [
    running,
    hasTimeControls,
    hasWrench,
    hasElectricalProbe,
    showStartRun,
    showAudio,
    showSnapButton,
    showPathKinds,
    paused,
    muted,
    toolbarExtraItems.length,
  ]);
  return (
    <section
      ref={sectionRef}
      className="mica-scene3d mica-wb-shell"
      style={themeStyle(theme)}
      aria-label="3D 工作台"
      onKeyDown={(event) => {
        if (event.key === 'Shift') viewport.current?.setSnapModifier(true);
        if (placing !== undefined) {
          // An open popover consumes Escape; only a second Escape leaves placement.
          const popover = globalThis.document.querySelector('[popover]:popover-open');
          if (event.key === 'Escape' && popover === null && !busy) {
            event.preventDefault();
            cancelPlacement();
          }
          if (event.key === 'Alt') viewport.current?.setFreePlacement(true);
          return;
        }
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          (pendingWire !== undefined || selectedWire !== undefined)
        ) {
          event.preventDefault();
          setPendingWire(undefined);
          setSelectedWire(undefined);
          return;
        }
        if (tool === 'path' && !disabled && !event.defaultPrevented) {
          const target = event.target;
          const inField =
            target instanceof HTMLElement &&
            (target.matches('input,textarea,select') || target.isContentEditable);
          if (!inField) {
            if (event.key === 'Enter' && pathDraftCount >= 2) {
              event.preventDefault();
              viewport.current?.finishPathDraft(false);
              return;
            }
            if (event.key === 'Backspace' && pathDraftCount > 0) {
              event.preventDefault();
              viewport.current?.popPathDraftPoint();
              return;
            }
            if (event.key === 'Escape' && pathDraftCount > 0) {
              event.preventDefault();
              viewport.current?.cancelPathDraft();
              return;
            }
          }
        }
        if (event.key === 'Escape' && !event.defaultPrevented && selectedPathId !== undefined) {
          event.preventDefault();
          setSelectedPathId(undefined);
          return;
        }
        if (
          event.key === 'F2' &&
          !event.defaultPrevented &&
          activeId !== undefined &&
          !disabled &&
          nameInput.current !== null
        ) {
          const target = event.target;
          if (
            target instanceof HTMLElement &&
            (target.matches('input,textarea,select') || target.isContentEditable)
          )
            return;
          event.preventDefault();
          nameInput.current.focus();
          nameInput.current.select();
          return;
        }
        if (
          event.key !== 'Delete' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey ||
          disabled ||
          (selectedWire === undefined && activeId === undefined && selectedPathId === undefined) ||
          viewport.current?.isTransforming()
        )
          return;
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          (target.matches('input,textarea,select') || target.isContentEditable)
        )
          return;
        event.preventDefault();
        if (event.repeat) return;
        if (selectedWire !== undefined) removeWire(selectedWire);
        else if (selectedPathId !== undefined) removePath(selectedPathId);
        else if (activeId !== undefined) remove(activeId);
      }}
      onKeyUp={(event) => {
        if (event.key === 'Alt') viewport.current?.setFreePlacement(false);
        if (event.key === 'Shift') viewport.current?.setSnapModifier(false);
      }}
    >
      <div className="mica-scene3d-main">
        <div className="mica-scene3d-view" ref={viewRef}>
          <div className="mica-scene3d-canvas" ref={viewportHost} tabIndex={-1} />
          <div
            ref={toolbarRef}
            role="toolbar"
            aria-label="3D 场景工具"
            data-compact="false"
            data-stacked="false"
            className="mica-wb-toolbar mica-scene3d-tools"
          >
            {options.startRun !== undefined && (
              <>
                <div className="mica-wb-mode" role="group" aria-label="仿真控制">
                  <button
                    type="button"
                    className="is-primary"
                    onClick={() => action(running ? controls.stop : () => controls.start(false))}
                    disabled={busy || placing !== undefined}
                  >
                    <Icon name={running ? 'debug-stop' : 'play'} />
                    {running ? '停止' : '运行'}
                  </button>
                  {hasTimeControls && (
                    <>
                      <button
                        type="button"
                        aria-label={paused ? '继续' : '暂停'}
                        title={paused ? '继续仿真' : '暂停仿真'}
                        onClick={() => action(paused ? controls.resume : controls.pause)}
                        disabled={busy}
                      >
                        <Icon name={paused ? 'debug-continue' : 'debug-pause'} />
                        <span className="mica-scene3d-mode-label">{paused ? '继续' : '暂停'}</span>
                      </button>
                      <button
                        type="button"
                        aria-label="单步"
                        title="单步推进 1 步（Shift+点击 推进 10 步）"
                        onClick={(event) => action(() => controls.step(event.shiftKey ? 10 : 1))}
                        disabled={busy}
                      >
                        <Icon name="debug-step-over" />
                        <span className="mica-scene3d-mode-label">单步</span>
                      </button>
                      <SpeedPicker
                        value={timeScale}
                        disabled={busy}
                        onSelect={(next) => {
                          setError(undefined);
                          try {
                            controls.setTimeScale(next);
                          } catch (cause) {
                            report(cause);
                          }
                        }}
                      />
                    </>
                  )}
                  {running && (
                    <button
                      type="button"
                      aria-label="重启"
                      title="重启仿真"
                      onClick={() => action(() => controls.start(true))}
                      disabled={busy}
                    >
                      <Icon name="debug-restart" />
                      <span className="mica-scene3d-mode-label">重启</span>
                    </button>
                  )}
                  {running && options.audio !== undefined && (
                    <button
                      type="button"
                      title={muted ? '取消静音' : '静音'}
                      aria-label={muted ? '取消静音' : '静音'}
                      aria-pressed={muted}
                      onClick={() => controls.setMuted(!muted)}
                      disabled={busy}
                    >
                      <Icon name={muted ? 'mute' : 'unmute'} />
                      <span className="mica-scene3d-mode-label">{muted ? '已静音' : '声音'}</span>
                    </button>
                  )}
                </div>
                <span className="mica-wb-toolbar-divider mica-scene3d-tools-divider" />
              </>
            )}
            <div className="mica-wb-tools-inline">
              {running ? (
                <>
                  <button
                    type="button"
                    title="选择器件：左键点击选中器件并在检查器查看信息"
                    aria-label="选择"
                    aria-pressed={runTool === 'select'}
                    disabled={busy}
                    onClick={() => setRunTool('select')}
                  >
                    <Icon name="cursor" />
                    <span className="mica-scene3d-tool-label">选择</span>
                  </button>
                  {hasWrench && (
                    <button
                      type="button"
                      title="推拽刚体：左键点击轻推，左键拖拽施力"
                      aria-label="推拽"
                      aria-pressed={runTool === 'push'}
                      disabled={busy}
                      onClick={() => setRunTool('push')}
                    >
                      <Icon name="move" />
                      <span className="mica-scene3d-tool-label">推拽</span>
                    </button>
                  )}
                  {hasElectricalProbe && (
                    <button
                      type="button"
                      title="电气探针：悬停查看实时电压与逻辑电平，连线按电位着色"
                      aria-label="探针"
                      aria-pressed={runTool === 'probe'}
                      disabled={busy}
                      onClick={() => setRunTool('probe')}
                    >
                      <Icon name="pulse" />
                      <span className="mica-scene3d-tool-label">探针</span>
                    </button>
                  )}
                </>
              ) : (
                TOOLS.map(({ id, title, icon }) => (
                  <button
                    type="button"
                    key={id}
                    title={title}
                    aria-label={title}
                    aria-pressed={tool === id}
                    disabled={busy || placing !== undefined}
                    onClick={() => setTool(id)}
                  >
                    <Icon name={icon} />
                    <span className="mica-scene3d-tool-label">{title}</span>
                  </button>
                ))
              )}
              {!running && tool === 'translate' && (
                <>
                  <span className="mica-wb-toolbar-divider" />
                  <button
                    type="button"
                    title={
                      moveSnap
                        ? '面吸附已开启（拖拽自动贴合表面，按住 Shift 临时关闭）'
                        : '面吸附（开启后拖拽贴合表面，也可拖拽时按住 Shift 临时开启）'
                    }
                    aria-label="吸附"
                    aria-pressed={moveSnap}
                    disabled={busy || placing !== undefined}
                    onClick={() => setMoveSnap((prev) => !prev)}
                  >
                    <Icon name="magnet" />
                    <span className="mica-scene3d-tool-label">吸附</span>
                  </button>
                </>
              )}
              {!running && tool === 'path' && (
                <>
                  <span className="mica-wb-toolbar-divider" />
                  <div className="mica-scene3d-path-kinds" role="group" aria-label="铺设类型">
                    {(
                      [
                        { kind: 'magnetic', label: '电磁线' },
                        { kind: 'tape', label: '循迹线' },
                        { kind: 'wall', label: '围墙' },
                      ] as const
                    ).map(({ kind, label: kindText }) => (
                      <button
                        key={kind}
                        type="button"
                        aria-pressed={pathToolKind === kind}
                        disabled={busy || placing !== undefined}
                        onClick={() => setPathToolKind(kind)}
                      >
                        {kindText}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {toolbarExtraItems.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  title={item.title}
                  aria-label={item.title}
                  disabled={busy || placing !== undefined || !registry.enabled(item)}
                  onClick={() => {
                    setError(undefined);
                    void Promise.resolve(item.execute(context)).catch(report);
                  }}
                >
                  {item.icon !== undefined && <Icon name={item.icon} />}
                  <span className={item.icon === undefined ? undefined : 'mica-scene3d-tool-label'}>
                    {item.title}
                  </span>
                </button>
              ))}
            </div>
          </div>
          {placing !== undefined && (
            <div className="mica-scene3d-placement" aria-label="器件放置">
              <strong>
                {placing.kind === 'device' ? placing.lock.id : placing.template.title}
              </strong>
              <FramePicker
                title="放置目标"
                rootLabel="世界"
                document={document}
                scene={scene}
                label={label}
                value={placementTarget}
                disabled={busy}
                onSelect={setPlacementTarget}
              />
              <button type="button" disabled={busy} onClick={cancelPlacement}>
                取消
              </button>
              <span role="status">
                {placementKind === 'snap'
                  ? '已对齐吸附面'
                  : placementKind === 'free'
                    ? '自由放置'
                    : '移动光标预览'}
                {' · 点击视口确认 · Alt 自由放置 · Esc 取消'}
              </span>
            </div>
          )}
          {snapStatus !== undefined && (
            <div className="mica-scene3d-snap-status" role="status">
              <strong>面吸附</strong>
              <span>
                {snapStatus.detachToWorld
                  ? '脱离挂载 · 世界地面'
                  : snapStatus.isFloor
                    ? '仅贴合位姿 · 世界地面'
                    : snapStatus.autoMount && snapStatus.targetInstanceId !== undefined
                      ? `挂载到 ${label(snapStatus.targetInstanceId)}${
                          snapStatus.targetBodyId === undefined
                            ? ''
                            : ` · ${snapStatus.targetBodyId}`
                        }`
                      : snapStatus.targetInstanceId !== undefined
                        ? `仅贴合位姿 · ${label(snapStatus.targetInstanceId)}`
                        : '仅贴合位姿'}
              </span>
              <span className="mica-scene3d-snap-hint">Shift 临时切换</span>
            </div>
          )}
          {!running && tool === 'path' && placing === undefined && snapStatus === undefined && (
            <div className="mica-scene3d-snap-status" role="status">
              <strong>
                {pathToolKind === 'magnetic'
                  ? '电磁线'
                  : pathToolKind === 'tape'
                    ? '循迹线'
                    : '围墙'}
              </strong>
              <span>
                {pathDraftCount > 0
                  ? `已落 ${pathDraftCount} 点 · 单击继续 · 双击/Enter 完成 · 回到起点闭合 · Shift 45° · Backspace 退回 · Esc 取消`
                  : '在地面或坡道单击落点 · 双击/Enter 完成 · 回到起点闭合 · Shift 45°'}
              </span>
            </div>
          )}
          {calloutPoint !== undefined && callout !== undefined && (
            <div
              role="tooltip"
              className="mica-scene3d-callout"
              style={{ left: callout.left, top: callout.top }}
            >
              {hoverControlCallout !== undefined ? (
                <>
                  <strong>{`${label(hoverControlCallout.instanceId)} · ${hoverControlCallout.label}`}</strong>
                  <span>{hoverControlCallout.valueText}</span>
                  <span>{hoverControlCallout.hint}</span>
                </>
              ) : hoverContact !== undefined ? (
                <>
                  <strong>{label(hoverContact.endpoint.instance)}</strong>
                  <span>
                    {[hoverContact.endpoint.connector, hoverContact.endpoint.contact]
                      .filter((part) => part !== undefined)
                      .join(' · ')}
                  </span>
                  {hoveredContact?.pinId !== undefined && <span>引脚 {hoveredContact.pinId}</span>}
                  {running && hoveredContact?.pinId !== undefined && (
                    <span className="mica-scene3d-callout-voltage">
                      {formatPinVoltage(
                        pinStateMap.get(
                          `${hoverContact.endpoint.instance}\u0000${hoveredContact.pinId}`,
                        ),
                      )}
                    </span>
                  )}
                  {running && faultInstanceIds.has(hoverContact.endpoint.instance) && (
                    <span className="mica-scene3d-callout-fault">存在电气故障</span>
                  )}
                </>
              ) : wireCallout !== undefined ? (
                <>
                  <strong>导线</strong>
                  <span>{`${label(wireCallout.from.instance)} · ${wireCallout.from.connector === undefined ? wireCallout.from.contact : `${wireCallout.from.connector}/${wireCallout.from.contact}`}`}</span>
                  <span>{`↔ ${label(wireCallout.to.instance)} · ${wireCallout.to.connector === undefined ? wireCallout.to.contact : `${wireCallout.to.connector}/${wireCallout.to.contact}`}`}</span>
                  {running &&
                    (() => {
                      const cFrom = scene.placements
                        .get(wireCallout.from.instance)
                        ?.contacts.find(({ id }) => id === wireCallout.from.contact);
                      const cTo = scene.placements
                        .get(wireCallout.to.instance)
                        ?.contacts.find(({ id }) => id === wireCallout.to.contact);
                      const sFrom =
                        cFrom?.pinId === undefined
                          ? undefined
                          : pinStateMap.get(`${wireCallout.from.instance}\u0000${cFrom.pinId}`);
                      const sTo =
                        cTo?.pinId === undefined
                          ? undefined
                          : pinStateMap.get(`${wireCallout.to.instance}\u0000${cTo.pinId}`);
                      const sample = sFrom !== undefined && sFrom.voltage !== null ? sFrom : sTo;
                      return (
                        <span className="mica-scene3d-callout-voltage">
                          {formatPinVoltage(sample)}
                        </span>
                      );
                    })()}
                  {running &&
                    (faultInstanceIds.has(wireCallout.from.instance) ||
                      faultInstanceIds.has(wireCallout.to.instance)) && (
                      <span className="mica-scene3d-callout-fault">故障网络</span>
                    )}
                </>
              ) : null}
            </div>
          )}
          {running && (electricalSnapshot?.faults.length ?? 0) > 0 && (
            <div role="alert" className="mica-scene3d-fault">
              {electricalSnapshot!.faults.slice(0, 3).map((f, idx) => (
                <div key={`${f.code}-${idx}`}>
                  {`[电气故障 ${f.code}]${f.instanceId ? ` ${label(f.instanceId)}：` : ' '}${f.message}`}
                </div>
              ))}
            </div>
          )}
          {error !== undefined && activeContainer !== 'mica.problems' && (
            <div role="alert" className="mica-scene3d-error">
              {error}
            </div>
          )}
          <div className="mica-scene3d-stats" role="status" aria-label="性能指标">
            <span className="mica-scene3d-stat">
              <span className="mica-scene3d-stat-label">帧率</span>
              <span>{`${stats.fps} FPS`}</span>
            </span>
            <span className="mica-scene3d-stat">
              <span className="mica-scene3d-stat-label">速度</span>
              <span>{running && paused ? '已暂停' : stats.speedText}</span>
            </span>
            {running && (
              <span className="mica-scene3d-stat">
                <span className="mica-scene3d-stat-label">时间</span>
                <span>
                  {stats.simTimeMs < 10000
                    ? `${stats.simTimeMs.toFixed(1)} ms`
                    : `${(stats.simTimeMs / 1000).toFixed(2)} s`}
                </span>
              </span>
            )}
          </div>
          {running && cameraPreviewEnabled && sceneCameras.length > 0 && (
            <Scene3DCameraPreview
              cameras={sceneCameras}
              activeKey={resolvedCameraKey}
              mode={cameraPreviewMode}
              frames={cameraFrames}
              onSelectCamera={(key, lock) => {
                setSelectedCameraKey(key);
                setCameraUserLocked(lock);
              }}
              onToggleMode={() => setCameraPreviewMode((m) => (m === 'grid' ? 'single' : 'grid'))}
              onClose={() => setCameraPreviewEnabled(false)}
            />
          )}
          <div className="mica-scene3d-camera" aria-label="视口控制">
            <button
              type="button"
              aria-pressed={camera === 'perspective'}
              onClick={() => setView('perspective')}
            >
              透视
            </button>
            <button type="button" aria-pressed={camera === 'top'} onClick={() => setView('top')}>
              俯视
            </button>
            <button type="button" onClick={() => viewport.current?.fit()}>
              适应
            </button>
            <button
              type="button"
              title="跟随选中器件（未选中时自动跟随动态刚体）"
              aria-pressed={followCamera}
              onClick={() => setFollowCamera((current) => !current)}
            >
              跟随
            </button>
          </div>
        </div>
        {activeContainer !== undefined && (
          <SidebarPart
            placement="inline"
            properties={inspectorContainer}
            container={
              registry.containers.find(({ id }) => id === activeContainer) ?? BUILTIN_CONTAINERS[0]!
            }
            title={inspectorContainer ? (multipleInfoViews ? '信息' : '检查器') : undefined}
            actions={
              inspectorContainer
                ? multipleInfoViews
                  ? floatingActions
                  : propertyActions
                : undefined
            }
            views={registry.views.filter(
              (view) => view.containerId === activeContainer && registry.visible(view),
            )}
            context={context}
            onClose={() => controls.openContainer(undefined)}
            report={(diagnostic) => {
              setError(diagnostic.message);
              options.onDiagnostic?.(new Error(diagnostic.message));
            }}
            singleView={
              inspectorContainer ? !multipleInfoViews : activeContainer.startsWith('mica.')
            }
          >
            {inspectorContainer && (
              <>
                <section
                  className={`mica-wb-inspector${fillInspector && (!multipleInfoViews || !propertyCollapsed) ? ' is-fill' : ''}`}
                  aria-label="检查器"
                  data-view-id="mica.inspector"
                >
                  <details
                    open={!multipleInfoViews || !propertyCollapsed}
                    onToggle={(event) => {
                      if (multipleInfoViews && event.currentTarget.open === propertyCollapsed)
                        toggleProperties(!event.currentTarget.open);
                    }}
                  >
                    <summary
                      className="mica-wb-panel-title"
                      style={multipleInfoViews ? undefined : { display: 'none' }}
                    >
                      <span className="mica-wb-panel-caption">
                        <Icon name={propertyCollapsed ? 'chevron-right' : 'chevron-down'} />
                        属性
                      </span>
                      <span
                        className="mica-wb-panel-actions"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                      >
                        {multipleInfoViews ? propertyActions : undefined}
                      </span>
                    </summary>
                    <div
                      className="mica-wb-property-fields"
                      style={{
                        height: fillInspector
                          ? undefined
                          : (propertyHeight ?? activeLayout?.properties.height),
                      }}
                    >
                      <div className="mica-scene3d-panel-content">
                        {pendingWire !== undefined ? (
                          <>
                            <fieldset className="mica-scene3d-wire-info">
                              <legend>正在接线</legend>
                              <div className="mica-scene3d-wire-row">
                                <span>起点</span>
                                <span>{formatEndpoint(pendingWire)}</span>
                              </div>
                            </fieldset>
                            <p className="mica-scene3d-inspector-hint">
                              左键在视口落钉点，点击目标触点完成接线，Esc 取消。
                            </p>
                            <div className="mica-scene3d-actions">
                              <button type="button" onClick={() => setPendingWire(undefined)}>
                                取消接线
                              </button>
                            </div>
                          </>
                        ) : activeWire !== undefined ? (
                          <>
                            <fieldset className="mica-scene3d-wire-info">
                              <legend>导线</legend>
                              <div className="mica-scene3d-wire-row">
                                <span>起点</span>
                                <span>{formatEndpoint(activeWire.from)}</span>
                              </div>
                              <div className="mica-scene3d-wire-row">
                                <span>终点</span>
                                <span>{formatEndpoint(activeWire.to)}</span>
                              </div>
                              {(activeWire.waypoints?.length ?? 0) > 0 && (
                                <div className="mica-scene3d-wire-row">
                                  <span>钉点</span>
                                  <span>{`${activeWire.waypoints!.length} 个`}</span>
                                </div>
                              )}
                            </fieldset>
                            <fieldset disabled={busy}>
                              <legend>外观</legend>
                              <div className="mica-scene3d-wire-color-row">
                                <WireColorInput
                                  wireId={activeWire.id}
                                  color={activeWire.color}
                                  disabled={busy}
                                  onCommit={(nextColor) => {
                                    setError(undefined);
                                    void controls
                                      .runCommand('scene3d.setWireColor', {
                                        id: activeWire.id,
                                        color: nextColor,
                                      })
                                      .catch((cause: unknown) => report(cause));
                                  }}
                                />
                                {activeWire.color !== undefined && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      setError(undefined);
                                      void controls
                                        .runCommand('scene3d.setWireColor', { id: activeWire.id })
                                        .catch((cause: unknown) => report(cause));
                                    }}
                                  >
                                    默认色
                                  </button>
                                )}
                              </div>
                            </fieldset>
                            <p className="mica-scene3d-inspector-hint">
                              拖动钉点理线 · 双击钉点删除 · 双击导线加钉点
                            </p>
                            <div className="mica-scene3d-actions">
                              {activeWire.waypoints !== undefined &&
                                activeWire.waypoints.length > 0 && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => resetRoute(activeWire.id)}
                                  >
                                    自动布线
                                  </button>
                                )}
                              <button type="button" onClick={() => setSelectedWire(undefined)}>
                                取消选择
                              </button>
                              <button
                                type="button"
                                aria-keyshortcuts="Delete"
                                title="删除 (Delete)"
                                disabled={busy}
                                onClick={() => removeWire(activeWire.id)}
                              >
                                删除
                              </button>
                            </div>
                          </>
                        ) : activePath !== undefined ? (
                          <ScenePathPanel
                            path={activePath}
                            disabled={disabled || placing !== undefined}
                            onChange={updatePath}
                            onDelete={() => removePath(activePath.id)}
                            onDeselect={() => setSelectedPathId(undefined)}
                          />
                        ) : activeId === undefined ? (
                          tool === 'wire' ? (
                            <p className="mica-scene3d-inspector-hint">
                              点击触点开始接线 · 点击导线选中 · Delete 删除
                            </p>
                          ) : tool === 'path' ? (
                            <p className="mica-scene3d-inspector-hint">
                              选择铺设类型后在地面或坡道单击落点，双击或按 Enter 完成。
                            </p>
                          ) : (
                            <ScenePhysicsPanel
                              physics={document.physics}
                              disabled={disabled || placing !== undefined}
                              assets={options.assets}
                              previewUrl={groundTextureUrl}
                              assetReplacement={(assetId) => {
                                if (assetId === undefined) return undefined;
                                for (const inst of document.instances) {
                                  for (const propVal of Object.values(inst.properties ?? {})) {
                                    if (
                                      propVal !== null &&
                                      typeof propVal === 'object' &&
                                      !Array.isArray(propVal) &&
                                      'assetId' in propVal &&
                                      propVal.assetId === assetId
                                    ) {
                                      return undefined;
                                    }
                                  }
                                }
                                return assetId;
                              }}
                              onAssetUpdated={() => setGroundAssetRevision((v) => v + 1)}
                              onError={report}
                              onChange={(nextPhysics) => {
                                setError(undefined);
                                void controls
                                  .runCommand('scene3d.setPhysics', { physics: nextPhysics })
                                  .catch((cause: unknown) => report(cause));
                              }}
                            />
                          )
                        ) : (
                          <>
                            <label className="mica-scene3d-name">
                              <span>名称</span>
                              <input
                                key={`${activeId}:${selected?.name ?? ''}`}
                                ref={nameInput}
                                type="text"
                                aria-label="器件名称"
                                defaultValue={selected?.name ?? ''}
                                placeholder={manifest?.displayName ?? activeId}
                                maxLength={SCENE_NAME_MAX_LENGTH}
                                disabled={disabled || placing !== undefined}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    event.currentTarget.blur();
                                  } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    event.currentTarget.value = selected?.name ?? '';
                                    event.currentTarget.blur();
                                  }
                                }}
                                onBlur={(event) => {
                                  const input = event.currentTarget;
                                  const value = input.value;
                                  if (value === (selected?.name ?? '')) return;
                                  setError(undefined);
                                  void controls
                                    .runCommand('scene3d.rename', {
                                      instanceId: activeId,
                                      name: value,
                                    })
                                    .catch((cause: unknown) => {
                                      input.value = selected?.name ?? '';
                                      report(cause);
                                    });
                                }}
                              />
                            </label>
                            <fieldset disabled={disabled || placing !== undefined}>
                              <legend>
                                {running
                                  ? '实时世界位姿'
                                  : mounted === undefined
                                    ? '世界位姿'
                                    : '局部位姿'}
                              </legend>
                              <PoseFields
                                value={running ? (livePose ?? pose) : pose}
                                readOnly={running}
                                onChange={(next) => transform(activeId, next, true)}
                              />
                            </fieldset>
                            <div className="mica-scene3d-mount-target">
                              <FramePicker
                                title="挂载目标"
                                rootLabel="世界（脱离）"
                                document={document}
                                scene={scene}
                                label={label}
                                value={mounted?.parent}
                                exclude={activeId}
                                disabled={disabled || placing !== undefined}
                                onSelect={(target) => {
                                  if (
                                    target?.instance === mounted?.parent.instance &&
                                    target?.body === mounted?.parent.body
                                  )
                                    return;
                                  action(() =>
                                    session.replaceDocument(
                                      changeMount(
                                        document,
                                        activeId,
                                        relativePose(scene, activeId, target),
                                        target,
                                      ),
                                    ),
                                  );
                                }}
                              />
                            </div>
                            {Object.keys(manifest?.properties ?? {}).length > 0 &&
                              selected !== undefined && (
                                <fieldset disabled={disabled || placing !== undefined}>
                                  <legend>器件属性</legend>
                                  {Object.entries(manifest?.properties ?? {}).map(
                                    ([name, descriptor]) => (
                                      <PropertyField
                                        key={`${activeId}:${name}`}
                                        name={name}
                                        descriptor={descriptor}
                                        value={
                                          Object.hasOwn(selected.properties ?? {}, name)
                                            ? selected.properties?.[name]
                                            : descriptor.default
                                        }
                                        overridden={Object.hasOwn(selected.properties ?? {}, name)}
                                        disabled={disabled || placing !== undefined}
                                        instanceId={activeId}
                                        deviceId={selected.device}
                                        designator={selected.name ?? activeId}
                                        packagePaths={session.getPackagePaths(activeId)}
                                        assets={options.assets}
                                        deviceData={options.deviceData}
                                        programs={options.programs}
                                        onOpenProject={(id) => options.onOpenProject?.(id)}
                                        onError={report}
                                        exclusiveAsset={(assetId) => {
                                          if (assetId === undefined) return undefined;
                                          for (const inst of document.instances) {
                                            for (const [propKey, propVal] of Object.entries(
                                              inst.properties ?? {},
                                            )) {
                                              if (inst.id === activeId && propKey === name)
                                                continue;
                                              if (
                                                propVal !== null &&
                                                typeof propVal === 'object' &&
                                                !Array.isArray(propVal) &&
                                                'assetId' in propVal &&
                                                propVal.assetId === assetId
                                              ) {
                                                return undefined;
                                              }
                                            }
                                          }
                                          return assetId;
                                        }}
                                        validateResource={async (val, signal) => {
                                          const dep = document.dependencies[selected.device];
                                          if (dep === undefined) return undefined;
                                          const verified = await openDevicePackage(
                                            options.registry,
                                            {
                                              id: selected.device,
                                              ...dep,
                                            },
                                          );
                                          signal.throwIfAborted();
                                          const resolved = await resolveInstanceProperties({
                                            instanceId: activeId,
                                            package: verified,
                                            descriptors: { [name]: descriptor },
                                            overrides: { [name]: val },
                                            irProperties: new Map(),
                                            pointer: ['properties'],
                                            signal,
                                            ...(options.programs === undefined
                                              ? {}
                                              : { programs: options.programs }),
                                            ...(controls.resolveResourceOption === undefined
                                              ? {}
                                              : {
                                                  resolveResource: controls.resolveResourceOption,
                                                }),
                                            ...(controls.readDiskOption === undefined
                                              ? {}
                                              : { readDisk: controls.readDiskOption }),
                                          });
                                          signal.throwIfAborted();
                                          const res = resolved.props[name];
                                          if (
                                            res &&
                                            typeof res === 'object' &&
                                            'slice' in res &&
                                            typeof res.slice === 'function'
                                          ) {
                                            const bytes: unknown = res.slice();
                                            if (bytes instanceof Uint8Array) return bytes;
                                          }
                                          return undefined;
                                        }}
                                        overwriteDisk={
                                          options.deviceData === undefined
                                            ? undefined
                                            : async (bytes, signal) => {
                                                signal.throwIfAborted();
                                                const existing = selected.properties?.[name];
                                                if (
                                                  existing === null ||
                                                  typeof existing !== 'object' ||
                                                  Array.isArray(existing) ||
                                                  existing.mode !== 'deviceData'
                                                ) {
                                                  throw new Error(
                                                    '该磁盘属性尚未绑定工作区镜像路径',
                                                  );
                                                }
                                                await options.deviceData!.write(
                                                  existing.path,
                                                  bytes,
                                                );
                                              }
                                        }
                                        reset={() => {
                                          const nextProps = { ...selected.properties };
                                          delete nextProps[name];
                                          action(() => session.setProperties(activeId, nextProps));
                                        }}
                                        commit={(value) =>
                                          action(() =>
                                            session.setProperties(activeId, {
                                              ...selected.properties,
                                              [name]: value,
                                            }),
                                          )
                                        }
                                        commitResource={async (value) => {
                                          await session.setProperties(activeId, {
                                            ...selected.properties,
                                            [name]: value,
                                          });
                                        }}
                                      />
                                    ),
                                  )}
                                </fieldset>
                              )}
                            {running && hasElectricalProbe && (
                              <fieldset>
                                <button
                                  type="button"
                                  className="mica-scene3d-pin-toggle"
                                  aria-expanded={livePinsExpanded}
                                  onClick={() => setLivePinsExpanded((prev) => !prev)}
                                >
                                  <span>实时引脚电平</span>
                                  <span>{livePinsExpanded ? '▾' : '▸'}</span>
                                </button>
                                {livePinsExpanded && (
                                  <div className="mica-scene3d-pin-table">
                                    {(() => {
                                      const instPins = (electricalSnapshot?.pins ?? []).filter(
                                        (p) => p.instanceId === activeId,
                                      );
                                      if (instPins.length === 0) {
                                        return (
                                          <span className="mica-scene3d-inspector-hint">
                                            正在读取或无电气引脚…
                                          </span>
                                        );
                                      }
                                      const faulted = faultInstanceIds.has(activeId);
                                      return instPins.map((pin) => (
                                        <div
                                          key={pin.pin}
                                          className={`mica-scene3d-pin-row${faulted ? ' is-fault' : ''}`}
                                        >
                                          <span>{pin.pin}</span>
                                          <span>
                                            {pin.status === 'floating' || pin.voltage === null
                                              ? 'Z'
                                              : `${pin.voltage.toFixed(2)}V`}
                                          </span>
                                          <span>{pin.level.toUpperCase()}</span>
                                        </div>
                                      ));
                                    })()}
                                  </div>
                                )}
                              </fieldset>
                            )}
                            {!running && (
                              <div className="mica-scene3d-actions">
                                <button
                                  type="button"
                                  disabled={disabled || placing !== undefined}
                                  onClick={() => duplicate(activeId)}
                                >
                                  复制
                                </button>
                                <button
                                  type="button"
                                  aria-keyshortcuts="Delete"
                                  title="删除 (Delete)"
                                  disabled={disabled || placing !== undefined}
                                  onClick={() => remove(activeId)}
                                >
                                  删除
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </details>
                </section>
                {activeId !== undefined && manifest !== undefined && activeLayout !== undefined && (
                  <>
                    {multipleInfoViews && !activeLayout.properties.collapsed && (
                      <PanelResizer
                        height={activeLayout.properties.height}
                        onPreview={setPropertyHeight}
                        onCommit={(height) =>
                          changeViewLayout(activeId, {
                            ...activeLayout,
                            properties: { ...activeLayout.properties, height },
                          })
                        }
                      />
                    )}
                    {running && htmlViews !== undefined && (
                      <DeviceHtmlViewsPart
                        htmlViews={htmlViews}
                        instanceId={activeId}
                        views={manifest.view}
                        layout={activeLayout}
                        running={running && !busy}
                        aborted={context.signal.aborted}
                        ignoreUnavailableMode={() =>
                          !runningRef.current || busyRef.current || activeIdRef.current !== activeId
                        }
                        onChangeLayout={(next) => changeViewLayout(activeId, next)}
                        onSetLocation={(viewId, location) =>
                          setViewLocation(activeId, viewId, location)
                        }
                        onError={report}
                      />
                    )}
                  </>
                )}
              </>
            )}
            {activeContainer.startsWith('mica.') && !inspectorContainer && (
              <div className="mica-scene3d-panel-content">
                {activeContainer === 'mica.objects' && (
                  <ObjectTree
                    document={document}
                    selected={activeId}
                    selectedPathId={activePath?.id}
                    label={label}
                    select={select}
                    selectPath={selectPath}
                    inspect={() => controls.openContainer('mica.inspector')}
                  />
                )}
                {activeContainer === 'mica.debug' && (
                  <>
                    <div className="mica-scene3d-debug-layers">
                      {(
                        [
                          { key: 'contacts', label: '接线锚点与采样', color: '#ffd57c' },
                          { key: 'colliders', label: '碰撞体线框', color: '#7ee787' },
                          { key: 'joints', label: '关节轴', color: '#ff7b72' },
                          { key: 'com', label: '合并质心 (COM)', color: '#ffd166' },
                          { key: 'contactForces', label: '接触法向力', color: '#ff5a36' },
                        ] as const
                      ).map(({ key, label: text, color }) => (
                        <label key={key} className="mica-scene3d-debug-layer">
                          <input
                            type="checkbox"
                            checked={debugLayers[key] ?? true}
                            onChange={(event) => {
                              const checked = event.currentTarget.checked;
                              setDebugLayers((current) => ({ ...current, [key]: checked }));
                            }}
                          />
                          <span
                            className="mica-scene3d-debug-swatch"
                            style={{ backgroundColor: color }}
                          />
                          <span>{text}</span>
                        </label>
                      ))}
                    </div>
                    {sensorCaps.hasAny && (
                      <>
                        <div className="mica-scene3d-debug-section-title">高阶传感器调试</div>
                        <div className="mica-scene3d-debug-layers">
                          {sensorCaps.hasRayArrays && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={debugLayers.rayArrays ?? true}
                                onChange={(event) => {
                                  const checked = event.currentTarget.checked;
                                  setDebugLayers((current) => ({
                                    ...current,
                                    rayArrays: checked,
                                  }));
                                }}
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#22d3ee' }}
                              />
                              <span>雷达射线与点云</span>
                            </label>
                          )}
                          {sensorCaps.hasCameras && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={debugLayers.cameras ?? true}
                                onChange={(event) => {
                                  const checked = event.currentTarget.checked;
                                  setDebugLayers((current) => ({ ...current, cameras: checked }));
                                }}
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#a855f7' }}
                              />
                              <span>相机视锥</span>
                            </label>
                          )}
                          {sensorCaps.hasMagnetic && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={debugLayers.magnetic ?? true}
                                onChange={(event) => {
                                  const checked = event.currentTarget.checked;
                                  setDebugLayers((current) => ({
                                    ...current,
                                    magnetic: checked,
                                  }));
                                }}
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#f59e0b' }}
                              />
                              <span>磁场与载流路径</span>
                            </label>
                          )}
                          {sensorCaps.hasFieldsAndWelds && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={debugLayers.fieldsAndWelds ?? true}
                                onChange={(event) => {
                                  const checked = event.currentTarget.checked;
                                  setDebugLayers((current) => ({
                                    ...current,
                                    fieldsAndWelds: checked,
                                  }));
                                }}
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#f43f5e' }}
                              />
                              <span>标量场与吸盘</span>
                            </label>
                          )}
                          {sensorCaps.hasBeaconsAndFt && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={debugLayers.beaconsAndFt ?? true}
                                onChange={(event) => {
                                  const checked = event.currentTarget.checked;
                                  setDebugLayers((current) => ({
                                    ...current,
                                    beaconsAndFt: checked,
                                  }));
                                }}
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#22c55e' }}
                              />
                              <span>信标与力传感</span>
                            </label>
                          )}
                          {sensorCaps.hasCameras && (
                            <label className="mica-scene3d-debug-layer">
                              <input
                                type="checkbox"
                                checked={cameraPreviewEnabled}
                                onChange={(event) =>
                                  setCameraPreviewEnabled(event.currentTarget.checked)
                                }
                              />
                              <span
                                className="mica-scene3d-debug-swatch"
                                style={{ backgroundColor: '#ec4899' }}
                              />
                              <span>相机实时画面 (PiP)</span>
                            </label>
                          )}
                        </div>
                        {sensorCaps.hasCameras && (
                          <p className="mica-scene3d-debug-note">
                            勾选「相机实时画面」后，即使切换到检查器等侧栏也会在视口右下角保留预览窗。
                          </p>
                        )}
                      </>
                    )}
                    {hasWrench && (
                      <p className="mica-scene3d-debug-note">
                        运行态切换到「推拽」模式后，左键点击轻推或拖拽车体可施加外力（右键旋转，中键平移）。
                      </p>
                    )}
                  </>
                )}
                {activeContainer === 'mica.problems' && <p>{error ?? '没有问题'}</p>}
              </div>
            )}
          </SidebarPart>
        )}
        <ActivityBarPart
          containers={registry.containers.filter((container) => registry.visible(container))}
          active={activeContainer}
          problemCount={error === undefined ? 0 : 1}
          onActivate={(id) => controls.openContainer(activeContainer === id ? undefined : id)}
        />
        {htmlViews !== undefined && (
          <FloatingHtmlViewsPart
            htmlViews={htmlViews}
            getInstanceLabel={label}
            getViewLayout={getViewLayout}
            onChangeLayout={changeViewLayout}
            onSetLocation={setViewLocation}
            onOperationFailure={(_, cause) => {
              if (
                isHtmlViewError(cause) &&
                cause.code === 'view/unavailable-mode' &&
                (!runningRef.current || busyRef.current)
              ) {
                return;
              }
              report(cause);
            }}
          />
        )}
      </div>
    </section>
  );
}

function WireColorInput({
  wireId,
  color,
  disabled,
  onCommit,
}: {
  readonly wireId: string;
  readonly color: string | undefined;
  readonly disabled: boolean;
  readonly onCommit: (nextColor: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string>();
  const latest = useRef({ color, onCommit });
  latest.current = { color, onCommit };

  useLayoutEffect(() => {
    setDraft(undefined);
  }, [wireId, color]);

  useLayoutEffect(() => {
    const element = inputRef.current;
    if (element === null) return;
    const handleNativeChange = () => {
      const value = element.value;
      setDraft(undefined);
      if (value !== (latest.current.color ?? '#d9d9d9')) {
        latest.current.onCommit(value);
      }
    };
    element.addEventListener('change', handleNativeChange);
    return () => element.removeEventListener('change', handleNativeChange);
  }, []);

  const displayed = draft ?? color ?? '#d9d9d9';
  return (
    <label className="mica-scene3d-wire-color" title="导线颜色">
      <span>颜色</span>
      <input
        ref={inputRef}
        type="color"
        aria-label="导线颜色"
        value={displayed}
        disabled={disabled}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          if (draft !== undefined && draft !== (color ?? '#d9d9d9')) {
            const next = draft;
            setDraft(undefined);
            onCommit(next);
          }
        }}
      />
    </label>
  );
}

function PoseFields({
  value,
  readOnly = false,
  onChange,
}: {
  readonly value: Scene3DPose;
  readonly readOnly?: boolean;
  readonly onChange: (next: Scene3DPose) => void;
}) {
  const fields = (
    label: string,
    values: readonly [number, number, number],
    commit: (next: [number, number, number]) => void,
  ) => (
    <div className="mica-scene3d-pose">
      <span>{label}</span>
      <div>
        {AXES.map((axis, i) => (
          <label key={axis}>
            <span>{axis}</span>
            {readOnly ? (
              <output className="mica-scene3d-pose-value" aria-label={`${label} ${axis}`}>
                {values[i]!.toFixed(1)}
              </output>
            ) : (
              <ValueInput
                key={values[i]}
                numeric
                label={`${label} ${axis}`}
                value={Number(values[i]!.toFixed(3))}
                commit={(number) => {
                  const next: [number, number, number] = [...values];
                  next[i] = Number(number);
                  commit(next);
                }}
              />
            )}
          </label>
        ))}
      </div>
    </div>
  );
  return (
    <>
      {fields('位置 (mm)', value.positionMm, (positionMm) => onChange({ ...value, positionMm }))}
      {fields('旋转 (°)', rotationDegrees(value), (rotation) =>
        onChange({ ...value, orientation: fromRotationDegrees(rotation) }),
      )}
    </>
  );
}

function ValueInput({
  numeric,
  label,
  value,
  commit,
}: {
  readonly numeric: boolean;
  readonly label: string;
  readonly value: number | string;
  readonly commit: (value: number | string) => void;
}) {
  return (
    <input
      type={numeric ? 'number' : 'text'}
      step={numeric ? 'any' : undefined}
      aria-label={label}
      defaultValue={value}
      onBlur={(event) => {
        const input = event.currentTarget;
        const parsed = numeric ? input.valueAsNumber : input.value;
        input.value = String(value);
        if (parsed === value || (typeof parsed === 'number' && !Number.isFinite(parsed))) return;
        commit(parsed);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          event.currentTarget.value = String(value);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function PropertyField({
  name,
  descriptor,
  value,
  overridden,
  disabled,
  deviceId,
  designator,
  packagePaths,
  assets,
  deviceData,
  programs,
  exclusiveAsset,
  validateResource,
  overwriteDisk,
  onOpenProject,
  onError,
  reset,
  commit,
  commitResource,
}: {
  readonly name: string;
  readonly descriptor: DevicePropertyDescriptor;
  readonly value: PropertyValue | undefined;
  readonly overridden: boolean;
  readonly disabled: boolean;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly designator: string | undefined;
  readonly packagePaths: readonly string[];
  readonly assets: IAssetProvider | undefined;
  readonly deviceData: IDeviceDataProvider | undefined;
  readonly programs: Scene3DWorkbenchOptions['programs'];
  readonly exclusiveAsset: (assetId: string | undefined) => string | undefined;
  readonly validateResource: (
    value: PropertyValue,
    signal: AbortSignal,
  ) => Promise<Uint8Array | undefined>;
  readonly overwriteDisk?: ((bytes: Uint8Array, signal: AbortSignal) => Promise<void>) | undefined;
  readonly onOpenProject: (id: string) => void;
  readonly onError: (cause: unknown) => void;
  readonly reset: () => void;
  readonly commit: (value: PropertyValue) => void;
  readonly commitResource: (value: PropertyValue, signal: AbortSignal) => Promise<void>;
}) {
  if (['program', 'image', 'binary', 'disk', 'firmware'].includes(descriptor.type)) {
    return (
      <ResourceField
        name={name}
        descriptor={descriptor}
        value={value}
        overridden={overridden}
        target={{
          deviceId,
          property: name,
          loader: descriptor.type === 'program' ? descriptor.loader! : 'memory',
        }}
        sources={programs}
        assets={assets}
        deviceData={deviceData}
        designator={designator}
        assetReplacement={exclusiveAsset}
        packagePaths={packagePaths}
        snapshot={undefined}
        disabled={disabled}
        set={commit}
        reset={reset}
        validate={validateResource}
        commit={commitResource}
        overwriteDisk={overwriteDisk}
        onOpenProject={onOpenProject}
        onError={onError}
      />
    );
  }
  const title = descriptor.title ?? name;
  return (
    <label className="mica-scene3d-property">
      <span>{title}</span>
      {descriptor.type === 'boolean' ? (
        <input
          type="checkbox"
          checked={value === true}
          onChange={(event) => commit(event.currentTarget.checked)}
        />
      ) : descriptor.type === 'enum' ? (
        <select value={String(value ?? '')} onChange={(event) => commit(event.currentTarget.value)}>
          {value === undefined && (
            <option value="" disabled>
              未设置
            </option>
          )}
          {descriptor.options?.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      ) : (
        <ValueInput
          key={String(value)}
          label={title}
          numeric={descriptor.type === 'number' || descriptor.type === 'integer'}
          value={typeof value === 'number' ? value : String(value ?? '')}
          commit={commit}
        />
      )}
    </label>
  );
}
