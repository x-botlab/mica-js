import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import { build, createServer } from 'vite';

const app = fileURLToPath(new URL('../', import.meta.url));
const examples = fileURLToPath(new URL('../../../docs/examples/view3d/', import.meta.url));
const assets = join(app, 'public', 'components', 'scene-3d');
const staging = await mkdtemp(join(tmpdir(), 'mica-playground-scene-'));
try {
  const catalog = [];
  for (const [directory, label] of [
    ['ramp', '参数化坡道'],
    ['stm32', 'STM32 板卡'],
    ['stm32f103', 'STM32F103C8T6 核心板'],
    ['balance-chassis', '平衡车底盘'],
    ['lipo-3s', '3S 锂电池包'],
    ['mpu6050', 'MPU6050 姿态模块'],
    ['chassis', '底盘'],
    ['probe', '探头'],
    ['arm', '机械臂'],
    ['range-probe', '测距探头'],
    ['servo', '舵机'],
    ['control-console', '交互控制面板'],
    ['robotics-arena', '综合测试场'],
    ['sensor-rover', '多传感器巡检车'],
  ]) {
    const root = join(staging, directory);
    await cp(join(examples, directory), root, { recursive: true });
    const outDir = join(root, 'dist');
    await buildDevice({ root, manifest: 'package.json', model: 'src/model.ddl', outDir });
    const { lock, files } = await readDirectoryPackage(outDir);
    const { icon } = JSON.parse(await readFile(join(outDir, 'package.json'), 'utf8'));
    catalog.push({ directory, label, lock, files, icon });
  }
  await mkdir(assets, { recursive: true });
  for (const { directory } of catalog) {
    await cp(join(staging, directory, 'dist'), join(assets, directory), { recursive: true });
  }
  await cp(
    fileURLToPath(
      new URL(
        '../../../packages/physics-mujoco/node_modules/@mujoco/mujoco/mujoco.wasm',
        import.meta.url,
      ),
    ),
    join(assets, 'mujoco.wasm'),
  );
  await writeFile(join(assets, 'catalog.json'), JSON.stringify(catalog));
  const overrideDir = 'balance-chassis-preview';
  const overrideRoot = join(staging, overrideDir);
  const sample = join(examples, 'balance-chassis');
  await cp(sample, overrideRoot, { recursive: true });
  await cp(join(sample, 'preview-low.glb'), join(overrideRoot, 'src', 'preview-low.glb'));
  const manifestPath = join(overrideRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, version: '1.0.1', preview3d: { src: 'preview-low.glb' } }),
  );
  const overrideOut = join(overrideRoot, 'dist');
  await buildDevice({
    root: overrideRoot,
    manifest: 'package.json',
    model: 'src/model.ddl',
    outDir: overrideOut,
  });
  await cp(overrideOut, join(assets, overrideDir), { recursive: true });
  const { lock, files } = await readDirectoryPackage(overrideOut);
  await writeFile(
    join(assets, 'preview-catalog.json'),
    JSON.stringify([
      ...catalog.filter(
        ({ directory }) => directory === 'balance-chassis' || directory === 'stm32f103',
      ),
      { directory: overrideDir, label: '平衡车底盘（作者低模）', lock, files },
    ]),
  );
  await cp(
    resolve(app, '..', '..', 'packages', 'editor', 'dist', 'view-environment'),
    join(assets, 'environment'),
    { recursive: true },
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}

if (process.argv[2] === 'build') {
  await build({
    root: app,
    build: {
      rollupOptions: { input: [join(app, 'scene-3d.html'), join(app, 'device-preview.html')] },
    },
  });
} else if (process.argv[2] !== 'prepare') {
  const server = await createServer({ root: app, server: { host: '127.0.0.1', port: 5194 } });
  await server.listen();
  server.printUrls();
}
