/**
 * `disk` 属性的持久化句柄：编辑器在仿真停止时通过 `assetProvider.getFileHandle` 拿到它，
 * 把运行期改动写回属性绑定的项目资产。
 *
 * 只接受二进制资产与字节写入；`close()` 成功才落盘，`abort()` 丢弃本次改动，
 * 因此中途失败的写入不会污染已保存的映像。
 */
export interface WritableAsset {
  readonly name: string;
  readonly kind: 'binary' | 'image' | 'program';
  data: Uint8Array | string;
}

export function createWritableAssetHandle(
  asset: WritableAsset,
  persist: (bytes: Uint8Array) => void,
): Pick<FileSystemFileHandle, 'createWritable'> {
  if (asset.kind !== 'binary') throw new Error(`Unavailable writable asset ${asset.name}`);

  return {
    async createWritable() {
      // 编辑器总是写入完整映像；未显式写入时 close 就写回原内容，语义是不发生改动。
      let bytes = typeof asset.data === 'string' ? undefined : asset.data.slice();
      let closed = false;
      const requireOpen = () => {
        if (closed) throw new Error('The writable stream is closed');
      };

      return {
        async write(data: unknown) {
          requireOpen();
          if (!(data instanceof Uint8Array)) throw new Error('Only bytes can be written');
          bytes = data.slice();
        },
        async close() {
          requireOpen();
          closed = true;
          if (bytes === undefined) throw new Error('No bytes were written');
          asset.data = bytes;
          persist(bytes);
        },
        async abort() {
          closed = true;
        },
      } as unknown as FileSystemWritableFileStream;
    },
  };
}
