import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Event } from '@mica-js/core/lifecycle';
import type {
  DeviceLock,
  Endpoint,
  InstanceViewLayout,
  PropertyValue,
  Point2D,
} from '@mica-js/document/fused';
import type { IHtmlViewHost } from '../../workbench/html';
import type {
  IWorkbench,
  IWorkbenchDiagnostic,
  IWorkbenchExtensionContext,
  IWorkbenchOptions,
} from '../types';
import type { ICanvasDevice } from '../canvas/geometry';
import type { ContributionRegistry } from '../contributions/registry';
import { SimulationLoadingOverlay } from '../../workbench/parts/simulation-loading-overlay';
import { OperationGuide } from '../../workbench/operation-guide.js';
import { fusedChapters, fusedGuideContext, fusedGuideLayout } from './operation-guide';
import { ActivityBarPart } from './activity-bar-part';
import { CanvasPart, type ICanvasHandle, type IViewInput } from './canvas-part';
import { SidebarPart } from './sidebar-part';
import { ToolbarPart } from './toolbar-part';
import { InstancesView } from '../views/instances';
import { InspectorView, type IInspectorAnnotation } from '../views/inspector';
import { ProblemsView } from '../views/problems';
import { FloatingViewsPart, HtmlViewsPart, PanelResizer } from './html-views-part';
import { Icon } from './activity-bar-part';
import { readCanvasTheme, resolveTheme, themeStyle, type IWorkbenchTheme } from '../theme';
import type { FusedPresentationProps, FusedSessionStatus } from '../runtime/protocol';

