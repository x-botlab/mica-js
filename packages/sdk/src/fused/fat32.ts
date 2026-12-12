/**
 * FAT32 filesystem engine for `disk` properties (RFC 0029).
 *
 * Supports formatting blank FAT32 volumes, validating raw FAT32 volumes and single-partition MBR
 * images, and browsing/reading/writing/deleting files and directories with VFAT long filenames.
 */

import { zipSync } from 'fflate';

export const FAT32_SECTOR_SIZE = 512;
export const FAT32_MIN_CLUSTERS = 65525;
export const FAT32_MIN_IMAGE_BYTES = 37_748_736;

export type Fat32ErrorCode =
  | 'disk/invalid-filesystem'
  | 'disk/no-space'
  | 'disk/file-not-found'
  | 'disk/invalid-path'
  | 'disk/already-exists';

export class Fat32Error extends Error {
  readonly code: Fat32ErrorCode;

  constructor(code: Fat32ErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'Fat32Error';
    this.code = code;
  }
}

export interface Fat32Entry {
  readonly name: string;
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly size: number;
}

export interface Fat32Stats {
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly freeBytes: number;
  readonly clusterBytes: number;
}

export interface Fat32Volume {
  stat(): Fat32Stats;
  list(dirPath?: string): readonly Fat32Entry[];
  readFile(filePath: string): Uint8Array;
  writeFile(filePath: string, data: Uint8Array): void;
  mkdir(dirPath: string): void;
  remove(targetPath: string): void;
  toBytes(): Uint8Array;
}

interface ParsedLayout {
  readonly volumeOffset: number;
  readonly bytesPerSec: number;
  readonly secPerClus: number;
  readonly clusterBytes: number;
  readonly rsvdSecCnt: number;
  readonly numFats: number;
  readonly totSec32: number;
  readonly fatSz32: number;
  readonly rootClus: number;
  readonly fsInfoSec: number;
  readonly bkBootSec: number;
  readonly fatOffset: number;
  readonly dataOffset: number;
  readonly dataClusters: number;
}

interface RawDirEntry {
  readonly name: string;
  readonly shortName: string;
  readonly attr: number;
  readonly firstCluster: number;
  readonly size: number;
  readonly slots: readonly { readonly cluster: number; readonly offset: number }[];
}

const ATTR_READ_ONLY = 0x01;
const ATTR_VOLUME_ID = 0x08;
const ATTR_DIRECTORY = 0x10;
const ATTR_ARCHIVE = 0x20;
const ATTR_LFN = 0x0f;

const FAT_FREE = 0x00000000;
const FAT_EOC = 0x0fffffff;
const FAT_EOC_MIN = 0x0ffffff8;
const FAT_MASK = 0x0fffffff;

