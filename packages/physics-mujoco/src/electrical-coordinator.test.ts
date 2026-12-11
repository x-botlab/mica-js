import { toTimePs } from '@mica-js/core';
import { createRpc } from '@mica-js/core/rpc';
import type { PhysicsWorld } from '@mica-js/sdk/view3d';
import { expect, it } from 'vitest';
import { createElectricalCoordinator } from './electrical-coordinator.js';
import { electricalService } from './electrical-worker.js';

it('sends feedback to a slow board before its reply and uses motor commands on the next step', async () => {
  const unavailable = () => {
    throw new Error('Unexpected resource or sensor request');
  };
  const commands = new Map<string, number>();
  const applied: number[][] = [];
  const world: PhysicsWorld = {
    bodyCount: 0,
    bodyIndex: () => undefined,
    setActuator: (id, _actuator, value) => {
      commands.set(id, value);
    },
    applyExternalWrench: unavailable,
    readImu: unavailable,
    readEncoder: unavailable,
    readSampleRay: unavailable,
    readContact: unavailable,
    step: () => {
      applied.push([commands.get('a') ?? 0, commands.get('b') ?? 0]);
    },
    snapshotPoses: unavailable,
    reset: () => commands.clear(),
    dispose() {},
  };
  const runtime = await createElectricalCoordinator(
    {
      host: {
        open: unavailable,
        read: unavailable,
        resolveResource: unavailable,
        readDisk: unavailable,
        writeDisk: unavailable,
        resolveProgram: unavailable,
      },
      spawn() {
        const { port1, port2 } = new MessageChannel();
        const rpc = createRpc(port2);
        let id: string;
        let release: (() => void) | undefined;
        rpc.register(electricalService, {
          async start(request) {
            id = request.document.instances[0]!.id;
            return [];
          },
          async advance() {
            if (id === 'b') {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                  () => reject(new Error('Physics feedback waited for the electrical reply')),
                  1_000,
                );
                release = () => {
                  clearTimeout(timer);
                  resolve();
                };
              });
            }
            return new Map([[id, new Map([['motor', id === 'a' ? 1 : 2]])]]);
          },
          async feedback() {
            release?.();
            return { commands: new Map(), pins: [] };
          },
          readPins: () => [],
          call: unavailable,
          async reset() {},
          async dispose() {},
          onDidDiagnostic: () => () => {},
          onDidModelEvent: () => () => {},
        });
        return {
          port: port1,
          dispose() {
            rpc.dispose();
            port1.close();
            port2.close();
          },
        };
      },
    },
    {
      document: {
        version: 2,
        instances: ['a', 'b'].map((id) => ({
          id,
          device: 'test:board',
          placement: { x: 0, y: 0, rotation: 0 },
        })),
        dependencies: {},
        nodes: [],
        wires: [],
        labels: [],
        references: [],
      },
      registry: { open: unavailable },
      loadModule: unavailable,
      step: toTimePs(2, 'ms'),
      physics: {
        getBridge: () => undefined,
        step: (seconds) => world.step(seconds, 4),
        reset: world.reset,
      },
    },
    world,
    new Map(),
    0,
    () => false,
    true,
  );
  if (runtime === undefined) throw new Error('Expected fast mode to create electrical workers');
  try {
    await runtime.step();
    await runtime.step();
    await runtime.reset();
    await runtime.step();
    expect(applied).toEqual([
      [0, 0],
      [1, 2],
      [0, 0],
    ]);
  } finally {
    await runtime.dispose();
  }
});
