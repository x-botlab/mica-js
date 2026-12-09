import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Emitter, type Disposable, type Event } from '@mica-js/core/lifecycle';
import type { DeviceLock, DevicePropertyDescriptor, PropertyValue } from '@mica-js/document/fused';
import type {
  Scene3DDocument,
  Scene3DContactEndpoint,
  Scene3DMount,
  Scene3DPose,
  Scene3DWaypoint,
} from '@mica-js/document/scene-3d';
import type { RuntimeModelClient } from '@mica-js/sdk/fused';
import {
  createView3DSession,
  type PhysicsExternalWrench,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
  type View3DSession,
  type View3DSessionOptions,
} from '@mica-js/sdk/view3d';
import { ActivityBarPart, Icon } from '../workbench/parts/activity-bar';
import { SidebarPart } from '../workbench/parts/sidebar';
import { createContextKeyService } from '../workbench/context';
import { ContributionRegistry } from '../workbench/contributions/registry';
import { normalizeTheme, resolveTheme, themeStyle, type WorkbenchTheme } from '../workbench/theme';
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
import { ObjectTree } from './object-tree';
import { FramePicker } from './frame-picker';
import type { PlacementKind } from './placement';
import {
  createViewport,
  type Scene3DCamera,
  type Scene3DTool,
  type Scene3DWaypointPoint,
} from './viewport';
import type { DebugOverlayLayers } from './debug-overlay';
import type { WireStyle } from './wiring';