const LFN_OFFSETS = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30] as const;
const INVALID_NAME_CHARS = /[<>:"/\\|?*]/;
const SHORT_ALLOWED = /^[A-Z0-9$%'\-_@~`!(){}^#&]+$/;

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeAscii(bytes: Uint8Array, offset: number, text: string, length: number): void {
  for (let i = 0; i < length; i++) {
    bytes[offset + i] = i < text.length ? text.charCodeAt(i) & 0x7f : 0x20;
  }
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

function tryParseVbr(
  bytes: Uint8Array,
  volumeOffset: number,
  maxSectors: number,
): ParsedLayout | undefined {
  if (volumeOffset < 0 || volumeOffset + FAT32_SECTOR_SIZE > bytes.byteLength) return undefined;
  const jmp0 = bytes[volumeOffset]!;
  const jmp2 = bytes[volumeOffset + 2]!;
  if (!((jmp0 === 0xeb && jmp2 === 0x90) || jmp0 === 0xe9)) return undefined;
  if (bytes[volumeOffset + 510] !== 0x55 || bytes[volumeOffset + 511] !== 0xaa) return undefined;

  const bytesPerSec = readU16(bytes, volumeOffset + 11);
  if (bytesPerSec !== FAT32_SECTOR_SIZE) return undefined;
  const secPerClus = bytes[volumeOffset + 13]!;
  if (!isPowerOfTwo(secPerClus) || secPerClus > 128) return undefined;
  const rsvdSecCnt = readU16(bytes, volumeOffset + 14);
  if (rsvdSecCnt === 0) return undefined;
  const numFats = bytes[volumeOffset + 16]!;
  if (numFats !== 1 && numFats !== 2) return undefined;
  if (readU16(bytes, volumeOffset + 17) !== 0) return undefined; // rootEntCnt
  if (readU16(bytes, volumeOffset + 19) !== 0) return undefined; // totSec16
  if (readU16(bytes, volumeOffset + 22) !== 0) return undefined; // fatSz16

  const totSec32 = readU32(bytes, volumeOffset + 32);
  const fatSz32 = readU32(bytes, volumeOffset + 36);
  const rootClus = readU32(bytes, volumeOffset + 44);
  const fsInfoSec = readU16(bytes, volumeOffset + 48);
  const bkBootSec = readU16(bytes, volumeOffset + 50);

  if (totSec32 === 0 || totSec32 > maxSectors || fatSz32 === 0) return undefined;
  if (volumeOffset + totSec32 * FAT32_SECTOR_SIZE > bytes.byteLength) return undefined;

  const dataStartSec = rsvdSecCnt + numFats * fatSz32;
  if (dataStartSec >= totSec32) return undefined;
  const dataSectors = totSec32 - dataStartSec;
  const dataClusters = Math.floor(dataSectors / secPerClus);
  if (dataClusters < FAT32_MIN_CLUSTERS) return undefined;
  if (fatSz32 * (FAT32_SECTOR_SIZE / 4) < dataClusters + 2) return undefined;
  if (rootClus < 2 || rootClus >= dataClusters + 2) return undefined;
  if (fsInfoSec !== 0 && fsInfoSec !== 0xffff && fsInfoSec >= rsvdSecCnt) return undefined;

  return {
    volumeOffset,
    bytesPerSec,
    secPerClus,
    clusterBytes: bytesPerSec * secPerClus,
    rsvdSecCnt,
    numFats,
    totSec32,
    fatSz32,
    rootClus,
    fsInfoSec,
    bkBootSec,
    fatOffset: volumeOffset + rsvdSecCnt * bytesPerSec,
    dataOffset: volumeOffset + dataStartSec * bytesPerSec,
    dataClusters,
  };
}

function parseLayout(bytes: Uint8Array): ParsedLayout {
  if (bytes.byteLength === 0 || bytes.byteLength % FAT32_SECTOR_SIZE !== 0) {
    throw new Fat32Error(
      'disk/invalid-filesystem',
      'FAT32 image size must be a positive multiple of 512 bytes.',
    );
  }
  const totalSectors = bytes.byteLength / FAT32_SECTOR_SIZE;
  const direct = tryParseVbr(bytes, 0, totalSectors);
  if (direct !== undefined) return direct;

  if (bytes[510] === 0x55 && bytes[511] === 0xaa) {
    const partitions: ParsedLayout[] = [];
    for (let i = 0; i < 4; i++) {
      const entry = 446 + i * 16;
      const partType = bytes[entry + 4]!;
      if (partType !== 0x0b && partType !== 0x0c) continue;
      const lbaStart = readU32(bytes, entry + 8);
      const lbaCount = readU32(bytes, entry + 12);
      if (lbaStart === 0 || lbaCount === 0 || lbaStart + lbaCount > totalSectors) {
        throw new Fat32Error('disk/invalid-filesystem', 'MBR FAT32 partition exceeds image size.');
      }
      const parsed = tryParseVbr(bytes, lbaStart * FAT32_SECTOR_SIZE, lbaCount);
      if (parsed !== undefined) partitions.push(parsed);
    }
    if (partitions.length === 1) return partitions[0]!;
  }

  throw new Fat32Error(
    'disk/invalid-filesystem',
    'Image is not a valid FAT32 volume or single-partition MBR FAT32 image.',
  );
}

/** Validates that `bytes` is a 512-byte sector-aligned FAT32 image or MBR single-FAT32 image. */
export function validateFat32Image(bytes: Uint8Array): void {
  parseLayout(bytes);
}

function chooseSectorsPerCluster(totalSectors: number): number {
  if (totalSectors <= 532_480) return 1;
  if (totalSectors <= 16_777_216) return 8;
  if (totalSectors <= 33_554_432) return 16;
  return 32;
}

/** Formats an empty FAT32 volume of `byteLength` bytes (minimum 36 MiB, 512-byte aligned). */
export function formatFat32Image(
  byteLength: number,
  options?: { readonly label?: string },
): Uint8Array {
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < FAT32_MIN_IMAGE_BYTES ||
    byteLength % FAT32_SECTOR_SIZE !== 0
  ) {
    throw new Fat32Error(
      'disk/invalid-filesystem',
      `FAT32 image size must be a 512-byte multiple of at least ${FAT32_MIN_IMAGE_BYTES} bytes.`,
    );
  }
  const totSec32 = byteLength / FAT32_SECTOR_SIZE;
  const secPerClus = chooseSectorsPerCluster(totSec32);
  const rsvdSecCnt = 32;
  const numFats = 2;

  let fatSz32 = 1;
  let dataClusters = 0;
  for (let i = 0; i < 16; i++) {
    const dataSectors = totSec32 - rsvdSecCnt - numFats * fatSz32;
    dataClusters = Math.floor(dataSectors / secPerClus);
    const needed = Math.ceil((dataClusters + 2) / 128);
    if (needed === fatSz32) break;
    fatSz32 = needed;
  }
  if (dataClusters < FAT32_MIN_CLUSTERS) {
    throw new Fat32Error(
      'disk/invalid-filesystem',
      'Image size is too small to allocate 65525 FAT32 clusters.',
    );
  }

  const bytes = new Uint8Array(byteLength);
  const rawLabel = (options?.label ?? 'NO NAME')
    .toUpperCase()
    .replace(/[^A-Z0-9$%'\-_@~`!(){}^#& ]/g, '_')
    .slice(0, 11);

  const writeVbrAt = (offset: number) => {
    bytes[offset] = 0xeb;
    bytes[offset + 1] = 0x58;
    bytes[offset + 2] = 0x90;
    writeAscii(bytes, offset + 3, 'MSWIN4.1', 8);
    writeU16(bytes, offset + 11, FAT32_SECTOR_SIZE);
    bytes[offset + 13] = secPerClus;
    writeU16(bytes, offset + 14, rsvdSecCnt);
    bytes[offset + 16] = numFats;
    writeU16(bytes, offset + 17, 0);
    writeU16(bytes, offset + 19, 0);
    bytes[offset + 21] = 0xf8;
    writeU16(bytes, offset + 22, 0);
    writeU16(bytes, offset + 24, 63);
    writeU16(bytes, offset + 26, 255);
    writeU32(bytes, offset + 28, 0);
    writeU32(bytes, offset + 32, totSec32);
    writeU32(bytes, offset + 36, fatSz32);
    writeU16(bytes, offset + 40, 0);
    writeU16(bytes, offset + 42, 0);
    writeU32(bytes, offset + 44, 2);
    writeU16(bytes, offset + 48, 1);
    writeU16(bytes, offset + 50, 6);
    bytes[offset + 64] = 0x80;
    bytes[offset + 66] = 0x29;
    writeU32(bytes, offset + 67, 0x12345678);
    writeAscii(bytes, offset + 71, rawLabel, 11);
    writeAscii(bytes, offset + 82, 'FAT32   ', 8);
    bytes[offset + 510] = 0x55;
    bytes[offset + 511] = 0xaa;
  };

  const writeFsInfoAt = (offset: number) => {
    writeU32(bytes, offset, 0x41615252);
    writeU32(bytes, offset + 484, 0x61417272);
    writeU32(bytes, offset + 488, dataClusters - 1);
    writeU32(bytes, offset + 492, 3);
    writeU32(bytes, offset + 508, 0xaa550000);
  };

  writeVbrAt(0);
  writeFsInfoAt(FAT32_SECTOR_SIZE);
  writeVbrAt(6 * FAT32_SECTOR_SIZE);
  writeFsInfoAt(7 * FAT32_SECTOR_SIZE);

  for (let fat = 0; fat < numFats; fat++) {
    const fatOffset = (rsvdSecCnt + fat * fatSz32) * FAT32_SECTOR_SIZE;
    writeU32(bytes, fatOffset, 0x0ffffff8);
    writeU32(bytes, fatOffset + 4, FAT_EOC);
    writeU32(bytes, fatOffset + 8, FAT_EOC);
  }

  return bytes;
}

function lfnChecksum(shortBytes: Uint8Array, offset: number): number {
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum = (((sum & 1) !== 0 ? 0x80 : 0) + (sum >>> 1) + shortBytes[offset + i]!) & 0xff;
  }
  return sum;
}

function decodeShortName(bytes: Uint8Array, offset: number): string {
  const baseBytes = bytes.slice(offset, offset + 8);
  if (baseBytes[0] === 0x05) baseBytes[0] = 0xe5;
  const extBytes = bytes.slice(offset + 8, offset + 11);
  let base = '';
  for (let i = 0; i < 8; i++) base += String.fromCharCode(baseBytes[i]!);
  base = base.replace(/ +$/, '');
  let ext = '';
  for (let i = 0; i < 3; i++) ext += String.fromCharCode(extBytes[i]!);
  ext = ext.replace(/ +$/, '');
  const ntRes = bytes[offset + 12]!;
  if ((ntRes & 0x08) !== 0) base = base.toLowerCase();
  if ((ntRes & 0x10) !== 0) ext = ext.toLowerCase();
  return ext.length > 0 ? `${base}.${ext}` : base;
}

function decodeLfnFragment(bytes: Uint8Array, offset: number): string {
  let text = '';
  for (const pos of LFN_OFFSETS) {
    const code = readU16(bytes, offset + pos);
    if (code === 0x0000 || code === 0xffff) break;
    text += String.fromCharCode(code);
  }
  return text;
}

function validateFileName(name: string): void {
  if (
    name === '' ||
    name === '.' ||
    name === '..' ||
    name.length > 255 ||
    INVALID_NAME_CHARS.test(name) ||
    name.endsWith(' ') ||
    name.endsWith('.')
  ) {
    throw new Fat32Error('disk/invalid-path', `Invalid FAT32 entry name "${name}".`);
  }
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 0x20) {
      throw new Fat32Error('disk/invalid-path', `Invalid control character in "${name}".`);
    }
  }
}

function splitPath(rawPath: string, allowRoot: boolean): readonly string[] {
  if (rawPath.includes('\\') || rawPath.includes('\0')) {
    throw new Fat32Error('disk/invalid-path', `Invalid path "${rawPath}".`);
  }
  const trimmed = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '') {
    if (allowRoot) return [];
    throw new Fat32Error('disk/invalid-path', 'Path must reference a file or directory.');
  }
  if (rawPath.includes('//')) {
    throw new Fat32Error('disk/invalid-path', `Empty segment in path "${rawPath}".`);
  }
  const parts = trimmed.split('/');
  for (const part of parts) validateFileName(part);
  return parts;
}

