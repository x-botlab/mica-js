import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  FAT32_MIN_IMAGE_BYTES,
  FAT32_SECTOR_SIZE,
  Fat32Error,
  exportFat32Zip,
  formatFat32Image,
  openFat32Volume,
  validateFat32Image,
} from './fat32.js';

function wrapInMbr(volume: Uint8Array, partitionStartLba = 2048): Uint8Array {
  const image = new Uint8Array(partitionStartLba * FAT32_SECTOR_SIZE + volume.byteLength);
  image[510] = 0x55;
  image[511] = 0xaa;
  const partOffset = 446;
  image[partOffset + 4] = 0x0c; // FAT32 LBA
  const sectorCount = volume.byteLength / FAT32_SECTOR_SIZE;
  const view = new DataView(image.buffer);
  view.setUint32(partOffset + 8, partitionStartLba, true);
  view.setUint32(partOffset + 12, sectorCount, true);
  image.set(volume, partitionStartLba * FAT32_SECTOR_SIZE);
  return image;
}

describe('FAT32 filesystem engine', () => {
  it('exports a ZIP with root files, Unicode paths and empty directories', () => {
    const volume = openFat32Volume(formatFat32Image(FAT32_MIN_IMAGE_BYTES));
    volume.mkdir('/日志');
    volume.mkdir('/日志/空目录');
    volume.writeFile('/日志/data.bin', Uint8Array.of(0, 255));
    volume.writeFile('/README.txt', Uint8Array.of(65));
    expect(unzipSync(exportFat32Zip(volume.toBytes()))).toEqual({
      '日志/': new Uint8Array(),
      '日志/空目录/': new Uint8Array(),
      '日志/data.bin': Uint8Array.of(0, 255),
      'README.txt': Uint8Array.of(65),
    });
  });

  it('formats a valid 36 MiB FAT32 volume and supports VFAT long names, nested dirs, and removal', () => {
    const formatted = formatFat32Image(FAT32_MIN_IMAGE_BYTES, { label: 'SDCARD' });
    expect(formatted.byteLength).toBe(FAT32_MIN_IMAGE_BYTES);
    expect(() => validateFat32Image(formatted)).not.toThrow();

    const volume = openFat32Volume(formatted);
    expect(volume.list('/')).toEqual([]);
    const initialStats = volume.stat();
    expect(initialStats.freeBytes).toBeGreaterThan(36_000_000);

    // 8.3 short file & long / Unicode filenames
    volume.writeFile('/BOOT.TXT', new TextEncoder().encode('hello'));
    volume.mkdir('/logs');
    volume.mkdir('/logs/2026-12-11');
    const longPayload = new Uint8Array(2048).map((_, idx) => idx & 0xff);
    volume.writeFile('/logs/2026-12-11/传感器采样日志-long-file-name.csv', longPayload);

    expect(volume.list('/')).toEqual([
      { name: 'logs', path: '/logs', kind: 'directory', size: 0 },
      { name: 'BOOT.TXT', path: '/BOOT.TXT', kind: 'file', size: 5 },
    ]);
    expect(new TextDecoder().decode(volume.readFile('/boot.txt'))).toBe('hello');
    expect(volume.readFile('/logs/2026-12-11/传感器采样日志-long-file-name.csv')).toEqual(
      longPayload,
    );

    // Overwriting an existing file replaces its bytes and size.
    volume.writeFile('/BOOT.TXT', new TextEncoder().encode('updated-boot'));
    expect(new TextDecoder().decode(volume.readFile('/BOOT.TXT'))).toBe('updated-boot');

    // Reopening from serialized bytes preserves all entries and stats.
    const reopened = openFat32Volume(volume.toBytes());
    expect(reopened.readFile('/logs/2026-12-11/传感器采样日志-long-file-name.csv')).toEqual(
      longPayload,
    );

    // Deleting a directory recursively frees its space.
    const usedBeforeDelete = reopened.stat().usedBytes;
    reopened.remove('/logs');
    expect(reopened.list('/')).toEqual([
      { name: 'BOOT.TXT', path: '/BOOT.TXT', kind: 'file', size: 12 },
    ]);
    expect(reopened.stat().usedBytes).toBeLessThan(usedBeforeDelete);
  });

  it('reads and updates single-partition MBR FAT32 images', () => {
    const mbrImage = wrapInMbr(formatFat32Image(FAT32_MIN_IMAGE_BYTES));
    expect(() => validateFat32Image(mbrImage)).not.toThrow();

    const volume = openFat32Volume(mbrImage);
    volume.writeFile('/config.json', new TextEncoder().encode('{"ok":true}'));
    const reloaded = openFat32Volume(volume.toBytes());
    expect(new TextDecoder().decode(reloaded.readFile('/config.json'))).toBe('{"ok":true}');
  });

  it('rejects unaligned, empty, or corrupted images with disk/invalid-filesystem', () => {
    expect(() => validateFat32Image(new Uint8Array(0))).toThrow('disk/invalid-filesystem');
    expect(() => validateFat32Image(new Uint8Array(513))).toThrow('disk/invalid-filesystem');
    expect(() => validateFat32Image(new Uint8Array(FAT32_MIN_IMAGE_BYTES))).toThrow(
      'disk/invalid-filesystem',
    );
    expect(() => formatFat32Image(FAT32_MIN_IMAGE_BYTES - 512)).toThrow('disk/invalid-filesystem');
    expect(() => formatFat32Image(FAT32_MIN_IMAGE_BYTES + 1)).toThrow('disk/invalid-filesystem');
  });

  it('rejects writes exceeding remaining volume capacity with disk/no-space without corrupting existing files', () => {
    const volume = openFat32Volume(formatFat32Image(FAT32_MIN_IMAGE_BYTES));
    volume.writeFile('/keep.txt', new TextEncoder().encode('safe'));
    const freeBytes = volume.stat().freeBytes;

    let caught: unknown;
    try {
      volume.writeFile('/too-big.bin', new Uint8Array(freeBytes + 1024));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Fat32Error);
    expect((caught as Fat32Error).code).toBe('disk/no-space');
    expect(new TextDecoder().decode(volume.readFile('/keep.txt'))).toBe('safe');
  });
});
