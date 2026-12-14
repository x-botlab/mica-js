import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { timePs } from '@mica-js/core';
import type { DeviceRegistry } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type { PhysicsWorldPoseFrame, View3DPlacement } from '@mica-js/sdk/view3d';
import { createStdioBackend } from './node.js';
import { BACKEND_PROTOCOL_VERSION, type Scene3DBackend } from './index.js';
import { createWebSocketBackend } from './ws-port.js';

const bedrockBin = process.env.MICA_BEDROCK_BIN;
const ct117ePkgDir = process.env.MICA_CT117E_PKG_DIR;
const ct117eHexPath = process.env.MICA_CT117E_HEX;

const EXPECTED_CT117E_FB_SHA256 =
  'a347ab017013ff00be77945cf5263ffdcd859d761a55b2e5127165ee8eb49cb7';

const unusedRegistry: DeviceRegistry = {
  async open(lock) {
    throw new Error(`Unexpected Host RPC open() during local fast-path test: ${lock.id}`);
  },
};

function createDynamicBoxPlacement(instanceId: string, yMm: number): View3DPlacement {
  return {
    instanceId,
    pose: undefined,
    mount: undefined,
    bodies: [
      {
        id: 'body',
        kind: 'dynamic',
        pose: {
          positionMm: [0, yMm, 0],
          orientation: [0, 0, 0, 1],
        },
        massKg: 1,
      },
    ],
    colliders: [
      {
        id: 'box',
        body: 'body',
        shape: {
          type: 'box',
          halfExtentsMm: [25, 25, 25],
        },
      },
    ],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface SpawnedWsServer {
  readonly wsUrl: string;
  stop(): Promise<void>;
}

async function spawnBedrockWs(binPath: string): Promise<SpawnedWsServer> {
  const child = spawn(
    binPath,
    [
      '--ws',
      '127.0.0.1:0',
      '--generate-token',
      '--announce-json',
      '--parent-pid',
      String(process.pid),
    ],
    {
      env: { ...process.env, RUST_LOG: 'warn' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', () => {
      exited = true;
      resolve();
    });
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for mica-bedrock --announce-json. stderr=${stderrBuf}`));
    }, 10_000);

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl < 0) return;
      const line = stdoutBuf.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as { readonly wsUrl?: unknown };
        if (typeof parsed.wsUrl !== 'string') {
          clearTimeout(timer);
          reject(new Error(`Invalid announce JSON line: ${line}`));
          return;
        }
        clearTimeout(timer);
        resolve(parsed.wsUrl);
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`mica-bedrock WS exited early (code=${code}): ${stderrBuf}`));
    });
  });

  return {
    wsUrl,
    async stop() {
      if (!exited) {
        child.kill();
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    },
  };
}

describe.runIf(Boolean(bedrockBin))('Cross-process live E2E against mica-bedrock', () => {
  const transports: readonly ('websocket' | 'stdio')[] = ['websocket', 'stdio'];

  for (const mode of transports) {
    describe(`transport: ${mode}`, () => {
      async function createBackendHarness(): Promise<{
        readonly backend: Scene3DBackend;
        disposeHarness(): Promise<void>;
      }> {
        if (mode === 'stdio') {
          return {
            backend: createStdioBackend({
              command: bedrockBin!,
              args: ['--stdio'],
              autoResume: false,
              env: { ...process.env, RUST_LOG: 'warn' },
            }),
            async disposeHarness() {},
          };
        }

        const srv = await spawnBedrockWs(bedrockBin!);
        return {
          backend: createWebSocketBackend({
            url: srv.wsUrl,
            autoResume: false,
          }),
          disposeHarness: () => srv.stop(),
        };
      }

      it(
        'runs handshake, 3D gravity drop, binaryOverrides, localPackageDirs, and full reset',
        { timeout: 20_000 },
        async () => {
          const tempDir = mkdtempSync(join(tmpdir(), `mica-e2e-${mode}-`));
          writeFileSync(
            join(tempDir, 'manifest.json'),
            JSON.stringify({
              id: 'acme:e2ecounter',
              model: {
                entry: 'model.js',
                methods: {
                  getCounter: { params: { type: 'null' }, returns: { type: 'number' } },
                  getRom: { params: { type: 'null' }, returns: { type: 'binary' } },
                },
              },
            }),
          );
          writeFileSync(
            join(tempDir, 'model.js'),
            `
export const model = { kind: 'device', name: 'E2ECounter', declarations: [] };
export function create(ctx) {
  let count = Number(ctx.props.seed ?? 0);
  const rom = ctx.props.rom instanceof Uint8Array ? Uint8Array.from(ctx.props.rom) : new Uint8Array(0);
  return {
    methods: {
      getCounter: () => count,
      getRom: () => rom,
    },
    sync() {
      count += 1;
    },
  };
}
`,
          );

          const harness = await createBackendHarness();
          try {
            const caps = await harness.backend.handshake();
            expect(caps.protocolVersion).toBe(BACKEND_PROTOCOL_VERSION);
            expect(caps.backendId).toBe('mica-bedrock');

            const doc: Scene3DDocument = {
              version: 2,
              dependencies: {
                'acme:e2ecounter': {
                  version: '1.0.0',
                  integrity: 'sha256:local',
                },
              },
              instances: [
                {
                  id: 'u1',
                  device: 'acme:e2ecounter',
                  properties: { seed: 10 },
                },
              ],
              mounts: [],
              connections: [],
            };

            const placements = new Map<string, View3DPlacement>([
              ['u1', createDynamicBoxPlacement('u1', 500)],
            ]);
            const binaryOverrides = new Map<string, ReadonlyMap<string, Uint8Array>>([
              ['u1', new Map([['rom', new Uint8Array([1, 2, 3, 4])]])],
            ]);

            const run = await harness.backend.startRun({
              document: doc,
              placements,
              registry: unusedRegistry,
              binaryOverrides,
              engineOptions: {
                localPackageDirs: { 'acme:e2ecounter': tempDir },
              },
            });

            try {
              const frames: PhysicsWorldPoseFrame[] = [];
              const sub = run.onDidPoseFrame?.((frame) => frames.push(frame));

              expect(run.initialFrame).toBeDefined();
              const initialY = run.initialFrame!.bodyPoses[1]!;
              expect(initialY).toBeCloseTo(500, 1);

              const model = run.getModel('u1');
              expect(model).toBeDefined();
              const rom = await model!.methods.getRom!(null);
              expect(rom).toBeInstanceOf(Uint8Array);
              expect([...(rom as Uint8Array)]).toEqual([1, 2, 3, 4]);

              await run.step!(50);
              expect(frames.length).toBeGreaterThanOrEqual(1);
              const afterStepFrame = frames.at(-1)!;
              expect(afterStepFrame.simTimeMs).toBeCloseTo(100, 3);
              expect(afterStepFrame.bodyPoses[1]!).toBeLessThan(initialY - 10);

              const counterAfterStep = await model!.methods.getCounter!(null);
              expect(counterAfterStep).toBe(11);

              await run.reset!();
              const resetFrame = frames.at(-1)!;
              expect(resetFrame.simTimeMs).toBe(0);
              expect(resetFrame.bodyPoses[1]!).toBeCloseTo(initialY, 1);

              const counterAfterReset = await model!.methods.getCounter!(null);
              expect(counterAfterReset).toBe(10);

              sub?.dispose();
            } finally {
              await run.dispose();
            }
          } finally {
            await harness.disposeHarness();
            rmSync(tempDir, { recursive: true, force: true });
          }
        },
      );

      it.runIf(Boolean(ct117ePkgDir && ct117eHexPath))(
        'runs ct117e-m4@2.0.14 co-sim to 440ms with bit-exact framebuffer, debug RPC, and reset',
        { timeout: 30_000 },
        async () => {
          const harness = await createBackendHarness();
          try {
            const hexBytes = new Uint8Array(readFileSync(ct117eHexPath!));
            const doc: Scene3DDocument = {
              version: 2,
              dependencies: {
                'zerobit-lab:ct117e-m4': {
                  version: '2.0.14',
                  integrity: 'sha256:local',
                },
              },
              instances: [
                {
                  id: 'u1',
                  device: 'zerobit-lab:ct117e-m4',
                  properties: { clockFrequency: 80_000_000 },
                },
              ],
              mounts: [],
              connections: [],
            };

            const placements = new Map<string, View3DPlacement>([
              ['u1', createDynamicBoxPlacement('u1', 50)],
            ]);
            const binaryOverrides = new Map<string, ReadonlyMap<string, Uint8Array>>([
              ['u1', new Map([['firmware', hexBytes]])],
            ]);

            const run = await harness.backend.startRun({
              document: doc,
              placements,
              registry: unusedRegistry,
              binaryOverrides,
              maxVirtualTimePs: timePs(440_000_000_000),
              engineOptions: {
                localPackageDirs: { 'zerobit-lab:ct117e-m4': ct117ePkgDir! },
              },
            });

            try {
              for (let i = 0; i < 44; i++) {
                await run.step!(5);
              }

              const model = run.getModel('u1');
              expect(model).toBeDefined();
              const fb = (await model!.methods.getFramebuffer!(null)) as Uint8Array;
              expect(fb).toBeInstanceOf(Uint8Array);
              expect(fb.byteLength).toBe(153_608);
              expect(sha256Hex(fb)).toBe(EXPECTED_CT117E_FB_SHA256);

              expect(run.debug).toBeDefined();
              const targets = run.debug!.getTargets();
              const u1Target = targets.find((t) => t.instanceId === 'u1');
              expect(u1Target).toBeDefined();

              const regs = await run.debug!.readRegisters('u1');
              expect(Object.keys(regs).length).toBeGreaterThan(0);

              if (u1Target!.addressSpaces.length > 0) {
                const space = u1Target!.addressSpaces[0]!;
                const mem = await run.debug!.readMemory('u1', space.id, space.start, 16);
                expect(mem).toBeInstanceOf(Uint8Array);
                expect(mem.byteLength).toBe(16);
              }

              await run.reset!();
            } finally {
              await run.dispose();
            }
          } finally {
            await harness.disposeHarness();
          }
        },
      );
    });
  }
});
