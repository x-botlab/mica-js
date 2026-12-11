import type { DeviceLock, DeviceRegistry, PackageFile } from '@mica-js/document/fused';
import { PreparationError } from '../fused/diagnostics.js';
import { openDevicePackage, type VerifiedPackage } from '../fused/package.js';
import { DEVICE_PREVIEW_LIMITS, validateDevicePreviewGlb } from './preview-glb.js';

export interface DevicePreviewInfo {
  readonly lock: DeviceLock;
  readonly supportsView3d: boolean;
  readonly preview: (PackageFile & { readonly src: string }) | undefined;
}

export class DevicePreviewError extends Error {
  readonly code = 'preview3d/corrupt';
}

function describe(device: VerifiedPackage): DevicePreviewInfo {
  const src = device.manifest.preview3d?.src;
  const file = src === undefined ? undefined : device.files[src];
  if (src !== undefined && (file === undefined || file.size > DEVICE_PREVIEW_LIMITS.bytes)) {
    throw new DevicePreviewError(
      `${device.lock.id}@${device.lock.version}: invalid preview file record for ${src}`,
    );
  }
  return {
    lock: device.lock,
    supportsView3d: device.manifest.entries?.view3d !== undefined,
    preview: src === undefined || file === undefined ? undefined : { src, ...file },
  };
}

/** Discovers the preview from the verified manifest without reading the GLB. */
export async function discoverDevicePreview(
  registry: DeviceRegistry,
  lock: DeviceLock,
): Promise<DevicePreviewInfo> {
  return describe(await openDevicePackage(registry, lock));
}

/** Returns undefined when this release has no preview. Registry failures propagate to the host. */
export async function readDevicePreview(
  registry: DeviceRegistry,
  lock: DeviceLock,
): Promise<Uint8Array | undefined> {
  const device = await openDevicePackage(registry, lock);
  const { preview } = describe(device);
  if (preview === undefined) return undefined;
  let bytes: Uint8Array;
  try {
    bytes = await device.read(preview.src, DEVICE_PREVIEW_LIMITS.bytes);
  } catch (error) {
    if (error instanceof PreparationError || isMissingFile(error)) {
      throw new DevicePreviewError(
        `Cannot verify ${device.lock.id}@${device.lock.version}/${preview.src}: ${error.message}`,
        { cause: error },
      );
    }

    function isMissingFile(error: unknown): error is Error {
      return (
        error instanceof Error &&
        (('code' in error && error.code === 'ENOENT') ||
          ('status' in error && error.status === 404))
      );
    }
    throw error;
  }
  try {
    await validateDevicePreviewGlb(bytes);
  } catch (error) {
    throw new DevicePreviewError(
      `Invalid ${device.lock.id}@${device.lock.version}/${preview.src}: ${String(error)}`,
      { cause: error },
    );
  }
  return bytes;
}
