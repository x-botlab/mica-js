import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { formatDiskBytes } from './disk-size';
import { FAT32_MIN_IMAGE_BYTES, formatFat32Image } from '@mica-js/sdk/fused';
import {
  ResourceField,
  programPackageCandidates,
  resourceAcceptsFile,
  selectDiskAsset,
  validateProgramProjects,
} from './program';
import {
  createFat32Directory,
  exportFat32File,
  importFat32File,
  loadFat32Directory,
  reformatFat32Disk,
  removeFat32Entry,
} from './fat32-browser';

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

  it('shows disk I/O and details instead of a resource path or source selector', () => {
    const html = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'rom',
        descriptor: { type: 'disk', nullable: true, default: null },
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
    expect(html).not.toContain('U1/demo.rom');
    expect(html).not.toMatch(/绑定|来源/);
    expect(html).toContain('aria-label="器件数据"');
    expect(html).toContain('aria-label="rom读写"');
    expect(html).toContain('aria-label="资源详情"');
    expect(html).not.toContain('管理盘内文件');
    expect(html).not.toContain('从内置资源选择');
  });

  it('formats actual image sizes using binary units without trailing zeroes', () => {
    expect([256, 1536, 32 * 1024 ** 2, 1024 ** 3].map(formatDiskBytes)).toEqual([
      '256 B',
      '1.5 KiB',
      '32 MiB',
      '1 GiB',
    ]);
  });

  it('offers file management only for bound FAT32 disks', () => {
    const boundHtml = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'sdCard',
        descriptor: {
          type: 'disk',
          format: 'fat32',
          maxBytes: FAT32_MIN_IMAGE_BYTES,
          nullable: true,
          default: null,
        },
        value: { mode: 'deviceData', path: 'U1/sdCard.img' },
        target: { deviceId: 'test:device', property: 'sdCard', loader: 'memory' },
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
    expect(boundHtml).not.toContain('U1/sdCard.img');
    expect(boundHtml).toContain('· FAT32');
    expect(boundHtml).toContain('aria-label="管理盘内文件"');
    expect(boundHtml).toContain('aria-label="从本地写入镜像…"');

    const unboundHtml = renderToStaticMarkup(
      createElement(ResourceField, {
        name: 'sdCard',
        descriptor: {
          type: 'disk',
          format: 'fat32',
          maxBytes: FAT32_MIN_IMAGE_BYTES,
          nullable: true,
          default: null,
        },
        value: null,
        target: { deviceId: 'test:device', property: 'sdCard', loader: 'memory' },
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
    expect(unboundHtml).not.toMatch(/绑定|来源|可拖入文件覆写/);
    expect(unboundHtml).toContain('aria-label="sdCard读写"');
    expect(unboundHtml).toContain('aria-label="从本地写入镜像…"');
    expect(unboundHtml).not.toContain('管理盘内文件');
  });

  it('reads selected asset bytes to overwrite disk images without keeping asset references', async () => {
    const signal = new AbortController().signal;
    const select = vi.fn(async () => ({ id: 'asset-seed', name: 'seed.rom' }));
    const read = vi.fn(async () => Uint8Array.of(0xde, 0xad, 0xbe, 0xef));

    const bytes = await selectDiskAsset({ assets: { select, read }, signal });
    expect(select).toHaveBeenCalledWith({ kind: 'binary', signal });
    expect(read).toHaveBeenCalledWith('asset-seed', signal);
    expect(bytes).toEqual(Uint8Array.of(0xde, 0xad, 0xbe, 0xef));

    const cancelled = await selectDiskAsset({
      assets: { select: async () => undefined, read },
      signal,
    });
    expect(cancelled).toBeUndefined();

    await expect(
      selectDiskAsset({
        assets: { select: async () => ({ id: ' ', name: 'bad.rom' }), read },
        signal,
      }),
    ).rejects.toThrow('asset/invalid-selection');
  });

  it('imports, exports, creates directories, deletes entries, and reformats FAT32 disk images', async () => {
    let image = formatFat32Image(FAT32_MIN_IMAGE_BYTES);
    const deviceData = {
      async read(_path: string, signal?: AbortSignal): Promise<Uint8Array> {
        signal?.throwIfAborted();
        return image.slice();
      },
      async write(_path: string, next: Uint8Array): Promise<void> {
        image = next.slice();
      },
    };
    const overwriteDisk = async (next: Uint8Array) => {
      image = next.slice();
    };
    const signal = new AbortController().signal;

    await createFat32Directory(deviceData, 'U1/sd.img', '/logs', overwriteDisk, signal);
    await importFat32File(
      deviceData,
      'U1/sd.img',
      '/logs/hello.txt',
      new TextEncoder().encode('fat32-ok'),
      overwriteDisk,
      signal,
    );
    const rootListing = await loadFat32Directory(deviceData, 'U1/sd.img', '/', signal);
    expect(rootListing.entries).toEqual([
      { name: 'logs', path: '/logs', kind: 'directory', size: 0 },
    ]);
    const exported = await exportFat32File(deviceData, 'U1/sd.img', '/logs/hello.txt', signal);
    expect(new TextDecoder().decode(exported)).toBe('fat32-ok');

    await removeFat32Entry(deviceData, 'U1/sd.img', '/logs', overwriteDisk, signal);
    expect((await loadFat32Directory(deviceData, 'U1/sd.img', '/', signal)).entries).toEqual([]);

    await importFat32File(
      deviceData,
      'U1/sd.img',
      '/temp.bin',
      Uint8Array.of(1, 2, 3),
      overwriteDisk,
      signal,
    );
    await reformatFat32Disk(FAT32_MIN_IMAGE_BYTES, overwriteDisk, signal);
    expect((await loadFat32Directory(deviceData, 'U1/sd.img', '/', signal)).entries).toEqual([]);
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
