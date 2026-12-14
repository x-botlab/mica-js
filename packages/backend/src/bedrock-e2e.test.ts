import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { timePs } from '@mica-js/core';
import type { DeviceRegistry } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type { DebugContinueEvent, DebugStopEvent, ProgramArtifact } from '@mica-js/sdk/fused';
import type {
  PhysicsWorldPoseFrame,
  Scene3DElectricalSnapshot,
  View3DPlacement,
} from '@mica-js/sdk/view3d';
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

function createDynamicBoxPlacement(
  instanceId: string,
  yMm: number,
  extra?: Partial<View3DPlacement>,
): View3DPlacement {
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
    ...extra,
  };
}

function createEmptyPlacement(
  instanceId: string,
  extra?: Partial<View3DPlacement>,
): View3DPlacement {
  return {
    instanceId,
    pose: undefined,
    mount: undefined,
    bodies: [],
    colliders: [],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
    ...extra,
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
              expect(u1Target!.addressSpaces.length).toBeGreaterThan(0);
              expect(u1Target!.capabilities.breakpoints).toBe(true);

              const stops: DebugStopEvent[] = [];
              const continues: DebugContinueEvent[] = [];
              const stopSub = run.debug!.onDidStop((e) => stops.push(e));
              const contSub = run.debug!.onDidContinue((e) => continues.push(e));

              const stopEv = await run.debug!.pause('u1');
              expect(stopEv.reason).toBe('pause');
              const state0 = await run.debug!.getExecutionState('u1');
              expect(state0.halted).toBe(true);

              const stepRes = await run.debug!.stepInstruction('u1');
              expect(stepRes.outcome).toBe('stopped');
              if (stepRes.outcome === 'stopped') {
                expect(stepRes.stop.pc).toBeDefined();
              }

              const regs = await run.debug!.readRegisters('u1');
              expect(Object.keys(regs).length).toBeGreaterThan(0);

              const space = u1Target!.addressSpaces[0]!;
              const mem = await run.debug!.readMemory('u1', space.id, space.start, 16);
              expect(mem).toBeInstanceOf(Uint8Array);
              expect(mem.byteLength).toBe(16);

              await run.debug!.continue('u1');
              await new Promise((resolve) => setTimeout(resolve, 25));
              expect(stops.length).toBeGreaterThanOrEqual(2);
              expect(continues.some((c) => c.instanceId === 'u1')).toBe(true);

              stopSub.dispose();
              contSub.dispose();
              await run.reset!();
            } finally {
              await run.dispose();
            }
          } finally {
            await harness.disposeHarness();
          }
        },
      );

      it(
        'supports Host RPC disk (RFC 0029) & resolveProgram (RFC 0026) lifecycle',
        { timeout: 20_000 },
        async () => {
          const tempDir = mkdtempSync(join(tmpdir(), `mica-e2e-disk-${mode}-`));
          writeFileSync(
            join(tempDir, 'manifest.json'),
            JSON.stringify({
              id: 'acme:diskprog',
              model: {
                entry: 'model.js',
                methods: {
                  touchDisk: { params: { type: 'number' }, returns: { type: 'null' } },
                  readDiskByte: { params: { type: 'null' }, returns: { type: 'number' } },
                  inspectPrograms: { params: { type: 'null' }, returns: { type: 'any' } },
                },
              },
              properties: {
                dirtyDisk: { type: 'disk', format: 'raw', maxBytes: 64 },
                cleanDisk: { type: 'disk', format: 'raw', maxBytes: 64 },
                fwMem: {
                  type: 'program',
                  loader: 'memory',
                  addressSpaces: { flash: { start: 0x0800_0000, size: 4096 } },
                  defaults: { addressSpace: 'flash', loadAddress: 0x0800_0000 },
                },
                fsProg: {
                  type: 'program',
                  loader: 'filesystem',
                },
              },
            }),
          );
          writeFileSync(
            join(tempDir, 'model.js'),
            `
export const model = { kind: 'device', name: 'DiskProg', declarations: [] };
export function create(ctx) {
  const dirty = ctx.props.dirtyDisk;
  const fw = ctx.props.fwMem;
  const fs = ctx.props.fsProg;
  return {
    methods: {
      touchDisk: (v) => { dirty[0] = v & 0xff; return null; },
      readDiskByte: () => dirty[0],
      inspectPrograms: () => ({
        segCount: fw.segments.length,
        addr: fw.segments[0].address,
        segBytes: Array.from(fw.segments[0].data),
        fsPath: fs.files[0].path,
        fsBytes: Array.from(fs.files[0].data),
      }),
    },
    dispose() {
      dirty[1] = 0x99;
    },
  };
}
`,
          );

          const disks = new Map<string, Uint8Array>([
            ['u1/dirty.bin', new Uint8Array([1, 2, 3, 4])],
            ['u1/clean.bin', new Uint8Array([5, 6, 7, 8])],
          ]);
          const writtenDisks: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];

          const hostRegistry: DeviceRegistry = {
            async open(lock) {
              const manifestBuf = readFileSync(join(tempDir, 'manifest.json'));
              const modelBuf = readFileSync(join(tempDir, 'model.js'));
              return {
                lock,
                files: {
                  'manifest.json': {
                    size: manifestBuf.byteLength,
                    integrity: lock.integrity,
                  },
                  'model.js': {
                    size: modelBuf.byteLength,
                    integrity: lock.integrity,
                  },
                },
                async read(path) {
                  return new Uint8Array(readFileSync(join(tempDir, path)));
                },
              };
            },
          };

          const harness = await createBackendHarness();
          try {
            const doc: Scene3DDocument = {
              version: 2,
              dependencies: {
                'acme:diskprog': { version: '1.0.0', integrity: 'sha256:host' },
              },
              instances: [
                {
                  id: 'u1',
                  device: 'acme:diskprog',
                  properties: {
                    dirtyDisk: { mode: 'deviceData', path: 'u1/dirty.bin' },
                    cleanDisk: { mode: 'deviceData', path: 'u1/clean.bin' },
                    fwMem: { mode: 'project', projectId: 'proj-mem' },
                    fsProg: { mode: 'project', projectId: 'proj-fs' },
                  },
                },
              ],
              mounts: [],
              connections: [],
            };

            const run = await harness.backend.startRun({
              document: doc,
              placements: new Map([['u1', createEmptyPlacement('u1')]]),
              registry: hostRegistry,
              async readDisk(path) {
                const bytes = disks.get(path);
                if (bytes === undefined) throw new Error(`Unknown disk: ${path}`);
                return bytes.slice();
              },
              async writeDisk(path, bytes) {
                writtenDisks.push({ path, bytes: bytes.slice() });
                disks.set(path, bytes.slice());
              },
              programs: {
                projects: {
                  async resolve(projectId): Promise<ProgramArtifact> {
                    if (projectId === 'proj-fs') {
                      return {
                        kind: 'filesystem',
                        files: [{ path: 'main.py', data: new Uint8Array([0x70, 0x79]) }],
                      };
                    }
                    return {
                      kind: 'memory',
                      format: 'bin',
                      data: new Uint8Array([0x11, 0x22, 0x33]),
                    };
                  },
                },
              },
            });

            try {
              const model = run.getModel('u1')!;
              const progInfo = (await model.methods.inspectPrograms!(null)) as {
                readonly segCount: number;
                readonly addr: number;
                readonly segBytes: number[];
                readonly fsPath: string;
                readonly fsBytes: number[];
              };
              expect(progInfo).toEqual({
                segCount: 1,
                addr: 0x0800_0000,
                segBytes: [0x11, 0x22, 0x33],
                fsPath: 'main.py',
                fsBytes: [0x70, 0x79],
              });

              await model.methods.touchDisk!(0x77);
              await run.reset!();
              expect(writtenDisks).toHaveLength(0);
              expect(await model.methods.readDiskByte!(null)).toBe(0x77);
            } finally {
              await run.dispose();
            }

            expect(writtenDisks).toHaveLength(1);
            expect(writtenDisks[0]!.path).toBe('u1/dirty.bin');
            expect([...writtenDisks[0]!.bytes]).toEqual([0x77, 0x99, 3, 4]);
          } finally {
            await harness.disposeHarness();
            rmSync(tempDir, { recursive: true, force: true });
          }
        },
      );

      it(
        'executes RFC 0034 breakpoint trap, single-step, continue, and memory inspect loop',
        { timeout: 20_000 },
        async () => {
          const tempDir = mkdtempSync(join(tmpdir(), `mica-e2e-dbg-${mode}-`));
          writeFileSync(
            join(tempDir, 'manifest.json'),
            JSON.stringify({
              id: 'acme:tinymcu',
              model: { entry: 'model.js', methods: {} },
            }),
          );
          writeFileSync(
            join(tempDir, 'model.js'),
            `
const tNum = { kind: 'number' };
const numConst = (v) => ({
  type: tNum,
  body: {
    operations: [
      { kind: 'constant', result: 0, type: tNum, constant: { kind: 'number', value: v } },
      { kind: 'returnValue', value: 0 },
    ],
  },
});

export const model = {
  kind: 'device',
  name: 'TinyMcu',
  declarations: [
    { kind: 'memory', name: 'flash', public: true, length: numConst(16) },
    { kind: 'state', name: 'pc', type: tNum, initial: numConst(0) },
    { kind: 'state', name: 'acc', type: tNum, initial: numConst(0) },
  ],
};

export function create(ctx) {
  ctx.attachJit({
    entry: 'cpu',
    code: 'flash',
    pc: 'pc',
    translate(input, builder) {
      const delta = input.code[0];
      builder.instruction({ pc: 0, nextPc: 1 }, (b) => {
        const cur = b.readState('acc', { kind: 'number' });
        b.writeState('acc', b.add(cur, delta));
        b.elapse(1000000);
      });
      builder.instruction({ pc: 1, nextPc: 2 }, (b) => {
        b.redirect(0, 1000000);
      });
      return builder.finish();
    },
  });
  ctx.loadBytes('flash', new Uint8Array([3, 0xaa, 0xbb, 0xcc]));
  return {};
}
`,
          );

          const harness = await createBackendHarness();
          try {
            const doc: Scene3DDocument = {
              version: 2,
              dependencies: { 'acme:tinymcu': { version: '1.0.0', integrity: 'sha256:local' } },
              instances: [{ id: 'u1', device: 'acme:tinymcu' }],
              mounts: [],
              connections: [],
            };

            const run = await harness.backend.startRun({
              document: doc,
              placements: new Map([['u1', createEmptyPlacement('u1')]]),
              registry: unusedRegistry,
              engineOptions: { localPackageDirs: { 'acme:tinymcu': tempDir } },
            });

            try {
              expect(run.debug).toBeDefined();
              const target = run.debug!.getTargets().find((t) => t.instanceId === 'u1');
              expect(target).toBeDefined();
              expect(target!.addressSpaces[0]?.id).toBe('flash');

              const stops: DebugStopEvent[] = [];
              const continues: DebugContinueEvent[] = [];
              const s1 = run.debug!.onDidStop((ev) => stops.push(ev));
              const s2 = run.debug!.onDidContinue((ev) => continues.push(ev));

              await run.debug!.pause('u1');
              const stepped = await run.debug!.stepInstruction('u1');
              expect(stepped.outcome).toBe('stopped');
              if (stepped.outcome === 'stopped') {
                expect(stepped.stop.pc).toBe(1);
              }

              await run.debug!.setBreakpoints('u1', [
                { id: 'bp-0', address: 0, addressSpace: 'flash' },
              ]);
              await run.debug!.continue('u1');

              stops.length = 0;
              await run.step!(1);
              await new Promise((resolve) => setTimeout(resolve, 25));

              const bpStop = stops.find((ev) => ev.reason === 'breakpoint');
              expect(bpStop).toBeDefined();
              expect(bpStop!.pc).toBe(0);
              expect(bpStop!.hitBreakpointIds).toEqual(['bp-0']);
              expect(continues.some((ev) => ev.instanceId === 'u1')).toBe(true);

              const flashBytes = await run.debug!.readMemory('u1', 'flash', 0, 4);
              expect([...flashBytes]).toEqual([3, 0xaa, 0xbb, 0xcc]);

              s1.dispose();
              s2.dispose();
            } finally {
              await run.dispose();
            }
          } finally {
            await harness.disposeHarness();
            rmSync(tempDir, { recursive: true, force: true });
          }
        },
      );

      it(
        'runs multi-device 3D physics + electrical network + Wasm co-simulation',
        { timeout: 20_000 },
        async () => {
          const tempDir = mkdtempSync(join(tmpdir(), `mica-e2e-cosim-${mode}-`));
          const drvDir = join(tempDir, 'drv');
          const rcvDir = join(tempDir, 'rcv');
          mkdirSync(drvDir);
          mkdirSync(rcvDir);

          writeFileSync(
            join(drvDir, 'manifest.json'),
            JSON.stringify({
              id: 'acme:wasmdrv',
              model: {
                entry: 'model.js',
                methods: {
                  driveFromWasm: { params: { type: 'any' }, returns: { type: 'number' } },
                },
              },
            }),
          );
          writeFileSync(
            join(drvDir, 'model.js'),
            `
const tNum = { kind: 'number' };
const tIntent = { kind: 'intent' };
const constNum = (id, v) => ({
  kind: 'constant',
  result: id,
  type: tNum,
  constant: { kind: 'number', value: v },
});

export const model = {
  kind: 'device',
  name: 'WasmDriver',
  declarations: [
    { kind: 'pin', name: 'vcc' },
    { kind: 'pin', name: 'gnd' },
    {
      kind: 'pin',
      name: 'out',
      initial: {
        type: tIntent,
        body: {
          operations: [
            constNum(0, 10),
            {
              kind: 'resistor',
              result: 1,
              type: tIntent,
              to: { kind: 'pin', name: 'gnd' },
              resistance: 0,
            },
            { kind: 'returnValue', value: 1 },
          ],
        },
      },
    },
    {
      kind: 'channel',
      name: 'cmd',
      direction: 'input',
      type: tNum,
      capacity: {
        type: tNum,
        body: {
          operations: [constNum(0, 4), { kind: 'returnValue', value: 0 }],
        },
      },
    },
    {
      kind: 'on',
      name: 'onCmd',
      sourcePath: ['cmd'],
      body: {
        operations: [
          { kind: 'receive', result: 0, type: tNum, channel: 'cmd' },
          constNum(1, 10),
          {
            kind: 'resistor',
            result: 2,
            type: tIntent,
            to: { kind: 'pin', name: 'vcc' },
            resistance: 1,
          },
          { kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: 2 },
        ],
      },
    },
  ],
};

const wasmBytes = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

export function create(ctx) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod);
  return {
    methods: {
      driveFromWasm(params) {
        const sum = inst.exports.add(params.a, params.b);
        ctx.inputs.cmd.send(sum);
        return sum;
      },
    },
  };
}
`,
          );

          writeFileSync(
            join(rcvDir, 'manifest.json'),
            JSON.stringify({
              id: 'acme:elecrcv',
              model: {
                entry: 'model.js',
                methods: {
                  readInVoltage: { params: { type: 'null' }, returns: { type: 'number' } },
                },
              },
            }),
          );
          writeFileSync(
            join(rcvDir, 'model.js'),
            `
const tNum = { kind: 'number' };
const tSample = { kind: 'sample' };
const tIntent = { kind: 'intent' };
const constNum = (id, v) => ({
  kind: 'constant',
  result: id,
  type: tNum,
  constant: { kind: 'number', value: v },
});

export const model = {
  kind: 'device',
  name: 'ElecReceiver',
  declarations: [
    { kind: 'pin', name: 'gnd' },
    {
      kind: 'pin',
      name: 'in',
      initial: {
        type: tIntent,
        body: {
          operations: [
            constNum(0, 10000),
            {
              kind: 'resistor',
              result: 1,
              type: tIntent,
              to: { kind: 'pin', name: 'gnd' },
              resistance: 0,
            },
            { kind: 'returnValue', value: 1 },
          ],
        },
      },
    },
    {
      kind: 'state',
      name: 'measuredV',
      type: tNum,
      initial: {
        type: tNum,
        body: { operations: [constNum(0, -1), { kind: 'returnValue', value: 0 }] },
      },
    },
    { kind: 'notification', name: 'sampleTick', direction: 'input' },
    {
      kind: 'on',
      name: 'onSampleTick',
      sourcePath: ['sampleTick'],
      body: {
        operations: [
          {
            kind: 'readSample',
            result: 0,
            type: tSample,
            pin: { kind: 'pin', name: 'in' },
          },
          {
            kind: 'field',
            result: 1,
            type: tNum,
            value: 0,
            field: 'voltage',
          },
          { kind: 'write', resource: 'state', name: 'measuredV', value: 1 },
        ],
      },
    },
  ],
};

export function create(ctx) {
  return {
    methods: {
      readInVoltage() {
        ctx.inputs.sampleTick.notify();
        return ctx.debug.readState('measuredV');
      },
    },
  };
}
`,
          );

          const harness = await createBackendHarness();
          try {
            const doc: Scene3DDocument = {
              version: 2,
              dependencies: {
                'acme:wasmdrv': { version: '1.0.0', integrity: 'sha256:local' },
                'acme:elecrcv': { version: '1.0.0', integrity: 'sha256:local' },
              },
              instances: [
                { id: 'u_drv', device: 'acme:wasmdrv' },
                { id: 'u_rcv', device: 'acme:elecrcv' },
              ],
              mounts: [],
              connections: [
                {
                  id: 'w1',
                  from: { instance: 'u_drv', contact: 'out_pad' },
                  to: { instance: 'u_rcv', contact: 'in_pad' },
                },
              ],
            };

            const placements = new Map<string, View3DPlacement>([
              [
                'u_drv',
                createEmptyPlacement('u_drv', {
                  contacts: [{ id: 'out_pad', positionMm: [0, 0, 0], pinId: 'out' }],
                  pinReferences: [
                    { pinId: 'vcc', voltage: 3.3 },
                    { pinId: 'gnd', voltage: 0 },
                  ],
                }),
              ],
              [
                'u_rcv',
                createDynamicBoxPlacement('u_rcv', 400, {
                  contacts: [{ id: 'in_pad', body: 'body', positionMm: [0, 0, 0], pinId: 'in' }],
                  pinReferences: [{ pinId: 'gnd', voltage: 0 }],
                }),
              ],
            ]);

            const run = await harness.backend.startRun({
              document: doc,
              placements,
              registry: unusedRegistry,
              engineOptions: {
                localPackageDirs: {
                  'acme:wasmdrv': drvDir,
                  'acme:elecrcv': rcvDir,
                },
              },
            });

            try {
              const elecSnaps: Scene3DElectricalSnapshot[] = [];
              const poses: PhysicsWorldPoseFrame[] = [];
              const eSub = run.onDidElectricalSnapshot?.((s) => elecSnaps.push(s));
              const pSub = run.onDidPoseFrame?.((p) => poses.push(p));

              run.setElectricalProbe?.(true);
              const initialY = run.initialFrame!.bodyPoses[1]!;

              await run.step!(5);
              const rcv = run.getModel('u_rcv')!;
              const drv = run.getModel('u_drv')!;
              expect(await rcv.methods.readInVoltage!(null)).toBeCloseTo(0, 2);

              const sum = await drv.methods.driveFromWasm!({ a: 2, b: 5 });
              expect(sum).toBe(7);

              await run.step!(25);
              const afterV = (await rcv.methods.readInVoltage!(null)) as number;
              expect(afterV).toBeGreaterThan(3.0);

              expect(elecSnaps.length).toBeGreaterThanOrEqual(1);
              expect(poses.at(-1)!.bodyPoses[1]!).toBeLessThan(initialY - 5);

              eSub?.dispose();
              pSub?.dispose();
            } finally {
              await run.dispose();
            }
          } finally {
            await harness.disposeHarness();
            rmSync(tempDir, { recursive: true, force: true });
          }
        },
      );
    });
  }
});