function joinPath(segments: readonly string[]): string {
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

function encodeShortRecordName(
  name: string,
  existingShortNames: ReadonlySet<string>,
): { readonly shortBytes: Uint8Array; readonly needsLfn: boolean } {
  const upper = name.toUpperCase();
  const dot = upper.lastIndexOf('.');
  const rawBase = dot > 0 ? upper.slice(0, dot) : upper;
  const rawExt = dot > 0 ? upper.slice(dot + 1) : '';
  const exact83 =
    name === upper &&
    rawBase.length >= 1 &&
    rawBase.length <= 8 &&
    rawExt.length <= 3 &&
    SHORT_ALLOWED.test(rawBase) &&
    (rawExt === '' || SHORT_ALLOWED.test(rawExt)) &&
    !upper.slice(0, dot > 0 ? dot : upper.length).includes('.');

  const out = new Uint8Array(11).fill(0x20);
  if (exact83) {
    for (let i = 0; i < rawBase.length; i++) out[i] = rawBase.charCodeAt(i);
    for (let i = 0; i < rawExt.length; i++) out[8 + i] = rawExt.charCodeAt(i);
    const key = String.fromCharCode(...out);
    if (!existingShortNames.has(key)) {
      return { shortBytes: out, needsLfn: false };
    }
  }

  const sanitize = (text: string) =>
    [...text]
      .map((ch) => (/[A-Z0-9$%'\-_@~`!(){}^#&]/.test(ch) ? ch : '_'))
      .join('')
      .replace(/^_+/, '');
  const cleanBase = sanitize(rawBase.replace(/\./g, '')) || 'FILE';
  const cleanExt = sanitize(rawExt).slice(0, 3);

  for (let n = 1; n <= 999_999; n++) {
    const suffix = `~${n}`;
    const prefix = cleanBase.slice(0, Math.max(1, 8 - suffix.length));
    const base = `${prefix}${suffix}`;
    out.fill(0x20);
    for (let i = 0; i < base.length; i++) out[i] = base.charCodeAt(i);
    for (let i = 0; i < cleanExt.length; i++) out[8 + i] = cleanExt.charCodeAt(i);
    const key = String.fromCharCode(...out);
    if (!existingShortNames.has(key)) {
      return { shortBytes: out, needsLfn: true };
    }
  }
  throw new Fat32Error('disk/no-space', `Cannot generate unique 8.3 name for "${name}".`);
}

function buildEntryRecords(
  name: string,
  attr: number,
  firstCluster: number,
  size: number,
  existingShortNames: ReadonlySet<string>,
): Uint8Array[] {
  const { shortBytes, needsLfn } = encodeShortRecordName(name, existingShortNames);
  const checksum = lfnChecksum(shortBytes, 0);
  const records: Uint8Array[] = [];

  if (needsLfn) {
    const lfnCount = Math.ceil(name.length / 13);
    for (let seq = lfnCount; seq >= 1; seq--) {
      const rec = new Uint8Array(32).fill(0xff);
      rec[0] = seq === lfnCount ? seq | 0x40 : seq;
      rec[11] = ATTR_LFN;
      rec[12] = 0;
      rec[13] = checksum;
      rec[26] = 0;
      rec[27] = 0;
      const start = (seq - 1) * 13;
      for (let j = 0; j < 13; j++) {
        const pos = LFN_OFFSETS[j]!;
        const idx = start + j;
        if (idx < name.length) {
          writeU16(rec, pos, name.charCodeAt(idx));
        } else if (idx === name.length) {
          writeU16(rec, pos, 0x0000);
        }
      }
      records.push(rec);
    }
  }

  const shortRec = new Uint8Array(32);
  shortRec.set(shortBytes, 0);
  shortRec[11] = attr;
  writeU16(shortRec, 20, (firstCluster >>> 16) & 0xffff);
  writeU16(shortRec, 26, firstCluster & 0xffff);
  writeU32(shortRec, 28, size >>> 0);
  records.push(shortRec);
  return records;
}

class Fat32VolumeImpl implements Fat32Volume {
  private readonly bytes: Uint8Array;
  private readonly layout: ParsedLayout;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes.slice();
    this.layout = parseLayout(this.bytes);
  }

  private isValidCluster(cluster: number): boolean {
    return cluster >= 2 && cluster < this.layout.dataClusters + 2;
  }

  private clusterOffset(cluster: number): number {
    return this.layout.dataOffset + (cluster - 2) * this.layout.clusterBytes;
  }

  private readFat(cluster: number): number {
    return readU32(this.bytes, this.layout.fatOffset + cluster * 4) & FAT_MASK;
  }

  private writeFat(cluster: number, value: number): void {
    const masked = value & FAT_MASK;
    const fatStride = this.layout.fatSz32 * this.layout.bytesPerSec;
    for (let fat = 0; fat < this.layout.numFats; fat++) {
      const offset = this.layout.fatOffset + fat * fatStride + cluster * 4;
      const high = readU32(this.bytes, offset) & ~FAT_MASK;
      writeU32(this.bytes, offset, high | masked);
    }
  }

  private getChain(startCluster: number): number[] {
    if (startCluster === 0) return [];
    const chain: number[] = [];
    const seen = new Set<number>();
    let current = startCluster;
    while (this.isValidCluster(current)) {
      if (seen.has(current)) {
        throw new Fat32Error('disk/invalid-filesystem', 'FAT32 cluster chain contains a cycle.');
      }
      seen.add(current);
      chain.push(current);
      const next = this.readFat(current);
      if (next >= FAT_EOC_MIN) return chain;
      if (next === FAT_FREE || !this.isValidCluster(next)) {
        throw new Fat32Error('disk/invalid-filesystem', 'FAT32 cluster chain is truncated.');
      }
      current = next;
    }
    throw new Fat32Error('disk/invalid-filesystem', 'FAT32 cluster index is out of range.');
  }

  private countFreeClusters(): number {
    let free = 0;
    for (let cluster = 2; cluster < this.layout.dataClusters + 2; cluster++) {
      if (this.readFat(cluster) === FAT_FREE) free++;
    }
    return free;
  }

  private allocateClusters(count: number, startFrom = 3): number[] {
    if (count === 0) return [];
    const allocated: number[] = [];
    const maxCluster = this.layout.dataClusters + 2;
    for (let pass = 0; pass < 2 && allocated.length < count; pass++) {
      const begin = pass === 0 ? Math.max(2, startFrom) : 2;
      const end = pass === 0 ? maxCluster : Math.max(2, startFrom);
      for (let cluster = begin; cluster < end && allocated.length < count; cluster++) {
        if (this.readFat(cluster) === FAT_FREE) {
          allocated.push(cluster);
        }
      }
    }
    if (allocated.length < count) {
      throw new Fat32Error('disk/no-space', 'Insufficient free clusters on FAT32 volume.');
    }
    for (let i = 0; i < allocated.length; i++) {
      const next = i + 1 < allocated.length ? allocated[i + 1]! : FAT_EOC;
      this.writeFat(allocated[i]!, next);
      this.bytes.fill(
        0,
        this.clusterOffset(allocated[i]!),
        this.clusterOffset(allocated[i]!) + this.layout.clusterBytes,
      );
    }
    return allocated;
  }

  private freeChain(startCluster: number): void {
    if (startCluster === 0) return;
    const chain = this.getChain(startCluster);
    for (const cluster of chain) {
      this.writeFat(cluster, FAT_FREE);
    }
  }

  private syncFsInfo(): void {
    if (this.layout.fsInfoSec === 0 || this.layout.fsInfoSec === 0xffff) return;
    const freeCount = this.countFreeClusters();
    let nextFree = 0xffffffff;
    for (let c = 2; c < this.layout.dataClusters + 2; c++) {
      if (this.readFat(c) === FAT_FREE) {
        nextFree = c;
        break;
      }
    }
    const updateAt = (sector: number) => {
      const offset = this.layout.volumeOffset + sector * this.layout.bytesPerSec;
      if (offset + FAT32_SECTOR_SIZE > this.bytes.byteLength) return;
      if (readU32(this.bytes, offset) !== 0x41615252) return;
      if (readU32(this.bytes, offset + 484) !== 0x61417272) return;
      writeU32(this.bytes, offset + 488, freeCount);
      writeU32(this.bytes, offset + 492, nextFree);
    };
    updateAt(this.layout.fsInfoSec);
    if (this.layout.bkBootSec > 0 && this.layout.bkBootSec + 1 < this.layout.rsvdSecCnt) {
      updateAt(this.layout.bkBootSec + 1);
    }
  }

  private readDirectory(dirCluster: number): {
    readonly entries: RawDirEntry[];
    readonly shortKeys: Set<string>;
    readonly chain: number[];
  } {
    const chain = this.getChain(dirCluster);
    const entries: RawDirEntry[] = [];
    const shortKeys = new Set<string>();
    let lfnStack: {
      readonly order: number;
      readonly checksum: number;
      readonly text: string;
      readonly slot: { readonly cluster: number; readonly offset: number };
    }[] = [];

    for (const cluster of chain) {
      const base = this.clusterOffset(cluster);
      for (let slotOffset = 0; slotOffset < this.layout.clusterBytes; slotOffset += 32) {
        const off = base + slotOffset;
        const first = this.bytes[off]!;
        if (first === 0x00) {
          return { entries, shortKeys, chain };
        }
        if (first === 0xe5) {
          lfnStack = [];
          continue;
        }
        const attr = this.bytes[off + 11]!;
        if (attr === ATTR_LFN) {
          const orderByte = first;
          const seq = orderByte & 0x1f;
          const isLast = (orderByte & 0x40) !== 0;
          const checksum = this.bytes[off + 13]!;
          const text = decodeLfnFragment(this.bytes, off);
          const item = { order: seq, checksum, text, slot: { cluster, offset: slotOffset } };
          if (isLast) {
            lfnStack = [item];
          } else if (
            lfnStack.length > 0 &&
            lfnStack.at(-1)!.order === seq + 1 &&
            lfnStack[0]!.checksum === checksum
          ) {
            lfnStack.push(item);
          } else {
            lfnStack = [];
          }
          continue;
        }
        if ((attr & ATTR_VOLUME_ID) !== 0) {
          lfnStack = [];
          continue;
        }

        const shortKey = String.fromCharCode(...this.bytes.subarray(off, off + 11));
        shortKeys.add(shortKey);
        const shortName = decodeShortName(this.bytes, off);
        let name = shortName;
        const slots: { readonly cluster: number; readonly offset: number }[] = [];

        if (
          lfnStack.length > 0 &&
          lfnStack.at(-1)!.order === 1 &&
          lfnStack[0]!.checksum === lfnChecksum(this.bytes, off)
        ) {
          name = lfnStack
            .slice()
            .reverse()
            .map((part) => part.text)
            .join('');
          for (const part of lfnStack) slots.push(part.slot);
        }
        lfnStack = [];
        slots.push({ cluster, offset: slotOffset });

        if (shortName === '.' || shortName === '..') continue;
        const clusterHi = readU16(this.bytes, off + 20);
        const clusterLo = readU16(this.bytes, off + 26);
        const firstCluster = ((clusterHi << 16) | clusterLo) >>> 0;
        const size = readU32(this.bytes, off + 28);
        entries.push({ name, shortName, attr, firstCluster, size, slots });
      }
    }
    return { entries, shortKeys, chain };
  }

  private resolveDirectory(segments: readonly string[]): number {
    let cluster = this.layout.rootClus;
    for (const seg of segments) {
      const { entries } = this.readDirectory(cluster);
      const match = entries.find((entry) => entry.name.toLowerCase() === seg.toLowerCase());
      if (match === undefined || (match.attr & ATTR_DIRECTORY) === 0) {
        throw new Fat32Error('disk/file-not-found', `Directory "${seg}" not found.`);
      }
      cluster = match.firstCluster === 0 ? this.layout.rootClus : match.firstCluster;
    }
    return cluster;
  }

  private countRequiredNewDirClusters(dirCluster: number, recordCount: number): number {
    const chain = this.getChain(dirCluster);
    const slotsPerCluster = this.layout.clusterBytes / 32;
    let run = 0;
    for (const cluster of chain) {
      const base = this.clusterOffset(cluster);
      for (let i = 0; i < slotsPerCluster; i++) {
        const first = this.bytes[base + i * 32]!;
        if (first === 0x00 || first === 0xe5) {
          run++;
          if (run >= recordCount) return 0;
        } else {
          run = 0;
        }
      }
    }
    const remainingNeeded = recordCount - run;
    return Math.ceil(remainingNeeded / slotsPerCluster);
  }

  private appendDirectoryRecords(dirCluster: number, records: readonly Uint8Array[]): void {
    const chain = this.getChain(dirCluster);
    const slotsPerCluster = this.layout.clusterBytes / 32;
    const freeSlots: { readonly cluster: number; readonly offset: number }[] = [];
    for (const cluster of chain) {
      const base = this.clusterOffset(cluster);
      for (let i = 0; i < slotsPerCluster; i++) {
        const offset = i * 32;
        const first = this.bytes[base + offset]!;
        if (first === 0x00 || first === 0xe5) {
          freeSlots.push({ cluster, offset });
          if (freeSlots.length === records.length) break;
        } else {
          freeSlots.length = 0;
        }
      }
      if (freeSlots.length === records.length) break;
    }

    while (freeSlots.length < records.length) {
      const extra = this.allocateClusters(1)[0]!;
      const last = chain.at(-1);
      if (last !== undefined) this.writeFat(last, extra);
      chain.push(extra);
      for (let i = 0; i < slotsPerCluster && freeSlots.length < records.length; i++) {
        freeSlots.push({ cluster: extra, offset: i * 32 });
      }
    }

    for (let i = 0; i < records.length; i++) {
      const slot = freeSlots[i]!;
      this.bytes.set(records[i]!, this.clusterOffset(slot.cluster) + slot.offset);
    }
  }

  stat(): Fat32Stats {
    const freeClusters = this.countFreeClusters();
    const totalBytes = this.layout.dataClusters * this.layout.clusterBytes;
    const freeBytes = freeClusters * this.layout.clusterBytes;
    return {
      totalBytes,
      usedBytes: totalBytes - freeBytes,
      freeBytes,
      clusterBytes: this.layout.clusterBytes,
    };
  }

  list(dirPath = '/'): readonly Fat32Entry[] {
    const segments = splitPath(dirPath, true);
    const cluster = this.resolveDirectory(segments);
    const { entries } = this.readDirectory(cluster);
    const prefix = segments.length === 0 ? '' : `/${segments.join('/')}`;
    return entries
      .map((entry): Fat32Entry => ({
        name: entry.name,
        path: `${prefix}/${entry.name}`,
        kind: (entry.attr & ATTR_DIRECTORY) !== 0 ? 'directory' : 'file',
        size: (entry.attr & ATTR_DIRECTORY) !== 0 ? 0 : entry.size,
      }))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  readFile(filePath: string): Uint8Array {
    const segments = splitPath(filePath, false);
    const parentCluster = this.resolveDirectory(segments.slice(0, -1));
    const fileName = segments.at(-1)!;
    const { entries } = this.readDirectory(parentCluster);
    const entry = entries.find((item) => item.name.toLowerCase() === fileName.toLowerCase());
    if (entry === undefined || (entry.attr & ATTR_DIRECTORY) !== 0) {
      throw new Fat32Error('disk/file-not-found', `File "${filePath}" not found.`);
    }
    return this.readEntry(entry, filePath);
  }

  exportZip(): Uint8Array {
    const files: Record<string, Uint8Array> = Object.create(null);
    const pending = [{ cluster: this.layout.rootClus, prefix: '' }];
    const visited = new Set<number>();
    let remaining = this.bytes.length;
    let count = 0;
    while (pending.length) {
      const { cluster, prefix } = pending.pop()!;
      if (visited.has(cluster)) {
        throw new Fat32Error('disk/invalid-filesystem', 'Repeated FAT32 directory cluster.');
      }
      visited.add(cluster);
      for (const entry of this.readDirectory(cluster).entries) {
        validateFileName(entry.name);
        const directory = (entry.attr & ATTR_DIRECTORY) !== 0;
        const path = prefix + entry.name + (directory ? '/' : '');
        if (++count > 65535) throw new Error('文件和目录数量超过 ZIP 格式上限');
        if (Object.hasOwn(files, path) || (!directory && entry.size > remaining)) {
          throw new Fat32Error('disk/invalid-filesystem', `Invalid archive entry: ${path}`);
        }
        if (directory) {
          files[path] = new Uint8Array();
          pending.push({ cluster: entry.firstCluster, prefix: path });
        } else {
          remaining -= entry.size;
          files[path] = this.readEntry(entry, path);
        }
      }
    }
    return zipSync(files, { level: 1 });
  }

  private readEntry(entry: RawDirEntry, filePath: string): Uint8Array {
    const result = new Uint8Array(entry.size);
    if (entry.size === 0 || entry.firstCluster === 0) return result;
    const chain = this.getChain(entry.firstCluster);
    let copied = 0;
    for (const cluster of chain) {
      if (copied >= entry.size) break;
      const chunk = Math.min(this.layout.clusterBytes, entry.size - copied);
      const offset = this.clusterOffset(cluster);
      result.set(this.bytes.subarray(offset, offset + chunk), copied);
      copied += chunk;
    }
    if (copied < entry.size) {
      throw new Fat32Error('disk/invalid-filesystem', `File "${filePath}" cluster chain is short.`);
    }
    return result;
  }

  writeFile(filePath: string, data: Uint8Array): void {
    const segments = splitPath(filePath, false);
    const parentCluster = this.resolveDirectory(segments.slice(0, -1));
    const fileName = segments.at(-1)!;
    const { entries, shortKeys } = this.readDirectory(parentCluster);
    const existing = entries.find((item) => item.name.toLowerCase() === fileName.toLowerCase());
    if (existing !== undefined && (existing.attr & ATTR_DIRECTORY) !== 0) {
      throw new Fat32Error('disk/already-exists', `Directory "${filePath}" already exists.`);
    }

    const newDataClusters =
      data.byteLength === 0 ? 0 : Math.ceil(data.byteLength / this.layout.clusterBytes);
    const oldDataClusters = existing ? this.getChain(existing.firstCluster).length : 0;
    const records =
      existing === undefined
        ? buildEntryRecords(fileName, ATTR_ARCHIVE, 0, data.byteLength, shortKeys)
        : undefined;
    const extraDirClusters =
      records === undefined ? 0 : this.countRequiredNewDirClusters(parentCluster, records.length);

    const freeClusters = this.countFreeClusters();
    if (newDataClusters - oldDataClusters + extraDirClusters > freeClusters) {
      throw new Fat32Error('disk/no-space', `Insufficient space to write "${filePath}".`);
    }

    if (existing !== undefined) {
      this.freeChain(existing.firstCluster);
    }
    const chain = this.allocateClusters(newDataClusters);
    for (let i = 0; i < chain.length; i++) {
      const start = i * this.layout.clusterBytes;
      const end = Math.min(data.byteLength, start + this.layout.clusterBytes);
      this.bytes.set(data.subarray(start, end), this.clusterOffset(chain[i]!));
    }
    const firstCluster = chain[0] ?? 0;

    if (existing !== undefined) {
      const shortSlot = existing.slots.at(-1)!;
      const off = this.clusterOffset(shortSlot.cluster) + shortSlot.offset;
      writeU16(this.bytes, off + 20, (firstCluster >>> 16) & 0xffff);
      writeU16(this.bytes, off + 26, firstCluster & 0xffff);
      writeU32(this.bytes, off + 28, data.byteLength >>> 0);
    } else {
      const shortRec = records!.at(-1)!;
      writeU16(shortRec, 20, (firstCluster >>> 16) & 0xffff);
      writeU16(shortRec, 26, firstCluster & 0xffff);
      this.appendDirectoryRecords(parentCluster, records!);
    }
    this.syncFsInfo();
  }

  mkdir(dirPath: string): void {
    const segments = splitPath(dirPath, false);
    const parentCluster = this.resolveDirectory(segments.slice(0, -1));
    const dirName = segments.at(-1)!;
    const { entries, shortKeys } = this.readDirectory(parentCluster);
    if (entries.some((item) => item.name.toLowerCase() === dirName.toLowerCase())) {
      throw new Fat32Error('disk/already-exists', `Entry "${dirPath}" already exists.`);
    }

    const records = buildEntryRecords(dirName, ATTR_DIRECTORY, 0, 0, shortKeys);
    const extraDirClusters = this.countRequiredNewDirClusters(parentCluster, records.length);
    if (1 + extraDirClusters > this.countFreeClusters()) {
      throw new Fat32Error('disk/no-space', `Insufficient space to create directory "${dirPath}".`);
    }

    const [dirCluster] = this.allocateClusters(1);
    const dotCluster = dirCluster!;
    const dotDotCluster = parentCluster === this.layout.rootClus ? 0 : parentCluster;
    const base = this.clusterOffset(dotCluster);

    const writeSpecial = (offset: number, label: string, cluster: number) => {
      writeAscii(this.bytes, offset, label, 11);
      this.bytes[offset + 11] = ATTR_DIRECTORY | (ATTR_READ_ONLY & 0);
      writeU16(this.bytes, offset + 20, (cluster >>> 16) & 0xffff);
      writeU16(this.bytes, offset + 26, cluster & 0xffff);
    };
    writeSpecial(base, '.', dotCluster);
    writeSpecial(base + 32, '..', dotDotCluster);

    const shortRec = records.at(-1)!;
    writeU16(shortRec, 20, (dotCluster >>> 16) & 0xffff);
    writeU16(shortRec, 26, dotCluster & 0xffff);
    this.appendDirectoryRecords(parentCluster, records);
    this.syncFsInfo();
  }

  remove(targetPath: string): void {
    const segments = splitPath(targetPath, false);
    const parentCluster = this.resolveDirectory(segments.slice(0, -1));
    const targetName = segments.at(-1)!;
    const { entries } = this.readDirectory(parentCluster);
    const entry = entries.find((item) => item.name.toLowerCase() === targetName.toLowerCase());
    if (entry === undefined) {
      throw new Fat32Error('disk/file-not-found', `Entry "${targetPath}" not found.`);
    }

    if ((entry.attr & ATTR_DIRECTORY) !== 0) {
      const subDir = entry.firstCluster === 0 ? this.layout.rootClus : entry.firstCluster;
      for (const child of this.readDirectory(subDir).entries) {
        this.remove(joinPath([...segments, child.name]));
      }
    }

    this.freeChain(entry.firstCluster);
    for (const slot of entry.slots) {
      this.bytes[this.clusterOffset(slot.cluster) + slot.offset] = 0xe5;
    }
    this.syncFsInfo();
  }

  toBytes(): Uint8Array {
    return this.bytes.slice();
  }
}

/** Packs the whole volume as a ZIP with relative paths, including empty directories. */
export function exportFat32Zip(bytes: Uint8Array): Uint8Array {
  return new Fat32VolumeImpl(bytes).exportZip();
}

/** Opens an existing FAT32 disk image (raw volume or single-partition MBR) on an isolated copy. */
export function openFat32Volume(bytes: Uint8Array): Fat32Volume {
  return new Fat32VolumeImpl(bytes);
}
