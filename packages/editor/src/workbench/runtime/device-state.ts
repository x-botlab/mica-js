import type { RuntimeDiagnostic } from '@mica-js/sdk/fused';
import type { IFusedDeviceStateImage, IFusedModelEventWire } from './protocol';
import { FusedBridgeError } from './wire';

export interface IDeviceStateDocument {
  readonly dependencies: Readonly<Record<string, { readonly version: string }>>;
  readonly instances: readonly { readonly id: string; readonly device: string }[];
}

export interface IDeviceStateBinding {
  readonly device: string;
  readonly version: string;
  readonly slot: string;
  readonly formatVersion: number;
  readonly byteLength: number;
  readonly property: string;
  readonly method: string;
  readonly event: string;
}

/** The caller scopes these keys to its account/workspace and stable document ID. */
export interface IDeviceStateKey {
  readonly instanceId: string;
  readonly device: string;
  readonly slot: string;
  readonly formatVersion: number;
}

export interface IDeviceStateProvider {
  readonly bindings: readonly IDeviceStateBinding[];
  read(key: IDeviceStateKey, signal: AbortSignal): Promise<Uint8Array | undefined>;
  /** Atomically replace the slot. Resolve only after the write has committed. */
  write(key: IDeviceStateKey, image: Uint8Array, signal: AbortSignal): Promise<void>;
}

interface Slot {
  readonly key: IDeviceStateKey;
  readonly request: IFusedDeviceStateImage;
  saved: Uint8Array | undefined;
  latest: Uint8Array | undefined;
  writing: Promise<void> | undefined;
}

const equal = (a: Uint8Array | undefined, b: Uint8Array): boolean =>
  a !== undefined && a.length === b.length && a.every((value, index) => value === b[index]);

export function createDeviceState(
  provider: IDeviceStateProvider,
  document: IDeviceStateDocument,
  report: (entry: RuntimeDiagnostic) => void,
) {
  const lifetime = new AbortController();
  let active: { generation: number; slots: Map<string, Slot> } | undefined;

  function failure(kind: 'read' | 'write' | 'invalid', instanceId: string, cause: unknown) {
    const error = new FusedBridgeError(
      `device-state/${kind}-failed`,
      `Device state ${kind} for "${instanceId}": ${cause instanceof Error ? cause.message : String(cause)}`,
      { instanceId },
    );
    report({ code: error.code, message: error.message, instanceId });
    return error;
  }

  function startWrite(slot: Slot): Promise<void> {
    if (slot.writing !== undefined) return slot.writing;
    slot.writing = Promise.resolve()
      .then(async () => {
        while (slot.latest !== undefined && !equal(slot.saved, slot.latest)) {
          const snapshot = slot.latest;
          try {
            await provider.write(slot.key, snapshot.slice(), lifetime.signal);
          } catch (cause) {
            throw failure('write', slot.key.instanceId, cause);
          }
          slot.saved = snapshot;
        }
      })
      .finally(() => {
        slot.writing = undefined;
      });
    return slot.writing;
  }

  function observe(slot: Slot, image: unknown, checkpoint = false): void {
    if (checkpoint && image instanceof Uint8Array && image.length === 0) return;
    if (!(image instanceof Uint8Array) || image.length !== slot.request.byteLength) {
      const error = failure('invalid', slot.key.instanceId, 'Invalid image length or type');
      if (checkpoint) throw error;
      return;
    }
    if (equal(slot.latest ?? slot.saved, image)) return;
    slot.latest = image.slice();
    if (!checkpoint) void startWrite(slot).catch(() => undefined);
  }

  return {
    async read() {
      const slots = new Map<string, Slot>();
      for (const instance of document.instances) {
        const version = document.dependencies[instance.device]?.version;
        const binding = provider.bindings.find(
          (entry) => entry.device === instance.device && entry.version === version,
        );
        if (binding === undefined) continue;
        const { device, slot, formatVersion, byteLength, property, method, event } = binding;
        const key = { instanceId: instance.id, device, slot, formatVersion };
        const bytes = await Promise.resolve()
          .then(() => provider.read(key, lifetime.signal))
          .catch((cause: unknown) => {
            throw failure('read', instance.id, cause);
          });
        if (
          bytes !== undefined &&
          (!(bytes instanceof Uint8Array) || bytes.length !== byteLength)
        ) {
          throw failure('invalid', instance.id, 'Invalid image length or type');
        }
        const request = {
          instanceId: instance.id,
          property,
          method,
          event,
          byteLength,
          ...(bytes === undefined ? {} : { image: bytes.slice() }),
        };
        slots.set(instance.id, {
          key,
          request,
          saved: undefined,
          latest: undefined,
          writing: undefined,
        });
      }
      return { slots, requests: Array.from(slots.values(), (slot) => slot.request) };
    },

    activate(
      generation: number,
      slots: Map<string, Slot>,
      baselines: readonly {
        readonly instanceId: string;
        readonly image: Uint8Array;
      }[],
    ) {
      for (const { instanceId, image } of baselines) {
        const slot = slots.get(instanceId);
        if (slot !== undefined) slot.saved = image.slice();
      }
      const previous = active;
      active = { generation, slots };
      return () => {
        active = previous;
      };
    },

    event(event: IFusedModelEventWire): void {
      if (active === undefined || event.stateGeneration !== active.generation) return;
      const slot = active.slots.get(event.instanceId);
      if (slot?.request.event === event.event) observe(slot, event.payload.value);
    },

    async checkpoint(call?: (id: string, method: string) => Promise<unknown>): Promise<void> {
      if (active === undefined) return;
      const slots = [...active.slots.values()];
      if (call !== undefined) {
        for (const slot of slots) {
          observe(slot, await call(slot.key.instanceId, slot.request.method), true);
        }
      }
      const results = await Promise.allSettled(slots.map(startWrite));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },

    clear() {
      active = undefined;
    },
    dispose() {
      lifetime.abort();
    },
  };
}