export interface IWorkbenchUI {
  readonly workbench: IWorkbench;
  readonly options: IWorkbenchOptions;
  readonly context: IWorkbenchExtensionContext;
  readonly theme: IWorkbenchTheme;
  readonly htmlViews: IHtmlViewHost;
  readonly viewLayout: (instanceId: string) => InstanceViewLayout;
  readonly changeViewLayout: (
    instanceId: string,
    layout: InstanceViewLayout | undefined,
  ) => Promise<void>;
  readonly contributions: ContributionRegistry<IWorkbenchExtensionContext>;
  readonly onDidUpdate: Event<void>;
  /** 运行中仿真相对现实时间的速度百分比；未运行或数据不足时为 `undefined`。 */
  readonly simulationSpeed: () => number | undefined;
  readonly onDidChangeSimulationSpeed: Event<number | undefined>;
  readonly devices: ReadonlyMap<string, ICanvasDevice>;
  readonly images: ReadonlyMap<string, CanvasImageSource>;
  readonly overlays: ReadonlyMap<string, ImageBitmap>;
  readonly diagnostics: readonly IWorkbenchDiagnostic[];
  readonly placement: DeviceLock | undefined;
  readonly placementRotation: number;
  readonly version: number;
  readonly setCanvas: (canvas: ICanvasHandle | undefined) => void;
  readonly report: (diagnostic: IWorkbenchDiagnostic) => void;
  readonly error: (error: unknown) => void;
  readonly failOperation: (operation: string, error: unknown) => void;
  readonly input: (instanceId: string, event: IViewInput) => void;
  readonly labelName: string;
  readonly setLabelName: (name: string) => void;
  readonly connect: (
    from: Endpoint | Point2D,
    to: Endpoint | Point2D,
    bends: readonly Point2D[],
  ) => Promise<void>;
  readonly endpoint: (endpoint: Endpoint | Point2D) => Promise<void>;
  readonly cancel: () => void;
  readonly focus: (focused: boolean) => void;
  readonly viewport: () => void;
  readonly reveal: (instanceId: string) => void;
  readonly validateResource: (
    instanceId: string,
    key: string,
    value: PropertyValue,
    signal: AbortSignal,
  ) => Promise<Uint8Array | undefined>;
  readonly commitResource: (
    instanceId: string,
    key: string,
    expected: PropertyValue | undefined,
    value: PropertyValue,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly overwriteDisk: (
    instanceId: string,
    key: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly openProject: (projectId: string) => void;
  readonly programPackagePaths: (deviceId: string) => readonly string[];
  readonly programSnapshot: (instanceId: string) => FusedPresentationProps | undefined;
}

/** 属性值引用的资产 UUID；其它形态返回 `undefined`。 */
function referencedAsset(value: PropertyValue): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { readonly mode?: unknown; readonly assetId?: unknown };
  return candidate.mode === 'asset' && typeof candidate.assetId === 'string'
    ? candidate.assetId
    : undefined;
}

export function WorkbenchPart({ ui }: { readonly ui: IWorkbenchUI }) {
  const frame = useSyncExternalStore(
    (callback) => {
      const subscription = ui.onDidUpdate(callback);
      return () => subscription.dispose();
    },
    () => ui.version,
  );
  const [systemDark, setSystemDark] = useState(
    () => matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const root = useRef<HTMLDivElement>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [coarsePointer, setCoarsePointer] = useState(() => matchMedia('(pointer: coarse)').matches);
  useEffect(() => {
    const media = matchMedia('(pointer: coarse)');
    const changed = () => setCoarsePointer(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  const [guideLayout, setGuideLayout] = useState<ReturnType<typeof fusedGuideLayout>>('desktop');
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const update = () =>
      setGuideLayout(fusedGuideLayout(element.clientWidth, element.clientHeight));
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, []);
  const [propertyHeight, setPropertyHeight] = useState<number>();
  const [emptyPropertiesCollapsed, setEmptyPropertiesCollapsed] = useState(false);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const changed = () => setSystemDark(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  const state = ui.workbench.getState();
  const document = ui.workbench.getDocument();
  const selection = ui.workbench.getSelection();
  const active = ui.contributions.containers.find(
    (container) => container.id === state.activeContainer && ui.contributions.visible(container),
  );
  const single =
    selection.length === 1 && selection[0]?.kind === 'instance'
      ? document.instances.find((instance) => instance.id === selection[0]?.id)
      : undefined;
  const manifest = single === undefined ? undefined : ui.devices.get(single.device)?.manifest;
  const describeEndpoint = (endpoint: Endpoint): string => {
    if (endpoint.kind === 'node') return '连接节点';
    const instance = document.instances.find((value) => value.id === endpoint.instance);
    const label =
      instance === undefined
        ? undefined
        : (ui.devices.get(instance.device)?.manifest.pins?.[endpoint.pin]?.label ?? endpoint.pin);
    return `${instance?.designator ?? endpoint.instance} · ${label ?? endpoint.pin}`;
  };
  const annotation: IInspectorAnnotation | undefined = (() => {
    const target = selection.length === 1 ? selection[0] : undefined;
    if (target === undefined || target.kind === 'instance') return undefined;
    if (target.kind === 'reference') {
      const reference = document.references.find((value) => value.id === target.id);
      return reference === undefined
        ? undefined
        : { kind: 'reference', reference, endpoint: describeEndpoint(reference.target) };
    }
    if (target.kind === 'label') {
      const label = document.labels.find((value) => value.id === target.id);
      return label === undefined
        ? undefined
        : { kind: 'label', label, endpoint: describeEndpoint(label.target) };
    }
    if (target.kind === 'wire') {
      const wire = document.wires.find((value) => value.id === target.id);
      return wire === undefined
        ? undefined
        : {
            kind: 'wire',
            wire,
            from: describeEndpoint(wire.from),
            to: describeEndpoint(wire.to),
          };
    }
    const node = document.nodes.find((value) => value.id === target.id);
    return node === undefined ? undefined : { kind: 'node', node };
  })();
  const layout =
    single === undefined || manifest === undefined ? undefined : ui.viewLayout(single.id);
  const run = (operation: string, task: Promise<unknown>) => {
    void task.catch((error: unknown) => ui.failOperation(operation, error));
  };
  const mobile = guideLayout !== 'desktop';
  const touch = mobile || coarsePointer;
  useLayoutEffect(() => {
    if (mobile && active !== undefined) setGuideOpen(false);
  }, [mobile, active?.id]);
  const changeGuide = (open: boolean) => {
    if (open && mobile && active !== undefined)
      run('workbench.closeContainer', ui.workbench.executeCommand('workbench.closeContainer'));
    setGuideOpen(open);
  };
  const placing = ui.placement !== undefined;
  const operating = placing || state.tool !== 'select';
  const editable = state.mode === 'edit' && !state.readOnly && !state.busy;
  const canRotate =
    placing ||
    state.tool === 'power' ||
    state.tool === 'ground' ||
    (state.tool === 'select' &&
      selection.some(({ kind }) => kind === 'instance' || kind === 'reference'));
  const rotate = () =>
    run('selection.rotate', ui.workbench.executeCommand('selection.rotate', { degrees: 90 }));
  const setProperty = (key: string, value: PropertyValue) => {
    if (single !== undefined)
      run(
        'device.setProperty',
        ui.workbench.executeCommand('device.setProperty', { instanceId: single.id, key, value }),
      );
  };
  /**
   * 上传只覆盖当前属性独占的资产。文档里还有其他属性引用同一个 UUID 时返回 `undefined`，
   * 宿主会另建资产，别的器件继续用原文件。
   */
  const exclusiveAsset = (key: string, assetId: string | undefined): string | undefined => {
    if (assetId === undefined || single === undefined) return undefined;
    for (const instance of document.instances) {
      for (const [name, value] of Object.entries(instance.properties ?? {})) {
        if (instance.id === single.id && name === key) continue;
        if (referencedAsset(value) === assetId) return undefined;
      }
    }
    return assetId;
  };
  const propertyCollapsed = layout?.properties.collapsed ?? emptyPropertiesCollapsed;
  const toggleProperties = (collapsed: boolean) => {
    if (single === undefined || layout === undefined) setEmptyPropertiesCollapsed(collapsed);
    else
      run(
        'view.setLayout',
        ui.changeViewLayout(single.id, {
          ...layout,
          properties: { ...layout.properties, collapsed },
        }),
      );
  };
  const deviceViewIds = new Set<string>();
  const floating = new Map<
    string,
    { instanceId: string; viewId: string; title: string; icon: string | undefined }
  >();
  if (state.mode === 'run') {
    for (const view of layout?.views ?? []) {
      const definition = manifest?.view?.[view.viewId];
      if (single === undefined || definition === undefined) continue;
      const key = `${single.id}/${view.viewId}`;
      deviceViewIds.add(key);
      if (view.location === 'floating')
        floating.set(key, {
          instanceId: single.id,
          viewId: view.viewId,
          title: definition.title,
          icon: definition.icon,
        });
    }
    for (const handle of ui.htmlViews.views) {
      if (handle.location !== 'floating' || handle.state === 'closed') continue;
      deviceViewIds.add(`${handle.instanceId}/${handle.viewId}`);
      floating.set(`${handle.instanceId}/${handle.viewId}`, {
        instanceId: handle.instanceId,
        viewId: handle.viewId,
        title: handle.title,
        icon: undefined,
      });
    }
  }
  const multipleInfoViews =
    deviceViewIds.size > 0 ||
    ui.contributions.views.some(
      (view) => view.containerId === 'mica.properties' && ui.contributions.visible(view),
    );
  const propertyActions =
    single === undefined || layout === undefined ? undefined : (
      <button
        title="恢复视图布局"
        aria-label="恢复视图布局"
        onClick={() => run('view.setLayout', ui.changeViewLayout(single.id, undefined))}
      >
        <Icon name="discard" />
      </button>
    );
  const floatingActions = [...floating]
    .filter(([, view]) => ui.htmlViews.get(view.instanceId, view.viewId) === undefined)
    .map(([key, view]) => (
      <button
        key={key}
        title={view.title}
        aria-label={`${document.instances.find((instance) => instance.id === view.instanceId)?.designator ?? view.instanceId} ${view.title}`}
        disabled={state.busy}
        onClick={() =>
          run(
            'view.open',
            ui.workbench.executeCommand('view.open', {
              instanceId: view.instanceId,
              viewId: view.viewId,
            }),
          )
        }
      >
        <Icon name={view.icon ?? 'link-external'} />
      </button>
    ));
  const theme = useMemo(() => resolveTheme(ui.theme, systemDark), [ui.theme, systemDark]);
  // Device HTML views mirror the *computed* colors, so a host `var(...)` token is already resolved
  // when the environment writes it into its author document.
  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) return;
    ui.htmlViews.setTheme({
      appearance: theme.appearance,
      colors: readCanvasTheme(element),
    });
  }, [ui.htmlViews, theme]);
  return (
    <div
      ref={root}
      className={`mica-workbench mica-wb-shell mica-wb-${theme.appearance} ${active === undefined ? '' : 'mica-wb-sidebar-open'}`}
      style={{ ...themeStyle(theme), colorScheme: theme.appearance }}
      data-theme={theme.appearance}
      role="region"
      aria-label="电路工作台"
      lang="zh-CN"
      aria-busy={state.busy}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        const target = event.target;
        if (target instanceof Element && target.closest('.mica-guide')) return;
        if (event.key === 'Escape' && operating && !guideOpen) {
          event.preventDefault();
          ui.cancel();
          return;
        }
        if (
          target instanceof HTMLElement &&
          (target.matches('input,textarea,select') || target.isContentEditable)
        )
          return;
        if (event.code === 'Space' && editable && canRotate) {
          if (target instanceof Element && target.closest('.mica-guide-trigger')) return;
          event.preventDefault();
          if (!event.repeat) rotate();
          return;
        }
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.key.toLowerCase() === 's') {
          event.preventDefault();
          run('document.save', ui.workbench.save());
        }
        if (event.key.toLowerCase() === 'z') {
          event.preventDefault();
          const command = event.shiftKey ? 'document.redo' : 'document.undo';
          run(command, ui.workbench.executeCommand(command));
        }
        if (event.key.toLowerCase() === 'y') {
          event.preventDefault();
          run('document.redo', ui.workbench.executeCommand('document.redo'));
        }
      }}
    >
      <CanvasPart
        document={document}
        devices={ui.devices}
        images={ui.images}
        overlays={ui.overlays}
        state={state}
        selection={selection}
        placement={ui.placement}
        placementRotation={ui.placementRotation}
        labelName={ui.labelName}
        theme={theme}
        frame={frame}
        onReady={ui.setCanvas}
        onSelection={(targets) => ui.workbench.setSelection(targets)}
        onOpenProperties={() =>
          run(
            'workbench.openContainer',
            ui.workbench.executeCommand('workbench.openContainer', {
              id: 'mica.properties',
              focus: true,
            }),
          )
        }
        onPlace={async (device, position) => {
          await ui.workbench.executeCommand('device.add', {
            device,
            placement: { ...position, rotation: ui.placementRotation },
          });
          ui.cancel();
        }}
        onMove={async (instanceId, position) => {
          await ui.workbench.executeCommand('device.move', { instanceId, position });
        }}
        onMoveSegment={async (wireId, segment, delta) => {
          await ui.workbench.executeCommand('wire.moveSegment', { wireId, segment, delta });
        }}
        onMoveText={async (target, offset) => {
          await ui.workbench.executeCommand('text.move', { target, offset });
        }}
        onMoveReference={async (referenceId, position) => {
          await ui.workbench.executeCommand('reference.move', { referenceId, position });
        }}
        onMoveLabel={async (labelId, position) => {
          await ui.workbench.executeCommand('label.move', { labelId, position });
        }}
        onStartWire={async () => {
          await ui.workbench.executeCommand('canvas.setTool', { tool: 'wire' });
        }}
        onConnect={ui.connect}
        onEndpoint={ui.endpoint}
        onCancel={ui.cancel}
        onDelete={async () => {
          await ui.workbench.executeCommand('selection.delete');
        }}
        onInput={ui.input}
        onError={ui.error}
        onOperationFailure={ui.failOperation}
        onFocus={ui.focus}
        onViewport={ui.viewport}
        renderOperations={(wiring, finishWire) => (
          <>
            {editable && (operating || (touch && selection.length > 0)) && (
              <div className="mica-wb-canvas-status">
                <div className="mica-wb-status mica-wb-operation" role="status">
                  {state.tool === 'label' && (
                    <label>
                      网标
                      <input
                        aria-label="网标名称"
                        value={ui.labelName}
                        onChange={(event) => ui.setLabelName(event.target.value)}
                      />
                    </label>
                  )}
                  {operating && (
                    <span>
                      {state.tool === 'wire'
                        ? wiring
                          ? '点空白处加折点，点目标接线'
                          : '点选接线起点'
                        : touch
                          ? '轻点放置'
                          : '单击放置'}
                      {!touch && (canRotate ? ' · 空格旋转 · Esc 取消' : ' · Esc 取消')}
                    </span>
                  )}
                  {touch && canRotate && <button onClick={rotate}>旋转</button>}
                  {touch && wiring && finishWire && <button onClick={finishWire}>完成</button>}
                  {touch &&
                    (operating ? (
                      <button onClick={ui.cancel}>取消</button>
                    ) : (
                      <button
                        onClick={() =>
                          run('selection.delete', ui.workbench.executeCommand('selection.delete'))
                        }
                      >
                        删除
                      </button>
                    ))}
                </div>
              </div>
            )}
            <OperationGuide
              chapters={fusedChapters}
              context={fusedGuideContext(state, placing, wiring, selection)}
              layout={guideLayout}
              open={guideOpen}
              onOpenChange={changeGuide}
            />
          </>
        )}
      >
        <ToolbarPart
          state={state}
          registry={ui.contributions}
          context={ui.context}
          onOperationFailure={ui.failOperation}
        />
        {state.mode === 'run' && !state.busy && state.simulationStatus === 'starting' && (
          <SimulationLoadingOverlay phase="starting" />
        )}
        <div className="mica-wb-canvas-status">
          {state.mode === 'run' && !state.busy && state.simulationStatus !== undefined && (
            <SimulationSpeed ui={ui} status={state.simulationStatus} />
          )}
          {state.busy && (
            <div className="mica-wb-status" role="status">
              正在准备…
            </div>
          )}
          {!state.busy && state.mode === 'edit' && state.readOnly && (
            <div className="mica-wb-status" role="status">
              只读
            </div>
          )}
        </div>
      </CanvasPart>
      {active !== undefined && (
        <SidebarPart
          properties={active.id === 'mica.properties'}
          singleView={
            active.id === 'mica.properties'
              ? !multipleInfoViews
              : ui.contributions.views.filter(
                  (view) => view.containerId === active.id && ui.contributions.visible(view),
                ).length +
                  (active.id === 'mica.instances' || active.id === 'mica.problems' ? 1 : 0) ===
                1
          }
          title={
            active.id === 'mica.properties' ? (multipleInfoViews ? '信息' : '属性') : undefined
          }
          actions={
            active.id === 'mica.properties'
              ? multipleInfoViews
                ? floatingActions
                : propertyActions
              : undefined
          }
          container={active}
          views={ui.contributions.views.filter(
            (view) => view.containerId === active.id && ui.contributions.visible(view),
          )}
          context={ui.context}
          onClose={() =>
            run('workbench.closeContainer', ui.workbench.executeCommand('workbench.closeContainer'))
          }
          report={ui.report}
        >
          {active.id === 'mica.instances' && (
            <InstancesView
              document={document}
              devices={ui.devices}
              selection={selection}
              onSelect={ui.reveal}
            />
          )}
          {active.id === 'mica.properties' && (
            <>
              <InspectorView
                hideHeader={!multipleInfoViews}
                fill={
                  state.mode !== 'run' ||
                  !layout?.views.some(
                    (view) =>
                      view.location === 'sidebar' &&
                      !view.collapsed &&
                      manifest?.view?.[view.viewId] !== undefined,
                  )
                }
                instance={single}
                manifest={
                  single === undefined ? undefined : ui.devices.get(single.device)?.manifest
                }
                annotation={annotation}
                onRenameLabel={(labelId, name) =>
                  run(
                    'label.setName',
                    ui.workbench.executeCommand('label.setName', { labelId, name }),
                  )
                }
                onSetVoltage={(referenceId, voltage) =>
                  run(
                    'reference.setVoltage',
                    ui.workbench.executeCommand('reference.setVoltage', { referenceId, voltage }),
                  )
                }
                onSetReferenceName={(referenceId, name) =>
                  run(
                    'reference.setName',
                    ui.workbench.executeCommand('reference.setName', { referenceId, name }),
                  )
                }
                onSetRotation={(referenceId, rotation) =>
                  run(
                    'reference.setRotation',
                    ui.workbench.executeCommand('reference.setRotation', { referenceId, rotation }),
                  )
                }
                selectionCount={selection.length}
                disabled={state.readOnly || state.mode !== 'edit' || state.busy}
                assets={ui.options.assetProvider}
                deviceData={ui.options.deviceData}
                exclusiveAsset={exclusiveAsset}
                programs={ui.options.programs}
                packagePaths={single === undefined ? [] : ui.programPackagePaths(single.device)}
                snapshots={single === undefined ? undefined : ui.programSnapshot(single.id)}
                onSet={setProperty}
                onReset={(key) => {
                  if (single !== undefined)
                    run(
                      'device.removeProperty',
                      ui.workbench.executeCommand('device.removeProperty', {
                        instanceId: single.id,
                        key,
                      }),
                    );
                }}
                onValidate={async (key, value, signal) => {
                  if (single === undefined) throw new Error('No device is selected');
                  return ui.validateResource(single.id, key, value, signal);
                }}
                onCommit={async (key, value, signal) => {
                  if (single === undefined) throw new Error('No device is selected');
                  await ui.commitResource(single.id, key, single.properties?.[key], value, signal);
                }}
                onOverwriteDisk={async (key, bytes, signal) => {
                  if (single === undefined) throw new Error('No device is selected');
                  await ui.overwriteDisk(single.id, key, bytes, signal);
                }}
                onOpenProject={ui.openProject}
                onError={(error) => ui.failOperation('inspector.edit', error)}
                collapsed={propertyCollapsed}
                height={
                  multipleInfoViews ? (propertyHeight ?? layout?.properties.height) : undefined
                }
                onToggle={toggleProperties}
                actions={multipleInfoViews ? propertyActions : undefined}
              />
              {single !== undefined && manifest !== undefined && layout !== undefined && (
                <>
                  {multipleInfoViews && !layout.properties.collapsed && (
                    <PanelResizer
                      height={layout.properties.height}
                      onPreview={setPropertyHeight}
                      onCommit={(height) =>
                        run(
                          'view.setLayout',
                          ui.changeViewLayout(single.id, {
                            ...layout,
                            properties: { ...layout.properties, height },
                          }),
                        )
                      }
                    />
                  )}
                  {state.mode === 'run' && (
                    <HtmlViewsPart ui={ui} instance={single} manifest={manifest} layout={layout} />
                  )}
                </>
              )}
            </>
          )}
          {active.id === 'mica.problems' && (
            <ProblemsView
              diagnostics={ui.diagnostics}
              instances={document.instances}
              onReveal={ui.reveal}
            />
          )}
        </SidebarPart>
      )}
      <ActivityBarPart
        containers={ui.contributions.containers.filter((container) =>
          ui.contributions.visible(container),
        )}
        active={active?.id}
        problemCount={ui.diagnostics.length}
        onActivate={(id) => {
          if (id === state.activeContainer)
            run(
              'workbench.closeContainer',
              ui.workbench.executeCommand('workbench.closeContainer'),
            );
          else
            run(
              'workbench.openContainer',
              ui.workbench.executeCommand('workbench.openContainer', { id, focus: true }),
            );
        }}
      />
      <FloatingViewsPart ui={ui} />
    </div>
  );
}

/**
 * 画布左下角的实时率读数。只订阅速度事件，运行中每半秒更新一次，
 * 不会带动整个工作台重渲染。
 */
function SimulationSpeed(props: {
  readonly ui: IWorkbenchUI;
  readonly status: FusedSessionStatus;
}) {
  const speed = useSyncExternalStore(
    (callback) => {
      const subscription = props.ui.onDidChangeSimulationSpeed(callback);
      return () => subscription.dispose();
    },
    () => props.ui.simulationSpeed(),
  );
  const text = props.status === 'starting' ? '—%' : speed === undefined ? '已暂停' : `${speed}%`;
  return (
    <div
      className="mica-wb-simulation-speed"
      role="status"
      aria-live="off"
      aria-label={`仿真速度 ${text}`}
      title={speed === undefined ? '仿真速度：暂无数据' : `仿真速度为现实时间的 ${speed}%`}
    >
      <Icon name="dashboard" />
      <span>{text}</span>
    </div>
  );
}
