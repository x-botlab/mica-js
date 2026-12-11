import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  ResourceField,
  programPackageCandidates,
  resourceAcceptsFile,
  selectWritableDiskAsset,
  uploadAssetResource,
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

  it('renders a deviceData disk with source menu and details without package picker', () => {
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
    expect(html).toContain('aria-label="更换rom来源"');
    expect(html).toContain('aria-label="资源详情"');
    expect(html).not.toContain('从内置资源选择');
  });

  it('prompts for overwrite when a writable disk property is currently unbound', () => {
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
    expect(html).toContain('aria-label="选择rom来源"');
    expect(html).toContain('aria-label="上传镜像…"');
  });

  it('renders a read-only disk bound to an asset with source menu and details', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'rom',
        descriptor: { type: 'disk', access: 'read-only', nullable: true, default: null },
        value: { mode: 'asset', assetId: 'asset-1', name: 'bios.rom' },
        target: { deviceId: 'test:device', property: 'rom', loader: 'memory' },
        sources: undefined,
        packagePaths: [],
        snapshot: undefined,
        disabled: false,
        overridden: true,
        assets: {
          async select() {
            return undefined;
          },
          async read() {
            return new Uint8Array(0);
          },
          async upload() {
            return undefined;
          },
        },
        designator: 'U1',
        assetReplacement: (id) => id,
        validate: async () => undefined,
        commit: async () => {},
        reset() {},
        set() {},
        onOpenProject() {},
        onError() {},
      }),
    );
    expect(html).toContain('bios.rom');
    expect(html).toContain('aria-label="资产库"');
    expect(html).toContain('aria-label="更换rom来源"');
    expect(html).toContain('aria-label="资源详情"');
    expect(html).toContain('aria-label="上传并替换镜像…"');
  });

  it('validates read-only disk bytes before uploading to assetProvider', async () => {
    const upload = vi.fn(async () => ({ id: 'asset-1', name: 'rom.bin' }));
    const descriptor = { type: 'disk', access: 'read-only', maxBytes: 4, nullable: true } as const;
    const signal = new AbortController().signal;

    await expect(
      uploadAssetResource({
        property: 'rom',
        descriptor,
        memory: true,
        designator: 'U1',
        replace: undefined,
        fileName: 'empty.bin',
        bytes: new Uint8Array(0),
        assets: { upload },
        signal,
      }),
    ).rejects.toThrow('disk/empty-image');
    await expect(
      uploadAssetResource({
        property: 'rom',
        descriptor,
        memory: true,
        designator: 'U1',
        replace: undefined,
        fileName: 'big.bin',
        bytes: Uint8Array.of(1, 2, 3, 4, 5),
        assets: { upload },
        signal,
      }),
    ).rejects.toThrow('package/resource-limit');
    expect(upload).not.toHaveBeenCalled();

    const ref = await uploadAssetResource({
      property: 'rom',
      descriptor,
      memory: true,
      designator: 'U1',
      replace: 'prev-asset',
      fileName: 'rom.bin',
      bytes: Uint8Array.of(1, 2, 3),
      assets: { upload },
      signal,
    });
    expect(upload).toHaveBeenCalledWith({
      kind: 'binary',
      designator: 'U1',
      property: 'rom',
      name: 'rom.bin',
      bytes: Uint8Array.of(1, 2, 3),
      replace: 'prev-asset',
      signal,
    });
    expect(ref).toEqual({ mode: 'asset', assetId: 'asset-1', name: 'rom.bin' });
  });

  it('reads selected asset bytes as initial seed for writable disks', async () => {
    const signal = new AbortController().signal;
    const select = vi.fn(async () => ({ id: 'asset-seed', name: 'seed.rom' }));
    const read = vi.fn(async () => Uint8Array.of(0xde, 0xad, 0xbe, 0xef));

    const bytes = await selectWritableDiskAsset({ assets: { select, read }, signal });
    expect(select).toHaveBeenCalledWith({ kind: 'binary', signal });
    expect(read).toHaveBeenCalledWith('asset-seed', signal);
    expect(bytes).toEqual(Uint8Array.of(0xde, 0xad, 0xbe, 0xef));

    const cancelled = await selectWritableDiskAsset({
      assets: { select: async () => undefined, read },
      signal,
    });
    expect(cancelled).toBeUndefined();

    await expect(
      selectWritableDiskAsset({
        assets: { select: async () => ({ id: ' ', name: 'bad.rom' }), read },
        signal,
      }),
    ).rejects.toThrow('asset/invalid-selection');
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
