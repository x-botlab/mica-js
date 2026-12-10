import { createHash } from 'node:crypto';
import { toTimePs } from '@mica-js/core';
import { compileDDL } from '@mica-js/ddl';
import { describe, expect, it, vi } from 'vitest';
import type {
  DeviceRegistry,
  FusedDocument,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import {
  createHeadlessRuntime,
  type CompositeBoardDefinition,
  type RuntimeDiagnostic,
  type RuntimeModelEvent,
} from '.';

const STEP = toTimePs(1, 'ms');

const SUB_SWITCH_IR = await compileDDL(`
device SubSwitch(onResistance: number default 1) {
  pin a;
  pin b;
  input channel press: bool(capacity: 16);
  output channel stateOut: bool(capacity: 16);
  process start {
    loop {
      const pressed = await press.receive();
      if pressed {
        a.intent <- [resistor(to: b, resistance: onResistance)];
      } else {
        a.intent <- [];
      }
      stateOut.send(pressed);
    }
  }
}
`);

const SUB_LED_IR = await compileDDL(`
device SubLed(forwardResistance: number default 500) {
  pin anode = [resistor(to: cathode, resistance: forwardResistance)];
  pin cathode;
  output channel lit: bool(capacity: 32);
  fn check() {
    const a = anode.sample.voltage;
    const k = cathode.sample.voltage;
    if a != none && k != none && a - k > 1 {
      lit.send(true);
    } else {
      lit.send(false);
    }
  }
  process start { check(); }
  reaction aChanged on anode.sample.voltage as (previous, next) { check(); }
  reaction kChanged on cathode.sample.voltage as (previous, next) { check(); }
}
`);

const FAULT_SUB_IR = await compileDDL(`
device FaultSub() {
  state dummy: number = 0;
}
`);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(',')}}`;
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function dependency(
  manifest: UnifiedDeviceManifest,
  extraFiles: Readonly<Record<string, string | Uint8Array>> = {},
): { version: string; integrity: string } {
  const contents: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
  };
  for (const [path, content] of Object.entries(extraFiles)) {
    contents[path] = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  }
  const files: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(contents)) {
    files[path] = { size: bytes.length, integrity: sha256(bytes) };
  }
  return {
    version: manifest.version,
    integrity: sha256(
      canonicalJson({
        id: `${manifest.publisher}:${manifest.name}`,
        version: manifest.version,
        files,
      }),
    ),
  };
}

function createRegistry(
  packages: Readonly<
    Record<
      string,
      { manifest: UnifiedDeviceManifest; files?: Readonly<Record<string, string | Uint8Array>> }
    >
  >,
): DeviceRegistry {
  const prepared = new Map<string, Record<string, Uint8Array>>();
  for (const [id, entry] of Object.entries(packages)) {
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(entry.manifest, null, 2)),
    };
    for (const [path, content] of Object.entries(entry.files ?? {})) {
      files[path] = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    }
    prepared.set(id, files);
  }
  return {
    async open(lock): Promise<PackageFiles> {
      const files = prepared.get(lock.id);
      if (files === undefined) throw new Error(`unknown package ${lock.id}`);
      const table: Record<string, { size: number; integrity: string }> = {};
      for (const [path, bytes] of Object.entries(files)) {
        table[path] = { size: bytes.length, integrity: sha256(bytes) };
      }
      return {
        lock,
        files: table,
        read: async (path: string) => {
          const bytes = files[path];
          if (bytes === undefined) throw new Error(`unknown file ${path}`);
          return bytes.slice();
        },
      };
    },
  };
}

function createSubSwitchEntry() {
  return {
    ir: SUB_SWITCH_IR,
    create: (context: {
      inputs: { press: { send(v: boolean): void } };
      events: { onDidBoot?: { fire(v: unknown): void }; onDidSwitch: { fire(v: boolean): void } };
    }) => {
      let currentPressed = false;
      context.events.onDidBoot?.fire({ ready: true });
      return {
        methods: {
          setPressed: (pressed: unknown) => {
            currentPressed = Boolean(pressed);
            context.inputs.press.send(currentPressed);
            return null;
          },
          getPressed: () => currentPressed,
        },
        sync(batch: { outputs: { stateOut: readonly { value: boolean }[] } }) {
          for (const entry of batch.outputs.stateOut) {
            context.events.onDidSwitch.fire(entry.value);
          }
        },
        dispose() {},
      };
    },
  };
}

describe('composite boards in headless runtime', () => {
  const COMPOSITE_ZERO_PIN_ID = 'test:mini-board';
  const OUTER_ID = '11111111-1111-4111-8111-111111111111';

  const ZERO_PIN_MANIFEST: UnifiedDeviceManifest = {
    publisher: 'test',
    name: 'mini-board',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'Mini Board',
    properties: {
      nvm: { type: 'disk', access: 'read-write', nullable: true, maxBytes: 16 },
    },
    model: {
      kind: 'composite',
      entry: 'model.js',
      methods: {
        press: { params: { type: 'boolean' }, returns: { type: 'null' } },
        getPressed: { params: { type: 'null' }, returns: { type: 'boolean' } },
        writeByte: { params: { type: 'number' }, returns: { type: 'null' } },
      },
      events: {
        onDidBoot: { type: 'boolean' },
        onDidLed: { type: 'boolean' },
      },
    },
  };

  function createZeroPinComposite(): CompositeBoardDefinition<
    { readonly nvm: Uint8Array | null },
    { readonly onDidBoot: boolean; readonly onDidLed: boolean },
    {
      readonly press: (pressed: boolean) => null;
      readonly getPressed: () => boolean;
      readonly writeByte: (value: number) => null;
    }
  > {
    let bufferedByte: number | undefined;
    return {
      kind: 'composite',
      compose() {
        return {
          devices: {
            sw: createSubSwitchEntry(),
            led: {
              ir: SUB_LED_IR,
              create: (context) => ({
                methods: {},
                sync(batch: { outputs: { lit: readonly { value: boolean }[] } }) {
                  for (const entry of batch.outputs.lit) {
                    context.events.onDidLed?.fire(entry.value);
                  }
                },
                dispose() {},
              }),
            },
          },
          instances: [
            { id: 'sw', device: 'sw' },
            { id: 'led', device: 'led' },
          ],
          nets: [
            { name: 'VCC', pins: [{ instance: 'sw', pin: 'a' }], reference: { voltage: 5 } },
            {
              name: 'MID',
              pins: [
                { instance: 'sw', pin: 'b' },
                { instance: 'led', pin: 'anode' },
              ],
            },
            { name: 'GND', pins: [{ instance: 'led', pin: 'cathode' }], reference: { voltage: 0 } },
          ],
        };
      },
      bind(context) {
        const subs = [
          context.subModels['sw']!.onEvent('onDidBoot', () => {
            context.events.onDidBoot.fire(true);
          }),
          context.subModels['led']!.onEvent('onDidLed', (lit) => {
            context.events.onDidLed.fire(Boolean(lit));
          }),
        ];
        return {
          methods: {
            press: (pressed) => {
              context.subModels['sw']!.methods['setPressed']!(pressed);
              return null;
            },
            getPressed: () => Boolean(context.subModels['sw']!.methods['getPressed']!(null)),
            writeByte: (value) => {
              bufferedByte = value & 0xff;
              return null;
            },
          },
          dispose() {
            for (const sub of subs) sub.dispose();
            if (bufferedByte !== undefined && context.props.nvm !== null) {
              context.props.nvm[0] = bufferedByte;
            }
          },
        };
      },
    };
  }

  it.each([false, true])(
    'runs 0-pin composite board (wasmShards=%s), replays startup events, resets, and saves disks',
    async (wasmShards) => {
      const diskInitial = new Uint8Array([0, 1, 2, 3]);
      const writes: Array<{ path: string; bytes: Uint8Array }> = [];
      const events: RuntimeModelEvent[] = [];

      const doc: FusedDocument = {
        version: 2,
        dependencies: { [COMPOSITE_ZERO_PIN_ID]: dependency(ZERO_PIN_MANIFEST) },
        instances: [
          {
            id: OUTER_ID,
            device: COMPOSITE_ZERO_PIN_ID,
            placement: { x: 0, y: 0, rotation: 0 },
            properties: { nvm: { mode: 'deviceData', path: 'nv.bin' } },
          },
        ],
        nodes: [],
        wires: [],
        labels: [],
        references: [],
      };

      const runtime = await createHeadlessRuntime({
        document: doc,
        registry: createRegistry({ [COMPOSITE_ZERO_PIN_ID]: { manifest: ZERO_PIN_MANIFEST } }),
        loadModule: async () => ({ composite: createZeroPinComposite() }),
        readDisk: async () => diskInitial.slice(),
        writeDisk: async (path, bytes) => {
          writes.push({ path, bytes });
        },
        onModelEvent: (e) => events.push(e),
        step: STEP,
        wasmShards,
      });

      expect(events.some((e) => e.instanceId === OUTER_ID && e.event === 'onDidBoot')).toBe(true);
      const client = runtime.getModel(OUTER_ID);
      const ledValues: boolean[] = [];
      client.events['onDidLed']?.((ev) => ledValues.push(Boolean(ev.value)));

      expect(await client.methods['getPressed']!(null)).toBe(false);
      await client.methods['press']!(true);
      expect(await client.methods['getPressed']!(null)).toBe(true);
      await runtime.step();
      expect(ledValues).toContain(true);

      await client.methods['writeByte']!(0xab);
      await runtime.reset();
      expect(await runtime.getModel(OUTER_ID).methods['getPressed']!(null)).toBe(false);

      await runtime.dispose();
      expect(writes).toHaveLength(1);
      expect(writes[0]!.path).toBe('nv.bin');
      expect(writes[0]!.bytes[0]).toBe(0xab);
    },
  );

  it('merges externalPins via union-find and rejects reference voltage conflicts', async () => {
    const COMP_EXT_ID = 'test:ext-board';
    const COMP_INST = '11111111-1111-4111-8111-111111111111';
    const LED_INST = '22222222-2222-4222-8222-222222222222';

    const EXT_MANIFEST: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'ext-board',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'External Pin Composite',
      pins: { out: {} },
      model: {
        kind: 'composite',
        entry: 'model.js',
        methods: { press: { params: { type: 'boolean' }, returns: { type: 'null' } } },
      },
    };
    const EXT_LED_MANIFEST: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'ext-led',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'External LED',
      pins: { anode: {}, cathode: {} },
      properties: { forwardResistance: { type: 'number', default: 500 } },
      model: {
        entry: 'model.js',
        events: { onDidLit: { type: 'boolean' } },
      },
    };

    const extComposite: CompositeBoardDefinition = {
      kind: 'composite',
      pins: ['out'],
      compose() {
        return {
          devices: { sw: createSubSwitchEntry() },
          instances: [{ id: 'sw', device: 'sw' }],
          nets: [{ name: 'VCC', pins: [{ instance: 'sw', pin: 'a' }], reference: { voltage: 5 } }],
          externalPins: { out: { instance: 'sw', pin: 'b' } },
        };
      },
      bind(context) {
        return {
          methods: {
            press: (v) => {
              context.subModels['sw']!.methods['setPressed']!(v);
              return null;
            },
          },
        };
      },
    };

    const doc: FusedDocument = {
      version: 2,
      dependencies: {
        [COMP_EXT_ID]: dependency(EXT_MANIFEST),
        ['test:ext-led']: dependency(EXT_LED_MANIFEST),
      },
      instances: [
        { id: COMP_INST, device: COMP_EXT_ID, placement: { x: 0, y: 0, rotation: 0 } },
        { id: LED_INST, device: 'test:ext-led', placement: { x: 10, y: 0, rotation: 0 } },
      ],
      nodes: [],
      wires: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          from: { kind: 'pin', instance: COMP_INST, pin: 'out' },
          to: { kind: 'pin', instance: LED_INST, pin: 'anode' },
          bends: [],
        },
      ],
      labels: [],
      references: [
        {
          id: '66666666-6666-4666-8666-666666666666',
          target: { kind: 'pin', instance: LED_INST, pin: 'cathode' },
          symbol: 'ground',
          voltage: 0,
        },
      ],
    };

    const registry = createRegistry({
      [COMP_EXT_ID]: { manifest: EXT_MANIFEST },
      ['test:ext-led']: { manifest: EXT_LED_MANIFEST },
    });

    const loadModule = async (files: PackageFiles) => {
      if (files.lock.id === COMP_EXT_ID) return { composite: extComposite };
      return {
        model: SUB_LED_IR,
        create: (ctx: { events: { onDidLit: { fire(v: boolean): void } } }) => ({
          methods: {},
          sync(batch: { outputs: { lit: readonly { value: boolean }[] } }) {
            for (const entry of batch.outputs.lit) ctx.events.onDidLit.fire(entry.value);
          },
          dispose() {},
        }),
      };
    };

    const runtime = await createHeadlessRuntime({
      document: doc,
      registry,
      loadModule,
      step: STEP,
    });
    const lit: boolean[] = [];
    runtime.getModel(LED_INST).events['onDidLit']!((e) => lit.push(Boolean(e.value)));
    await runtime.getModel(COMP_INST).methods['press']!(true);
    await runtime.step();
    expect(lit).toContain(true);
    await runtime.dispose();

    // Conflict: wiring an internal net (VCC 5V via out or internal ref) to external 3.3V triggers net/reference-conflict.
    const conflictComposite: CompositeBoardDefinition = {
      kind: 'composite',
      pins: ['out'],
      compose() {
        return {
          devices: { sw: createSubSwitchEntry() },
          instances: [{ id: 'sw', device: 'sw' }],
          nets: [],
          externalPins: { out: { instance: 'sw', pin: 'b' } },
        };
      },
      bind: () => ({ methods: { press: () => null } }),
    };
    const conflictDoc: FusedDocument = {
      ...doc,
      references: [
        {
          id: '77777777-7777-4777-8777-777777777777',
          target: { kind: 'pin', instance: LED_INST, pin: 'anode' },
          symbol: 'power',
          label: { name: 'VDD' },
          voltage: 3.3,
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          target: { kind: 'pin', instance: LED_INST, pin: 'cathode' },
          symbol: 'ground',
          voltage: 0,
        },
      ],
    };
    // Make internal net also connect to `sw.b` with voltage 5V so union with external 3.3V conflicts.
    const conflictWith5v: CompositeBoardDefinition = {
      ...conflictComposite,
      compose() {
        return {
          devices: { sw: createSubSwitchEntry() },
          instances: [{ id: 'sw', device: 'sw' }],
          nets: [{ name: 'INT5', pins: [{ instance: 'sw', pin: 'b' }], reference: { voltage: 5 } }],
          externalPins: { out: { instance: 'sw', pin: 'b' } },
        };
      },
    };
    const diags: RuntimeDiagnostic[] = [];
    await expect(
      createHeadlessRuntime({
        document: conflictDoc,
        registry,
        loadModule: async (files) =>
          files.lock.id === COMP_EXT_ID ? { composite: conflictWith5v } : loadModule(files),
        onDiagnostic: (d) => diags.push(d),
        step: STEP,
      }),
    ).rejects.toMatchObject({ code: 'net/reference-conflict' });
    expect(diags.some((d) => d.code === 'net/reference-conflict')).toBe(true);
  });

  it('translates sub-device runtime fault instanceId to the outer composite id without leaking internal ids', async () => {
    const COMP_ID = 'test:fault-board';
    const OUTER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const MANIFEST: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'fault-board',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Fault Board',
      model: { kind: 'composite', entry: 'model.js' },
    };
    const throwingSyncComposite: CompositeBoardDefinition = {
      kind: 'composite',
      compose() {
        return {
          devices: {
            bad: {
              ir: FAULT_SUB_IR,
              create: () => ({
                methods: {},
                sync() {
                  throw new Error('boom inside sub-device sync');
                },
                dispose() {},
              }),
            },
          },
          instances: [{ id: 'bad-sub', device: 'bad' }],
          nets: [],
        };
      },
      bind: () => ({ methods: {} }),
    };

    const doc: FusedDocument = {
      version: 2,
      dependencies: { [COMP_ID]: dependency(MANIFEST) },
      instances: [{ id: OUTER_ID, device: COMP_ID, placement: { x: 0, y: 0, rotation: 0 } }],
      nodes: [],
      wires: [],
      labels: [],
      references: [],
    };
    const diagnostics: RuntimeDiagnostic[] = [];
    const runtime = await createHeadlessRuntime({
      document: doc,
      registry: createRegistry({ [COMP_ID]: { manifest: MANIFEST } }),
      loadModule: async () => ({ composite: throwingSyncComposite }),
      onDiagnostic: vi.fn((d: RuntimeDiagnostic) => diagnostics.push(d)),
      step: STEP,
    });
    await expect(runtime.step()).rejects.toMatchObject({
      code: 'runtime/model-failed',
      instanceId: OUTER_ID,
    });
    expect(diagnostics.every((d) => !(d.instanceId ?? '').includes('\0'))).toBe(true);
    expect(diagnostics.some((d) => d.instanceId === OUTER_ID)).toBe(true);
    await runtime.dispose();
  });
});
