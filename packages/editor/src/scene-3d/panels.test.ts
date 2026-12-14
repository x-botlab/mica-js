import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PerspectiveCamera } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  Scene3DConnection,
  Scene3DPath,
  Scene3DPhysicsConfig,
} from '@mica-js/document/scene-3d';
import { SceneDebugPanel } from './debug-panel';
import { InspectorGroup, PoseFields, PropertyField } from './property-fields';
import { ScenePathPanel } from './path-panel';
import { ScenePhysicsPanel } from './physics-panel';
import { scenePanelLayout } from './scene-sidebar';
import { SpeedPicker } from './speed-picker';
import { groupSceneTools, TOOLS } from './toolbar';
import { Scene3DBottomBars } from './viewport-overlays';
import {
  isClosingPathSnap,
  maintainOrbitDistance,
  sameConnections,
  snapPathCursorPoint,
} from './viewport-utils';
import { ScenePendingWirePanel, SceneWirePanel } from './wire-panel';
import { RenderScene } from './render-scene';
import {
  DeviceScreenViewsPart,
  FloatingScreenViewsPart,
  clearInstanceScreenLayouts,
  effectiveScreenAspectRatio,
  getScreenSessionLayout,
  patchScreenSessionLayout,
  resolveWorkbenchScreenState,
  screenLayoutsFromDocument,
  screenLayoutsToDocument,
  type ScreenViewSessionLayout,
} from './screen-views';

describe('scene panels', () => {
  it('overlays the canvas on phones and keeps the desktop sidebar inline', () => {
    expect(scenePanelLayout(390, 844)).toBe('sheet');
    expect(scenePanelLayout(844, 390)).toBe('overlay');
    expect(scenePanelLayout(844, 700)).toBe('inline');
  });
});

describe('scene camera', () => {
  it('keeps moving past the original pivot without slowing pan or dolly to a stop', () => {
    const camera = new PerspectiveCamera(42);
    camera.position.z = 100;
    const orbit = new OrbitControls(camera);
    orbit.domElement = { clientHeight: 800 } as HTMLElement;
    orbit.minDistance = 0.5;
    orbit.addEventListener('change', () => maintainOrbitDistance(orbit));
    orbit.dollyIn(0.95);
    expect(camera.position.z).toBeCloseTo(95);
    expect(orbit.target.z).toBe(0);
    for (let i = 0; i < 110; i++) orbit.dollyIn(0.95);
    const z = camera.position.z;
    expect(z).toBeLessThan(0);
    orbit.pan(100, 0);
    expect(Math.abs(camera.position.x)).toBeGreaterThan(1);
    orbit.dollyIn(0.95);
    expect(camera.position.z).toBeLessThan(z);
  });

  it.each([false, true])('only exposes follow as a toggle (following: %s)', (followCamera) => {
    const html = renderToStaticMarkup(
      createElement(Scene3DBottomBars, {
        fps: 0,
        speedText: '',
        simTimeMs: 0,
        running: false,
        paused: false,
        followCamera,
        onSetView: vi.fn(),
        onFit: vi.fn(),
        onToggleFollow: vi.fn(),
      }),
    );
    expect(html.match(/aria-pressed=/g)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`aria-label="跟随"[^>]*aria-pressed="${followCamera}"`));
  });

  it('renders a single camera mode toggle button reflecting perspective or top mode', () => {
    const perspectiveHtml = renderToStaticMarkup(
      createElement(Scene3DBottomBars, {
        fps: 0,
        speedText: '',
        simTimeMs: 0,
        running: false,
        paused: false,
        followCamera: false,
        cameraView: 'perspective',
        onSetView: vi.fn(),
        onFit: vi.fn(),
        onToggleFollow: vi.fn(),
      }),
    );
    expect(perspectiveHtml).toContain('aria-label="透视视图"');
    expect(perspectiveHtml).toContain('codicon-package');
    expect(perspectiveHtml).not.toContain('aria-label="俯视视图"');

    const topHtml = renderToStaticMarkup(
      createElement(Scene3DBottomBars, {
        fps: 0,
        speedText: '',
        simTimeMs: 0,
        running: false,
        paused: false,
        followCamera: false,
        cameraView: 'top',
        onSetView: vi.fn(),
        onFit: vi.fn(),
        onToggleFollow: vi.fn(),
      }),
    );
    expect(topHtml).toContain('aria-label="俯视视图"');
    expect(topHtml).toContain('codicon-map');
    expect(topHtml).not.toContain('aria-label="透视视图"');
  });
});

