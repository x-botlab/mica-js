import { Emitter } from '@mica-js/core/lifecycle';
import type { RpcPort } from '@mica-js/core/rpc';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFile,
  PackageFiles,
  UnifiedDeviceManifest,
  Value,
} from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import type {
  ModelBeaconScan,
  ModelCameraFrame,
  ModelContactSample,
  ModelEncoderSample,
  ModelEvent,
  ModelForceTorqueSample,
  ModelGnssSample,
  ModelImuSample,
  ModelMagneticFieldSample,
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
} from '@mica-js/sdk/fused';
import type { View3DPlacement, View3DRasterTexture } from '@mica-js/sdk/view3d';
import { createBackendConnection } from './client.js';
import {
  BACKEND_ERROR_CODES,
  BACKEND_PROTOCOL_VERSION,
  BACKEND_SENSOR_KINDS,
  type BackendFault,
  type BackendNetFrame,
  type BackendNetLinkEvent,
  type BackendNetPortInfo,
  type BackendNetPortSpec,
  type BackendSensorSample,
} from './protocol.js';
import type { BackendNetworkHost, Scene3DBackend, Scene3DBackendRun } from './types.js';

export interface BackendConformanceRunner {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void> | void): void;
}

export interface BackendConformancePortHandle {
  readonly port: RpcPort;
  close(): Promise<void> | void;
}

export interface BackendConformanceTarget {
  createBackend(): Scene3DBackend;
  createConnectionPort?(): Promise<BackendConformancePortHandle>;
  readonly engineOptions?: Readonly<Record<string, Value>>;
  readonly preemptionSteps?: number;
}

const IDENTITY_POSE: Scene3DPose = {
  positionMm: [0, 0, 0],
  orientation: [0, 0, 0, 1],
};

const TCK_DEVICE_ID = 'tck:probe-bot';
const TCK_TARGET_ID = 'tck:passive-target';
const BOT_INST = '11111111-1111-4111-8111-111111111111';
const TARGET_INST = '22222222-2222-4222-8222-222222222222';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Backend conformance assertion failed: ${message}`);
  }
}

function assertEq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(
      `Backend conformance assertion failed (${label}): expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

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

