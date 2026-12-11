import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceRegistry } from '@mica-js/document/fused';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import { readDirectoryPackage } from '../fused/node.js';
import { releaseIntegrity } from '../fused/package.js';
import { discoverDevicePreview, readDevicePreview } from '../view3d/index.js';
import { buildDevice } from './unified-build.js';
import { createRelease } from './unified-package.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mica-preview-'));
  roots.push(root);
  await mkdir(join(root, 'src'));
  const manifest = {
    publisher: 'test',
    name: 'preview',
    version: '1.0.0',
    displayName: 'Preview test',
    engines: { mica: '^1.0.0' },
    entries: { view3d: 'view3d.js' },
  };
  const source = `export function create(ctx) {
    ctx.addBody({ id: 'raised', kind: 'fixed', pose: {
      positionMm: [30, 20, 0], orientation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
    }});
    const geometry = { verticesMm: [[0,0,0], [10,0,0], [0,10,0]], triangles: [0,1,2] };
    ctx.addMesh({ id: 'mark', ...geometry, color: '#ffffff', uvs: [[0,0], [1,0], [0,1]],
      texture: { data: new Uint8Array([255,0,0,255, 0,255,0,255]), width: 2, height: 1, format: 'rgba' },
    });
    ctx.addMesh({ id: 'arm', ...geometry, color: '#0066ff', body: 'raised' });
    return { initialize() { throw new Error('simulation ran') } };
  }`;
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(root, 'src', 'view3d.js'), source);
  const outDir = join(root, 'dist');
  return {
    root,
    manifest,
    outDir,
    build: () => buildDevice({ root, manifest: 'package.json', outDir }),
  };
}

async function open(outDir: string) {
  const pkg = await readDirectoryPackage(outDir);
  const registry: DeviceRegistry = {
    open: async () => ({
      ...pkg,
      read: async (path) => new Uint8Array(await readFile(join(outDir, path))),
    }),
  };
  return { lock: pkg.lock, registry };
}

it('publishes a textured icon from the default part poses without requiring a preview GLB', async () => {
  const { build, outDir } = await fixture();
  const { release } = await build();
  const { registry, lock } = await open(outDir);
  expect(await discoverDevicePreview(registry, lock)).toMatchObject({
    supportsView3d: true,
    preview: undefined,
  });
  const manifest = JSON.parse(await readFile(join(outDir, 'package.json'), 'utf8'));
  expect(manifest.icon).toBe('preview/cover.png');
  expect(manifest).not.toHaveProperty('preview3d');
  const bytes = await readFile(join(outDir, manifest.icon));
  expect(bytes.length).toBeLessThanOrEqual(50 * 1024);
  expect(release.files[manifest.icon]).toMatchObject({
    size: bytes.length,
    integrity: expect.stringMatching(/^sha256:/),
  });
  const { data, info } = await sharp(bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 512, height: 512, channels: 4 });
  expect(data[3]).toBe(0);
  const colors = new Map<number, number[]>();
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = data.subarray(i, i + 4) as Uint8Array;
    if (a === 0) continue;
    const channel = r! > g! && r! > b! ? 0 : g! > b! ? 1 : 2;
    const samples = colors.get(channel) ?? [];
    samples.push((i / 4) % info.width);
    colors.set(channel, samples);
  }
  expect([...colors.keys()].sort()).toEqual([0, 1, 2]);
  expect(Math.min(...colors.get(2)!)).toBeGreaterThan(
    Math.max(...colors.get(0)!, ...colors.get(1)!),
  );
});

it('uses the authored override without executing the original 3D entry and blocks invalid overrides', async () => {
  const { root, manifest, build, outDir } = await fixture();
  const replacement = await readFile(
    new URL('../../../../docs/examples/view3d/balance-chassis/preview-low.glb', import.meta.url),
  );
  await writeFile(join(root, 'src', 'low.glb'), replacement);
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  await writeFile(join(root, 'src', 'device.svg'), icon);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ ...manifest, icon: 'device.svg', preview3d: { src: 'low.glb' } }),
  );
  await writeFile(
    join(root, 'src', 'view3d.js'),
    `export function create() { throw new Error('original view') }`,
  );
  const result = await build();
  expect(result.release.files['preview/cover.png']).toBeUndefined();
  expect(await readFile(join(outDir, 'device.svg'), 'utf8')).toBe(icon);
  const { registry, lock } = await open(outDir);
  expect(await readDevicePreview(registry, lock)).toEqual(new Uint8Array(replacement));
  expect(await readFile(join(outDir, 'view3d.js'), 'utf8')).toContain('original view');
  await writeFile(join(outDir, 'low.glb'), 'corrupt');
  await expect(readDevicePreview(registry, lock)).rejects.toMatchObject({
    code: 'preview3d/corrupt',
  });
  await writeFile(join(root, 'src', 'low.glb'), 'invalid');
  await expect(build()).rejects.toThrow(/preview3d\.src 'low\.glb': Expected a GLB/);
});

it('distinguishes a release without preview and fails a 3D build that cannot extract one', async () => {
  const { root, manifest, build } = await fixture();
  await writeFile(join(root, 'src', 'view3d.js'), 'export function create() { return {}; }');
  await expect(build()).rejects.toThrow(/entries\.view3d.*Supply a device image in icon/);
  const contents = new Map([
    ['package.json', new TextEncoder().encode(JSON.stringify(manifest))],
    ['view3d.js', new TextEncoder().encode('export function create() {}')],
  ]);
  const release = createRelease(
    manifest,
    [...contents].map(([path, data]) => ({ path, data })),
  );
  const lock = {
    id: release.id,
    version: release.version,
    integrity: await releaseIntegrity(release),
  };
  const registry: DeviceRegistry = {
    open: async () => ({ lock, files: release.files, read: async (path) => contents.get(path)! }),
  };
  expect(await discoverDevicePreview(registry, lock)).toMatchObject({
    supportsView3d: true,
    preview: undefined,
  });
  expect(await readDevicePreview(registry, lock)).toBeUndefined();
});

it('builds covers within budget for the 3D demo packages', async () => {
  const examples = fileURLToPath(new URL('../../../../docs/examples/view3d/', import.meta.url));
  const staging = await mkdtemp(join(tmpdir(), 'mica-preview-examples-'));
  roots.push(staging);
  for (const name of await readdir(examples)) {
    const root = join(staging, name);
    const outDir = join(root, 'dist');
    await cp(join(examples, name), root, { recursive: true });
    const result = await buildDevice({
      root,
      manifest: 'package.json',
      model: 'src/model.ddl',
      outDir,
    }).catch((error: unknown) => {
      throw new Error(`${name}: ${String(error)}`, { cause: error });
    });
    const manifest = JSON.parse(await readFile(join(outDir, 'package.json'), 'utf8'));
    expect(result.release.files[manifest.icon]).toBeDefined();
  }
}, 30_000);
