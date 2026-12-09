import { attachScene3DCosimWorker } from '@mica-js/physics-mujoco';

let detach: (() => void) | undefined;

globalThis.addEventListener('message', (event: MessageEvent<{ readonly port?: MessagePort }>) => {
  const port = event.data?.port;
  if (!(port instanceof MessagePort)) return;
  detach?.();
  detach = attachScene3DCosimWorker(port);
});
