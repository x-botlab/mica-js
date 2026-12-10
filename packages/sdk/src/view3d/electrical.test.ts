import { createHash } from 'node:crypto';
import { toTimePs } from '@mica-js/core';
import { compileDDL } from '@mica-js/ddl';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { describe, expect, it } from 'vitest';
import { createHeadlessRuntime } from '../fused/runtime.js';
import {
  assembleScene3DElectrical,
  createHeadlessView3DRenderScene,
  createView3DSession,
  type View3DPlacement,
} from './index.js';

const SWITCH_DEVICE = 'test:switch-3d';
const LED_DEVICE = 'test:led-3d';

const SWITCH_ID = '11111111-1111-4111-8111-111111111111';
const LED_ID = '22222222-2222-4222-8222-222222222222';
const WIRE_ID = '33333333-3333-4333-8333-333333333333';
const VCC_ID = '44444444-4444-4444-8444-444444444444';
const GND_ID = '55555555-5555-4555-8555-555555555555';
const IDENTITY = [0, 0, 0, 1] as const;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildInMemoryPackages(
  definitions: Readonly<
    Record<string, { manifest: UnifiedDeviceManifest; files: Readonly<Record<string, string>> }>
  >,
): {
  readonly registry: DeviceRegistry;
  readonly dependencies: Record<string, { version: string; integrity: string }>;
} {
  const packages = new Map<
    string,
    {
      readonly lock: DeviceLock;
      readonly table: Record<string, { size: number; integrity: string }>;
      readonly files: Record<string, Uint8Array>;
    }
  >();
  const dependencies: Record<string, { version: string; integrity: string }> = {};

  for (const [id, entry] of Object.entries(definitions)) {
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(entry.manifest, null, 2)),
    };
    for (const [path, content] of Object.entries(entry.files)) {
      files[path] = new TextEncoder().encode(content);
    }
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [path, bytes] of Object.entries(files)) {
      table[path] = { size: bytes.length, integrity: sha256(bytes) };
    }
    const integrity = sha256(
      canonicalJson({
        id,
        version: entry.manifest.version,
        files: table,
      }),
    );
    const lock: DeviceLock = { id, version: entry.manifest.version, integrity };
    dependencies[id] = { version: entry.manifest.version, integrity };
    packages.set(id, { lock, table, files });
  }

  const registry: DeviceRegistry = {
    async open(lock): Promise<PackageFiles> {
      const pkg = packages.get(lock.id);
      if (pkg === undefined) throw new Error(`Unknown package ${lock.id}`);
      return {
        lock: pkg.lock,
        files: pkg.table,
        async read(path) {
          const bytes = pkg.files[path];
          if (bytes === undefined) throw new Error(`Unknown file ${path}`);
          return bytes.slice();
        },
      };
    },
  };
  return { registry, dependencies };
}

