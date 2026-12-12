import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { parseUnifiedManifest } from '@mica-js/document/fused';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import { build, createServer } from 'vite';
import { createCt117eCircuit, createMcuCircuit } from './workbench-circuits.mjs';
import { stateSeeds } from './workbench-state.mjs';
import assets from '../workbench-assets.json' with { type: 'json' };

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = resolve(app, 'fixtures', 'workbench');
const artifacts = resolve(app, 'public', 'components', 'workbench');

await rm(artifacts, { recursive: true, force: true });

/** 预置器件包在 mica-devices 仓库发布后提交，这里只发布到静态目录，不重新编译。 */
async function publishPackage(directory, source, demoIcon) {
  const { lock, files, read } = await readDirectoryPackage(source);
  const manifest = parseUnifiedManifest(new TextDecoder().decode(await read('package.json')));
  const icon = manifest.icon ?? demoIcon;
  const target = resolve(artifacts, directory);
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true });
  const state = stateSeeds(manifest);
  return {
    lock,
    files,
    directory,
    engineRange: manifest.engines.mica,
    displayName: manifest.displayName,
    ...(state.length === 0 ? {} : { state }),
    ...(icon !== undefined && Object.hasOwn(files, icon) ? { icon } : {}),
  };
}

const devices = [];
for (const name of ['button', 'led', 'at89c52', 'buzzer']) {
  devices.push(await publishPackage(name, resolve(fixtures, name), 'body.svg'));
}
const ct117e = await publishPackage(
  'ct117e-m4',
  resolve(fixtures, 'ct117e-m4'),
  'assets/ct117e-m4.svg',
);
const sdCard = await publishPackage('sd-card', resolve(fixtures, 'sd-card'), 'body.svg');
await writeFile(resolve(artifacts, 'sd-card.json'), JSON.stringify([sdCard]));
const ct107dPath = process.argv[3];
const ct107d =
  ct107dPath === undefined ? undefined : await publishPackage('ct107d', resolve(ct107dPath));
const firmwareDirectory = resolve(artifacts, 'firmware');
await mkdir(firmwareDirectory, { recursive: true });
await cp(
  resolve(fixtures, 'firmware', assets.ct117eFirmware.name),
  resolve(firmwareDirectory, assets.ct117eFirmware.name),
);
const button = '11111111-1111-4111-8111-111111111111';
const led = '22222222-2222-4222-8222-222222222222';
const document = {
  version: 2,
  dependencies: Object.fromEntries(
    devices.map(({ lock }) => [lock.id, { version: lock.version, integrity: lock.integrity }]),
  ),
  instances: [
    {
      id: button,
      device: 'workbench:button',
      designator: 'S1',
      placement: { x: 0, y: 0, rotation: 0 },
    },
    { id: led, device: 'workbench:led', designator: 'D1', placement: { x: 28, y: 1, rotation: 0 } },
  ],
  nodes: [],
  wires: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      from: { kind: 'pin', instance: button, pin: 'b1' },
      to: { kind: 'pin', instance: led, pin: 'anode' },
      bends: [
        { x: 20, y: 2 },
        { x: 20, y: 5 },
      ],
    },
  ],
  labels: [],
  references: [
    {
      id: '44444444-4444-4444-8444-444444444444',
      target: { kind: 'pin', instance: button, pin: 'a1' },
      voltage: 5,
      symbol: 'power',
    },
    {
      id: '55555555-5555-4555-8555-555555555555',
      target: { kind: 'pin', instance: led, pin: 'cathode' },
      voltage: 0,
      symbol: 'ground',
    },
  ],
};
await writeFile(
  resolve(artifacts, 'catalog.json'),
  JSON.stringify([...devices, ct117e, ...(ct107d === undefined ? [] : [ct107d])]),
);
await writeFile(
  resolve(artifacts, 'sd-card.sch'),
  JSON.stringify({
    ...document,
    dependencies: {
      [sdCard.lock.id]: { version: sdCard.lock.version, integrity: sdCard.lock.integrity },
    },
    instances: [
      {
        id: '5287c405-8f5c-4c04-bba3-19dad3452efe',
        device: sdCard.lock.id,
        designator: 'SD1',
        placement: { x: 0, y: 0, rotation: 0 },
        properties: { image: { mode: 'deviceData', path: 'SD1.img' } },
      },
    ],
    wires: [],
    references: [],
  }),
);
if (ct107d !== undefined) {
  const { id, version, integrity } = ct107d.lock;
  await writeFile(
    resolve(artifacts, 'ct107d.sch'),
    JSON.stringify({
      ...document,
      dependencies: { [id]: { version, integrity } },
      instances: [
        {
          id: '49963a6e-afdb-4180-8769-f01ee13f394f',
          device: id,
          designator: 'U1',
          placement: { x: 0, y: 0, rotation: 0 },
          properties: {
            eepromImage: { mode: 'deviceData', path: 'U4_EEPROM.bin' },
          },
        },
      ],
      wires: [],
      references: [],
    }),
  );
}
await writeFile(resolve(artifacts, 'circuit.sch'), JSON.stringify(document, null, 2));
await writeFile(resolve(artifacts, 'mcu.sch'), JSON.stringify(createMcuCircuit(devices), null, 2));
await writeFile(
  resolve(artifacts, 'ct117e-m4.sch'),
  JSON.stringify(createCt117eCircuit(ct117e.lock), null, 2),
);
await cp(
  resolve(app, '..', '..', 'packages', 'editor', 'dist', 'view-environment'),
  resolve(artifacts, 'environment'),
  { recursive: true },
);
if (process.argv[2] === 'build') {
  await build({ root: app, build: { rollupOptions: { input: resolve(app, 'workbench.html') } } });
} else if (process.argv[2] === 'prepare') {
  console.log('Fused workbench packages prepared.');
} else {
  const port = Number(process.env.PORT ?? 5193);
  const server = await createServer({
    root: app,
    server: { port, strictPort: true, host: '127.0.0.1' },
  });
  await server.listen();
  server.printUrls();
  server.bindCLIShortcuts({ print: true });
}
