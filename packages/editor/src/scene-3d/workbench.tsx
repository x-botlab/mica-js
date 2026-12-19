import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { timePs, type TimePs } from '@mica-js/core';
import { DisposableStore, Emitter, type Event } from '@mica-js/core/lifecycle';
import {
  deviceDataPathProblem,
  type DeviceLock,
  type DeviceRegistry,
  type InstanceViewLayout,
  type PropertyValue,
  type UnifiedDeviceManifest,
  type Value,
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
  DebugStopEvent,
  DiskReader,
  DiskWriter,
  ModelEvent,
  ResourceResolver,
} from '@mica-js/sdk/fused';
import {
  openDevicePackage,
  resolveCompatibleDeviceLock,
  resolveInstanceProperties,
} from '@mica-js/sdk/fused';
import {
  createView3DSession,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugCameraFrame,
  type PhysicsSensorDebugCameraRef,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorldPoseFrame,
  type View3DSession,
} from '@mica-js/sdk/view3d';
import type { Scene3DBackendRun } from '@mica-js/backend';
import { ActivityBarPart, Icon } from '../workbench/parts/activity-bar';
import { SimulationLoadingOverlay } from '../workbench/parts/simulation-loading-overlay';
import {
  DeviceHtmlViewsPart,
  FloatingHtmlViewsPart,
  PanelResizer,
  resolveViewLayout,
} from '../workbench/parts/html-views';
import { OperationGuide } from '../workbench/operation-guide.js';
import { sceneGuideChapters } from './operation-guide';
import { SceneSidebar, useScenePanelLayout } from './scene-sidebar';
import { createContextKeyService } from '../workbench/context';
import { createWorkbenchDebugBridge } from '../workbench/debug';
import { ContributionRegistry } from '../workbench/contributions/registry';
import type {
  AccessDecision,
  IDocumentAccess,
  IWorkbenchAccessProvider,
} from '../workbench/providers';
import {
  summarizeStartup,
  writeWorkbenchConsole,
  type IFusedObservabilityOptions,
  type IFusedStartupSample,
} from '../workbench/runtime/observability';
import {
  normalizeTheme,
  readCanvasTheme,
  resolveTheme,
  themeStyle,
  type IWorkbenchTheme,
} from '../workbench/theme';
import { createHtmlViewHost, isHtmlViewError, type IHtmlViewHost } from '../workbench/html';
import {
  allocateDiskImagePath,
  collectDocumentDiskPaths,
  diskExtension,
  validateDiskBytes,
} from '../workbench/disk-images';
import type { FusedPresentationProps, IFusedModelClient } from '../workbench/runtime/protocol';
import {
  createScene3DElectricalController,
  type Scene3DElectricalController,
} from './electrical-runtime';
import { startScene3DPhysicsRun } from './physics-runtime';
import type {
  IWorkbenchDiagnostic,
  IWorkbenchOperationFailure,
  IWorkbenchViewContainer,
  WorkbenchCommandArgs,
  WorkbenchMode,
} from '../workbench/types';
import {
  openScene3DSession,
  resolveScene3DPhysics,
  SCENE_NAME_MAX_LENGTH,
  sceneNameProblem,
  type Scene3DEditorCamera,
  type Scene3DEditorCameraPreview,
  type Scene3DEditorDebugLayers,
  type Scene3DEditorState,
  type Scene3DScreenLayout,
} from '@mica-js/document/scene-3d';
import {
  changeMount,
  copySubtree,
  getPose,
  pasteSubtree,
  relativePose,
  removeInstanceProperty,
  removeInstances,
  rotateInstancesY,
  withPose,
  type Scene3DClipboardData,
} from './editing';
import { applyPose, IDENTITY_POSE, RenderScene } from './render-scene';
import { createScene3DAudioHost } from './audio';
import { FramePicker } from './frame-picker';
import { ObjectTree } from './object-tree';
import { ScenePathPanel } from './path-panel';
import { ScenePhysicsPanel } from './physics-panel';
import type { PlacementPreview } from './placement';
import { InspectorGroup, PoseFields, PropertyField } from './property-fields';
import { Scene3DToolbar, type RunTool } from './toolbar';
import { SceneDebugPanel } from './debug-panel';
import {
  DeviceScreenViewsPart,
  FloatingScreenViewsPart,
  clearInstanceScreenLayouts,
  getScreenSessionLayout,
  patchScreenSessionLayout,
  resolveWorkbenchScreenState,
  screenLayoutsFromDocument,
  screenLayoutsToDocument,
  type ScreenViewSessionLayout,
} from './screen-views';
import { Scene3DReplayTimeline } from './replay-timeline';
import {
  Scene3DBottomBars,
  Scene3DHoverCallout,
  Scene3DPlacementBanner,
  Scene3DSnapHintPill,
  calloutLayout,
} from './viewport-overlays';
import { ScenePendingWirePanel, SceneWirePanel } from './wire-panel';
import type {
  Scene3DCommandMap,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
  Scene3DReplayMarker,
  Scene3DRun,
  Scene3DTemplate,
  Scene3DWorkbench,
  Scene3DWorkbenchExtensionContext,
  Scene3DWorkbenchOptions,
  Scene3DWorkbenchState,
} from './types';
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

export type {
  Scene3DCommandMap,
  Scene3DElectricalFault,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
  Scene3DRun,
  Scene3DTemplate,
  Scene3DWorkbench,
  Scene3DWorkbenchExtensionContext,
  Scene3DWorkbenchOptions,
  Scene3DWorkbenchState,
} from './types';

type CommandHandler = (params: unknown) => unknown | Promise<unknown>;
type CommandHandlers = Readonly<Record<string, CommandHandler>>;

function sameEndpoint(a: Scene3DContactEndpoint, b: Scene3DContactEndpoint): boolean {
  return a.instance === b.instance && a.connector === b.connector && a.contact === b.contact;
}

const READONLY_BLOCKED_COMMANDS = new Set<string>([
  'document.undo',
  'document.redo',
  'scene3d.setPhysics',
  'scene3d.setPaths',
  'scene3d.attach',
  'scene3d.detach',
  'scene3d.setPose',
  'scene3d.rotateSelection',
  'scene3d.setProperty',
  'scene3d.removeProperty',
  'scene3d.rename',
  'scene3d.connect',
  'scene3d.disconnect',
  'scene3d.setWireColor',
  'scene3d.addWaypoint',
  'scene3d.moveWaypoint',
  'scene3d.removeWaypoint',
  'scene3d.setWaypoints',
  'scene3d.resetRoute',
  'scene3d.paste',
  'scene3d.duplicate',
  'scene3d.delete',
  'scene3d.placeDevice',
  'scene3d.placeTemplate',
  'scene3d.replaceDocument',
]);

function meteredConnection(): boolean {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; type?: string };
    }
  ).connection;
  if (connection?.saveData === true) return true;
  return connection?.type === 'cellular';
}

function normalizeAccessDecision(
  decision: AccessDecision | undefined,
  label: string,
): AccessDecision {
  if (decision === undefined || decision === null || typeof decision !== 'object') {
    return {
      allowed: false,
      code: 'access/unavailable',
      message: `The access policy returned no ${label} decision.`,
    };
  }
  if (decision.allowed === true) return { allowed: true };
  if (typeof decision.code === 'string' && typeof decision.message === 'string') {
    return { allowed: false, code: decision.code, message: decision.message };
  }
  return {
    allowed: false,
    code: 'access/invalid-decision',
    message: `The access policy returned a malformed ${label} decision.`,
  };
}

async function resolveScene3DCompatibleDevices(
  document: Scene3DDocument,
  registry: DeviceRegistry,
): Promise<Scene3DDocument> {
  const ids = new Set(document.instances.map((instance) => instance.device));
  const dependencies = { ...document.dependencies };
  let changed = false;
  for (const id of ids) {
    const dependency = document.dependencies[id];
    if (dependency === undefined) continue;
    const lock = await resolveCompatibleDeviceLock(registry, { id, ...dependency });
    if (lock.version === dependency.version) continue;
    dependencies[id] = { version: lock.version, integrity: lock.integrity };
    changed = true;
  }
  return changed ? { ...document, dependencies } : document;
}

