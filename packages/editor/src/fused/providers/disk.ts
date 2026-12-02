import type { DiskWriter } from '@mica-js/sdk/fused';
import type { IAssetProvider } from './index';

export function createAssetDiskWriter(
  provider?: Pick<IAssetProvider, 'getFileHandle'>,
): DiskWriter | undefined {
  const getFileHandle = provider?.getFileHandle?.bind(provider);
  if (getFileHandle === undefined) return undefined;

  return async (assetId, bytes) => {
    const file = await getFileHandle(assetId);
    const stream = await file.createWritable({ keepExistingData: false });
    try {
      await stream.write(bytes.slice());
      await stream.close();
    } catch (cause) {
      await stream.abort(cause).catch(() => undefined);
      throw cause;
    }
  };
}