function placementOf(instanceId: string, contacts: View3DPlacement['contacts']): View3DPlacement {
  return {
    instanceId,
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
    mount: undefined,
    bodies: [],
    colliders: [],
    joints: [],
    actuators: [],
    connectors: [
      { id: 'header', kind: 'pin-header', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
    ],
    contacts,
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
  };
}

describe('assembleScene3DElectrical', () => {
  it('maps pin-backed contacts to fused wires and skips pinless or same-pin self-loops', () => {
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: {
        [SWITCH_DEVICE]: { version: '1.0.0', integrity: `sha256:${'1'.repeat(64)}` },
        [LED_DEVICE]: { version: '1.0.0', integrity: `sha256:${'2'.repeat(64)}` },
      },
      instances: [
        {
          id: SWITCH_ID,
          device: SWITCH_DEVICE,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        { id: LED_ID, device: LED_DEVICE, pose: { positionMm: [40, 0, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: LED_ID, connector: 'header', contact: 'cathode-pad' },
          to: { instance: SWITCH_ID, contact: 'a1-pad' },
          color: '#ff6600',
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          from: { instance: LED_ID, contact: 'mechanical-pad' },
          to: { instance: SWITCH_ID, contact: 'a1-pad' },
        },
        {
          id: '77777777-7777-4777-8777-777777777777',
          from: { instance: SWITCH_ID, contact: 'a1-pad' },
          to: { instance: SWITCH_ID, contact: 'a1-pad-2' },
        },
      ],
    };

    const placements = new Map<string, View3DPlacement>([
      [
        LED_ID,
        placementOf(LED_ID, [
          { id: 'cathode-pad', connector: 'header', positionMm: [0, 0, 0], pinId: 'cathode' },
          { id: 'mechanical-pad', positionMm: [5, 0, 0] },
        ]),
      ],
      [
        SWITCH_ID,
        placementOf(SWITCH_ID, [
          { id: 'a1-pad', positionMm: [0, 0, 0], pinId: 'a1' },
          { id: 'a1-pad-2', positionMm: [2.54, 0, 0], pinId: 'a1' },
        ]),
      ],
    ]);

    const result = assembleScene3DElectrical(doc, placements);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.instances).toHaveLength(2);
    expect(result.document.wires).toEqual([
      {
        id: WIRE_ID,
        from: { kind: 'pin', instance: LED_ID, pin: 'cathode' },
        to: { kind: 'pin', instance: SWITCH_ID, pin: 'a1' },
        bends: [],
      },
    ]);
  });

  it('reports physics/contact-unresolved with JSON pointers on missing contacts or connector mismatches', () => {
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: {
        [SWITCH_DEVICE]: { version: '1.0.0', integrity: `sha256:${'1'.repeat(64)}` },
        [LED_DEVICE]: { version: '1.0.0', integrity: `sha256:${'2'.repeat(64)}` },
      },
      instances: [
        {
          id: SWITCH_ID,
          device: SWITCH_DEVICE,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        { id: LED_ID, device: LED_DEVICE, pose: { positionMm: [40, 0, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: LED_ID, connector: 'wrong-header', contact: 'cathode-pad' },
          to: { instance: SWITCH_ID, contact: 'missing-pad' },
        },
      ],
    };

    const placements = new Map<string, View3DPlacement>([
      [
        LED_ID,
        placementOf(LED_ID, [
          { id: 'cathode-pad', connector: 'header', positionMm: [0, 0, 0], pinId: 'cathode' },
        ]),
      ],
      [SWITCH_ID, placementOf(SWITCH_ID, [{ id: 'a1-pad', positionMm: [0, 0, 0], pinId: 'a1' }])],
    ]);

    const result = assembleScene3DElectrical(doc, placements);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: 'physics/contact-unresolved',
        severity: 'error',
        pointer: '/connections/0/from/connector',
        side: 'from',
        reason: 'mismatched-connector',
      }),
      expect.objectContaining({
        code: 'physics/contact-unresolved',
        severity: 'error',
        pointer: '/connections/0/to/contact',
        side: 'to',
        reason: 'unknown-contact',
      }),
    ]);
  });

  it('powers an LED through a 3D wire in createHeadlessRuntime and stays dark without an electrical wire', async () => {
    const switchIR = await compileDDL(`
device TactileSwitch() {
  pin a1;
  pin b1;
  input channel press: bool(capacity: 16);
  process start {
    loop {
      const pressed = await press.receive();
      if pressed {
        a1.intent <- [resistor(to: b1, resistance: 1)];
      } else {
        a1.intent <- [];
      }
    }
  }
}
`);
    const ledIR = await compileDDL(`
device IndicatorLed() {
  pin anode = [resistor(to: cathode, resistance: 500)];
  pin cathode;
  output channel brightness: number(capacity: 64);
  fn report() {
    const a = anode.sample.voltage;
    const k = cathode.sample.voltage;
    if a != none && k != none {
      brightness.send(min(1, max(0, (a - k) / 500 / 0.02)));
    } else {
      brightness.send(0);
    }
  }
  process start { report(); }
  reaction anodeChanged on anode.sample.voltage as (previous, next) { report(); }
  reaction cathodeChanged on cathode.sample.voltage as (previous, next) { report(); }
}
`);

    const switchManifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'switch-3d',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Switch 3D',
      entries: { view3d: 'view3d.js' },
      pins: { a1: {}, b1: {} },
      model: {
        entry: 'model.js',
        methods: { setPressed: { params: { type: 'boolean' }, returns: { type: 'null' } } },
      },
    };
    const ledManifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'led-3d',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'LED 3D',
      entries: { view3d: 'view3d.js' },
      pins: { anode: {}, cathode: {} },
      model: {
        entry: 'model.js',
        methods: { getBrightness: { params: { type: 'null' }, returns: { type: 'number' } } },
      },
    };

    const { registry, dependencies } = buildInMemoryPackages({
      [SWITCH_DEVICE]: {
        manifest: switchManifest,
        files: {
          'view3d.js': `export function create(ctx) {
            ctx.addContact({ id: 'a1-pad', pinId: 'a1', positionMm: [0, 0, 0] });
            ctx.addContact({ id: 'mech-pad', positionMm: [5, 0, 0] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(switchIR)};
            export function create(ctx) {
              return {
                methods: {
                  setPressed(pressed) {
                    ctx.inputs.press.send(pressed);
                    return null;
                  },
                },
                sync() {},
                dispose() {},
              };
            }`,
        },
      },
      [LED_DEVICE]: {
        manifest: ledManifest,
        files: {
          'view3d.js': `export function create(ctx) {
            ctx.addConnector({ id: 'header', kind: 'pin-header', pose: { positionMm: [10, 0, 0], orientation: [0, 0, 0, 1] } });
            ctx.addContact({ id: 'cathode-pad', connector: 'header', pinId: 'cathode', positionMm: [0, 0, 0] });
            ctx.addContact({ id: 'mech-pad', positionMm: [0, 0, 5] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(ledIR)};
            export function create() {
              let brightness = 0;
              return {
                methods: { getBrightness: () => brightness },
                sync(batch) {
                  for (const message of batch.outputs['brightness'] ?? []) brightness = message.value;
                },
                dispose() {},
              };
            }`,
        },
      },
    });

    const loadModule = (source: Uint8Array): Promise<unknown> =>
      import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      );

    const baseDoc: Scene3DDocument = {
      version: 2,
      dependencies,
      instances: [
        {
          id: SWITCH_ID,
          device: SWITCH_DEVICE,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        { id: LED_ID, device: LED_DEVICE, pose: { positionMm: [40, 0, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: LED_ID, connector: 'header', contact: 'cathode-pad' },
          to: { instance: SWITCH_ID, contact: 'a1-pad' },
        },
      ],
    };

    const runWithDoc = async (doc: Scene3DDocument): Promise<number> => {
      const session = await createView3DSession({
        document: doc,
        registry,
        loadModule,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      try {
        const assembled = assembleScene3DElectrical(session.document, session.placements, {
          references: [
            { id: VCC_ID, target: { kind: 'pin', instance: LED_ID, pin: 'anode' }, voltage: 5 },
            { id: GND_ID, target: { kind: 'pin', instance: SWITCH_ID, pin: 'b1' }, voltage: 0 },
          ],
        });
        expect(assembled.ok).toBe(true);
        if (!assembled.ok) throw new Error('Assembly failed');

        const runtime = await createHeadlessRuntime({
          document: assembled.document,
          registry,
          loadModule: async (files, path) => loadModule(await files.read(path)),
          step: toTimePs(1, 'ms'),
        });
        try {
          await runtime.getModel(SWITCH_ID).methods['setPressed']?.(true);
          await runtime.step();
          await runtime.step();
          const brightness = await runtime.getModel(LED_ID).methods['getBrightness']?.(null);
          return Number(brightness);
        } finally {
          await runtime.dispose();
        }
      } finally {
        session.dispose();
      }
    };

    expect(await runWithDoc(baseDoc)).toBeGreaterThan(0.4);
    expect(await runWithDoc({ ...baseDoc, connections: [] })).toBe(0);
    expect(
      await runWithDoc({
        ...baseDoc,
        connections: [
          {
            id: WIRE_ID,
            from: { instance: LED_ID, contact: 'mech-pad' },
            to: { instance: SWITCH_ID, contact: 'mech-pad' },
          },
        ],
      }),
    ).toBe(0);
  });

  it('collects ideal voltage references declared via contact.voltage and addPinReference', async () => {
    const supplyIR = await compileDDL(`
device IdealSupply() {
  pin pos;
  pin gnd;
  pin ref_v;
  process start {
    pos.intent <- [resistor(to: ref_v, resistance: 1)];
  }
}
`);
    const ledIR = await compileDDL(`
device IndicatorLed() {
  pin anode = [resistor(to: cathode, resistance: 500)];
  pin cathode;
  output channel brightness: number(capacity: 64);
  fn report() {
    const a = anode.sample.voltage;
    const k = cathode.sample.voltage;
    if a != none && k != none {
      brightness.send(min(1, max(0, (a - k) / 500 / 0.02)));
    } else {
      brightness.send(0);
    }
  }
  process start { report(); }
  reaction anodeChanged on anode.sample.voltage as (previous, next) { report(); }
  reaction cathodeChanged on cathode.sample.voltage as (previous, next) { report(); }
}
`);

    const SUPPLY_DEVICE = 'test:ideal-supply';
    const { registry, dependencies } = buildInMemoryPackages({
      [SUPPLY_DEVICE]: {
        manifest: {
          publisher: 'test',
          name: 'ideal-supply',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Ideal Supply',
          entries: { view3d: 'view3d.js' },
          pins: { pos: {}, gnd: {}, ref_v: {} },
          model: { entry: 'model.js', methods: {} },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            ctx.addPinReference({ pinId: 'ref_v', voltage: 5 });
            ctx.addContact({ id: 'vcc', pinId: 'pos', positionMm: [0, 0, 0] });
            ctx.addContact({ id: 'gnd', pinId: 'gnd', positionMm: [5, 0, 0], voltage: 0 });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(supplyIR)};
            export function create() { return { methods: {}, sync() {}, dispose() {} }; }`,
        },
      },
      [LED_DEVICE]: {
        manifest: {
          publisher: 'test',
          name: 'led-3d',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'LED 3D',
          entries: { view3d: 'view3d.js' },
          pins: { anode: {}, cathode: {} },
          model: {
            entry: 'model.js',
            methods: { getBrightness: { params: { type: 'null' }, returns: { type: 'number' } } },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            ctx.addContact({ id: 'anode-pad', pinId: 'anode', positionMm: [0, 0, 0] });
            ctx.addContact({ id: 'cathode-pad', pinId: 'cathode', positionMm: [5, 0, 0] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(ledIR)};
            export function create() {
              let brightness = 0;
              return {
                methods: { getBrightness: () => brightness },
                sync(batch) {
                  for (const message of batch.outputs['brightness'] ?? []) brightness = message.value;
                },
                dispose() {},
              };
            }`,
        },
      },
    });

    const loadModule = (source: Uint8Array): Promise<unknown> =>
      import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      );

    const doc: Scene3DDocument = {
      version: 2,
      dependencies,
      instances: [
        {
          id: VCC_ID,
          device: SUPPLY_DEVICE,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        { id: LED_ID, device: LED_DEVICE, pose: { positionMm: [20, 0, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: VCC_ID, contact: 'vcc' },
          to: { instance: LED_ID, contact: 'anode-pad' },
        },
        {
          id: SWITCH_ID,
          from: { instance: VCC_ID, contact: 'gnd' },
          to: { instance: LED_ID, contact: 'cathode-pad' },
        },
      ],
    };

    const session = await createView3DSession({
      document: doc,
      registry,
      loadModule,
      createRenderScene: createHeadlessView3DRenderScene,
    });
    try {
      const assembled = assembleScene3DElectrical(session.document, session.placements);
      expect(assembled.ok).toBe(true);
      if (!assembled.ok) return;
      const runtime = await createHeadlessRuntime({
        document: assembled.document,
        registry,
        loadModule: async (files, path) => loadModule(await files.read(path)),
        step: toTimePs(1, 'ms'),
      });
      try {
        await runtime.step();
        const brightness = await runtime.getModel(LED_ID).methods['getBrightness']?.(null);
        expect(Number(brightness)).toBeGreaterThan(0.4);
      } finally {
        await runtime.dispose();
      }
    } finally {
      session.dispose();
    }
  });
});