function buildProbeModelSource(): string {
  return `
const tNum = { kind: 'number' };
const tBool = { kind: 'bool' };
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
  name: 'TckProbeBot',
  declarations: [
    { kind: 'memory', name: 'code', public: true, length: numConst(16) },
    { kind: 'memory', name: 'ram', public: true, length: numConst(16) },
    { kind: 'state', name: 'pc', type: tNum, initial: numConst(0) },
    { kind: 'state', name: 'halted', type: tBool, initial: { type: tBool, body: { operations: [{ kind: 'constant', result: 0, type: tBool, constant: { kind: 'bool', value: false } }, { kind: 'returnValue', value: 0 }] } } },
    { kind: 'property', name: 'fw', type: { kind: 'optional', inner: { kind: 'bytes' } } },
    { kind: 'pin', name: 'out' },
  ],
};

export function create(ctx) {
  let weldEngaged = false;
  let lastOrderTag = '';
  const rxFrames = [];
  const linkHistory = [];
  let port = undefined;
  if (ctx.net !== undefined) {
    port = ctx.net.openPort({ interfaceId: 'eth0', mtu: 1500, segment: 'tck-lan' });
    port.onFrame((frame) => {
      rxFrames.push(Array.from(frame));
      ctx.events.onDidNetRx.fire(Array.from(frame));
    });
    port.onLinkChange((evt) => {
      linkHistory.push({ linkUp: evt.linkUp, segment: evt.segment ?? null });
    });
  }

  let controller = undefined;
  if (ctx.debug !== undefined) {
    ctx.attachJit({
      entry: 'cpu',
      code: 'code',
      pc: 'pc',
      translate(_input, builder) {
        builder.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.store8('ram', 0, 0x42);
          b.elapse(1000000);
        });
        builder.instruction({ pc: 1, nextPc: 0 }, (b) => {
          b.elapse(1000000);
        });
        return builder.finish();
      },
    });
    controller = ctx.debug.getJitController('cpu');
  }

  const registerGroups = [
    {
      id: 'core',
      title: 'Core',
      registers: [{ id: 'pc', name: 'PC', bits: 32, role: 'pc' }],
    },
  ];

  return {
    methods: {
      ping(val) {
        lastOrderTag = String(val ?? '');
        ctx.events.onDidPing.fire({ tag: lastOrderTag });
        return { pong: val ?? null, tag: lastOrderTag };
      },
      setWeldEngaged(engaged) {
        weldEngaged = Boolean(engaged);
        if (ctx.physics !== undefined) {
          const st = ctx.physics.setWeld('grip', weldEngaged);
          return { engaged: st.engaged, attached: st.attached };
        }
        return { engaged: weldEngaged, attached: false };
      },
      readFirmwareByte(index) {
        const fw = ctx.props.fw;
        if (fw !== null && fw !== undefined && typeof fw.byteLength === 'number') {
          const off = Number(index ?? 0);
          return fw[off] ?? -1;
        }
        return -1;
      },
      mutateDisk(params) {
        const disk = ctx.props.storage;
        const off = Number(params?.offset ?? 0);
        const byte = Number(params?.value ?? 0) & 0xff;
        if (disk instanceof Uint8Array && off >= 0 && off < disk.byteLength) {
          disk[off] = byte;
          return disk[off];
        }
        return -1;
      },
      readDiskByte(offset) {
        const disk = ctx.props.storage;
        const off = Number(offset ?? 0);
        if (disk instanceof Uint8Array && off >= 0 && off < disk.byteLength) {
          return disk[off];
        }
        return -1;
      },
      sendNetFrame(bytes) {
        if (port === undefined) return false;
        return port.sendFrame(Uint8Array.from(bytes));
      },
      setNetLink(patch) {
        if (port === undefined) return false;
        port.setLink(patch);
        return true;
      },
      readNetState() {
        if (port === undefined) return { linkUp: false, mtu: 0, macLen: 0, rxCount: 0 };
        return {
          linkUp: port.linkUp,
          mtu: port.mtu,
          macLen: port.mac.byteLength,
          rxCount: rxFrames.length,
        };
      },
    },
    sync() {},
    ...(ctx.debug !== undefined && controller !== undefined
      ? {
          debug: {
            describeRegisters: () => registerGroups,
            setBreakpoints: (bps) => {
              const active = new Set();
              const out = bps.map((bp) => {
                const space = bp.addressSpace ?? 'code';
                const ok = space === 'code' && bp.address >= 0 && bp.address < 16;
                if (ok) active.add(bp.address);
                return { id: bp.id, verified: ok, address: bp.address, addressSpace: 'code' };
              });
              controller.setBreakpoints(active);
              return out;
            },
            setExceptionBreakpoints: () => {},
            armStep: (mode) => controller.armStep(mode),
            halt: () => controller.halt(),
            resume: () => controller.resume(),
            getExecutionState: () => ({
              pc: Number(ctx.debug.readState('pc')),
              halted: controller.halted,
              inIsr: false,
            }),
            readRegisters: () => ({ pc: Number(ctx.debug.readState('pc')) }),
            readMemory: (space, address, length) => ctx.debug.readMemory(space, address, length),
            disassemble: (address, count) => {
              const bytes = ctx.debug.readMemory('code', address, count);
              return Array.from({ length: count }, (_, i) => ({
                address: address + i,
                bytes: bytes.slice(i, i + 1),
                mnemonic: 'NOP',
                operands: '',
              }));
            },
          },
        }
      : {}),
    dispose() {
      port?.close();
    },
  };
}
`;
}

function buildTargetModelSource(): string {
  return `
export const model = {
  kind: 'device',
  name: 'TckPassiveTarget',
  declarations: [],
};
export function create() {
  return { methods: {}, sync() {}, dispose() {} };
}
`;
}

interface TckFixture {
  readonly document: Scene3DDocument;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly groundRaster: View3DRasterTexture;
  readonly readDisk: (path: string) => Promise<Uint8Array>;
  readonly writtenDisks: Map<string, Uint8Array>;
}