export interface Scene3DRun {
  getModel(instanceId: string): RuntimeModelClient | undefined;
  readonly bodyOrder?: readonly { readonly instanceId: string; readonly bodyId: string }[];
  readonly onDidPoseFrame?: Event<PhysicsWorldPoseFrame>;
  applyExternalWrench?(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry?(enabled: boolean): void;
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
  readonly startRun?: (
    document: Scene3DDocument,
    placements: ReadonlyMap<string, View3DPlacement>,
  ) => Promise<Scene3DRun>;
}

export interface Scene3DWorkbenchState extends IWorkbenchStateBase {
  readonly tool: Scene3DTool;
  readonly placing: boolean;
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
  'simulation.start': IWorkbenchCommand;
  'simulation.stop': IWorkbenchCommand;
  'simulation.restart': IWorkbenchCommand;
}

export type Scene3DWorkbenchExtensionContext = IWorkbenchExtensionContext<Scene3DWorkbench>;

export interface Scene3DWorkbench
  extends Disposable, IWorkbenchApi<Scene3DDocument, Scene3DWorkbenchState, Scene3DCommandMap> {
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

const CALLOUT_WIDTH = 190;
const CALLOUT_HEIGHT = 56;

/** Places the screen-space callout near a pad and bends the leader towards its edge. */
function calloutLayout(x: number, y: number, host: HTMLElement | null) {
  const width = host?.clientWidth ?? 0;
  const height = host?.clientHeight ?? 0;
  const right = x + 28 + CALLOUT_WIDTH <= width - 8 || x < width / 2;
  const left = right ? x + 28 : Math.max(8, x - CALLOUT_WIDTH - 28);
  const top = Math.min(
    Math.max(y - CALLOUT_HEIGHT - 16, 8),
    Math.max(8, height - CALLOUT_HEIGHT - 8),
  );
  const elbowY = top + 12;
  const elbowX = right ? left - 12 : left + CALLOUT_WIDTH + 12;
  const endX = right ? left : left + CALLOUT_WIDTH;
  return { left, top, points: `${x},${y} ${elbowX},${elbowY} ${endX},${elbowY}` };
}

export async function createScene3DWorkbench(
  host: HTMLElement,
  options: Scene3DWorkbenchOptions,
): Promise<Scene3DWorkbench> {
  let invalidate: (() => void) | undefined;
  const session = await createView3DSession({
    ...options,
    createRenderScene: () => new RenderScene(() => invalidate?.()),
  });
  const abort = new AbortController();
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
  const contentChanged = new Emitter<Scene3DDocument>();
  const stateChanged = new Emitter<Scene3DWorkbenchState>();
  const reported = new Emitter<IWorkbenchDiagnostic>();
  const failed = new Emitter<IWorkbenchOperationFailure>();
  let document = session.document;
  let activeRun: Scene3DRun | undefined;
  let activePoseSub: Disposable | undefined;
  let debugTelemetryWanted = false;
  let physicsSink:
    | ((
        frame: PhysicsWorldPoseFrame | undefined,
        order?: readonly { readonly instanceId: string; readonly bodyId: string }[],
      ) => void)
    | undefined;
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
    if (restart && activeRun?.reset !== undefined) {
      await activeRun.reset();
      await session.restartRun((id) => activeRun?.getModel(id));
      return;
    }
    if (restart) {
      activePoseSub?.dispose();
      activePoseSub = undefined;
      physicsSink?.(undefined);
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
    activeRun = next;
    next.setDebugTelemetry?.(debugTelemetryWanted);
    if (next.onDidPoseFrame !== undefined && next.bodyOrder !== undefined) {
      const order = next.bodyOrder;
      activePoseSub = next.onDidPoseFrame((frame) => {
        session.renderScene.applyBodyPoses(frame, order);
        physicsSink?.(frame, order);
      });
    }
    await old?.dispose();
  }

  async function stop() {
    activePoseSub?.dispose();
    activePoseSub = undefined;
    physicsSink?.(undefined);
    await session.exitRun();
    const old = activeRun;
    activeRun = undefined;
    await old?.dispose();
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
      contentChanged.dispose();
      stateChanged.dispose();
      reported.dispose();
      failed.dispose();
      contextKeys.dispose();
      try {
        root.unmount();
        try {
          releasePreview();
        } finally {
          session.dispose();
        }
      } finally {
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

  const root = createRoot(host);
  root.render(
    <Workbench
      options={options}
      session={session}
      registry={registry}
      context={context}
      controls={{
        getState,
        onDidChangeState: stateChanged.event,
        perform,
        start,
        stop,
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
] as const;

function Workbench({
  options,
  session,
  registry,
  context,
  controls,
  setInvalidation,
}: {
  readonly options: Scene3DWorkbenchOptions;
  readonly session: View3DSession<RenderScene>;
  readonly registry: ContributionRegistry<Scene3DWorkbenchExtensionContext>;
  readonly context: Scene3DWorkbenchExtensionContext;
  readonly controls: Pick<Scene3DWorkbench, 'getState' | 'onDidChangeState'> & {
    perform(operation: () => Promise<void>): Promise<void>;
    start(restart: boolean): Promise<void>;
    stop(): Promise<void>;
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
  };
  readonly setInvalidation: (callback: (() => void) | undefined) => void;
}) {
  const [selection, setSelection] = useState<string>();
  const [tool, setTool] = useState<Scene3DTool>('select');
  const [runPushTool, setRunPushTool] = useState(true);
  const [debugLayers, setDebugLayers] = useState<DebugOverlayLayers>({
    contacts: true,
    colliders: true,
    joints: true,
    com: true,
    contactForces: true,
  });
  const [camera, setCamera] = useState<Scene3DCamera>('perspective');
  const [wireStyle, setWireStyle] = useState<WireStyle>('ribbon');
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
  const [pendingWire, setPendingWire] = useState<Scene3DContactEndpoint>();
  const [selectedWire, setSelectedWire] = useState<string>();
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
  const [jointPreview, setJointPreview] = useState<{
    readonly scene: RenderScene;
    readonly instance: string;
    readonly joint: string;
    readonly angle: number;
  }>();
  const [error, setError] = useState<string>();
  const state = useSyncExternalStore((notify) => {
    const sub = controls.onDidChangeState(notify);
    return () => sub.dispose();
  }, controls.getState);
  const { busy, mode, activeContainer } = state;
  const running = mode === 'run';
  const hasWrench = running && controls.hasWrench();
  const scene = useSyncExternalStore(
    (notify) => {
      const sub = session.onDidChange(notify);
      return () => sub.dispose();
    },
    () => session.renderScene,
  );
  const viewportHost = useRef<HTMLDivElement>(null);
  const viewport = useRef<ReturnType<typeof createViewport>>(undefined);
  const nameInput = useRef<HTMLInputElement>(null);
  const renderFrameTimesRef = useRef<number[]>([]);
  const simSamplesRef = useRef<Array<{ readonly wallMs: number; readonly simTimeMs: number }>>([]);
  const runningRef = useRef(running);
  runningRef.current = running;
  const [stats, setStats] = useState<{ readonly fps: number; readonly speedText: string }>({
    fps: 0,
    speedText: '—',
  });

  useEffect(() => {
    if (!running) {
      simSamplesRef.current.length = 0;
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
      if (runningRef.current && samples.length >= 2) {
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

      setStats((prev) =>
        prev.fps === nextFps && prev.speedText === nextSpeedText
          ? prev
          : { fps: nextFps, speedText: nextSpeedText },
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
    setWaypoints,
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
    setWaypoints,
  };
  function transform(id: string, pose: Scene3DPose, commit: boolean) {
    if (!commit) {
      setDraftPose(pose);
      return;
    }
    const previous = getPose(session.document, id);
    action(async () => {
      try {
        await session.replaceDocument(withPose(session.document, id, pose));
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

  useLayoutEffect(() => {
    if (viewportHost.current === null) return;
    try {
      const value = createViewport(viewportHost.current, {
        select: (id) => handlers.current.select(id),
        transform: (id, pose, commit) => handlers.current.transform(id, pose, commit),
        endTransform: () => setDraftPose(undefined),
        preview: setPlacementKind,
        place: (pose) => handlers.current.place(pose),
        wire: (endpoint, waypoints) => handlers.current.wire(endpoint, waypoints),
        selectWire: (id) => handlers.current.selectWire(id),
        addWaypoint: (id, positionMm, index) => handlers.current.addWaypoint(id, positionMm, index),
        moveWaypoint: (id, index, positionMm) =>
          handlers.current.moveWaypoint(id, index, positionMm),
        removeWaypoint: (id, index) => handlers.current.removeWaypoint(id, index),
        setWaypoints: (id, waypoints) => handlers.current.setWaypoints(id, waypoints),
        hover: (endpoint, x, y) => handlers.current.hover(endpoint, x, y),
        hoverWire: (id, x, y) => handlers.current.hoverWire(id, x, y),
        applyWrench: (wrench) => controls.applyWrench(wrench),
        onRenderFrame: (nowMs) => {
          renderFrameTimesRef.current.push(nowMs);
        },
      });
      viewport.current = value;
      controls.registerPhysicsSink((frame, order) => {
        value.setPhysicsDebug(frame, order);
        if (frame === undefined) {
          simSamplesRef.current.length = 0;
          return;
        }
        if (frame.simTimeMs !== undefined) {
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
      value.setScene(session.renderScene, session.document.connections);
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

  const document = session.document;
  const selected = document.instances.find(({ id }) => id === selection);
  const activeId = selected?.id;
  const disabled = busy || running;
  const placing = placement?.base === document ? placement : undefined;
  useLayoutEffect(() => {
    viewport.current?.setScene(scene, document.connections);
    viewport.current?.setSelection(activeId, disabled ? 'select' : tool);
  }, [scene, activeId, disabled, tool, document.connections]);
  useLayoutEffect(() => {
    viewport.current?.setWiring(pendingWire, selectedWire);
  }, [pendingWire, selectedWire, scene]);
  useLayoutEffect(() => {
    viewport.current?.setWireStyle(wireStyle);
    viewport.current?.setFloorY(resolveScene3DPhysics(document.physics).ground.yMm);
  }, [wireStyle, document.physics, scene]);
  useLayoutEffect(() => {
    viewport.current?.setDebug(activeContainer === 'mica.debug' ? document.connections : undefined);
    viewport.current?.setDebugLayers(debugLayers);
    controls.setDebugTelemetry(
      activeContainer === 'mica.debug' && Boolean(debugLayers.com || debugLayers.contactForces),
    );
  }, [controls, scene, activeContainer, document.connections, debugLayers, running]);
  useLayoutEffect(() => {
    viewport.current?.setRunInteraction(hasWrench && runPushTool);
  }, [hasWrench, runPushTool]);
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
  const activeWire =
    selectedWire === undefined
      ? undefined
      : document.connections.find(({ id }) => id === selectedWire);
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
      setSelectedWire(id);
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

  function setWaypoints(id: string, waypoints: readonly Scene3DWaypointPoint[]) {
    setError(undefined);
    void controls
      .runCommand('scene3d.setWaypoints', { id, waypoints })
      .catch((cause: unknown) => report(cause));
  }

  function resetRoute(id: string) {
    setError(undefined);
    void controls.runCommand('scene3d.resetRoute', { id }).catch((cause: unknown) => report(cause));
  }

  function selectWire(id: string | undefined) {
    setSelectedWire(id);
    if (id !== undefined) setSelection(undefined);
  }

  useLayoutEffect(() => {
    if (tool === 'wire') return;
    setPendingWire(undefined);
    setSelectedWire(undefined);
    setHoverContact(undefined);
    setHoverWireCallout(undefined);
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
  const callout =
    hoverContact !== undefined
      ? calloutLayout(hoverContact.x, hoverContact.y, viewportHost.current)
      : hoverWireCallout === undefined
        ? undefined
        : calloutLayout(hoverWireCallout.x, hoverWireCallout.y, viewportHost.current);
  const wireCallout =
    hoverWireCallout === undefined
      ? undefined
      : document.connections.find(({ id }) => id === hoverWireCallout.id);
  const calloutPoint = hoverContact ?? hoverWireCallout;
  return (
    <section
      className="mica-scene3d mica-wb-shell"
      style={themeStyle(theme)}
      aria-label="3D 工作台"
      onKeyDown={(event) => {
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
          (selectedWire === undefined && activeId === undefined) ||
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
        else if (activeId !== undefined) remove(activeId);
      }}
      onKeyUp={(event) => {
        if (event.key === 'Alt') viewport.current?.setFreePlacement(false);
      }}
    >
      <div className="mica-scene3d-main">
        <div className="mica-scene3d-view">
          <div className="mica-scene3d-canvas" ref={viewportHost} />
          <div role="toolbar" aria-label="3D 场景工具" className="mica-scene3d-tools">
            {options.startRun !== undefined && (
              <>
                <button
                  type="button"
                  className="mica-scene3d-run is-primary"
                  onClick={() => action(running ? controls.stop : () => controls.start(false))}
                  disabled={busy || placing !== undefined}
                >
                  <Icon name={running ? 'debug-stop' : 'play'} />
                  {running ? '停止' : '运行'}
                </button>
                {running && (
                  <button
                    type="button"
                    onClick={() => action(() => controls.start(true))}
                    disabled={busy}
                  >
                    <Icon name="debug-restart" />
                    重启
                  </button>
                )}
                {hasWrench && (
                  <button
                    type="button"
                    title="推拽刚体：左键点击轻推，左键拖拽施力"
                    aria-label="推拽"
                    aria-pressed={runPushTool}
                    disabled={busy}
                    onClick={() => setRunPushTool((current) => !current)}
                  >
                    <Icon name="move" />
                    <span className="mica-scene3d-tool-label">推拽</span>
                  </button>
                )}
              </>
            )}
            {!running && (
              <>
                {TOOLS.map(({ id, title, icon }) => (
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
                ))}
              </>
            )}
            {registry.toolbar
              .filter((item) => registry.visible(item))
              .map((item) => (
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
                  <span className="mica-scene3d-tool-label">{item.title}</span>
                </button>
              ))}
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
          {tool === 'wire' && placing === undefined && (
            <div className="mica-scene3d-wiring" role="status">
              {pendingWire !== undefined ? (
                <>
                  <span>
                    {`接线：${label(pendingWire.instance)} · ${pendingWire.contact} → 左键落拐点，点击目标触点结束`}
                  </span>
                  <button type="button" onClick={() => setPendingWire(undefined)}>
                    取消
                  </button>
                </>
              ) : activeWire !== undefined ? (
                <>
                  <span>
                    {`导线：${label(activeWire.from.instance)} · ${activeWire.from.contact} ↔ ${label(activeWire.to.instance)} · ${activeWire.to.contact}`}
                  </span>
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
                  {activeWire.waypoints !== undefined && activeWire.waypoints.length > 0 && (
                    <button type="button" disabled={busy} onClick={() => resetRoute(activeWire.id)}>
                      自动布线
                    </button>
                  )}
                  <button type="button" disabled={busy} onClick={() => removeWire(activeWire.id)}>
                    删除
                  </button>
                  <button type="button" onClick={() => setSelectedWire(undefined)}>
                    取消选择
                  </button>
                  <span className="mica-scene3d-hint">
                    {wireStyle === 'ribbon'
                      ? '拖动钉点理线 · 双击钉点删除 · 双击导线加钉点'
                      : '拖箭头移动线段 · 拖动拐点调整 · 双击拐点删除 · 双击导线加拐点'}
                  </span>
                </>
              ) : (
                <span>点击触点开始接线 · 点击导线选中 · Delete 删除</span>
              )}
            </div>
          )}
          {calloutPoint !== undefined && callout !== undefined && (
            <>
              <svg className="mica-scene3d-callout-leader" aria-hidden="true">
                <circle cx={calloutPoint.x} cy={calloutPoint.y} r="2.5" />
                <polyline points={callout.points} />
              </svg>
              <div
                role="tooltip"
                className="mica-scene3d-callout"
                style={{ left: callout.left, top: callout.top }}
              >
                {hoverContact !== undefined ? (
                  <>
                    <strong>{label(hoverContact.endpoint.instance)}</strong>
                    <span>
                      {[hoverContact.endpoint.connector, hoverContact.endpoint.contact]
                        .filter((part) => part !== undefined)
                        .join(' · ')}
                    </span>
                    {hoveredContact?.pinId !== undefined && (
                      <span>引脚 {hoveredContact.pinId}</span>
                    )}
                  </>
                ) : wireCallout !== undefined ? (
                  <>
                    <strong>导线</strong>
                    <span>{`${label(wireCallout.from.instance)} · ${wireCallout.from.connector === undefined ? wireCallout.from.contact : `${wireCallout.from.connector}/${wireCallout.from.contact}`}`}</span>
                    <span>{`↔ ${label(wireCallout.to.instance)} · ${wireCallout.to.connector === undefined ? wireCallout.to.contact : `${wireCallout.to.connector}/${wireCallout.to.contact}`}`}</span>
                  </>
                ) : null}
              </div>
            </>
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
              <span>{stats.speedText}</span>
            </span>
          </div>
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
              aria-pressed={wireStyle === 'ribbon'}
              onClick={() =>
                setWireStyle((current) => (current === 'ribbon' ? 'orthogonal' : 'ribbon'))
              }
            >
              {wireStyle === 'ribbon' ? '柔性线' : '折线'}
            </button>
          </div>
        </div>
        {activeContainer !== undefined && (
          <SidebarPart
            placement="inline"
            container={
              registry.containers.find(({ id }) => id === activeContainer) ?? BUILTIN_CONTAINERS[0]!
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
            singleView={activeContainer.startsWith('mica.')}
          >
            {activeContainer.startsWith('mica.') && (
              <div className="mica-scene3d-panel-content">
                {activeContainer === 'mica.inspector' && (
                  <>
                    {activeId === undefined ? (
                      <p>选择一个器件</p>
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
                                .runCommand('scene3d.rename', { instanceId: activeId, name: value })
                                .catch((cause: unknown) => {
                                  input.value = selected?.name ?? '';
                                  report(cause);
                                });
                            }}
                          />
                        </label>
                        <fieldset disabled={disabled || placing !== undefined}>
                          <legend>{mounted === undefined ? '世界位姿' : '局部位姿'}</legend>
                          <PoseFields
                            value={pose}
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
                        {Object.keys(manifest?.properties ?? {}).length > 0 && (
                          <fieldset disabled={disabled || placing !== undefined}>
                            <legend>器件属性</legend>
                            {Object.entries(manifest?.properties ?? {}).map(
                              ([name, descriptor]) => (
                                <PropertyField
                                  key={`${activeId}:${name}`}
                                  name={name}
                                  descriptor={descriptor}
                                  value={selected?.properties?.[name] ?? descriptor.default}
                                  commit={(value) =>
                                    action(() =>
                                      session.setProperties(activeId, {
                                        ...selected?.properties,
                                        [name]: value,
                                      }),
                                    )
                                  }
                                />
                              ),
                            )}
                          </fieldset>
                        )}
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
                      </>
                    )}
                  </>
                )}
                {activeContainer === 'mica.objects' && (
                  <ObjectTree
                    document={document}
                    selected={activeId}
                    label={label}
                    select={select}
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
                    {hasWrench && (
                      <p className="mica-scene3d-debug-note">
                        运行态左键点击轻推或拖拽车体可施加外力（右键旋转，中键平移）。
                      </p>
                    )}
                    <h3>关节</h3>
                    {!running && <p>运行场景后可预览铰链转动。</p>}
                    {Array.from(scene.placements.values()).every(
                      ({ joints }) => joints.length === 0,
                    ) && <p>场景中没有关节。</p>}
                    {Array.from(
                      scene.placements.values(),
                      ({ instanceId, joints }) =>
                        joints.length > 0 && (
                          <fieldset key={instanceId} disabled={disabled && (!running || busy)}>
                            <legend>{label(instanceId)}</legend>
                            {joints.map((joint) => {
                              const angle =
                                jointPreview?.scene === scene &&
                                jointPreview.instance === instanceId &&
                                jointPreview.joint === joint.id
                                  ? jointPreview.angle
                                  : 0;
                              return joint.kind === 'fixed' ? (
                                <div key={joint.id}>{joint.id} · 固定</div>
                              ) : joint.kind === 'slide' ? (
                                <div key={joint.id}>{joint.id} · 平移</div>
                              ) : (
                                <label key={joint.id} className="mica-scene3d-joint">
                                  <span>
                                    {joint.id} · 预览角度 <output>{angle}°</output>
                                  </span>
                                  <input
                                    type="range"
                                    aria-label={`${label(instanceId)} · ${joint.id} 预览角度`}
                                    min={-90}
                                    max={90}
                                    value={angle}
                                    disabled={!running || busy}
                                    onChange={(event) => {
                                      const next = Number(event.currentTarget.value);
                                      scene.previewHinge(
                                        instanceId,
                                        joint.id,
                                        (next * Math.PI) / 180,
                                      );
                                      setJointPreview({
                                        scene,
                                        instance: instanceId,
                                        joint: joint.id,
                                        angle: next,
                                      });
                                    }}
                                  />
                                </label>
                              );
                            })}
                          </fieldset>
                        ),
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
  onChange,
}: {
  readonly value: Scene3DPose;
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
  commit,
}: {
  readonly name: string;
  readonly descriptor: DevicePropertyDescriptor;
  readonly value: PropertyValue | undefined;
  readonly commit: (value: PropertyValue) => void;
}) {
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
      ) : typeof value === 'object' ||
        ['program', 'image', 'binary', 'disk', 'firmware'].includes(descriptor.type) ? (
        <span>{value == null ? '未设置' : '资源引用'}</span>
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
