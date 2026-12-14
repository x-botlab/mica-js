import { attachScene3DElectricalWorker } from '@mica-js/physics-mujoco';

globalThis.addEventListener(
  'message',
  (event: MessageEvent<{ readonly port?: MessagePort }>) => {
    const port = event.data?.port;
    if (port instanceof MessagePort) attachScene3DElectricalWorker(port);
  },
  { once: true },
);
