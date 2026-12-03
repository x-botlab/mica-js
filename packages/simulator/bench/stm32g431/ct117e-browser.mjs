// node ct117e-browser.mjs /path/to/ct117e-m4/dist/model.js /path/to/parkingManagementSystem.hex [--gpio | --gpio-audit | --gpio-loop | --gpio-loop-audit | --adaptive-loop | --adaptive-loop-audit] [board benchmark-profile.json]
// Requires arm-none-eabi-objcopy and Playwright (or PLAYWRIGHT_MODULE pointing at the installation).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { findChromium, serveDirectory } from '../batch-execution-browser.mjs';

const [model, firmware, ...args] = process.argv.slice(2);
const mode = args[0]?.startsWith('--') ? args.shift() : undefined;
const [profile, ...extra] = args;
if (
  extra.length ||
  ![
    undefined,
    '--gpio',
    '--gpio-audit',
    '--gpio-loop',
    '--gpio-loop-audit',
    '--adaptive-loop',
    '--adaptive-loop-audit',
  ].includes(mode)
)
  throw Error('Unknown CT117E benchmark mode');
const audit = mode?.endsWith('-audit');
const adaptive = mode === '--adaptive-loop' || mode === '--adaptive-loop-audit';
if (!model || !firmware)
  throw Error('Pass the CT117E-M4 model.js and parkingManagementSystem.hex paths');
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = await mkdtemp(join(tmpdir(), 'ct117e-linked-'));
let browser, server;
try {
  // Keep the control and legacy prototype runs on the same sources, with only the
  // automatic selector removed. The candidate takes the normal, unmodified runtime path.
  for (const automatic of adaptive ? [false, true] : [false])
    await build({
      configFile: false,
      logLevel: 'error',
      resolve: { conditions: ['source'] },
      plugins: automatic
        ? []
        : [
            {
              name: 'ordinary-lcd-routes',
              load(id) {
                if (id.endsWith('/simulator/src/runtime/write-loops.ts'))
                  return 'export function writeLoopsFor() { return undefined; }';
              },
            },
          ],
      publicDir: false,
      build: {
        outDir: root,
        emptyOutDir: false,
        lib: {
          entry: fileURLToPath(new URL('./ct117e-worker.mjs', import.meta.url)),
          formats: ['es'],
          fileName: () => (automatic ? 'adaptive.js' : 'worker.js'),
        },
      },
    });
  await copyFile(model, join(root, 'board.js'));
  const profilePath = profile ?? resolve(dirname(model), '../.mica/benchmark-profile.json');
  await copyFile(profilePath, join(root, 'profile.json'));
  execFileSync('arm-none-eabi-objcopy', [
    '-I',
    'ihex',
    '-O',
    'binary',
    resolve(firmware),
    join(root, 'parking.bin'),
  ]);
  await writeFile(join(root, 'index.html'), '<!doctype html><title>CT117E-M4 benchmark</title>');
  server = await serveDirectory(root);
  browser = await chromium.launch({
    headless: true,
    executablePath: await findChromium(undefined, true),
  });
  const page = await browser.newPage();
  await page.goto(server.origin);
  const runs = [];
  let order = [false, true, true, false];
  if (mode === '--gpio') order = [false, true, 'gpio', 'gpio', true, false];
  if (mode === '--gpio-loop') order = ['gpio', 'loop', 'loop', 'gpio'];
  const cases = adaptive
    ? (audit ? ['irq', 'wires'] : [undefined]).flatMap((probe) =>
        (audit ? [false, true] : [false, true, true, false]).map((enabled) => ({
          linked: false,
          adaptive: enabled,
          audit: probe,
        })),
      )
    : audit
      ? ['irq', 'wires'].flatMap((probe) =>
          [false, mode === '--gpio-loop-audit' ? 'loop' : 'gpio'].map((linked) => ({
            linked,
            audit: probe,
          })),
        )
      : order.map((linked) => ({ linked }));
  for (const scenario of cases) {
    const run = await page.evaluate(
      (enabled) =>
        new Promise((done, fail) => {
          const worker = new globalThis.Worker(enabled.adaptive ? '/adaptive.js' : '/worker.js', {
            type: 'module',
          });
          worker.onerror = (event) => {
            worker.terminate();
            fail(Error(event.message));
          };
          worker.onmessage = ({ data }) => {
            worker.terminate();
            if (data.error) fail(Error(data.error));
            else done(data);
          };
          worker.postMessage(enabled);
        }),
      scenario,
    );
    const reference = runs.find((r) => r.audit === run.audit);
    if (reference) {
      if (audit)
        assert.deepEqual(
          run.edges,
          reference.edges,
          'Ordered WR, PC5 and active exception changes in ps',
        );
      assert.deepEqual(run.snapshots, reference.snapshots, 'MCU states and memory bank checksums');
      assert.deepEqual(run.outputs, reference.outputs, 'Frame and LED channel timestamps');
      assert.deepEqual(run.events, reference.events, 'Board events and framebuffer checksums');
    }
    if (audit) {
      runs.push(run);
      continue;
    }
    const steady = run.samples.slice(40);
    const wallMs = steady.reduce((a, b) => a + b, 0);
    const p95 = [...steady].sort((a, b) => a - b)[Math.ceil(0.95 * steady.length) - 1];
    runs.push({
      ...run,
      steady: {
        wallMs,
        realtime: 2000 / wallMs,
        stepP95Ms: p95,
        overBudgetSteps: steady.filter((ms) => ms > 25).length,
        firstStepMs: steady[0],
      },
    });
  }
  const hash = async (path) =>
    createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  console.log(
    JSON.stringify(
      {
        chromium: browser.version(),
        cpu: cpus()[0].model,
        firmwareSha256: await hash(firmware),
        modelSha256: await hash(model),
        ...(audit
          ? { auditWindowsMs: { irq: [1000, 1100], wires: [1000, 1004] } }
          : { stepMs: 25, windowMs: [1000, 3000] }),
        runs,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server?.close();
  await rm(root, { recursive: true, force: true });
}
