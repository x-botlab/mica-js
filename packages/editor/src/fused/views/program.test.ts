import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  ResourceField,
  programPackageCandidates,
  resourceAcceptsFile,
  validateProgramProjects,
} from './program';

describe('program source selection', () => {
  it('lists only asset files matching accepted formats and derives exact directory prefixes', () => {
    const paths = [
      'assets/app/main.py',
      'assets/application/main.py',
      'assets/app/lib/module.py',
      'outside/main.bin',
      'assets/image.AXF',
      'assets/boot.ihx',
    ];
    expect(programPackageCandidates(paths, 'memory', ['elf', 'hex'])).toEqual([
      'assets/boot.ihx',
      'assets/image.AXF',
    ]);
    expect(programPackageCandidates(paths, 'filesystem')).toEqual([
      'assets',
      'assets/app',
      'assets/app/lib',
      'assets/application',
    ]);
  });
  it('rejects duplicate or malformed host project identities', () => {
    expect(() =>
      validateProgramProjects([
        { id: 'x', title: 'X' },
        { id: 'x', title: 'Y' },
      ]),
    ).toThrow('program/project-selection-failed');
    expect(() => validateProgramProjects([{ id: 'x', title: ' ' }])).toThrow(
      'program/project-selection-failed',
    );
  });
  it('accepts only files the resource property can bind', () => {
    const firmware = { type: 'firmware' } as const;
    const image = { type: 'image' } as const;
    const binary = { type: 'binary', extensions: ['.dat'] } as const;
    const program = { type: 'program', loader: 'memory', formats: ['hex'] } as const;

    expect(resourceAcceptsFile(firmware, true, 'blink.HEX')).toBe(true);
    expect(resourceAcceptsFile(firmware, true, 'blink.zip')).toBe(false);
    expect(resourceAcceptsFile(image, false, 'logo.svg')).toBe(true);
    expect(resourceAcceptsFile(image, false, 'firmware.hex')).toBe(false);
    expect(resourceAcceptsFile(binary, false, 'table.dat')).toBe(true);
    expect(resourceAcceptsFile(binary, false, 'table.bin')).toBe(false);
    expect(resourceAcceptsFile(program, true, 'app.hex')).toBe(true);
    expect(resourceAcceptsFile(program, true, 'app.zip')).toBe(false);
    expect(resourceAcceptsFile(program, false, 'app.zip')).toBe(true);
    expect(resourceAcceptsFile(image, false, 'no-extension')).toBe(false);
  });

  it('renders a deviceData disk in overwrite-only mode without source menu or clear/reset actions', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'rom',
        descriptor: { type: 'disk', access: 'read-write', nullable: true, default: null },
        value: { mode: 'deviceData', path: 'U1/demo.rom' },
        target: { deviceId: 'test:device', property: 'rom', loader: 'memory' },
        sources: undefined,
        packagePaths: [],
        snapshot: undefined,
        disabled: false,
        overridden: true,
        assets: undefined,
        deviceData: {
          async read() {
            return new Uint8Array(0);
          },
          async write() {},
        },
        designator: 'U1',
        assetReplacement: () => undefined,
        validate: async () => undefined,
        commit: async () => {},
        overwriteDisk: async () => {},
        reset() {},
        set() {},
        onOpenProject() {},
        onError() {},
      }),
    );
    expect(html).toContain('U1/demo.rom');
    expect(html).toContain('aria-label="器件数据"');
    expect(html).toContain('aria-label="覆写镜像"');
    expect(html).not.toContain('从器件数据选择');
    expect(html).not.toContain('恢复默认');
    expect(html).not.toContain('>清除<');
  });

  it('prompts for overwrite when a disk property is currently unbound', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'rom',
        descriptor: { type: 'disk', access: 'read-write', nullable: true, default: null },
        value: null,
        target: { deviceId: 'test:device', property: 'rom', loader: 'memory' },
        sources: undefined,
        packagePaths: [],
        snapshot: undefined,
        disabled: false,
        overridden: false,
        assets: undefined,
        deviceData: {
          async read() {
            return new Uint8Array(0);
          },
          async write() {},
        },
        designator: 'U1',
        assetReplacement: () => undefined,
        validate: async () => undefined,
        commit: async () => {},
        overwriteDisk: async () => {},
        reset() {},
        set() {},
        onOpenProject() {},
        onError() {},
      }),
    );
    expect(html).toContain('未绑定 · 可拖入文件覆写');
    expect(html).toContain('aria-label="覆写镜像"');
  });

  it('retains unavailable project references and keeps opening available while editing is disabled', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'scripts',
        descriptor: { type: 'program', loader: 'filesystem' },
        value: { mode: 'project', projectId: 'missing' },
        target: { deviceId: 'test:device', property: 'scripts', loader: 'filesystem' },
        sources: undefined,
        packagePaths: [],
        snapshot: undefined,
        disabled: true,
        overridden: true,
        assets: undefined,
        designator: 'U1',
        assetReplacement: () => undefined,
        validate: async () => undefined,
        commit: async () => {},
        reset() {},
        set() {},
        onOpenProject() {},
        onError() {},
      }),
    );
    expect(html).toContain('missing');
    expect(html).toContain('aria-label="打开项目"');
    expect(html).not.toContain('从模板创建项目');
    expect(html).not.toContain('aria-label="文件详情"');
  });
});
