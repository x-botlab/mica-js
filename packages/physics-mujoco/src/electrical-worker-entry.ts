import { attachScene3DElectricalWorker } from './worker.js';

globalThis.addEventListener(
  'message',
  (event: MessageEvent<{ readonly port?: MessagePort }>) => {
    const port = event.data?.port;
    if (port instanceof MessagePort) attachScene3DElectricalWorker(port);
  },
  { once: true },
);
