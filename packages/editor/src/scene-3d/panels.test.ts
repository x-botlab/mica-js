import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Scene3DPath, Scene3DPhysicsConfig } from '@mica-js/document/scene-3d';
import { PoseFields, PropertyField } from './property-fields';
import { ScenePathPanel } from './path-panel';
import { ScenePhysicsPanel } from './physics-panel';
import { SpeedPicker } from './speed-picker';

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
        overridden: true,
        disabled: false,
        instanceId: 'inst-1',
        deviceId: 'demo:bot',
        designator: undefined,
        packagePaths: [],
        assets: undefined,
        deviceData: undefined,
        programs: undefined,
        exclusiveAsset: (id) => id,
        validateResource: async () => undefined,
        onOpenProject: vi.fn(),
        onError: vi.fn(),
        reset: vi.fn(),
        commit: vi.fn(),
        commitResource: async () => undefined,
      }),
    );
    expect(propHtml).toContain('工作模式');
    expect(propHtml).toContain('高速');
    expect(propHtml).toContain('节能');
  });
});
