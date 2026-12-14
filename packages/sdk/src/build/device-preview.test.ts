import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import { buildDevice } from './unified-build.js';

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

it('publishes a textured icon from the default part poses', async () => {
  const { build, outDir } = await fixture();
  const { release } = await build();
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

it('uses the authored icon without executing the original 3D entry', async () => {
  const { root, manifest, build, outDir } = await fixture();
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  await writeFile(join(root, 'src', 'device.svg'), icon);
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, icon: 'device.svg' }));
  await writeFile(
    join(root, 'src', 'view3d.js'),
    `export function create() { throw new Error('original view') }`,
  );
  const result = await build();
  expect(result.release.files['preview/cover.png']).toBeUndefined();
  expect(await readFile(join(outDir, 'device.svg'), 'utf8')).toBe(icon);
  expect(await readFile(join(outDir, 'view3d.js'), 'utf8')).toContain('original view');
});

it('fails a 3D build that cannot generate a cover', async () => {
  const { root, build } = await fixture();
  await writeFile(join(root, 'src', 'view3d.js'), 'export function create() { return {}; }');
  await expect(build()).rejects.toThrow(/entries\.view3d.*Supply a device image in icon/);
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

it('renders standalone and node-bound addScreen covers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mica-preview-screen-'));
  roots.push(root);
  await mkdir(join(root, 'src'));
  const manifest = {
    publisher: 'test',
    name: 'screen-preview',
    version: '1.0.0',
    displayName: 'Screen preview',
    engines: { mica: '^1.0.0' },
    entries: { view3d: 'view3d.js' },
  };
  const source = `export function create(ctx) {
    ctx.addMesh({
      id: 'panel',
      color: '#1e293b',
      verticesMm: [[-10, 0, -5], [10, 0, -5], [10, 0, 5], [-10, 0, 5]],
      triangles: [0, 3, 2, 0, 2, 1],
      uvs: [[0, 0], [1, 0], [1, 1], [0, 1]],
    });
    ctx.addScreen({
      id: 'node-screen',
      node: 'panel',
      width: 2,
      height: 1,
      initialFrame: {
        width: 2,
        height: 1,
        format: 'rgba',
        data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
      },
    });
    ctx.addScreen({
      id: 'quad-screen',
      pose: { positionMm: [0, 12, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [16, 10],
      width: 2,
      height: 2,
      initialFrame: {
        width: 2,
        height: 2,
        format: 'rgba',
        data: new Uint8Array([
          0, 128, 255, 255, 0, 128, 255, 255,
          0, 128, 255, 255, 0, 128, 255, 255,
        ]),
      },
    });
    return {};
  }`;
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(root, 'src', 'view3d.js'), source);
  const outDir = join(root, 'dist');
  const result = await buildDevice({ root, manifest: 'package.json', outDir });
  expect(result.release.files['preview/cover.png']).toBeDefined();
});