describe('scene toolbar', () => {
  it('keeps the active tool accessible when shrinking and restores the full rail when growing', () => {
    const { rail, overflow } = groupSceneTools('path', true);
    expect(rail.map(({ id }) => id)).toEqual(['select', 'translate', 'path']);
    expect(overflow.map(({ id }) => id)).toEqual(['rotate', 'wire']);
    expect(groupSceneTools('wire', true).overflow.map(({ id }) => id)).toContain('path');
    expect(groupSceneTools('wire', false)).toEqual({ rail: TOOLS, overflow: [] });
  });
});

describe('ScenePathPanel & ScenePhysicsPanel', () => {
  it('renders magnetic strength presets, smooth and closed options for magnetic paths', () => {
    const path: Scene3DPath = {
      id: 'mag-1',
      kind: 'magnetic',
      pointsMm: [
        [0, 0, 0],
        [100, 0, 0],
      ],
      magnetic: { channel: 'ac', currentA: 2.5 },
    };
    const html = renderToStaticMarkup(
      createElement(ScenePathPanel, {
        path,
        disabled: false,
        onChange: vi.fn(),
        onDelete: vi.fn(),
        onDeselect: vi.fn(),
      }),
    );

    expect(html).toContain('电磁线');
    expect(html).toContain('信号强度');
    expect(html).toContain('弱');
    expect(html).toContain('标准');
    expect(html).toContain('强');
    expect(html).toContain('平滑弯道');
    expect(html).toContain('闭合回路');
  });

  it('toggles magnetic strength visibility on tape paths based on built-in magnetic option', () => {
    const baseTape: Scene3DPath = {
      id: 'tape-1',
      kind: 'tape',
      pointsMm: [
        [0, 0, 0],
        [100, 0, 0],
      ],
      widthMm: 22,
      color: '#18181b',
    };
    const plainHtml = renderToStaticMarkup(
      createElement(ScenePathPanel, {
        path: baseTape,
        disabled: false,
        onChange: vi.fn(),
        onDelete: vi.fn(),
        onDeselect: vi.fn(),
      }),
    );
    expect(plainHtml).toContain('内置电磁线');
    expect(plainHtml).toContain('线宽 (mm)');
    expect(plainHtml).not.toContain('信号强度');

    const withMagneticHtml = renderToStaticMarkup(
      createElement(ScenePathPanel, {
        path: { ...baseTape, magnetic: { channel: 'ac', currentA: 1.0 } },
        disabled: false,
        onChange: vi.fn(),
        onDelete: vi.fn(),
        onDeselect: vi.fn(),
      }),
    );
    expect(withMagneticHtml).toContain('信号强度');
  });

  it('renders wall dimensions without magnetic options', () => {
    const wall: Scene3DPath = {
      id: 'wall-1',
      kind: 'wall',
      pointsMm: [
        [0, 0, 0],
        [100, 0, 0],
      ],
      heightMm: 120,
      thicknessMm: 16,
      color: '#64748b',
    };
    const html = renderToStaticMarkup(
      createElement(ScenePathPanel, {
        path: wall,
        disabled: false,
        onChange: vi.fn(),
        onDelete: vi.fn(),
        onDeselect: vi.fn(),
      }),
    );
    expect(html).toContain('高度 (mm)');
    expect(html).toContain('厚度 (mm)');
    expect(html).not.toContain('信号强度');
  });

  it('renders user-friendly ScenePhysicsPanel without solver internals', () => {
    const physics: Scene3DPhysicsConfig = {
      gravityMmS2: [0, -9806.65, 0],
      ground: { enabled: true, yMm: 0, friction: [0.9], restitution: 0 },
    };
    const noAssetsHtml = renderToStaticMarkup(
      createElement(ScenePhysicsPanel, {
        physics,
        disabled: false,
        onChange: vi.fn(),
      }),
    );
    expect(noAssetsHtml).toContain('地球');
    expect(noAssetsHtml).toContain('月球');
    expect(noAssetsHtml).toContain('零重力');
    expect(noAssetsHtml).not.toContain('地面图片');
    expect(noAssetsHtml).not.toContain('步长');
    expect(noAssetsHtml).not.toContain('子步数');
    expect(noAssetsHtml).not.toContain('启用物理仿真');

    const withAssetsHtml = renderToStaticMarkup(
      createElement(ScenePhysicsPanel, {
        physics,
        disabled: false,
        assets: {
          select: vi.fn(),
          read: vi.fn(),
          upload: vi.fn(),
        },
        onChange: vi.fn(),
      }),
    );
    expect(withAssetsHtml).toContain('地面图片');
  });

  it('renders SpeedPicker options with checked marker and accessible label', () => {
    const html = renderToStaticMarkup(
      createElement(SpeedPicker, {
        value: 0.5,
        disabled: false,
        onSelect: vi.fn(),
      }),
    );
    expect(html).toContain('aria-label="仿真倍速：0.5×"');
    expect(html).toContain('0.1×');
    expect(html).toContain('0.25×');
    expect(html).toContain('0.5×');
    expect(html).toContain('1×');
    expect(html).toContain('aria-checked="true"');
  });

  const propertyProps = {
    overridden: true,
    disabled: true,
    instanceId: 'inst-1',
    deviceId: 'demo:bot',
    designator: undefined,
    packagePaths: [],
    assets: undefined,
    deviceData: undefined,
    programs: undefined,
    exclusiveAsset: (id: string | undefined) => id,
    validateResource: async () => undefined,
    onOpenProject: vi.fn(),
    onError: vi.fn(),
    reset: vi.fn(),
    commit: vi.fn(),
    commitResource: async () => undefined,
  };

  it('disables individual editors while keeping the FAT32 browser available', () => {
    const html = renderToStaticMarkup(
      createElement(InspectorGroup, {
        title: '器件属性',
        icon: 'symbol-property',
        children: createElement(PropertyField, {
          ...propertyProps,
          name: 'card',
          descriptor: { type: 'disk', format: 'fat32' },
          value: { mode: 'deviceData', path: 'card.img' },
          deviceData: { read: vi.fn(), write: vi.fn() },
        }),
      }),
    );
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*aria-label="管理盘内文件"/);

    for (const type of ['boolean', 'enum', 'string', 'number'] as const) {
      const field = renderToStaticMarkup(
        createElement(PropertyField, {
          ...propertyProps,
          name: 'test',
          descriptor: { type },
          value: undefined,
        }),
      );
      expect(field).toMatch(/<(input|select)[^>]*disabled/);
    }
    const pose = renderToStaticMarkup(
      createElement(PoseFields, {
        value: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
        disabled: true,
        onChange: vi.fn(),
      }),
    );
    expect(pose.match(/<input[^>]*disabled/g)).toHaveLength(6);
  });

  it('includes the unit once in numeric property labels', () => {
    for (const title of ['高度', '高度 (mm)']) {
      const field = renderToStaticMarkup(
        createElement(PropertyField, {
          ...propertyProps,
          name: 'riseMm',
          descriptor: { type: 'number', title, unit: 'mm' },
          value: 30,
        }),
      );
      expect(field).toContain('aria-label="高度 (mm)"');
    }
  });

  it('renders PoseFields and PropertyField controls cleanly', () => {
    const poseHtml = renderToStaticMarkup(
      createElement(PoseFields, {
        value: { positionMm: [12, 34, 56], orientation: [0, 0, 0, 1] },
        readOnly: true,
        onChange: vi.fn(),
      }),
    );
    expect(poseHtml).toContain('位置 (mm)');
    expect(poseHtml).toContain('12.0');
    expect(poseHtml).toContain('34.0');
    expect(poseHtml).toContain('56.0');

    const propHtml = renderToStaticMarkup(
      createElement(PropertyField, {
        ...propertyProps,
        name: 'mode',
        descriptor: {
          type: 'enum',
          title: '工作模式',
          options: [
            { value: 'fast', label: '高速' },
            { value: 'eco', label: '节能' },
          ],
        },
        value: 'fast',
        disabled: false,
      }),
    );
    expect(propHtml).toContain('工作模式');
    expect(propHtml).toContain('高速');
    expect(propHtml).toContain('节能');
  });

  it('renders SceneWirePanel, ScenePendingWirePanel, and SceneDebugPanel cleanly', () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(ScenePendingWirePanel, {
        fromLabel: '主控 · PA1',
        onCancel: vi.fn(),
      }),
    );
    expect(pendingHtml).toContain('正在接线');
    expect(pendingHtml).toContain('主控 · PA1');

    const wire: Scene3DConnection = {
      id: 'w-1',
      from: { instance: 'a', contact: 'p1' },
      to: { instance: 'b', contact: 'p2' },
      color: '#ff5500',
      waypoints: [{ positionMm: [1, 2, 3] }],
    };
    const wireHtml = renderToStaticMarkup(
      createElement(SceneWirePanel, {
        wire,
        busy: false,
        formatEndpoint: (ep) => `${ep.instance}.${ep.contact}`,
        onSetColor: vi.fn(),
        onResetRoute: vi.fn(),
        onDeselect: vi.fn(),
        onDelete: vi.fn(),
      }),
    );
    expect(wireHtml).toContain('a.p1');
    expect(wireHtml).toContain('b.p2');
    expect(wireHtml).toContain('1 个');
    expect(wireHtml).toContain('自动布线');
    expect(wireHtml).toContain('默认色');

    const debugHtml = renderToStaticMarkup(
      createElement(SceneDebugPanel, {
        debugLayers: {
          contacts: true,
          colliders: false,
          joints: true,
          com: true,
          contactForces: true,
          cameras: true,
        },
        sensorCaps: {
          hasAny: true,
          hasRayArrays: false,
          hasCameras: true,
          hasMagnetic: true,
          hasFieldsAndWelds: false,
          hasBeaconsAndFt: false,
          hasDynamicWelds: false,
          hasBeaconReceivers: false,
          hasForceTorque: false,
        },
        cameraPreviewEnabled: true,
        hasWrench: true,
        onChangeLayers: vi.fn(),
        onChangeCameraPreview: vi.fn(),
      }),
    );
    expect(debugHtml).toContain('高阶传感器调试');
    expect(debugHtml).toContain('相机视锥');
    expect(debugHtml).toContain('磁场与载流路径');
    expect(debugHtml).toContain('相机实时画面 (PiP)');
    expect(debugHtml).toContain('推拽');
    expect(debugHtml).not.toContain('雷达射线与点云');
  });

  it('snaps 45-degree path points, closes loops within 18mm, and compares connections structurally', () => {
    const snapped = snapPathCursorPoint([[0, 0, 0]], [100, 5, 2], true);
    expect(snapped[1]).toBe(5);
    expect(Math.abs(snapped[2])).toBeLessThan(1e-6);
    expect(snapped[0]).toBeCloseTo(Math.hypot(100, 2), 4);

    const openLoop = [
      [0, 0, 0],
      [50, 0, 0],
      [50, 0, 50],
    ] as const;
    expect(isClosingPathSnap(openLoop, [5, 0, 5])).toBe(true);
    expect(isClosingPathSnap(openLoop, [25, 0, 0])).toBe(false);

    const a: Scene3DConnection[] = [
      { id: '1', from: { instance: 'a', contact: 'x' }, to: { instance: 'b', contact: 'y' } },
    ];
    const b: Scene3DConnection[] = [
      { id: '1', from: { instance: 'a', contact: 'x' }, to: { instance: 'b', contact: 'y' } },
    ];
    expect(sameConnections(a, b)).toBe(true);
    expect(sameConnections(a, [{ ...b[0]!, color: '#ffffff' }])).toBe(false);
  });
});

