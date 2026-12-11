import { attachScene3DCosimWorker } from '@mica-js/physics-mujoco';

let detach: (() => void) | undefined;

globalThis.addEventListener('message', (event: MessageEvent<{ readonly port?: MessagePort }>) => {
  const port = event.data?.port;
  if (!(port instanceof MessagePort)) return;
  detach?.();
  detach = attachScene3DCosimWorker(port, {
    spawnElectricalWorker() {
      const worker = new Worker(new URL('./scene-3d-electrical-worker.ts', import.meta.url), {
        type: 'module',
      });
      const channel = new MessageChannel();
      worker.postMessage({ port: channel.port2 }, [channel.port2]);
      return {
        port: channel.port1,
        onError: (listener) => worker.addEventListener('error', listener),
        dispose() {
          channel.port1.close();
          worker.terminate();
        },
      };
    },
  });
});
