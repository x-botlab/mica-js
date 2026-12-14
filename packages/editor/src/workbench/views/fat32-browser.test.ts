import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FAT32_MIN_IMAGE_BYTES, formatFat32Image, openFat32Volume } from '@mica-js/sdk/fused';
import { bindFat32Drop, Fat32BrowserPopover, importFat32Files } from './fat32-browser';

describe('FAT32 browser', () => {
  it('keeps navigation but hides disk and directory writes while running', () => {
    const html = renderToStaticMarkup(
      createElement(Fat32BrowserPopover, {
        id: 'disk',
        anchor: { current: null },
        open: true,
        onClose: vi.fn(),
        title: '外置存储卡',
        diskPath: 'U1/sd.img',
        maxBytes: FAT32_MIN_IMAGE_BYTES,
        deviceData: { read: vi.fn(), write: vi.fn() },
        disabled: true,
        overwriteDisk: vi.fn(),
        onError: vi.fn(),
      }),
    );
    expect(html).toContain('外置存储卡');
    expect(html).toContain('只读');
    expect(html).toContain('刷新目录');
    expect(html).toContain('磁盘更多操作');
    expect(html).not.toMatch(/导入文件|新建目录|type="file"/);
  });

  it.each([true, false])('isolates drag events from whole-disk uploads (writable: %s)', (write) => {
    const root = Object.assign(new EventTarget(), {
      classList: { toggle: vi.fn(), remove: vi.fn() },
      contains: () => false,
    }) as unknown as HTMLElement;
    const files = [new File(['data'], 'log.txt')];
    const importFiles = vi.fn();
    const unbind = bindFat32Drop(root, write ? importFiles : undefined);
    const dataTransfer = { files, types: ['Files'], dropEffect: '' };
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        dataTransfer,
      });
      const stop = vi.spyOn(event, 'stopPropagation');
      root.dispatchEvent(event);
      expect(stop).toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
    }
    expect(dataTransfer.dropEffect).toBe(write ? 'copy' : 'none');
    expect(importFiles.mock.calls).toEqual(write ? [[files]] : []);
    unbind();
  });

  it('commits a batch to the current directory once and never commits a partial batch', async () => {
    const volume = openFat32Volume(formatFat32Image(FAT32_MIN_IMAGE_BYTES));
    volume.mkdir('/logs');
    volume.writeFile('/a.txt', Uint8Array.of(1));
    const read = vi.fn(async () => volume.toBytes());
    const overwrite = vi.fn<(bytes: Uint8Array) => Promise<void>>().mockResolvedValue(undefined);
    const signal = new AbortController().signal;
    const files = [new File(['first'], 'a.txt'), new File(['second'], 'b.txt')];
    await importFat32Files({ read }, 'U1/sd.img', '/logs', files, overwrite, signal);
    expect(read).toHaveBeenCalledTimes(1);
    expect(overwrite).toHaveBeenCalledTimes(1);
    const result = openFat32Volume(overwrite.mock.calls[0]![0]);
    expect(result.readFile('/a.txt')).toEqual(Uint8Array.of(1));
    expect(new TextDecoder().decode(result.readFile('/logs/a.txt'))).toBe('first');
    expect(new TextDecoder().decode(result.readFile('/logs/b.txt'))).toBe('second');

    files.push(new File([], 'bad/name'));
    await expect(
      importFat32Files({ read }, 'U1/sd.img', '/logs', files, overwrite, signal),
    ).rejects.toThrow('disk/invalid-path');
    expect(overwrite).toHaveBeenCalledTimes(1);
  });
});
