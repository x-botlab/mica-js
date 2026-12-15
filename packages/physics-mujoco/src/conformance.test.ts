import { describe, it } from 'vitest';
import { defineBackendConformanceSuite } from '@mica-js/backend/conformance';
import { attachScene3DCosimWorker, createWebMujocoBackend } from './worker.js';

function loadModule(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

defineBackendConformanceSuite(
  'web-mujoco',
  {
    preemptionSteps: 2000,
    createBackend() {
      return createWebMujocoBackend({
        autoResume: false,
        createWorker() {
          let detach: (() => void) | undefined;
          let workerPort: MessagePort | undefined;
          const mockWorker = {
            postMessage(msg: { port: MessagePort }) {
              workerPort = msg.port;
              detach = attachScene3DCosimWorker(workerPort, { loadModule });
            },
            terminate() {
              detach?.();
              workerPort?.close();
            },
          };
          return mockWorker as unknown as Worker;
        },
      });
    },
    async createConnectionPort() {
      const channel = new MessageChannel();
      const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
      return {
        port: channel.port1,
        close() {
          detach();
          channel.port2.close();
          channel.port1.close();
        },
      };
    },
  },
  { describe, it },
);
