/**
 * Shared sandbox worker contracts and host-side RPC service registration for simulation guests.
 */
import type { RpcEndpoint } from '@mica-js/core/rpc';
import type { DeviceLock, DeviceRegistry, PackageFiles } from '@mica-js/document/fused';
import type { DiskReader, DiskWriter, ProgramSources, ResourceResolver } from '@mica-js/sdk/fused';
import type { SandboxWorkerError } from '@mica-js/sandbox';
import { packageLockKey } from '../packages';
import { fusedHostPackageService, fusedHostResourceService } from '../protocol';
import { transferPackageBytes, transferProgramArtifact, transferResourceBytes } from '../wire';

/** Sandbox worker the runtime drives; `@mica-js/sandbox`'s `SandboxWorker` satisfies it. */
export interface IFusedWorker {
  readonly state: 'ready' | 'terminated';
  readonly ready: Promise<void>;
  onError?(listener: (error: SandboxWorkerError) => void): () => void;
  postMessage(message: unknown, options?: readonly Transferable[]): void;
  terminate(reason?: string): Promise<void>;
}

/** Worker construction options the runtime forwards to the generated sandbox class. */
export interface IFusedWorkerOptions {
  /** Element that hosts the hidden sandbox iframe. */
  readonly container?: HTMLElement;
  readonly name?: string;
}

/** Host package and resource services registered on a sandbox worker RPC endpoint. */
export interface ISimulationHostServicesOptions {
  readonly registry: DeviceRegistry;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
}

/** Registers package and resource host RPC services for a sandbox guest endpoint. */
export function registerSimulationHostServices(
  endpoint: RpcEndpoint,
  options: ISimulationHostServicesOptions,
): void {
  const opened = new Map<string, Promise<PackageFiles>>();
  const openLock = (lock: DeviceLock): Promise<PackageFiles> => {
    const key = packageLockKey(lock);
    let pending = opened.get(key);
    if (pending === undefined) {
      pending = options.registry.open(lock);
      opened.set(key, pending);
    }
    return pending;
  };
  endpoint.register(
    fusedHostPackageService,
    {
      async open(lock: DeviceLock) {
        const files = await openLock(lock);
        return { lock: files.lock, files: files.files };
      },
      async read(lock: DeviceLock, path: string) {
        const files = await openLock(lock);
        const bytes = await files.read(path);
        if (!(bytes instanceof Uint8Array)) {
          throw new Error(`The registry returned no bytes for ${lock.id}/${path}.`);
        }
        // The transfer hands the buffer to the guest, so the editor keeps its own copy.
        return bytes.slice();
      },
    },
    { transfer: transferPackageBytes },
  );
  endpoint.register(
    fusedHostResourceService,
    {
      async readResource(request) {
        if (options.resolveResource === undefined) {
          throw new Error(
            `No resource resolver is configured for ${request.instanceId}/${request.property}.`,
          );
        }
        return (await options.resolveResource(request)).slice();
      },
      async readDisk(path) {
        if (options.readDisk === undefined) throw new Error('No deviceData reader is configured.');
        return (await options.readDisk(path)).slice();
      },
      async writeDisk(path, bytes) {
        if (options.writeDisk === undefined) throw new Error('No disk writer is configured.');
        await options.writeDisk(path, bytes);
      },
      async resolveProgramProject(id, target) {
        if (!options.programs?.projects) throw new Error('No program project provider configured.');
        const artifact = await options.programs.projects.resolve(id, target);
        // The transfer hands the buffers to the guest, so the editor keeps its own copy; the
        // fingerprint identifies that copy and must survive the rebuild.
        const copy =
          artifact.kind === 'memory'
            ? { kind: 'memory' as const, format: artifact.format, data: artifact.data.slice() }
            : {
                kind: 'filesystem' as const,
                files: artifact.files.map((file) => ({ path: file.path, data: file.data.slice() })),
              };
        return artifact.fingerprint === undefined
          ? copy
          : { ...copy, fingerprint: artifact.fingerprint };
      },
    },
    {
      transfer: (member, value) =>
        member === 'resolveProgramProject'
          ? transferProgramArtifact(member, value)
          : transferResourceBytes(member, value),
    },
  );
}