async function createTckFixture(): Promise<TckFixture> {
  const probeManifest: UnifiedDeviceManifest = {
    publisher: 'tck',
    name: 'probe-bot',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'TCK Probe Bot',
    designatorPrefix: 'U',
    properties: {
      fw: {
        type: 'binary',
        nullable: true,
      },
      storage: {
        type: 'disk',
        format: 'raw',
        maxBytes: 1024,
      },
    },
    pins: {
      out: { label: 'OUT' },
    },
    model: {
      entry: 'model.js',
      methods: {
        ping: {
          params: { type: 'string' },
          returns: {
            type: 'object',
            properties: { pong: { type: 'string' }, tag: { type: 'string' } },
          },
        },
        setWeldEngaged: {
          params: { type: 'boolean' },
          returns: {
            type: 'object',
            properties: { engaged: { type: 'boolean' }, attached: { type: 'boolean' } },
          },
        },
        readFirmwareByte: { params: { type: 'number' }, returns: { type: 'number' } },
        mutateDisk: {
          params: {
            type: 'object',
            properties: { offset: { type: 'number' }, value: { type: 'number' } },
          },
          returns: { type: 'number' },
        },
        readDiskByte: { params: { type: 'number' }, returns: { type: 'number' } },
        sendNetFrame: {
          params: { type: 'array', items: { type: 'number' } },
          returns: { type: 'boolean' },
        },
        setNetLink: {
          params: {
            type: 'object',
            properties: { linkUp: { type: 'boolean' }, segment: { type: 'string' } },
          },
          returns: { type: 'boolean' },
        },
        readNetState: {
          params: { type: 'null' },
          returns: {
            type: 'object',
            properties: {
              linkUp: { type: 'boolean' },
              mtu: { type: 'number' },
              macLen: { type: 'number' },
              rxCount: { type: 'number' },
            },
          },
        },
      },
      events: {
        onDidPing: { type: 'object', properties: { tag: { type: 'string' } } },
        onDidNetRx: { type: 'array', items: { type: 'number' } },
      },
      debug: {
        kind: 'machine',
        architecture: 'tck-vm',
        chip: 'tck-vm',
        endianness: 'little',
        addressBits: 16,
        addressSpaces: [
          { id: 'code', title: 'Code', start: 0, size: 16, default: true },
          { id: 'ram', title: 'RAM', start: 0, size: 16, default: false },
        ],
        capabilities: {
          breakpoints: true,
          stepInstruction: true,
          exceptionBreakpoints: false,
          disassembly: true,
        },
      },
    },
  };

  const targetManifest: UnifiedDeviceManifest = {
    publisher: 'tck',
    name: 'passive-target',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'TCK Passive Target',
    designatorPrefix: 'M',
    properties: {},
    pins: {},
    model: { entry: 'model.js', methods: {}, events: {} },
  };

  const encode = (text: string) => new TextEncoder().encode(text);

  async function pack(
    id: string,
    manifest: UnifiedDeviceManifest,
    filesMap: Record<string, Uint8Array>,
  ): Promise<{ readonly lock: DeviceLock; readonly pkg: PackageFiles }> {
    const table: Record<string, PackageFile> = {};
    for (const [path, bytes] of Object.entries(filesMap)) {
      table[path] = { size: bytes.byteLength, integrity: await sha256Hex(bytes) };
    }
    const lock: DeviceLock = {
      id,
      version: manifest.version,
      integrity: await sha256Hex(
        encode(canonicalJson({ id, version: manifest.version, files: table })),
      ),
    };
    return {
      lock,
      pkg: {
        lock,
        files: table,
        async read(path) {
          const bytes = filesMap[path];
          if (bytes === undefined) throw new Error(`Missing package file: ${path}`);
          return bytes.slice();
        },
      },
    };
  }

  const probePack = await pack(TCK_DEVICE_ID, probeManifest, {
    'package.json': encode(JSON.stringify(probeManifest)),
    'model.js': encode(buildProbeModelSource()),
  });
  const targetPack = await pack(TCK_TARGET_ID, targetManifest, {
    'package.json': encode(JSON.stringify(targetManifest)),
    'model.js': encode(buildTargetModelSource()),
  });

  const packages = new Map<string, PackageFiles>([
    [TCK_DEVICE_ID, probePack.pkg],
    [TCK_TARGET_ID, targetPack.pkg],
  ]);

  const registry: DeviceRegistry = {
    async open(lock) {
      const pkg = packages.get(lock.id);
      if (pkg === undefined) throw new Error(`Unknown package ${lock.id}`);
      return pkg;
    },
  };

  const botPlacement: View3DPlacement = {
    instanceId: BOT_INST,
    pose: IDENTITY_POSE,
    mount: undefined,
    snapSurfaces: [],
    bodies: [
      { id: 'chassis', kind: 'dynamic', massKg: 1, pose: IDENTITY_POSE },
      {
        id: 'wheel',
        kind: 'dynamic',
        massKg: 0.2,
        pose: { positionMm: [50, 0, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    colliders: [
      {
        id: 'box',
        body: 'chassis',
        shape: { type: 'box', halfExtentsMm: [25, 25, 25] },
        material: { friction: [0.8] },
      },
      {
        id: 'wheelCol',
        body: 'wheel',
        shape: { type: 'cylinder', radiusMm: 20, halfLengthMm: 10 },
      },
    ],
    joints: [
      {
        id: 'axle',
        parentBody: 'chassis',
        childBody: 'wheel',
        kind: 'hinge',
        localPose: { positionMm: [50, 0, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    actuators: [{ id: 'drive', joint: 'axle', mode: 'torque', maxEffort: 5 }],
    imus: [{ id: 'imu0', body: 'chassis', pose: IDENTITY_POSE, noise: { accelStdMmS2: 50 } }],
    encoders: [{ id: 'enc0', joint: 'axle' }],
    sampleRays: [
      {
        id: 'downRay',
        body: 'chassis',
        pose: { positionMm: [0, 0, 0], orientation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
        lengthMm: 300,
      },
    ],
    contactSensors: [{ id: 'touch0', collider: 'box' }],
    connectors: [{ id: 'p1', kind: 'pin', body: 'chassis', pose: IDENTITY_POSE }],
    contacts: [{ id: 'c1', connector: 'p1', body: 'chassis', positionMm: [0, 0, 0], pinId: 'out' }],
    magneticSensors: [
      { id: 'mag0', body: 'chassis', pose: IDENTITY_POSE, includeEarthField: true },
    ],
    gnssSensors: [{ id: 'gnss0', body: 'chassis', pose: IDENTITY_POSE }],
    cameras: [
      { id: 'cam0', body: 'chassis', pose: IDENTITY_POSE, width: 8, height: 6, format: 'rgb' },
    ],
    rayArrays: [
      {
        id: 'lidar0',
        body: 'chassis',
        pose: IDENTITY_POSE,
        azimuthDeg: [-15, 0, 15],
        maxRangeMm: 500,
      },
    ],
    forceTorqueSensors: [{ id: 'ft0', body: 'chassis', pose: IDENTITY_POSE }],
    dynamicWelds: [
      {
        id: 'grip',
        body: 'chassis',
        pose: { positionMm: [0, 0, 30], orientation: [0, 0, 0, 1] },
        maxDistanceMm: 60,
      },
    ],
    scalarSensors: [
      { id: 'therm0', body: 'chassis', channel: 'temp', pose: IDENTITY_POSE, ambient: 25 },
    ],
    beaconReceivers: [{ id: 'rx0', body: 'chassis', pose: IDENTITY_POSE, maxRangeMm: 2000 }],
  };

  const targetPlacement: View3DPlacement = {
    instanceId: TARGET_INST,
    pose: IDENTITY_POSE,
    mount: undefined,
    snapSurfaces: [],
    bodies: [{ id: 'puck', kind: 'dynamic', massKg: 0.5, pose: IDENTITY_POSE }],
    colliders: [
      { id: 'puckCol', body: 'puck', shape: { type: 'box', halfExtentsMm: [20, 20, 20] } },
    ],
    joints: [],
    actuators: [],
    imus: [],
    encoders: [],
    sampleRays: [],
    contactSensors: [],
    connectors: [],
    contacts: [],
    magnets: [{ id: 'm0', body: 'puck', pose: IDENTITY_POSE, momentAm2: [0, 0.2, 0] }],
    scalarSources: [
      { id: 'heat0', body: 'puck', channel: 'temp', pose: IDENTITY_POSE, intensity: 40 },
    ],
    beacons: [{ id: 'b0', body: 'puck', pose: IDENTITY_POSE, txPowerDbm: 0 }],
  };

  const document: Scene3DDocument = {
    version: 2,
    physics: {
      accuracy: 'precise',
      stepMs: 2,
      substeps: 2,
      ground: {
        enabled: true,
        texture: { src: 'data:image/png;base64,tck', sizeMm: [500, 500], repeat: true },
      },
    },
    dependencies: {
      [TCK_DEVICE_ID]: { version: probePack.lock.version, integrity: probePack.lock.integrity },
      [TCK_TARGET_ID]: { version: targetPack.lock.version, integrity: targetPack.lock.integrity },
    },
    instances: [
      {
        id: BOT_INST,
        device: TCK_DEVICE_ID,
        pose: { positionMm: [0, 30, 0], orientation: [0, 0, 0, 1] },
        properties: { fw: null, storage: { mode: 'deviceData', path: 'u1/storage.bin' } },
      },
      {
        id: TARGET_INST,
        device: TCK_TARGET_ID,
        pose: { positionMm: [0, 30, 50], orientation: [0, 0, 0, 1] },
      },
    ],
    mounts: [],
    connections: [],
  };

  const placements = new Map<string, View3DPlacement>([
    [BOT_INST, botPlacement],
    [TARGET_INST, targetPlacement],
  ]);

  // Checkerboard reflectance raster mapped over ground so sampleRay sees textured reflectance.
  const groundRaster: View3DRasterTexture = {
    width: 4,
    height: 4,
    format: 'gray',
    data: new Uint8Array(16).fill(180),
  };

  const initialDisk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const writtenDisks = new Map<string, Uint8Array>();

  return {
    document,
    placements,
    registry,
    groundRaster,
    readDisk: async (path) => {
      if (path === 'u1/storage.bin') return initialDisk.slice();
      throw new Error(`Unexpected disk path ${path}`);
    },
    writtenDisks,
  };
}

function createEchoNetworkHost(): {
  readonly host: BackendNetworkHost;
  readonly attached: Map<string, BackendNetPortInfo>;
  readonly detached: string[];
  readonly sent: BackendNetFrame[];
  emitRx(frames: readonly BackendNetFrame[]): void;
  emitLink(event: BackendNetLinkEvent): void;
} {
  const rxEmitter = new Emitter<readonly BackendNetFrame[]>();
  const linkEmitter = new Emitter<BackendNetLinkEvent>();
  const attached = new Map<string, BackendNetPortInfo>();
  const detached: string[] = [];
  const sent: BackendNetFrame[] = [];

  return {
    attached,
    detached,
    sent,
    emitRx: (frames) => rxEmitter.fire(frames),
    emitLink: (event) => linkEmitter.fire(event),
    host: {
      onDidReceiveFrames: rxEmitter.event,
      onDidLinkChange: linkEmitter.event,
      async attachPort(spec: BackendNetPortSpec): Promise<BackendNetPortInfo> {
        const info: BackendNetPortInfo = {
          portId: spec.portId,
          mac: spec.mac
            ? Uint8Array.from(spec.mac)
            : new Uint8Array([0x02, 0x00, 0x00, 0x00, 0x00, 0x01]),
          mtu: spec.mtu ?? 1500,
          linkUp: true,
        };
        attached.set(spec.portId, info);
        return info;
      },
      async updatePort(portId, patch) {
        const prev = attached.get(portId);
        if (prev !== undefined && patch.linkUp !== undefined) {
          attached.set(portId, { ...prev, linkUp: patch.linkUp });
        }
      },
      async detachPort(portId) {
        detached.push(portId);
        attached.delete(portId);
      },
      async sendFrames(frames) {
        for (const frame of frames) {
          sent.push({ portId: frame.portId, frame: Uint8Array.from(frame.frame) });
        }
        // Echo every transmitted L2 Ethernet II frame back into RX ring.
        rxEmitter.fire(
          frames.map((entry) => ({
            portId: entry.portId,
            frame: Uint8Array.from(entry.frame),
          })),
        );
      },
    },
  };
}

function assertSensorSample(
  kind: (typeof BACKEND_SENSOR_KINDS)[number],
  sample: BackendSensorSample,
): void {
  switch (kind) {
    case 'imu': {
      const s = sample as ModelImuSample;
      assert(
        s.accelMmS2.length === 3 && s.gyroRadS.length === 3 && s.orientation.length === 4,
        'imu',
      );
      return;
    }
    case 'encoder': {
      const s = sample as ModelEncoderSample;
      assert(Number.isFinite(s.position) && Number.isFinite(s.velocity), 'encoder');
      return;
    }
    case 'sampleRay': {
      const s = sample as ModelSampleRayHit;
      assert(typeof s.hit === 'boolean' && Number.isFinite(s.distanceMm), 'sampleRay');
      return;
    }
    case 'contact': {
      const s = sample as ModelContactSample;
      assert(typeof s.inContact === 'boolean' && Number.isFinite(s.normalForceN), 'contact');
      return;
    }
    case 'magneticField': {
      const s = sample as ModelMagneticFieldSample;
      assert(s.fieldUt.length === 3 && Number.isFinite(s.magnitudeUt), 'magneticField');
      return;
    }
    case 'gnss': {
      const s = sample as ModelGnssSample;
      assert(Number.isFinite(s.latDeg) && Number.isFinite(s.lonDeg) && s.enuM.length === 3, 'gnss');
      return;
    }
    case 'camera': {
      const s = sample as ModelCameraFrame;
      assert(s.width === 8 && s.height === 6 && s.data instanceof Uint8Array, 'camera');
      return;
    }
    case 'rayArray': {
      const s = sample as ModelRayArraySample;
      assert(
        s.azimuthCount === 3 &&
          s.distancesMm instanceof Float32Array &&
          s.hits instanceof Uint8Array,
        'rayArray',
      );
      return;
    }
    case 'forceTorque': {
      const s = sample as ModelForceTorqueSample;
      assert(s.forceN.length === 3 && s.torqueNm.length === 3, 'forceTorque');
      return;
    }
    case 'weld': {
      const s = sample as ModelWeldState;
      assert(typeof s.engaged === 'boolean' && typeof s.attached === 'boolean', 'weld');
      return;
    }
    case 'scalarField': {
      const s = sample as ModelScalarFieldSample;
      assert(Number.isFinite(s.value), 'scalarField');
      return;
    }
    case 'beacon': {
      const s = sample as ModelBeaconScan;
      assert(Array.isArray(s.detections), 'beacon');
      return;
    }
  }
}

/**
 * Registers the cross-backend RFC 0036 v1 conformance test suite against any `Scene3DBackend`
 * (and optional raw `RpcPort` connection factory for reuse & abrupt disconnect tests).
 */
export function defineBackendConformanceSuite(
  name: string,
  target: BackendConformanceTarget,
  runner: BackendConformanceRunner,
): void {
  const startBase = async (
    fx: TckFixture,
    backend: Scene3DBackend,
    extra: Partial<Parameters<Scene3DBackend['startRun']>[0]> = {},
  ): Promise<Scene3DBackendRun> => {
    return backend.startRun({
      document: fx.document,
      placements: fx.placements,
      registry: fx.registry,
      groundRaster: fx.groundRaster,
      simulationSeed: 42,
      readDisk: fx.readDisk,
      writeDisk: async (path, bytes) => {
        fx.writtenDisks.set(path, bytes.slice());
      },
      ...(target.engineOptions === undefined ? {} : { engineOptions: target.engineOptions }),
      ...extra,
    });
  };

  runner.describe(`Backend Conformance TCK (${name})`, () => {
    runner.it('handshakes v1 capabilities cleanly', async () => {
      const caps = await target.createBackend().handshake();
      assertEq(caps.protocolVersion, BACKEND_PROTOCOL_VERSION, 'protocolVersion');
      assert(caps.backendId.length > 0, 'backendId non-empty');
      assert(caps.backendVersion.length > 0, 'backendVersion non-empty');
      assert(caps.supportedScenes.includes('scene3d'), 'supports scene3d');
      assert(Number.isFinite(caps.maxTimeScale) && caps.maxTimeScale > 0, 'positive maxTimeScale');
    });

    runner.it(
      'reads all 12 sensor kinds, groundRaster reflectance, and atomic snapshots',
      async () => {
        const fx = await createTckFixture();
        const run = await startBase(fx, target.createBackend());
        try {
          await run.pause();
          const adv = await run.advance(5, {
            snapshot: {
              pose: true,
              physicsDebug: true,
              electrical: true,
              sensorDebug: {
                rayArrays: true,
                dynamicWelds: true,
                beacons: true,
                forceTorque: true,
                cameras: [{ instanceId: BOT_INST, cameraId: 'cam0' }],
              },
              sensors: [
                { instanceId: BOT_INST, kind: 'imu', sensorId: 'imu0', raw: true },
                { instanceId: BOT_INST, kind: 'encoder', sensorId: 'enc0' },
                { instanceId: BOT_INST, kind: 'sampleRay', sensorId: 'downRay' },
                { instanceId: BOT_INST, kind: 'contact', sensorId: 'touch0' },
                { instanceId: BOT_INST, kind: 'magneticField', sensorId: 'mag0' },
                { instanceId: BOT_INST, kind: 'gnss', sensorId: 'gnss0' },
                { instanceId: BOT_INST, kind: 'camera', sensorId: 'cam0' },
                { instanceId: BOT_INST, kind: 'rayArray', sensorId: 'lidar0' },
                { instanceId: BOT_INST, kind: 'forceTorque', sensorId: 'ft0' },
                { instanceId: BOT_INST, kind: 'weld', sensorId: 'grip' },
                { instanceId: BOT_INST, kind: 'scalarField', sensorId: 'therm0' },
                { instanceId: BOT_INST, kind: 'beacon', sensorId: 'rx0' },
              ],
            },
          });
          assertEq(adv.stopReason, 'completed', 'stopReason');
          assertEq(adv.stepsExecuted, 5, 'stepsExecuted');
          assert(adv.snapshot !== undefined, 'snapshot present');
          const snap = adv.snapshot;
          assertEq(snap.simTimePs, adv.simTimePs, 'snapshot simTimePs');
          assertEq(snap.stepCount, adv.stepCount, 'snapshot stepCount');
          assert(snap.pose?.bodyPoses instanceof Float32Array, 'pose.bodyPoses');
          assert(snap.pose.bodyComs instanceof Float32Array, 'pose.bodyComs');
          assert(snap.electrical !== undefined, 'electrical present');
          assert(snap.sensorDebug !== undefined, 'sensorDebug present');
          assert(snap.sensors?.length === 12, '12 sensors returned');
          for (let i = 0; i < BACKEND_SENSOR_KINDS.length; i += 1) {
            assertSensorSample(BACKEND_SENSOR_KINDS[i]!, snap.sensors[i]!);
          }
          const rayHit = snap.sensors[2] as ModelSampleRayHit;
          assert(rayHit.hit && rayHit.reflectance !== undefined, 'sampleRay reads groundRaster');
          const atomic = await run.readSnapshot({ pose: true, electrical: true });
          assertEq(atomic.simTimePs, adv.simTimePs, 'atomic readSnapshot matches simTimePs');
        } finally {
          await run.dispose();
        }
      },
    );

    runner.it(
      'supports sampleEverySteps, emitTelemetry, telemetry patch merging, and wrench/method ordering',
      async () => {
        const fx = await createTckFixture();
        const run = await startBase(fx, target.createBackend(), {
          telemetry: { electrical: true, physicsDebug: true },
        });
        try {
          await run.pause();
          const poses: number[] = [];
          const events: ModelEvent<Value>[] = [];
          run.onDidPoseFrame(() => poses.push(1));
          run.getModel(BOT_INST)?.events.onDidPing?.((ev) => events.push(ev));

          // Partial merge: disable physicsDebug must NOT clear electrical: true
          await run.setTelemetry({ physicsDebug: false });
          await run.applyExternalWrench({
            instanceId: BOT_INST,
            bodyId: 'chassis',
            forceN: [0, 5, 0],
            durationMs: 4,
          });
          const pingPromise = run.getModel(BOT_INST)!.methods.ping!('before-adv');
          const adv = await run.advance(6, {
            sampleEverySteps: 2,
            emitTelemetry: true,
            snapshot: { pose: true, electrical: true },
          });
          const pingReply = await pingPromise;
          assert(
            (pingReply as { tag: string }).tag === 'before-adv',
            'serial model call completed',
          );
          assertEq(events.length, 1, 'onDidModelEvent emitted');
          assertEq(adv.samples?.length, 3, '3 samples for 6 steps every 2 steps');
          assert(poses.length >= 1, 'emitTelemetry triggered pose frames');
          assertEq(adv.snapshot?.pose?.bodyComs, undefined, 'physicsDebug remained disabled');
        } finally {
          await run.dispose();
        }
      },
    );

    runner.it('allows pause() to preempt an in-flight long advance()', async () => {
      const fx = await createTckFixture();
      const run = await startBase(fx, target.createBackend());
      try {
        await run.pause();
        const budget = target.preemptionSteps ?? 4000;
        const advPromise = run.advance(budget);
        await new Promise((r) => setTimeout(r, 10));
        await run.pause();
        const res = await advPromise;
        assertEq(res.stopReason, 'paused', 'preempted advance returns stopReason=paused');
        assert(
          res.stepsExecuted < budget,
          `expected partial execution (<${budget}), got ${res.stepsExecuted}`,
        );
      } finally {
        await run.dispose();
      }
    });

    runner.it('applies binaryOverrides and flushes RFC 0029 dirty disks on stop()', async () => {
      const fx = await createTckFixture();
      const binaryOverrides = new Map<string, ReadonlyMap<string, Uint8Array>>([
        [BOT_INST, new Map([['fw', new Uint8Array([0xca, 0xfe, 0xba, 0xbe])]])],
      ]);
      const run = await startBase(fx, target.createBackend(), { binaryOverrides });
      try {
        await run.pause();
        const model = run.getModel(BOT_INST)!;
        assertEq(await model.methods.readFirmwareByte!(0), 0xca, 'binaryOverride byte 0');
        assertEq(await model.methods.readFirmwareByte!(3), 0xbe, 'binaryOverride byte 3');
        await model.methods.mutateDisk!({ offset: 0, value: 0x7a });
        await run.stop();
        const saved = fx.writtenDisks.get('u1/storage.bin');
        assert(saved !== undefined && saved[0] === 0x7a, 'dirty disk flushed on stop()');
      } finally {
        await run.dispose();
      }
    });

    runner.it(
      'supports optional L2 network bridge (mica.backend.net.v1) with step-boundary RX & stop cleanup',
      async () => {
        const fx = await createTckFixture();
        const net = createEchoNetworkHost();
        const run = await startBase(fx, target.createBackend(), { network: net.host });
        try {
          await run.pause();
          assert(
            net.attached.has(`${BOT_INST}:eth0`),
            'eth0 port attached before startRun settles',
          );
          const model = run.getModel(BOT_INST)!;
          const rxEvents: unknown[] = [];
          model.events.onDidNetRx?.((e) => rxEvents.push(e.value));

          const sent = await model.methods.sendNetFrame!([
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x08, 0x00,
            0xaa, 0x55,
          ]);
          assertEq(sent, true, 'TX frame queued');
          await run.advance(1); // flushes TX & echoes into RX ring
          assertEq(net.sent.length, 1, 'TX frame delivered to host');
          await run.advance(1); // delivers RX frame at step boundary
          assertEq(rxEvents.length, 1, 'RX frame delivered at next step boundary');

          net.emitLink({ portId: `${BOT_INST}:eth0`, linkUp: false, segment: 'down' });
          await run.advance(1);
          const state = (await model.methods.readNetState!(null)) as {
            linkUp: boolean;
            rxCount: number;
          };
          assertEq(state.linkUp, false, 'host link change delivered');
          assertEq(state.rxCount, 1, 'rxCount tracked');

          await run.stop();
          assert(net.detached.includes(`${BOT_INST}:eth0`), 'eth0 detached on stop()');
        } finally {
          await run.dispose();
        }
      },
    );

    runner.it('supports RFC 0034 machine-level debug when capabilities.debug is true', async () => {
      const fx = await createTckFixture();
      const run = await startBase(fx, target.createBackend());
      try {
        if (!run.capabilities.debug) return;
        await run.pause();
        assert(run.debug !== undefined, 'debug service exposed');
        const targets = run.debug.getTargets();
        assertEq(targets.length, 1, '1 debug target');
        const verified = await run.debug.setBreakpoints(BOT_INST, [
          { id: 'bp1', address: 1, addressSpace: 'code' },
        ]);
        assertEq(verified[0]?.verified, true, 'breakpoint verified');
        await run.debug.pause(BOT_INST);
        const stepRes = await run.debug.stepInstruction(BOT_INST);
        assertEq(stepRes.outcome, 'stopped', 'stepInstruction stopped at next instruction');
        const mem = await run.debug.readMemory(BOT_INST, 'ram', 0, 1);
        assertEq(mem[0], 0x42, 'stepped instruction wrote RAM[0]=0x42');
      } finally {
        await run.dispose();
      }
    });

    runner.it('reports physics/unknown-handle for unknown sensors', async () => {
      const fx = await createTckFixture();
      const run = await startBase(fx, target.createBackend());
      try {
        await run.pause();
        let caught: { code?: unknown } | undefined;
        try {
          await run.readSnapshot({
            sensors: [{ instanceId: BOT_INST, kind: 'imu', sensorId: 'missing-sensor' }],
          });
        } catch (err) {
          caught = err as { code?: unknown };
        }
        assertEq(caught?.code, BACKEND_ERROR_CODES.unknownHandle, 'unknown handle error code');
      } finally {
        await run.dispose();
      }
    });

    if (target.createConnectionPort !== undefined) {
      const openPort = target.createConnectionPort;
      runner.it(
        'reuses a single connection across start -> advance -> reset -> stop -> start and surfaces abrupt disconnect',
        async () => {
          const fx = await createTckFixture();
          const handle = await openPort();
          const conn = await createBackendConnection(handle.port);
          try {
            const s1 = await conn.startSession({
              document: fx.document,
              placements: fx.placements,
              registry: fx.registry,
              readDisk: fx.readDisk,
              writeDisk: async (path, bytes) => {
                fx.writtenDisks.set(path, bytes.slice());
              },
              ...(target.engineOptions === undefined
                ? {}
                : { engineOptions: target.engineOptions }),
            });
            assertEq(s1.state.status, 'paused', 'initial paused state');
            assertEq(s1.state.stepCount, 0, 'initial stepCount=0');
            await s1.advance(2);
            const resetSnap = await s1.reset();
            assertEq(resetSnap.stepCount, 0, 'reset resets stepCount to 0');
            assertEq(resetSnap.simTimePs, 0, 'reset resets simTimePs to 0');
            await s1.stop();

            const s2 = await conn.startSession({
              document: fx.document,
              placements: fx.placements,
              registry: fx.registry,
              readDisk: fx.readDisk,
              writeDisk: async (path, bytes) => {
                fx.writtenDisks.set(path, bytes.slice());
              },
              ...(target.engineOptions === undefined
                ? {}
                : { engineOptions: target.engineOptions }),
            });
            const s2State = await s2.getState();
            assertEq(s2State.stepCount, 0, 'reused session starts fresh');

            const faults: BackendFault[] = [];
            s2.onDidFault((f) => faults.push(f));
            await handle.close();
            await new Promise((r) => setTimeout(r, 20));
            assert(
              faults.some((f) => f.code === BACKEND_ERROR_CODES.disconnected),
              'abrupt disconnect surfaced backend/disconnected',
            );
          } finally {
            await conn.dispose();
            await handle.close();
          }
        },
      );
    }
  });
}
