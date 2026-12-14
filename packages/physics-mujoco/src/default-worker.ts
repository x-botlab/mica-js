export interface Scene3DCosimWorkerConnection {
  readonly port: MessagePort;
  onError?(listener: (error: { readonly message?: string }) => void): () => void;
  dispose(): void | Promise<void>;
}

export function createDefaultScene3DCosimWorker(): Scene3DCosimWorkerConnection {
  if (typeof Worker !== 'function') {
    throw new Error(
      '当前运行环境不支持 Web Worker，请通过 physics.createWorker 或 startRun 提供物理联仿运行器',
    );
  }
  const worker = new Worker(new URL('./cosim-worker-entry.js', import.meta.url), {
    type: 'module',
  });
  const channel = new MessageChannel();
  worker.postMessage({ port: channel.port2 }, [channel.port2]);
  return {
    port: channel.port1,
    onError(listener) {
      const handler = (event: ErrorEvent) => listener({ message: event.message });
      worker.addEventListener('error', handler);
      return () => worker.removeEventListener('error', handler);
    },
    dispose() {
      channel.port1.close();
      worker.terminate();
    },
  };
}