describe('DeviceScreenViewsPart & FloatingScreenViewsPart', () => {
  it('renders sidebar screens, supports fill/collapse/filter/off-badge, floating windows, and session layout transitions', () => {
    const scene = new RenderScene(vi.fn());
    const oledHandle = scene.addScreen('rover-1', {
      id: 'oled',
      label: '状态 OLED',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [40, 20],
      width: 128,
      height: 64,
      filter: 'nearest',
    });
    scene.addScreen('rover-1', {
      id: 'aux',
      label: '副屏',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [30, 20],
      width: 64,
      height: 32,
      rotationDeg: 90,
      brightness: 0,
    });
    scene.addScreen('console-1', {
      id: 'panel',
      label: '控制台屏',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [60, 30],
      width: 80,
      height: 40,
    });
    scene.place({
      instanceId: 'rover-1',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      mount: undefined,
      bodies: [],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [],
      contacts: [],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });
    scene.place({
      instanceId: 'console-1',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      mount: undefined,
      bodies: [],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [],
      contacts: [],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });

    const allScreens = scene.screens();
    const roverAux = scene.screen('rover-1', 'aux')!;
    expect(effectiveScreenAspectRatio(roverAux)).toBeCloseTo(2 / 3, 5);

    // Edit mode hides 2D screens even when screens exist in scene
    const editState = resolveWorkbenchScreenState({
      running: false,
      activeId: 'rover-1',
      allScreens,
      layouts: {},
    });
    expect(editState.activeScreens).toEqual([]);
    expect(editState.sidebarScreens).toEqual([]);
    expect(editState.floatingScreens).toEqual([]);
    expect(editState.hasExpandedSidebarScreens).toBe(false);

    // Run mode shows active instance sidebar screens
    let layouts: Readonly<Record<string, ScreenViewSessionLayout>> = {};
    const runRoverState = resolveWorkbenchScreenState({
      running: true,
      activeId: 'rover-1',
      allScreens,
      layouts,
    });
    expect(runRoverState.sidebarScreens).toHaveLength(2);
    expect(runRoverState.hasExpandedSidebarScreens).toBe(true);

    const sidebarHtml = renderToStaticMarkup(
      createElement(DeviceScreenViewsPart, {
        screens: runRoverState.sidebarScreens,
        getLayout: (inst, id) => getScreenSessionLayout(layouts, inst, id),
        fillLastExpanded: true,
        onChangeLayout: vi.fn(),
      }),
    );
    expect(sidebarHtml).toContain('状态 OLED');
    expect(sidebarHtml).toContain('128×64');
    expect(sidebarHtml).toContain('副屏');
    expect(sidebarHtml).toContain('64×32');
    expect(sidebarHtml).toContain('data-filter="nearest"');
    expect(sidebarHtml).toContain('息屏');
    expect(sidebarHtml).toContain('mica-wb-html-view mica-scene3d-screen-view is-fill');
    expect(sidebarHtml).toContain('mica-wb-panel-resizer');

    // Pop out rover-1/oled to floating and switch selection to console-1: floating window stays!
    layouts = patchScreenSessionLayout(layouts, 'rover-1', 'oled', {
      location: 'floating',
      collapsed: false,
    });
    layouts = patchScreenSessionLayout(layouts, 'rover-1', 'aux', {
      collapsed: true,
      filterOverride: 'linear',
    });
    const switchedState = resolveWorkbenchScreenState({
      running: true,
      activeId: 'console-1',
      allScreens,
      layouts,
    });
    expect(switchedState.sidebarScreens.map((s) => s.screen.id)).toEqual(['panel']);
    expect(switchedState.floatingScreens.map((s) => `${s.instanceId}/${s.screen.id}`)).toEqual([
      'rover-1/oled',
    ]);

    oledHandle.setBrightness(0.8);
    const consoleState = resolveWorkbenchScreenState({
      running: true,
      activeId: 'rover-1',
      allScreens,
      layouts,
    });
    expect(consoleState.hasExpandedSidebarScreens).toBe(false);

    const floatingHtml = renderToStaticMarkup(
      createElement(FloatingScreenViewsPart, {
        screens: switchedState.floatingScreens,
        getInstanceLabel: (id) => (id === 'rover-1' ? '巡检车' : id),
        getLayout: (inst, id) => getScreenSessionLayout(layouts, inst, id),
        onChangeLayout: vi.fn(),
        onDock: vi.fn(),
        onSelectInstance: vi.fn(),
      }),
    );
    expect(floatingHtml).toContain('巡检车 · 状态 OLED');
    expect(floatingHtml).toContain('128×64');
    expect(floatingHtml).toContain('停靠状态 OLED');
    expect(floatingHtml).toContain('mica-wb-floating-resizer-se');

    // Dock / reset clears instance screen layout back to sidebar default
    layouts = clearInstanceScreenLayouts(layouts, 'rover-1');
    const resetState = resolveWorkbenchScreenState({
      running: true,
      activeId: 'rover-1',
      allScreens,
      layouts,
    });
    expect(resetState.floatingScreens).toEqual([]);
    expect(resetState.sidebarScreens).toHaveLength(2);
    expect(resetState.hasExpandedSidebarScreens).toBe(true);

    scene.dispose();
  });

  it('serializes and restores 3D screen layouts cleanly with default pruning and rounding', () => {
    let layouts: Readonly<Record<string, ScreenViewSessionLayout>> = {};
    // Default layout entries are omitted when serialized
    layouts = patchScreenSessionLayout(layouts, 'b-inst', 'main', {});
    expect(screenLayoutsToDocument(layouts)).toBeUndefined();

    // Non-default entries are rounded, pruned of default properties, and sorted by (instance, screen)
    layouts = patchScreenSessionLayout(layouts, 'b-inst', 'sub', {
      location: 'floating',
      floatingBounds: { x: 10.4, y: 20.6, width: 300.2, height: 180.7 },
      filterOverride: 'linear',
    });
    layouts = patchScreenSessionLayout(layouts, 'a-inst', 'oled', {
      height: 220.4,
      collapsed: true,
    });
    const serialized = screenLayoutsToDocument(layouts);
    expect(serialized).toEqual([
      {
        instance: 'a-inst',
        screen: 'oled',
        location: 'sidebar',
        height: 220,
        collapsed: true,
      },
      {
        instance: 'b-inst',
        screen: 'sub',
        location: 'floating',
        floatingBounds: { x: 10, y: 21, width: 300, height: 181 },
        filterOverride: 'linear',
      },
    ]);

    const restored = screenLayoutsFromDocument(serialized);
    expect(getScreenSessionLayout(restored, 'a-inst', 'oled')).toEqual({
      location: 'sidebar',
      height: 220,
      collapsed: true,
    });
    expect(getScreenSessionLayout(restored, 'b-inst', 'sub')).toEqual({
      location: 'floating',
      height: 180,
      collapsed: false,
      floatingBounds: { x: 10, y: 21, width: 300, height: 181 },
      filterOverride: 'linear',
    });
  });
});