export async function createScene3DWorkbench(
  host: HTMLElement,
  options: Scene3DWorkbenchOptions,
): Promise<Scene3DWorkbench> {
  const step = options.step ?? timePs(10_000_000);
  if (!Number.isSafeInteger(step) || step <= 0) {
    throw new Error('Workbench step must be a positive integer number of picoseconds');
  }
  const WARMUP_DELAY_MS = 1_200;
  const abort = new AbortController();
  const contentChanged = new Emitter<Scene3DDocument>();
  const selectionChanged = new Emitter<readonly string[]>();
  const stateChanged = new Emitter<Scene3DWorkbenchState>();
  const themeChanged = new Emitter<void>();
  const reported = new Emitter<IWorkbenchDiagnostic>();
  const failed = new Emitter<IWorkbenchOperationFailure>();
  const samples: IFusedStartupSample[] = [];
  const observability: IFusedObservabilityOptions = {
    ...options.observability,
    onLog: options.observability?.onLog ?? writeWorkbenchConsole,
    onSample(sample) {
      const capacity = 1024;
      if (samples.length === capacity) samples.shift();
      samples.push(sample);
      options.observability?.onSample?.(sample);
    },
  };
  const readOnly = Boolean(options.readOnly);
  const defaultAccessChanged = new Emitter<void>();
  const accessProvider: IWorkbenchAccessProvider<Scene3DDocument> = {
    onDidChange: options.accessProvider?.onDidChange ?? defaultAccessChanged.event,
    async evaluateDocument(context) {
      let decision: IDocumentAccess | undefined;
      try {
        decision = (await options.accessProvider?.evaluateDocument(context)) ?? {
          edit: { allowed: true as const },
          run: { allowed: true as const },
        };
      } catch {
        return {
          edit: {
            allowed: false,
            code: 'access/check-failed',
            message: 'The access policy cannot evaluate this document.',
          },
          run: {
            allowed: false,
            code: 'access/check-failed',
            message: 'The access policy cannot evaluate this document.',
          },
        };
      }
      return {
        edit: readOnly
          ? {
              allowed: false,
              code: 'document/read-only',
              message: '只读模式下不可编辑场景',
            }
          : normalizeAccessDecision(decision?.edit, 'edit'),
        run: normalizeAccessDecision(decision?.run, 'run'),
      };
    },
    async canAddDevice(context) {
      if (options.accessProvider === undefined) return { allowed: true };
      try {
        return normalizeAccessDecision(await options.accessProvider.canAddDevice(context), 'add');
      } catch {
        return {
          allowed: false,
          code: 'access/check-failed',
          message: 'The access policy cannot evaluate device addition.',
        };
      }
    },
  };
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
  const writeDiskOption: DiskWriter | undefined =
    options.writeDisk ??
    (options.deviceData === undefined
      ? undefined
      : (path, bytes) => options.deviceData!.write(path, bytes));
  let initialDocument = options.document;
  if (
    (options.deviceVersionPolicy ?? 'compatible') === 'compatible' &&
    options.registry.resolve !== undefined
  ) {
    try {
      initialDocument = await resolveScene3DCompatibleDevices(options.document, options.registry);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      reported.fire({ code: 'device/unavailable', message, severity: 'error' });
      options.onDiagnostic?.(cause instanceof Error ? cause : new Error(message));
    }
  }
  let currentAccess = await accessProvider.evaluateDocument({ document: initialDocument });
  let invalidate: (() => void) | undefined;
  let session: View3DSession<RenderScene>;
  try {
    session = await createView3DSession({
      ...options,
      document: initialDocument,
      ...(resolveResourceOption === undefined ? {} : { resolveResource: resolveResourceOption }),
      ...(readDiskOption === undefined ? {} : { readDisk: readDiskOption }),
      openAudio: (instanceId) => audioHost.open(instanceId),
      createRenderScene: () => new RenderScene(() => invalidate?.()),
    });
  } catch (cause) {
    abort.abort();
    audioHost.dispose();
    defaultAccessChanged.dispose();
    contentChanged.dispose();
    selectionChanged.dispose();
    stateChanged.dispose();
    themeChanged.dispose();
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
  const runSubscriptions = new DisposableStore();
  const debugBridge = createWorkbenchDebugBridge();
  let timeLimit: Scene3DWorkbenchState['timeLimit'];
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
  let simulationTransition: Scene3DWorkbenchState['simulationTransition'];
  let followCamera = Boolean(session.document.editor?.camera?.follow);
  let currentTheme: IWorkbenchTheme = normalizeTheme(options.theme);
  let selectedIds: readonly string[] = Object.freeze([]);
  let clipboard: Scene3DClipboardData | undefined;
  let activeContainer: string | undefined;
  let tool: Scene3DTool = 'select';
  let placing = false;
  let selectionCount = 0;
  let handlers: CommandHandlers = {};
  let warmupTimer: ReturnType<typeof setTimeout> | undefined;
  let electricalController: Scene3DElectricalController | undefined;

  function requireEditable() {
    if (followCamera) throw new Error('跟随模式下不可编辑场景');
    if (!currentAccess.edit.allowed) {
      throw new Error(currentAccess.edit.message || '只读模式下不可编辑场景');
    }
  }

  function readState(): Scene3DWorkbenchState {
    return Object.freeze({
      mode: activeRun === undefined ? 'edit' : 'run',
      busy,
      ...(simulationTransition && { simulationTransition }),
      ...(activeRun?.capabilities === undefined
        ? {}
        : { backendCapabilities: activeRun.capabilities }),
      readOnly: !currentAccess.edit.allowed || followCamera,
      followCamera,
      canUndo: !followCamera && session.canUndo,
      canRedo: !followCamera && session.canRedo,
      activeContainer,
      tool,
      placing,
      paused,
      ...(timeLimit && { timeLimit }),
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
    keys.editable.set(!state.readOnly && state.mode === 'edit' && !state.busy);
    keys.undo.set(state.canUndo);
    keys.redo.set(state.canRedo);
    keys.selection.set(selectionCount);
    keys.container.set(activeContainer ?? '');
    keys.tool.set(tool);
    keys.placing.set(placing);
    stateChanged.fire(state);
  }

  function publishSelection(ids: readonly string[]) {
    const next = Object.freeze([...new Set(ids)]);
    if (next.length === selectedIds.length && next.every((id, index) => id === selectedIds[index]))
      return;
    selectedIds = next;
    selectionCount = next.length;
    publishState();
    selectionChanged.fire(selectedIds);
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
    readonly selectionIds?: readonly string[];
  }) {
    if (next.selectionIds !== undefined) {
      publishSelection(next.selectionIds);
    }
    if (
      (next.tool === undefined || next.tool === tool) &&
      (next.placing === undefined || next.placing === placing)
    )
      return;
    if (next.tool !== undefined) tool = next.tool;
    if (next.placing !== undefined) placing = next.placing;
    publishState();
  }

  function refreshAccessInBackground() {
    if (options.accessProvider === undefined || disposed) return;
    void accessProvider
      .evaluateDocument({ document: session.document })
      .then((next) => {
        if (disposed) return;
        currentAccess = next;
        publishState();
      })
      .catch(() => undefined);
  }

  const accessSub = accessProvider.onDidChange(() => {
    refreshAccessInBackground();
  });

  function cancelScheduledWarmup() {
    if (warmupTimer !== undefined) {
      clearTimeout(warmupTimer);
      warmupTimer = undefined;
    }
  }

  function getElectricalController(): Scene3DElectricalController {
    return (electricalController ??= createScene3DElectricalController({
      registry: options.registry,
      container: environment,
      step,
      ...(options.simulationPacing === undefined
        ? {}
        : { simulationPacing: options.simulationPacing }),
      ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
      ...(options.deviceStateProvider === undefined
        ? {}
        : { deviceStateProvider: options.deviceStateProvider }),
      ...(resolveResourceOption === undefined ? {} : { resolveResource: resolveResourceOption }),
      ...(readDiskOption === undefined ? {} : { readDisk: readDiskOption }),
      ...(writeDiskOption === undefined ? {} : { writeDisk: writeDiskOption }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
      observability,
      ...(options.resolveMaxVirtualTimePs === undefined
        ? {}
        : { resolveMaxVirtualTimePs: options.resolveMaxVirtualTimePs }),
      ...(options.onTimeLimitReached === undefined
        ? {}
        : { onTimeLimitReached: options.onTimeLimitReached }),
      ...(options.workers === undefined ? {} : { workers: options.workers }),
      onDiagnostic: (entry) => {
        reported.fire({
          code: entry.code,
          message: entry.message,
          ...(entry.instanceId === undefined ? {} : { instanceId: entry.instanceId }),
          severity: 'error',
        });
        options.onDiagnostic?.(new Error(entry.message));
      },
    }));
  }

  function scheduleWarmup() {
    if (
      disposed ||
      busy ||
      activeRun !== undefined ||
      options.startRun !== undefined ||
      options.backend !== undefined ||
      options.warmup === false ||
      session.document.physics !== undefined ||
      meteredConnection()
    ) {
      return;
    }
    cancelScheduledWarmup();
    warmupTimer = setTimeout(() => {
      warmupTimer = undefined;
      if (
        disposed ||
        busy ||
        activeRun !== undefined ||
        options.startRun !== undefined ||
        options.backend !== undefined ||
        session.document.physics !== undefined
      ) {
        return;
      }
      void getElectricalController()
        .warmup(session.document, session.placements)
        .catch(() => undefined);
    }, WARMUP_DELAY_MS);
  }

  const subscription = session.onDidChange(() => {
    if (document === session.document) return;
    const previous = document;
    document = session.document;
    const structuralChanged =
      previous.dependencies !== document.dependencies ||
      previous.physics !== document.physics ||
      previous.mounts !== document.mounts ||
      previous.connections !== document.connections ||
      previous.paths !== document.paths ||
      previous.instances !== document.instances;
    if (structuralChanged) {
      refreshAccessInBackground();
      if (document.physics !== undefined) cancelScheduledWarmup();
      else scheduleWarmup();
    }
    publishState();
    contentChanged.fire(document);
  });

  async function perform(
    operation: () => Promise<void>,
    transition?: Scene3DWorkbenchState['simulationTransition'],
  ) {
    if (disposed) throw new Error('工作台已关闭');
    if (busy) throw new Error('工作台正在处理另一项操作');
    busy = true;
    simulationTransition = transition;
    try {
      publishState();
      await operation();
    } finally {
      simulationTransition = undefined;
      busy = false;
      if (!disposed) publishState();
    }
  }

  function detachRun() {
    const previous = activeRun;
    activeRun = undefined;
    paused = false;
    timeLimit = undefined;
    audioHost.suspend();
    runSubscriptions.clear();
    debugBridge.detach();
    physicsSink?.(undefined);
    electricalSink?.(undefined);
    sensorDebugSink?.(undefined);
    return previous;
  }

  function reachedTimeLimit() {
    return timeLimit?.phase === 'reached';
  }

  async function start(restart: boolean) {
    const requestedAt = performance.now();
    cancelScheduledWarmup();
    currentAccess = await accessProvider.evaluateDocument({ document: session.document });
    publishState();
    if (!currentAccess.run.allowed) {
      throw new Error(currentAccess.run.message || '当前文档无运行权限');
    }
    if (restart) htmlViews?.closeAll();
    // A limit-aware host must recompute its policy even if this run was unlimited.
    if (
      restart &&
      activeRun?.reset !== undefined &&
      activeRun.maxVirtualTimePs === undefined &&
      activeRun.onDidReachTimeLimit === undefined
    ) {
      paused = false;
      activeRun.setTimeScale?.(timeScale);
      await activeRun.reset();
      if (activeRun.debug !== undefined) {
        debugBridge.attach({ debug: activeRun.debug });
      }
      paused = activeRun.paused === true;
      if (activeRun.initialFrame !== undefined && activeRun.bodyOrder !== undefined) {
        session.renderScene.applyBodyPoses(activeRun.initialFrame, activeRun.bodyOrder);
        physicsSink?.(activeRun.initialFrame, activeRun.bodyOrder);
      }
      await session.restartRun((id) => activeRun?.getModel(id));
      if (paused) audioHost.suspend();
      else audioHost.resume();
      publishState();
      return;
    }
    if (restart) await detachRun()?.dispose();
    const runDocument = session.document;
    const buildManifests = () => {
      const manifests = new Map<string, UnifiedDeviceManifest>();
      for (const instance of runDocument.instances) {
        const manifest = session.getManifest(instance.id);
        if (manifest !== undefined) manifests.set(instance.id, manifest);
      }
      return manifests;
    };
    const createRun = async (): Promise<Scene3DRun> => {
      if (options.startRun !== undefined) {
        return options.startRun(runDocument, session.placements);
      }
      if (options.backend !== undefined) {
        const backendRun = await options.backend.startRun({
          document: runDocument,
          placements: session.placements,
          registry: options.registry,
          ...(resolveResourceOption === undefined
            ? {}
            : { resolveResource: resolveResourceOption }),
          ...(readDiskOption === undefined ? {} : { readDisk: readDiskOption }),
          ...(writeDiskOption === undefined ? {} : { writeDisk: writeDiskOption }),
          ...(options.programs === undefined ? {} : { programs: options.programs }),
        });
        return adaptBackendRunToScene3DRun(backendRun, options.onDiagnostic);
      }
      if (runDocument.physics !== undefined) {
        return startScene3DPhysicsRun({
          document: runDocument,
          placements: session.placements,
          registry: options.registry,
          ...(options.physics === undefined ? {} : { physics: options.physics }),
          ...(resolveResourceOption === undefined
            ? {}
            : { resolveResource: resolveResourceOption }),
          ...(readDiskOption === undefined ? {} : { readDisk: readDiskOption }),
          ...(writeDiskOption === undefined ? {} : { writeDisk: writeDiskOption }),
          ...(options.programs === undefined ? {} : { programs: options.programs }),
          ...(options.deviceStateProvider === undefined
            ? {}
            : { deviceStateProvider: options.deviceStateProvider }),
          ...(options.resolveMaxVirtualTimePs === undefined
            ? {}
            : { resolveMaxVirtualTimePs: options.resolveMaxVirtualTimePs }),
          ...(options.onTimeLimitReached === undefined
            ? {}
            : { onTimeLimitReached: options.onTimeLimitReached }),
          onDiagnostic: (entry) => {
            reported.fire({
              code: entry.code,
              message: entry.message,
              ...(entry.instanceId === undefined ? {} : { instanceId: entry.instanceId }),
              severity: 'error',
            });
            options.onDiagnostic?.(new Error(entry.message));
          },
        });
      }
      return getElectricalController().startRun(
        runDocument,
        session.placements,
        buildManifests(),
        requestedAt,
      );
    };
    let next: Scene3DRun;
    try {
      next = await createRun();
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
    runSubscriptions.clear();
    activeRun = next;
    paused = next.paused === true;
    if (next.debug !== undefined) {
      debugBridge.attach({ debug: next.debug });
    } else {
      debugBridge.detach();
    }
    const { maxVirtualTimePs } = next;
    timeLimit = maxVirtualTimePs === undefined ? undefined : { maxVirtualTimePs, phase: 'normal' };
    next.setTimeScale?.(timeScale);
    next.setDebugTelemetry?.(debugTelemetryWanted);
    next.setElectricalProbe?.(electricalProbeWanted);
    next.setSensorDebug?.(sensorDebugWanted);
    if (next.initialFrame !== undefined && next.bodyOrder !== undefined) {
      session.renderScene.applyBodyPoses(next.initialFrame, next.bodyOrder);
      physicsSink?.(next.initialFrame, next.bodyOrder);
    }
    if (next.onDidFault !== undefined) {
      runSubscriptions.add(
        next.onDidFault((fault) => {
          if (disposed || activeRun !== next) return;
          reported.fire({
            code: fault.code ?? 'scene3d/backend-fault',
            message: fault.message,
            severity: 'error',
          });
          options.onDiagnostic?.(new Error(fault.message));
        }),
      );
    }
    if (next.onDidReachTimeLimit !== undefined) {
      runSubscriptions.add(
        next.onDidReachTimeLimit(({ maxVirtualTimePs }) => {
          if (disposed || activeRun !== next || reachedTimeLimit()) return;
          timeLimit = { maxVirtualTimePs, phase: 'reached' };
          paused = true;
          audioHost.suspend();
          publishState();
        }),
      );
    }
    if (next.onDidChangeSimTime !== undefined) {
      runSubscriptions.add(
        next.onDidChangeSimTime((simTime) => {
          if (disposed || activeRun !== next) return;
          if (timeLimit?.phase === 'normal' && simTime >= timeLimit.maxVirtualTimePs * 0.9) {
            timeLimit = { ...timeLimit, phase: 'near' };
            publishState();
          }
        }),
      );
    }
    if (next.onDidPoseFrame !== undefined) {
      const order = next.bodyOrder;
      runSubscriptions.add(
        next.onDidPoseFrame((frame) => {
          if (disposed || activeRun !== next) return;
          if (order !== undefined) {
            session.renderScene.applyBodyPoses(frame, order);
            physicsSink?.(frame, order);
          }
          if (
            timeLimit?.phase === 'normal' &&
            frame.simTimeMs !== undefined &&
            frame.simTimeMs * 1_000_000_000 >= timeLimit.maxVirtualTimePs * 0.9
          ) {
            timeLimit = { ...timeLimit, phase: 'near' };
            publishState();
          }
        }),
      );
    }
    if (next.onDidElectricalSnapshot !== undefined) {
      runSubscriptions.add(next.onDidElectricalSnapshot((snapshot) => electricalSink?.(snapshot)));
    }
    if (next.onDidSensorDebugSnapshot !== undefined) {
      runSubscriptions.add(
        next.onDidSensorDebugSnapshot((snapshot) => sensorDebugSink?.(snapshot)),
      );
    }
    if (next.onDidChangePaused !== undefined) {
      runSubscriptions.add(
        next.onDidChangePaused((nextPaused) => {
          if (disposed || activeRun !== next || reachedTimeLimit() || paused === nextPaused) return;
          paused = nextPaused;
          if (paused) audioHost.suspend();
          else audioHost.resume();
          publishState();
        }),
      );
    }
    try {
      await next.activate?.();
      if (next.durationMs !== undefined && next.seek !== undefined) await next.seek(0);
    } catch (cause) {
      detachRun();
      await Promise.resolve()
        .then(() => next.dispose())
        .catch(() => undefined);
      await session.exitRun().catch(() => undefined);
      throw cause;
    }
    if (paused || reachedTimeLimit()) audioHost.suspend();
    else audioHost.resume();
    publishState();
    await old?.dispose();
  }

  async function stop() {
    const old = detachRun();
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
    if (activeRun?.resume === undefined || !paused || reachedTimeLimit()) return;
    await activeRun.resume();
    if (disposed || reachedTimeLimit()) return;
    paused = false;
    audioHost.resume();
    publishState();
  }

  async function stepRun(steps = 1) {
    if (activeRun?.step === undefined || reachedTimeLimit()) return;
    paused = true;
    audioHost.suspend();
    publishState();
    await activeRun.step(steps);
  }

  async function seekRun(timeMs: number) {
    if (activeRun === undefined || activeRun.seek === undefined) return;
    await activeRun.seek(timeMs);
  }

  function getReplayInfo():
    | {
        readonly durationMs: number;
        readonly markers: readonly Scene3DReplayMarker[];
        readonly replayMeta?: {
          readonly outcome: 'passed' | 'failed';
          readonly failureMessage?: string;
        };
      }
    | undefined {
    if (
      activeRun === undefined ||
      activeRun.durationMs === undefined ||
      activeRun.seek === undefined
    ) {
      return undefined;
    }
    return {
      durationMs: activeRun.durationMs,
      markers: activeRun.markers ?? [],
      ...(activeRun.replayMeta === undefined ? {} : { replayMeta: activeRun.replayMeta }),
    };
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
    if (disposed || followCamera) {
      preview.dispose();
      throw new Error(disposed ? '工作台已关闭' : '跟随模式下不可放置器件');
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
      if (options.saveDocument !== undefined) {
        const save = options.saveDocument;
        return perform(async () => {
          currentAccess = await accessProvider.evaluateDocument({ document: session.document });
          publishState();
          requireEditable();
          await save(session.document);
        });
      }
      session.save();
    },
    'simulation.start': () => perform(() => start(false), 'starting'),
    'simulation.stop': () => perform(stop, 'stopping'),
    'simulation.restart': () => perform(() => start(true), 'restarting'),
    'simulation.pause': () => perform(pauseRun),
    'simulation.resume': () => perform(resumeRun),
    'simulation.step': (params) => {
      const steps = (params as { readonly steps?: number } | undefined)?.steps;
      return perform(() => stepRun(steps));
    },
    'simulation.seek': (params) => seekRun((params as { readonly timeMs: number }).timeMs),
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
    'scene3d.rotateSelection': (params) => {
      const { ids, deltaDeg } = params as {
        readonly ids?: readonly string[];
        readonly deltaDeg: number;
      };
      const targetIds = ids ?? selectedIds;
      return perform(() =>
        session.replaceDocument(
          rotateInstancesY(session.document, targetIds, deltaDeg, session.renderScene),
        ),
      );
    },
    'scene3d.setProperty': (params) => {
      const { instanceId, key, value } = params as {
        readonly instanceId: string;
        readonly key: string;
        readonly value: PropertyValue;
      };
      const instance = session.document.instances.find(({ id }) => id === instanceId);
      if (instance === undefined) throw new Error(`找不到器件 ${instanceId}`);
      return perform(() =>
        session.setProperties(instanceId, { ...instance.properties, [key]: value }),
      );
    },
    'scene3d.removeProperty': (params) => {
      const { instanceId, name } = params as {
        readonly instanceId: string;
        readonly name: string;
      };
      return perform(() =>
        session.replaceDocument(removeInstanceProperty(session.document, instanceId, name)),
      );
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
    'scene3d.setTool': (params) => {
      syncContext({ tool: (params as { readonly tool: Scene3DTool }).tool });
    },
    'scene3d.select': (params) => {
      publishSelection((params as { readonly ids: readonly string[] }).ids);
    },
    'scene3d.copy': (params) => {
      const ids = (params as { readonly ids?: readonly string[] } | undefined)?.ids ?? selectedIds;
      const snapshot = copySubtree(session.document, ids, session.renderScene);
      if (snapshot === undefined) {
        clipboard = undefined;
        return [];
      }
      clipboard = snapshot;
      return snapshot.instances.map((inst) => inst.id);
    },
    'scene3d.paste': (params) => {
      if (clipboard === undefined) return [];
      const offsetMm = (params as { readonly offsetMm?: readonly [number, number] } | undefined)
        ?.offsetMm;
      const result = pasteSubtree(session.document, clipboard, {
        ...(offsetMm === undefined ? {} : { offsetMm }),
      });
      return perform(() => session.replaceDocument(result.document)).then(() => {
        publishSelection(result.pastedRootIds);
        void handlers['scene3d.select']?.({ ids: selectedIds });
        return result.pastedRootIds;
      });
    },
    'scene3d.duplicate': (params) => {
      const opts = params as
        | { readonly ids?: readonly string[]; readonly offsetMm?: readonly [number, number] }
        | undefined;
      const snapshot = copySubtree(session.document, opts?.ids ?? selectedIds, session.renderScene);
      if (snapshot === undefined) return [];
      const result = pasteSubtree(session.document, snapshot, {
        ...(opts?.offsetMm === undefined ? {} : { offsetMm: opts.offsetMm }),
      });
      return perform(() => session.replaceDocument(result.document)).then(() => {
        publishSelection(result.pastedRootIds);
        void handlers['scene3d.select']?.({ ids: selectedIds });
        return result.pastedRootIds;
      });
    },
    'scene3d.delete': (params) => {
      const ids = (params as { readonly ids: readonly string[] }).ids;
      return perform(() =>
        session.replaceDocument(removeInstances(session.document, ids, session.renderScene)),
      ).then(() => {
        publishSelection([]);
        void handlers['scene3d.select']?.({ ids: [] });
      });
    },
    'scene3d.resetRoute': (params) => {
      const { id } = params as { readonly id: string };
      return commitWaypoints(id, (waypoints) => {
        waypoints.length = 0;
      });
    },
    'scene3d.replaceDocument': (params) => {
      const nextDoc = (params as { readonly document: Scene3DDocument }).document;
      return perform(() => session.replaceDocument(nextDoc)).then(() => {
        const remaining = selectedIds.filter((id) =>
          session.document.instances.some((inst) => inst.id === id),
        );
        if (remaining.length !== selectedIds.length) {
          publishSelection(remaining);
          void handlers['scene3d.select']?.({ ids: selectedIds });
        }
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
      if (READONLY_BLOCKED_COMMANDS.has(String(id))) requireEditable();
      if (
        id === 'scene3d.setTool' &&
        (params as { readonly tool: Scene3DTool }).tool !== 'select'
      ) {
        requireEditable();
      }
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
    debug: debugBridge.service,
    onDidChangeContent: contentChanged.event,
    onDidChangeSelection: selectionChanged.event,
    onDidChangeState: stateChanged.event,
    onDidReportDiagnostic: reported.event,
    onDidFailOperation: failed.event,
    getDocument: () => session.document,
    getState,
    getSelection: () => selectedIds,
    setSelection(ids) {
      if (disposed) throw new Error('工作台已关闭');
      publishSelection(ids);
      if (handlers['scene3d.select'] !== undefined) {
        void handlers['scene3d.select']({ ids: selectedIds });
      }
    },
    getTheme: () => currentTheme,
    setTheme(value) {
      if (disposed) throw new Error('工作台已关闭');
      currentTheme = normalizeTheme(value);
      themeChanged.fire();
    },
    executeCommand,
    audio: {
      get state() {
        return audioHost.state;
      },
      setMuted,
      setInstanceVolume: (instanceId, volume) => audioHost.setInstanceVolume(instanceId, volume),
      suspend: () => audioHost.suspend(),
      resume() {
        if (!reachedTimeLimit()) audioHost.resume();
      },
    },
    undo: () => {
      requireEditable();
      return perform(() => session.undo());
    },
    redo: () => {
      requireEditable();
      return perform(() => session.redo());
    },
    save: () => session.save(),
    getStartupPerformance: () => summarizeStartup(samples),
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelScheduledWarmup();
      abort.abort();
      accessSub.dispose();
      defaultAccessChanged.dispose();
      subscription.dispose();
      runSubscriptions.dispose();
      debugBridge.dispose();
      contentChanged.dispose();
      selectionChanged.dispose();
      stateChanged.dispose();
      themeChanged.dispose();
      reported.dispose();
      failed.dispose();
      contextKeys.dispose();
      try {
        try {
          root.unmount();
        } finally {
          mount.remove();
          environment.remove();
        }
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
        if (electricalController !== undefined) {
          const controller = electricalController;
          electricalController = undefined;
          void controller.dispose().catch(options.onDiagnostic ?? console.error);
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
  const environment = host.ownerDocument.createElement('div');
  environment.className = 'mica-scene3d-sandbox-environment';
  environment.style.position = 'fixed';
  host.append(mount);
  host.append(environment);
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
        debug: debugBridge.service,
        getState,
        onDidChangeState: stateChanged.event,
        getTheme: () => currentTheme,
        onDidChangeTheme: themeChanged.event,
        perform,
        pause: pauseRun,
        resume: resumeRun,
        step: stepRun,
        seek: seekRun,
        getReplayInfo,
        setTimeScale,
        setMuted,
        hasTimeControls: () => activeRun?.pause !== undefined && activeRun?.resume !== undefined,
        resolveResourceOption,
        readDiskOption,
        assertCanAddDevice: async (lock) => {
          const decision = await accessProvider.canAddDevice({
            document: session.document,
            device: lock,
          });
          if (!decision.allowed) throw new Error(decision.message);
        },
        loadPreview,
        releasePreview,
        canPersistEditor: () => currentAccess.edit.allowed,
        toggleFollow() {
          followCamera = !followCamera;
          publishState();
        },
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
  scheduleWarmup();
  return workbench;
}
const BUILTIN_CONTAINERS: readonly IWorkbenchViewContainer[] = [
  { id: 'mica.inspector', title: '检查器', icon: 'info', order: -100 },
  { id: 'mica.objects', title: '对象列表', icon: 'list-tree', order: 100 },
  { id: 'mica.debug', title: '调试', icon: 'debug-alt', order: 200 },
  { id: 'mica.problems', title: '问题', icon: 'warning', order: 300 },
];

const DEFAULT_DEBUG_LAYERS: Required<DebugOverlayLayers> = {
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
};

function serializeDebugLayers(
  layers: DebugOverlayLayers | undefined,
): Scene3DEditorDebugLayers | undefined {
  if (layers === undefined) return undefined;
  const overrides: Record<string, boolean> = {};
  for (const key of Object.keys(DEFAULT_DEBUG_LAYERS) as (keyof DebugOverlayLayers)[]) {
    if (layers[key] === false) overrides[key] = false;
  }
  return Object.keys(overrides).length > 0 ? (overrides as Scene3DEditorDebugLayers) : undefined;
}

interface Scene3DEditorStateDraft {
  readonly camera?: Scene3DEditorCamera | undefined;
  readonly screens?: readonly Scene3DScreenLayout[] | undefined;
  readonly cameraPreview?: Scene3DEditorCameraPreview | undefined;
  readonly debugLayers?: Scene3DEditorDebugLayers | undefined;
}

function normalizeEditorState(
  editor: Scene3DEditorStateDraft | undefined,
): Scene3DEditorState | undefined {
  if (editor === undefined) return undefined;
  const screens =
    editor.screens !== undefined && editor.screens.length > 0 ? editor.screens : undefined;
  const cameraPreview =
    editor.cameraPreview === undefined ||
    (!editor.cameraPreview.enabled &&
      (editor.cameraPreview.mode === undefined || editor.cameraPreview.mode === 'single') &&
      editor.cameraPreview.camera === undefined)
      ? undefined
      : editor.cameraPreview;
  const debugLayers = serializeDebugLayers(editor.debugLayers);
  if (
    editor.camera === undefined &&
    screens === undefined &&
    cameraPreview === undefined &&
    debugLayers === undefined
  ) {
    return undefined;
  }
  return {
    ...(editor.camera === undefined ? {} : { camera: editor.camera }),
    ...(screens === undefined ? {} : { screens }),
    ...(cameraPreview === undefined ? {} : { cameraPreview }),
    ...(debugLayers === undefined ? {} : { debugLayers }),
  };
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
  readonly controls: Pick<
    Scene3DWorkbench,
    'getState' | 'onDidChangeState' | 'getTheme' | 'debug'
  > & {
    onDidChangeTheme: Event<void>;
    perform(operation: () => Promise<void>): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    step(steps?: number): Promise<void>;
    seek(timeMs: number): Promise<void>;
    getReplayInfo():
      | {
          readonly durationMs: number;
          readonly markers: readonly Scene3DReplayMarker[];
          readonly replayMeta?: {
            readonly outcome: 'passed' | 'failed';
            readonly failureMessage?: string;
          };
        }
      | undefined;
    setTimeScale(nextScale: number): void;
    setMuted(next: boolean): void;
    hasTimeControls(): boolean;
    readonly resolveResourceOption: ResourceResolver | undefined;
    readonly readDiskOption: DiskReader | undefined;
    assertCanAddDevice(lock: DeviceLock): Promise<void>;
    loadPreview(document: Scene3DDocument): Promise<RenderScene>;
    releasePreview(): void;
    canPersistEditor(): boolean;
    toggleFollow(): void;
    openContainer(id: string | undefined): void;
    runCommand(id: string, params?: unknown): Promise<unknown>;
    syncContext(next: {
      readonly tool?: Scene3DTool;
      readonly placing?: boolean;
      readonly selectionIds?: readonly string[];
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
  const [selection, setSelection] = useState<readonly string[]>(() => []);
  const [tool, setTool] = useState<Scene3DTool>('select');
  const [runTool, setRunTool] = useState<RunTool>('select');
  const [livePinsExpanded, setLivePinsExpanded] = useState(false);
  const [electricalSnapshot, setElectricalSnapshot] = useState<Scene3DElectricalSnapshot>();
  const [livePose, setLivePose] = useState<Scene3DPose>();
  const [haltedInstances, setHaltedInstances] = useState<ReadonlyMap<string, DebugStopEvent>>(
    () => new Map(),
  );
  const [transientEditor, setTransientEditor] = useState<Scene3DEditorState | undefined>();
  const [cameraView, setCameraView] = useState<Scene3DCamera>(
    () => session.document.editor?.camera?.mode ?? 'perspective',
  );
  const [selectedCameraKey, setSelectedCameraKey] = useState<string | undefined>(() => {
    const cam = session.document.editor?.cameraPreview?.camera;
    return cam === undefined ? undefined : `${cam.instance}\u0000${cam.id}`;
  });
  const [cameraUserLocked, setCameraUserLocked] = useState(
    () => session.document.editor?.cameraPreview?.camera !== undefined,
  );
  const [cameraFrames, setCameraFrames] = useState<
    ReadonlyMap<string, PhysicsSensorDebugCameraFrame>
  >(() => new Map());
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
  const [placementPreview, setPlacementPreview] = useState<PlacementPreview>();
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
  const calloutRef = useRef<HTMLDivElement>(null);
  const hoverPointRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined);
  const [error, setError] = useState<string>();
  const [propertyHeight, setPropertyHeight] = useState<number>();
  const [emptyPropertiesCollapsed, setEmptyPropertiesCollapsed] = useState(false);
  const [, setHtmlViewVersion] = useState(0);
  useEffect(() => {
    if (htmlViews === undefined) return;
    const sub = htmlViews.onDidChange(() => setHtmlViewVersion((n) => n + 1));
    return () => sub.dispose();
  }, [htmlViews]);
  useEffect(() => {
    const subStop = controls.debug.onDidStop((event) => {
      setHaltedInstances((prev) => {
        const next = new Map(prev);
        next.set(event.instanceId, event);
        return next;
      });
    });
    const subContinue = controls.debug.onDidContinue((event) => {
      setHaltedInstances((prev) => {
        if (!prev.has(event.instanceId)) return prev;
        const next = new Map(prev);
        next.delete(event.instanceId);
        return next;
      });
    });
    const subTargets = controls.debug.onDidChangeTargets((targets) => {
      setHaltedInstances((prev) => {
        if (prev.size === 0) return prev;
        if (targets.length === 0) return new Map();
        const active = new Set(targets.map((target) => target.instanceId));
        const next = new Map<string, DebugStopEvent>();
        for (const [id, ev] of prev) {
          if (active.has(id)) next.set(id, ev);
        }
        return next.size === prev.size ? prev : next;
      });
    });
    return () => {
      subStop.dispose();
      subContinue.dispose();
      subTargets.dispose();
    };
  }, [controls.debug]);
  const state = useSyncExternalStore((notify) => {
    const sub = controls.onDidChangeState(notify);
    return () => sub.dispose();
  }, controls.getState);
  const { busy, mode, readOnly, followCamera, activeContainer, paused, timeScale, muted } = state;
  const running = mode === 'run';
  const hasWrench = running && controls.hasWrench();
  const hasElectricalProbe = running && controls.hasElectricalProbe();
  const hasTimeControls = running && controls.hasTimeControls();
  const replayInfo = running ? controls.getReplayInfo() : undefined;
  const [replayTimeMs, setReplayTimeMs] = useState(0);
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
  const [, setScreenVersion] = useState(0);
  const canPersistEditor = controls.canPersistEditor();
  const effectiveEditor = canPersistEditor ? document.editor : (transientEditor ?? document.editor);
  const effectiveEditorRef = useRef(effectiveEditor);
  effectiveEditorRef.current = effectiveEditor;
  const canPersistEditorRef = useRef(canPersistEditor);
  canPersistEditorRef.current = canPersistEditor;
  const followCameraRef = useRef(followCamera);
  followCameraRef.current = followCamera;
  const debugLayers = useMemo<DebugOverlayLayers>(
    () =>
      effectiveEditor?.debugLayers === undefined
        ? DEFAULT_DEBUG_LAYERS
        : { ...DEFAULT_DEBUG_LAYERS, ...effectiveEditor.debugLayers },
    [effectiveEditor?.debugLayers],
  );
  const cameraPreviewEnabled = effectiveEditor?.cameraPreview?.enabled ?? false;
  const cameraPreviewMode = effectiveEditor?.cameraPreview?.mode ?? 'single';
  const savedPreviewCamera = effectiveEditor?.cameraPreview?.camera;
  const savedPreviewCameraKey =
    savedPreviewCamera === undefined
      ? undefined
      : `${savedPreviewCamera.instance}\u0000${savedPreviewCamera.id}`;
  useEffect(() => {
    if (effectiveEditor?.camera?.mode !== undefined) {
      setCameraView(effectiveEditor.camera.mode);
    }
  }, [effectiveEditor?.camera?.mode]);
  useEffect(() => {
    if (savedPreviewCameraKey !== undefined) {
      setSelectedCameraKey(savedPreviewCameraKey);
      setCameraUserLocked(true);
    }
  }, [savedPreviewCameraKey]);
  const screenLayouts = useMemo(
    () => screenLayoutsFromDocument(effectiveEditor?.screens),
    [effectiveEditor?.screens],
  );
  useEffect(() => {
    const sub = scene.onDidChangeScreens(() => setScreenVersion((n) => n + 1));
    return () => sub.dispose();
  }, [scene]);
  const viewportHost = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const panelLayout = useScenePanelLayout(sectionRef);
  const mobile = panelLayout !== 'inline';
  const [guideOpen, setGuideOpen] = useState(false);
  useLayoutEffect(() => {
    if (mobile && activeContainer !== undefined) setGuideOpen(false);
  }, [mobile, activeContainer]);
  function changeGuideOpen(open: boolean) {
    if (open && mobile) controls.openContainer(undefined);
    setGuideOpen(open);
  }
  const autoInspect =
    panelLayout === 'inline' &&
    activeContainer !== 'mica.objects' &&
    activeContainer !== 'mica.debug';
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
      setReplayTimeMs(0);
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

  const patchEditorState = (
    updater: (current: Scene3DEditorState | undefined) => Scene3DEditorStateDraft | undefined,
  ) => {
    const next = normalizeEditorState(updater(effectiveEditorRef.current));
    effectiveEditorRef.current = next;
    if (!canPersistEditorRef.current) {
      setTransientEditor(next);
      return;
    }
    try {
      session.setEditorState(next);
    } catch (cause) {
      reportRef.current(cause);
    }
  };
  const changeDebugLayers = (updater: (current: DebugOverlayLayers) => DebugOverlayLayers) => {
    patchEditorState((ed) => {
      const current =
        ed?.debugLayers === undefined
          ? DEFAULT_DEBUG_LAYERS
          : { ...DEFAULT_DEBUG_LAYERS, ...ed.debugLayers };
      return { ...ed, debugLayers: serializeDebugLayers(updater(current)) };
    });
  };
  const updateCameraPreview = (patch: Partial<Scene3DEditorCameraPreview>) => {
    patchEditorState((ed) => {
      const prev = ed?.cameraPreview ?? { enabled: false };
      return { ...ed, cameraPreview: { ...prev, ...patch } };
    });
  };

  function switchSimulation(id: 'simulation.start' | 'simulation.stop' | 'simulation.restart') {
    setError(undefined);
    void controls.runCommand(id).catch(report);
  }

  function action(operation: () => Promise<void>) {
    setError(undefined);
    void controls.perform(operation).catch(report);
  }

  function select(id: string | undefined, additive = false) {
    if (id === undefined) {
      setSelection([]);
    } else if (additive) {
      setSelection((prev) =>
        prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
      );
    } else {
      setSelection([id]);
    }
    if (id !== undefined) setSelectedWire(undefined);
    setSelectedPathId(undefined);
    setDraftPose(undefined);
    if (id !== undefined && autoInspect) controls.openContainer('mica.inspector');
  }

  function selectMany(ids: readonly string[]) {
    setSelection([...new Set(ids)]);
    if (ids.length > 0) setSelectedWire(undefined);
    setSelectedPathId(undefined);
    setDraftPose(undefined);
    if (ids.length > 0 && autoInspect) controls.openContainer('mica.inspector');
  }

  function applyCalloutPosition(point: { readonly x: number; readonly y: number }) {
    hoverPointRef.current = point;
    const element = calloutRef.current;
    if (element === null) return;
    const position = calloutLayout(point.x, point.y, viewportHost.current);
    element.style.left = `${position.left}px`;
    element.style.top = `${position.top}px`;
  }

  function hover(endpoint: Scene3DContactEndpoint | undefined, x: number, y: number) {
    if (endpoint === undefined) {
      if (hoverContact !== undefined) {
        hoverPointRef.current = undefined;
        setHoverContact(undefined);
      }
      return;
    }
    const width = viewportHost.current?.clientWidth ?? 0;
    const height = viewportHost.current?.clientHeight ?? 0;
    const point = {
      x: Math.min(x, Math.max(0, width - 8)),
      y: Math.min(y, Math.max(0, height - 8)),
    };
    if (
      hoverContact !== undefined &&
      hoverContact.endpoint.instance === endpoint.instance &&
      hoverContact.endpoint.connector === endpoint.connector &&
      hoverContact.endpoint.contact === endpoint.contact
    ) {
      applyCalloutPosition(point);
      return;
    }
    hoverPointRef.current = point;
    setHoverContact({ endpoint, ...point });
  }

  function hoverWire(id: string | undefined, x: number, y: number) {
    if (id === undefined) {
      if (hoverWireCallout !== undefined) {
        hoverPointRef.current = undefined;
        setHoverWireCallout(undefined);
      }
      return;
    }
    const point = {
      x: Math.min(x, Math.max(0, viewportHost.current?.clientWidth ?? x)),
      y: Math.min(y, Math.max(0, viewportHost.current?.clientHeight ?? y)),
    };
    if (hoverWireCallout?.id === id) {
      applyCalloutPosition(point);
      return;
    }
    hoverPointRef.current = point;
    setHoverWireCallout({ id, ...point });
  }

  function selectPath(id: string | undefined) {
    setSelectedPathId(id);
    if (id !== undefined) {
      setSelection([]);
      setSelectedWire(undefined);
      setPendingWire(undefined);
      setDraftPose(undefined);
      if (autoInspect) controls.openContainer('mica.inspector');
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
    selectMany,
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
    selectMany,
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
      const value = createViewport(
        viewportHost.current,
        {
          select: (id, additive) => handlers.current.select(id, additive),
          selectMany: (ids) => handlers.current.selectMany(ids),
          transform: (id, pose, commit, mountCommit) =>
            handlers.current.transform(id, pose, commit, mountCommit),
          endTransform: () => setDraftPose(undefined),
          snapStatus: setSnapStatus,
          preview: (preview) => setPlacementPreview(preview),
          place: (pose, parent) => handlers.current.place(pose, parent),
          wire: (endpoint, waypoints) => handlers.current.wire(endpoint, waypoints),
          selectWire: (id) => handlers.current.selectWire(id),
          addWaypoint: (id, positionMm, index) =>
            handlers.current.addWaypoint(id, positionMm, index),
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
          onCameraChange: (cam) => {
            setCameraView(cam.mode);
            patchEditorState((ed) => ({
              ...ed,
              camera: followCameraRef.current ? { ...cam, follow: true } : cam,
            }));
          },
        },
        options.renderQuality === undefined ? {} : { renderQuality: options.renderQuality },
      );
      viewport.current = value;
      controls.registerPhysicsSink((frame, order) => {
        value.setPhysicsDebug(frame, order);
        if (frame === undefined) {
          simSamplesRef.current.length = 0;
          latestSimTimeMsRef.current = 0;
          setReplayTimeMs(0);
          return;
        }
        if (frame.simTimeMs !== undefined) {
          latestSimTimeMsRef.current = frame.simTimeMs;
          if (controls.getReplayInfo() !== undefined) {
            setReplayTimeMs(frame.simTimeMs);
          }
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
      const savedCamera = session.document.editor?.camera;
      if (savedCamera !== undefined) {
        value.setCameraState(savedCamera);
      } else {
        value.fit({ notify: false });
      }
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

  const validSelection = useMemo(() => {
    const known = new Set(document.instances.map(({ id }) => id));
    return selection.filter((id) => known.has(id));
  }, [document.instances, selection]);
  const selectedIdSet = useMemo(() => new Set(validSelection), [validSelection]);
  const activeId = validSelection[0];
  const selected =
    activeId === undefined ? undefined : document.instances.find(({ id }) => id === activeId);
  const disabled = busy || running || readOnly;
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
  const deviceDisabled = disabled || placing !== undefined;
  useLayoutEffect(() => {
    if (placing && panelLayout !== 'inline') controls.openContainer(undefined);
  }, [placing, panelLayout]);
  const viewportTool = running ? 'select' : followCamera ? undefined : readOnly ? 'select' : tool;
  useLayoutEffect(() => {
    viewport.current?.setScene(scene, document.connections, sceneStructure);
    viewport.current?.setSelection(validSelection, viewportTool);
  }, [scene, sceneStructure, validSelection, viewportTool, document.connections]);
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
    viewport.current?.setRunInteraction(
      hasWrench && (runTool === 'push' || runTool === 'upright') ? runTool : false,
    );
    viewport.current?.setProbeMode(running && hasElectricalProbe && runTool === 'probe');
    viewport.current?.setControlsEnabled(running && !busy && runTool === 'select');
  }, [running, busy, hasWrench, hasElectricalProbe, runTool]);
  useLayoutEffect(() => {
    const active = !disabled && tool === 'translate' && placing === undefined;
    viewport.current?.setMoveSnap(active && moveSnap);
    if (!active) setSnapStatus(undefined);
  }, [disabled, tool, placing, moveSnap]);
  useLayoutEffect(() => {
    viewport.current?.setPlacement(placing?.preview, placing?.anchor);
    if (placement !== undefined && placing === undefined) {
      setPlacement(undefined);
      setPlacementPreview(undefined);
      try {
        controls.releasePreview();
      } catch (cause) {
        reportRef.current(cause);
      }
    }
  }, [controls, placing, placement]);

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
      setSelection([instanceId]);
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
      setSelection([instanceId]);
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
  const restoredFloatingHtmlRef = useRef(false);
  useEffect(() => {
    if (!running || busy || htmlViews === undefined) {
      restoredFloatingHtmlRef.current = false;
      return;
    }
    if (restoredFloatingHtmlRef.current) return;
    restoredFloatingHtmlRef.current = true;
    for (const instance of document.instances) {
      const savedViews = instance.viewLayout?.views;
      if (savedViews === undefined) continue;
      const instanceManifest = session.getManifest(instance.id);
      for (const view of savedViews) {
        if (view.location !== 'floating') continue;
        if (instanceManifest?.view?.[view.viewId] === undefined) continue;
        if (htmlViews.get(instance.id, view.viewId) !== undefined) continue;
        void htmlViews
          .open({ instanceId: instance.id, viewId: view.viewId, location: 'floating' })
          .then((handle) => {
            handle.setLocation('floating');
            handle.setVisible(true);
          })
          .catch((cause: unknown) => {
            if (context.signal.aborted) return;
            if (isHtmlViewError(cause) && cause.code === 'view/unavailable-mode') return;
            reportRef.current(cause);
          });
      }
    }
  }, [running, busy, htmlViews, document.instances, session, context.signal.aborted]);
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
    await controls.assertCanAddDevice(lock);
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
    setPlacement({ kind: 'device', id, lock, base: document, preview, anchor: id });
    return id;
  }

  async function prepareTemplate(templateId: string): Promise<readonly string[]> {
    const template = options.templates?.find(({ id }) => id === templateId);
    if (template === undefined) throw new Error(`未知预置模板 ${templateId}`);
    for (const [deviceId, dep] of Object.entries(template.document.dependencies)) {
      await controls.assertCanAddDevice({ id: deviceId, ...dep });
    }
    const opened = openScene3DSession(template.document);
    if (!opened.ok) throw new Error(opened.diagnostics.map(({ message }) => message).join('\n'));
    const mounted = new Set(template.document.mounts.map(({ child }) => child));
    const rootIndex = template.document.instances.findIndex(({ id }) => !mounted.has(id));
    if (rootIndex < 0) throw new Error('预置模板必须包含一个根器件');
    if (template.document.instances.filter(({ id }) => !mounted.has(id)).length > 1)
      throw new Error('预置模板只能有一个根器件');
    const preview = await controls.loadPreview(template.document);
    const anchor = template.document.instances[rootIndex]!.id;
    setPlacement({ kind: 'template', template, rootIndex, base: document, preview, anchor });
    return [anchor];
  }

  function cancelPlacement() {
    setPlacement(undefined);
    setPlacementPreview(undefined);
    try {
      controls.releasePreview();
    } catch (cause) {
      report(cause);
    }
  }

  function place(pose: Scene3DPose, parent?: Scene3DMount['parent']) {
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
        await session.replaceDocument(changeMount(candidate, id, pose, parent));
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
        parent === undefined
          ? {
              ...result.document,
              instances: result.document.instances.map((instance) =>
                instance.id === root.id ? { ...instance, pose } : instance,
              ),
            }
          : changeMount(result.document, root.id, pose, parent);
      await session.replaceDocument(candidate);
      cancelPlacement();
      select(root.id);
    });
  }

  function duplicateSelection(ids: readonly string[] = validSelection) {
    if (ids.length === 0) return;
    setError(undefined);
    void controls.runCommand('scene3d.duplicate', { ids }).catch((cause: unknown) => report(cause));
  }

  function removeSelection(ids: readonly string[] = validSelection) {
    if (ids.length === 0) return;
    setError(undefined);
    void controls.runCommand('scene3d.delete', { ids }).catch((cause: unknown) => report(cause));
  }

  function rotateSelection(deltaDeg: number, ids: readonly string[] = validSelection) {
    if (ids.length === 0) return;
    setError(undefined);
    void controls
      .runCommand('scene3d.rotateSelection', { ids, deltaDeg })
      .catch((cause: unknown) => report(cause));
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
      setSelection([]);
      if (autoInspect) controls.openContainer('mica.inspector');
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
      setSelection([]);
      setSelectedPathId(undefined);
      if (autoInspect) controls.openContainer('mica.inspector');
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
      selectionIds: validSelection,
    });
  }, [controls, tool, placing, validSelection]);

  useLayoutEffect(() => {
    controls.registerHandlers({
      'scene3d.setTool': (params) => setTool((params as { readonly tool: Scene3DTool }).tool),
      'scene3d.setCamera': (params) =>
        setView((params as { readonly camera: Scene3DCamera }).camera),
      'scene3d.fit': () => viewport.current?.fit(),
      'scene3d.select': (params) => selectMany((params as { readonly ids: readonly string[] }).ids),
      'scene3d.placeDevice': (params) =>
        preparePlacement((params as { readonly lock: DeviceLock }).lock),
      'scene3d.placeTemplate': (params) =>
        prepareTemplate((params as { readonly templateId: string }).templateId),
    });
  });

  function setView(next: Scene3DCamera) {
    setCameraView(next);
    viewport.current?.setView(next);
  }

  function toggleFollow() {
    const nextFollow = !followCamera;
    if (nextFollow) {
      if (placing !== undefined) cancelPlacement();
      setTool('select');
      setSelectedPathId(undefined);
    }
    controls.toggleFollow();
    followCameraRef.current = nextFollow;
    const cam = viewport.current?.getCameraState() ?? effectiveEditorRef.current?.camera;
    if (cam !== undefined) {
      const nextCam: Scene3DEditorCamera = nextFollow
        ? { ...cam, follow: true }
        : (() => {
            const rest = { ...cam };
            delete rest.follow;
            return rest;
          })();
      patchEditorState((ed) => ({ ...ed, camera: nextCam }));
    }
  }

  const themeInput = useSyncExternalStore((notify) => {
    const sub = controls.onDidChangeTheme(notify);
    return () => sub.dispose();
  }, controls.getTheme);
  const theme = resolveTheme(themeInput, matchMedia('(prefers-color-scheme: dark)').matches);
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

  const haltedInstanceIds = useMemo(() => new Set(haltedInstances.keys()), [haltedInstances]);

  useLayoutEffect(() => {
    viewport.current?.setElectricalOverlay(electricalOverlay);
  }, [electricalOverlay, scene]);

  useLayoutEffect(() => {
    viewport.current?.setHaltedInstances(running ? haltedInstanceIds : new Set());
  }, [running, haltedInstanceIds, scene]);

  const calloutPoint = hoverControlCallout ?? hoverContact ?? hoverWireCallout;
  const calloutPosition =
    hoverControlCallout ??
    (calloutPoint === undefined ? undefined : (hoverPointRef.current ?? calloutPoint));
  const callout =
    calloutPosition === undefined
      ? undefined
      : calloutLayout(calloutPosition.x, calloutPosition.y, viewportHost.current);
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
  const allRunScreens = running ? scene.screens() : [];
  const { activeScreens, sidebarScreens, floatingScreens, hasExpandedSidebarScreens } =
    resolveWorkbenchScreenState({
      running,
      activeId,
      allScreens: allRunScreens,
      layouts: screenLayouts,
    });
  const getScreenLayout = (instanceId: string, screenId: string): ScreenViewSessionLayout =>
    getScreenSessionLayout(screenLayouts, instanceId, screenId);
  const updateScreenLayout = (
    instanceId: string,
    screenId: string,
    patch: Partial<ScreenViewSessionLayout>,
  ) => {
    const nextLayouts = patchScreenSessionLayout(screenLayouts, instanceId, screenId, patch);
    patchEditorState((ed) => ({ ...ed, screens: screenLayoutsToDocument(nextLayouts) }));
  };
  const resetScreenLayouts = (instanceId: string) => {
    const nextLayouts = clearInstanceScreenLayouts(screenLayouts, instanceId);
    patchEditorState((ed) => ({ ...ed, screens: screenLayoutsToDocument(nextLayouts) }));
  };
  const hasExpandedHtmlViews =
    running &&
    htmlViews !== undefined &&
    Boolean(
      activeLayout?.views.some(
        (view) =>
          view.location === 'sidebar' &&
          !view.collapsed &&
          manifest?.view?.[view.viewId] !== undefined,
      ),
    );
  const multipleInfoViews =
    deviceViewIds.size > 0 ||
    activeScreens.length > 0 ||
    registry.views.some((view) => view.containerId === 'mica.inspector' && registry.visible(view));
  const propertyActions =
    activeId === undefined || activeLayout === undefined ? undefined : (
      <button
        type="button"
        title="恢复视图布局"
        aria-label="恢复视图布局"
        onClick={() => {
          changeViewLayout(activeId, undefined);
          resetScreenLayouts(activeId);
        }}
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
  const fillInspector = !hasExpandedHtmlViews && !hasExpandedSidebarScreens;
  const inspectorContainer = activeContainer === 'mica.inspector';
  const toolbarExtraItems = registry.toolbar.filter((item) => registry.visible(item));
  function guideContext(): (typeof sceneGuideChapters)[number]['id'] {
    if (placing) return 'place';
    if (hasWrench && (runTool === 'push' || runTool === 'upright')) return 'body';
    if (running) return 'run';
    if (viewportTool === undefined) return 'view';
    if (viewportTool === 'wire' || viewportTool === 'path') return viewportTool;
    if (viewportTool === 'translate' || viewportTool === 'rotate') return 'transform';
    if (selectedWire !== undefined) return 'wire';
    if (selectedPathId !== undefined) return 'path';
    return activeId === undefined ? 'view' : 'select';
  }
  return (
    <section
      ref={sectionRef}
      className="mica-scene3d mica-wb-shell"
      data-appearance={theme.appearance}
      style={themeStyle(theme)}
      aria-label="3D 工作台"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          (event.target instanceof Element && event.target.closest('.mica-guide'))
        )
          return;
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
          if (
            !inField &&
            !(target instanceof HTMLElement && target.closest('.mica-scene3d-device'))
          ) {
            if (event.key === 'Enter' && target instanceof Element && target.closest('button'))
              return;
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
          for (
            let group = nameInput.current.closest('details');
            group;
            group = group.parentElement?.closest('details') ?? null
          ) {
            group.open = true;
          }
          nameInput.current.focus();
          nameInput.current.select();
          return;
        }
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          viewRef.current !== null &&
          event.target instanceof Node &&
          viewRef.current.contains(event.target)
        ) {
          const target = event.target;
          const inField =
            target instanceof HTMLElement &&
            (target.matches('input,textarea,select') || target.isContentEditable);
          if (!inField) {
            const key = event.key.toLowerCase();
            if (key === 'c' && validSelection.length > 0) {
              event.preventDefault();
              void controls.runCommand('scene3d.copy', { ids: validSelection }).catch(report);
              return;
            }
            if (key === 'v' && !disabled) {
              event.preventDefault();
              void controls.runCommand('scene3d.paste').catch(report);
              return;
            }
            if (key === 'd' && !disabled && validSelection.length > 0) {
              event.preventDefault();
              void controls.runCommand('scene3d.duplicate', { ids: validSelection }).catch(report);
              return;
            }
          }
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
          (selectedWire === undefined &&
            validSelection.length === 0 &&
            selectedPathId === undefined) ||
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
        else if (validSelection.length > 0) removeSelection(validSelection);
      }}
      onKeyUp={(event) => {
        if (event.key === 'Alt') viewport.current?.setFreePlacement(false);
        if (event.key === 'Shift') viewport.current?.setSnapModifier(false);
      }}
    >
      <div className="mica-scene3d-main" data-panels={panelLayout}>
        <div className="mica-scene3d-view" ref={viewRef}>
          <div className="mica-scene3d-canvas" ref={viewportHost} tabIndex={-1} />
          <Scene3DToolbar
            viewRef={viewRef}
            running={running}
            busy={busy}
            readOnly={readOnly}
            followCamera={followCamera}
            placing={placing !== undefined}
            paused={paused}
            timeLimit={state.timeLimit}
            timeScale={timeScale}
            {...(state.backendCapabilities?.maxTimeScale === undefined
              ? {}
              : { maxTimeScale: state.backendCapabilities.maxTimeScale })}
            muted={muted}
            hasStartRun={true}
            hasTimeControls={hasTimeControls}
            hasAudio={options.audio !== undefined}
            hasWrench={hasWrench}
            hasElectricalProbe={hasElectricalProbe}
            showSimulationControls={options.chrome?.simulationControls ?? true}
            tool={tool}
            runTool={runTool}
            moveSnap={moveSnap}
            pathToolKind={pathToolKind}
            extraItems={toolbarExtraItems}
            registry={registry}
            context={context}
            onStart={() => switchSimulation('simulation.start')}
            onStop={() => switchSimulation('simulation.stop')}
            onRestart={() => switchSimulation('simulation.restart')}
            onPause={() => action(controls.pause)}
            onResume={() => action(controls.resume)}
            onStep={(steps) => action(() => controls.step(steps))}
            onSetTimeScale={(next) => {
              setError(undefined);
              try {
                controls.setTimeScale(next);
              } catch (cause) {
                report(cause);
              }
            }}
            onSetMuted={(next) => controls.setMuted(next)}
            onSetTool={setTool}
            onSetRunTool={setRunTool}
            onToggleMoveSnap={() => setMoveSnap((prev) => !prev)}
            onSetPathToolKind={setPathToolKind}
            onReportError={(cause) => {
              setError(undefined);
              report(cause);
            }}
          />
          {placing !== undefined && (
            <Scene3DPlacementBanner
              title={placing.kind === 'device' ? placing.lock.id : placing.template.title}
              label={label}
              preview={placementPreview}
            />
          )}
          <Scene3DSnapHintPill
            snapStatus={snapStatus}
            pathKind={viewportTool === 'path' && placing === undefined ? pathToolKind : undefined}
            pathDraftCount={pathDraftCount}
            wiring={viewportTool === 'wire' && placing === undefined && pendingWire !== undefined}
            busy={busy}
            onCancelWire={() => setPendingWire(undefined)}
            onPopPoint={() => viewport.current?.popPathDraftPoint()}
            onCancelPath={() => viewport.current?.cancelPathDraft()}
            onFinishPath={() => viewport.current?.finishPathDraft(false)}
            label={label}
          />
          {calloutPoint !== undefined && callout !== undefined && (
            <Scene3DHoverCallout
              callout={callout}
              calloutRef={calloutRef}
              running={running}
              hoverControl={hoverControlCallout}
              hoverContact={hoverContact?.endpoint}
              hoveredContactDef={hoveredContact}
              wireCallout={wireCallout}
              scene={scene}
              pinStateMap={pinStateMap}
              faultInstanceIds={faultInstanceIds}
              haltedInstances={haltedInstances}
              label={label}
            />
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
          {running && cameraPreviewEnabled && sceneCameras.length > 0 && (
            <Scene3DCameraPreview
              cameras={sceneCameras}
              activeKey={resolvedCameraKey}
              mode={cameraPreviewMode}
              frames={cameraFrames}
              onSelectCamera={(key, lock) => {
                setSelectedCameraKey(key);
                setCameraUserLocked(lock);
                if (lock) {
                  const sep = key.indexOf('\u0000');
                  if (sep > 0) {
                    updateCameraPreview({
                      camera: { instance: key.slice(0, sep), id: key.slice(sep + 1) },
                    });
                  }
                }
              }}
              onToggleMode={() =>
                updateCameraPreview({ mode: cameraPreviewMode === 'grid' ? 'single' : 'grid' })
              }
              onClose={() => updateCameraPreview({ enabled: false })}
            />
          )}
          {running && replayInfo !== undefined && (options.chrome?.replayTimeline ?? true) && (
            <Scene3DReplayTimeline
              durationMs={replayInfo.durationMs}
              currentTimeMs={replayTimeMs}
              paused={paused}
              busy={busy}
              markers={replayInfo.markers}
              {...(replayInfo.replayMeta === undefined
                ? {}
                : { replayMeta: replayInfo.replayMeta })}
              onPause={() => action(controls.pause)}
              onResume={() => action(controls.resume)}
              onStep={(steps) => action(() => controls.step(steps))}
              onSeek={(timeMs) => {
                setReplayTimeMs(timeMs);
                void controls.seek(timeMs).catch(report);
              }}
            />
          )}
          <Scene3DBottomBars
            fps={stats.fps}
            speedText={stats.speedText}
            simTimeMs={stats.simTimeMs}
            running={running}
            paused={paused}
            followCamera={followCamera}
            cameraView={cameraView}
            showStats={options.chrome?.stats ?? true}
            onSetView={setView}
            onFit={() => viewport.current?.fit()}
            onToggleFollow={toggleFollow}
          />
          <OperationGuide
            chapters={sceneGuideChapters}
            context={guideContext()}
            layout={panelLayout === 'sheet' ? 'bottom' : mobile ? 'side' : 'desktop'}
            open={guideOpen}
            onOpenChange={changeGuideOpen}
          />
          <SimulationLoadingOverlay phase={state.simulationTransition} />
        </div>
        {activeContainer !== undefined && (
          <SceneSidebar
            layout={panelLayout}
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
                          <ScenePendingWirePanel
                            fromLabel={formatEndpoint(pendingWire)}
                            onCancel={() => setPendingWire(undefined)}
                          />
                        ) : activeWire !== undefined ? (
                          <SceneWirePanel
                            wire={activeWire}
                            busy={busy}
                            formatEndpoint={formatEndpoint}
                            onSetColor={(id, color) => {
                              setError(undefined);
                              void controls
                                .runCommand(
                                  'scene3d.setWireColor',
                                  color === undefined ? { id } : { id, color },
                                )
                                .catch((cause: unknown) => report(cause));
                            }}
                            onResetRoute={resetRoute}
                            onDeselect={() => setSelectedWire(undefined)}
                            onDelete={removeWire}
                          />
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
                              点击触点开始接线 · 点击导线选中
                              <span className="mica-scene3d-key-hint"> · Delete 删除</span>
                            </p>
                          ) : tool === 'path' ? (
                            <p className="mica-scene3d-inspector-hint">
                              选择铺设类型后，点击地面或坡道落点。
                              <span className="mica-scene3d-key-hint">双击或按 Enter 完成。</span>
                              <span className="mica-scene3d-touch-hint">至少两点后点“完成”。</span>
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
                          <div className="mica-scene3d-device">
                            {validSelection.length > 1 && (
                              <InspectorGroup
                                title={`多选（${validSelection.length} 项）`}
                                icon="layers"
                              >
                                <div className="mica-scene3d-multi-select">
                                  <div className="mica-scene3d-multi-select-actions">
                                    <button
                                      type="button"
                                      disabled={deviceDisabled}
                                      onClick={() => rotateSelection(-90)}
                                    >
                                      逆时针 90°
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deviceDisabled}
                                      onClick={() => rotateSelection(90)}
                                    >
                                      顺时针 90°
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deviceDisabled}
                                      onClick={() => duplicateSelection()}
                                    >
                                      复制副本
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deviceDisabled}
                                      onClick={() => removeSelection()}
                                    >
                                      删除所选
                                    </button>
                                  </div>
                                </div>
                              </InspectorGroup>
                            )}
                            <InspectorGroup title="基本信息" icon="circuit-board">
                              <label className="mica-scene3d-device-row">
                                <span>名称</span>
                                <input
                                  key={`${activeId}:${selected?.name ?? ''}`}
                                  ref={nameInput}
                                  type="text"
                                  aria-label="器件名称"
                                  defaultValue={selected?.name ?? ''}
                                  placeholder={manifest?.displayName ?? activeId}
                                  maxLength={SCENE_NAME_MAX_LENGTH}
                                  aria-keyshortcuts="F2"
                                  disabled={deviceDisabled}
                                  onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing) return;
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
                                    if (deviceDisabled || value === (selected?.name ?? '')) return;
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
                              <FramePicker
                                title="挂载目标"
                                rootLabel="世界（脱离）"
                                document={document}
                                scene={scene}
                                label={label}
                                value={mounted?.parent}
                                exclude={activeId}
                                disabled={deviceDisabled}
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
                            </InspectorGroup>
                            <InspectorGroup
                              title="空间变换"
                              icon="move"
                              status={
                                running
                                  ? '运行中 · 世界位姿'
                                  : mounted === undefined
                                    ? '世界位姿'
                                    : '局部位姿'
                              }
                            >
                              <PoseFields
                                value={running ? (livePose ?? pose) : pose}
                                readOnly={running}
                                disabled={deviceDisabled}
                                onChange={(next) => transform(activeId, next, true)}
                              />
                            </InspectorGroup>
                            {Object.keys(manifest?.properties ?? {}).length > 0 &&
                              selected !== undefined && (
                                <InspectorGroup title="器件属性" icon="symbol-property">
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
                                        disabled={deviceDisabled}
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
                                                const copy = bytes.slice();
                                                validateDiskBytes(name, descriptor, copy);
                                                const existing = selected.properties?.[name];
                                                if (
                                                  existing !== null &&
                                                  typeof existing === 'object' &&
                                                  !Array.isArray(existing) &&
                                                  existing.mode === 'deviceData'
                                                ) {
                                                  const problem = deviceDataPathProblem(
                                                    existing.path,
                                                  );
                                                  if (problem !== undefined) {
                                                    throw new Error(
                                                      `schema/invalid-value: A disk path ${problem}.`,
                                                    );
                                                  }
                                                  await options.deviceData!.write(
                                                    existing.path,
                                                    copy,
                                                  );
                                                  return;
                                                }
                                                const path = await allocateDiskImagePath(
                                                  selected.name ?? activeId,
                                                  name,
                                                  collectDocumentDiskPaths(document),
                                                  options.deviceData!,
                                                  signal,
                                                  diskExtension(descriptor),
                                                );
                                                await options.deviceData!.write(path, copy);
                                                signal.throwIfAborted();
                                                await session.setProperties(activeId, {
                                                  ...selected.properties,
                                                  [name]: { mode: 'deviceData', path },
                                                });
                                              }
                                        }
                                        reset={() => {
                                          setError(undefined);
                                          void controls
                                            .runCommand('scene3d.removeProperty', {
                                              instanceId: activeId,
                                              name,
                                            })
                                            .catch((cause: unknown) => report(cause));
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
                                </InspectorGroup>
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
                                  disabled={deviceDisabled}
                                  onClick={() => duplicateSelection([activeId])}
                                >
                                  <Icon name="copy" />
                                  复制
                                </button>
                                <button
                                  type="button"
                                  className="mica-scene3d-delete"
                                  aria-keyshortcuts="Delete"
                                  title="删除 (Delete)"
                                  disabled={deviceDisabled}
                                  onClick={() => removeSelection([activeId])}
                                >
                                  <Icon name="trash" />
                                  删除
                                </button>
                              </div>
                            )}
                          </div>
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
                    {running && sidebarScreens.length > 0 && (
                      <DeviceScreenViewsPart
                        screens={sidebarScreens}
                        getLayout={getScreenLayout}
                        fillLastExpanded={!hasExpandedHtmlViews}
                        onChangeLayout={updateScreenLayout}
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
                    selectedIds={selectedIdSet}
                    selectedPathId={activePath?.id}
                    haltedInstances={running ? haltedInstances : undefined}
                    label={label}
                    select={select}
                    selectPath={selectPath}
                    inspect={() => controls.openContainer('mica.inspector')}
                  />
                )}
                {activeContainer === 'mica.debug' && (
                  <SceneDebugPanel
                    debugLayers={debugLayers}
                    sensorCaps={sensorCaps}
                    cameraPreviewEnabled={cameraPreviewEnabled}
                    hasWrench={hasWrench}
                    onChangeLayers={changeDebugLayers}
                    onChangeCameraPreview={(enabled) => updateCameraPreview({ enabled })}
                  />
                )}
                {activeContainer === 'mica.problems' && <p>{error ?? '没有问题'}</p>}
              </div>
            )}
          </SceneSidebar>
        )}
        <ActivityBarPart
          containers={registry.containers.filter((container) => registry.visible(container))}
          active={activeContainer}
          problemCount={error === undefined ? 0 : 1}
          onActivate={(id) => controls.openContainer(activeContainer === id ? undefined : id)}
        />
        {running && floatingScreens.length > 0 && (
          <FloatingScreenViewsPart
            screens={floatingScreens}
            getInstanceLabel={label}
            getLayout={getScreenLayout}
            onChangeLayout={updateScreenLayout}
            onDock={(instanceId, screenId) => {
              updateScreenLayout(instanceId, screenId, {
                location: 'sidebar',
                collapsed: false,
              });
              select(instanceId);
              controls.openContainer('mica.inspector');
            }}
            onSelectInstance={(instanceId) => select(instanceId)}
          />
        )}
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

function adaptBackendRunToScene3DRun(
  run: Scene3DBackendRun,
  onDiagnostic?: (error: Error) => void,
): Scene3DRun {
  const disposables = new DisposableStore();
  const simTimeEmitter = new Emitter<TimePs>();
  const pausedEmitter = new Emitter<boolean>();
  const timeLimitEmitter = new Emitter<{
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }>();
  disposables.add(simTimeEmitter);
  disposables.add(pausedEmitter);
  disposables.add(timeLimitEmitter);

  let latestState = run.state;
  let lastPaused = run.state.status === 'paused';
  let lastSimTimePs = run.state.simTimePs;
  let notifiedTimeLimit = run.state.timeLimitReached;

  disposables.add(
    run.onDidStateChange((next) => {
      latestState = next;
      const nextPaused = next.status === 'paused';
      if (nextPaused !== lastPaused) {
        lastPaused = nextPaused;
        pausedEmitter.fire(nextPaused);
      }
      if (next.simTimePs !== lastSimTimePs) {
        lastSimTimePs = next.simTimePs;
        simTimeEmitter.fire(next.simTimePs);
      }
      if (next.timeLimitReached && !notifiedTimeLimit && next.maxVirtualTimePs !== undefined) {
        notifiedTimeLimit = true;
        timeLimitEmitter.fire({
          nowPs: next.simTimePs,
          maxVirtualTimePs: next.maxVirtualTimePs,
        });
      } else if (!next.timeLimitReached) {
        notifiedTimeLimit = false;
      }
    }),
  );

  const onDidReachTimeLimit: Event<{
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }> = (listener) => {
    if (latestState.timeLimitReached && latestState.maxVirtualTimePs !== undefined) {
      listener({
        nowPs: latestState.simTimePs,
        maxVirtualTimePs: latestState.maxVirtualTimePs,
      });
    }
    return timeLimitEmitter.event(listener);
  };

  const reportError = (cause: unknown) => {
    onDiagnostic?.(cause instanceof Error ? cause : new Error(String(cause)));
  };

  return {
    getModel: (instanceId) => run.getModel(instanceId),
    capabilities: run.capabilities,
    ...(run.debug === undefined ? {} : { debug: run.debug }),
    ...(run.physics?.bodyOrder === undefined ? {} : { bodyOrder: run.physics.bodyOrder }),
    ...(run.initialSnapshot.pose === undefined ? {} : { initialFrame: run.initialSnapshot.pose }),
    ...(run.state.maxVirtualTimePs === undefined
      ? {}
      : { maxVirtualTimePs: run.state.maxVirtualTimePs }),
    get paused() {
      return lastPaused;
    },
    onDidChangePaused: pausedEmitter.event,
    onDidChangeSimTime: simTimeEmitter.event,
    ...(run.state.maxVirtualTimePs === undefined ? {} : { onDidReachTimeLimit }),
    onDidPoseFrame: run.onDidPoseFrame,
    onDidElectricalSnapshot: run.onDidElectricalSnapshot,
    onDidSensorDebugSnapshot: run.onDidSensorDebugSnapshot,
    onDidFault: run.onDidFault,
    applyExternalWrench: (wrench) => {
      void run.applyExternalWrench(wrench).catch(reportError);
    },
    setDebugTelemetry: (enabled) => {
      void run.setTelemetry({ physicsDebug: enabled }).catch(reportError);
    },
    setElectricalProbe: (enabled) => {
      void run.setTelemetry({ electrical: enabled }).catch(reportError);
    },
    setSensorDebug: (request) => {
      void run.setTelemetry({ sensorDebug: request ?? null }).catch(reportError);
    },
    pause: () => run.pause(),
    resume: () => run.resume(),
    step: (steps = 1) => run.advance(steps, { emitTelemetry: true }).then(() => undefined),
    setTimeScale: (scale) => {
      void run.setTimeScale(scale).catch(reportError);
    },
    reset: () => run.reset().then(() => undefined),
    async dispose() {
      try {
        await run.dispose();
      } finally {
        disposables.dispose();
      }
    },
  };
}
