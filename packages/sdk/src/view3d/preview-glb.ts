import { ImageUtils, WebIO } from '@gltf-transform/core';

export const DEVICE_PREVIEW_LIMITS = Object.freeze({
  bytes: 640 * 1024,
  triangles: 12_000,
  primitives: 32,
  textures: 4,
  textureEdge: 512,
});

export function readGlbJson(bytes: Uint8Array) {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.byteLength < 20 ||
    header.getUint32(0, true) !== 0x46546c67 ||
    header.getUint32(4, true) !== 2 ||
    header.getUint32(8, true) !== bytes.byteLength ||
    header.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('Expected a GLB 2.0 container');
  const length = header.getUint32(12, true);
  if (length > bytes.byteLength - 20) throw new Error('Truncated GLB JSON chunk');
  const json = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + length)),
  ) as import('@gltf-transform/core').GLTF.IGLTF;
  if (
    json.asset?.version !== '2.0' ||
    json.buffers?.length !== 1 ||
    json.buffers.some((buffer) => buffer.uri !== undefined) ||
    json.images?.some((image) => image.uri !== undefined || image.bufferView === undefined)
  ) {
    throw new Error('GLB geometry and images must be embedded');
  }
  return json;
}

/** Validates the static subset before a browser passes it to the renderer. */
export async function validateDevicePreviewGlb(bytes: Uint8Array): Promise<void> {
  const limits = DEVICE_PREVIEW_LIMITS;
  if (bytes.length > limits.bytes) throw new Error(`${bytes.length} bytes exceed ${limits.bytes}`);
  const json = readGlbJson(bytes);
  if (
    json.extensionsUsed?.length ||
    json.extensionsRequired?.length ||
    json.animations?.length ||
    json.skins?.length ||
    json.cameras?.length ||
    json.meshes?.some(
      (mesh) =>
        mesh.weights !== undefined ||
        mesh.primitives.some(
          (primitive) => primitive.targets?.length || (primitive.mode ?? 4) !== 4,
        ),
    ) ||
    json.materials?.some(
      (material) =>
        material.normalTexture ||
        material.occlusionTexture ||
        material.emissiveTexture ||
        material.pbrMetallicRoughness?.metallicRoughnessTexture,
    )
  ) {
    throw new Error('Preview supports static triangles with embedded base-color textures');
  }
  if (
    json.scenes?.length !== 1 ||
    (json.nodes?.length ?? 0) > 256 ||
    json.accessors?.some(
      (accessor) =>
        accessor.sparse !== undefined ||
        accessor.bufferView === undefined ||
        !Number.isSafeInteger(accessor.count) ||
        accessor.count < 1 ||
        accessor.count > limits.triangles * 3,
    )
  ) {
    throw new Error('Preview has an unsupported scene or accessor');
  }
  const visited = new Set<number>();
  function visit(index: number): void {
    const node = json.nodes?.[index];
    if (node === undefined || visited.has(index)) throw new Error('Invalid GLB node hierarchy');
    visited.add(index);
    for (const child of node.children ?? []) visit(child);
  }
  for (const node of json.scenes[0]?.nodes ?? []) visit(node);
  if (visited.size !== json.nodes?.length) throw new Error('Preview contains unused scene nodes');

  const document = await new WebIO().readBinary(bytes);
  const root = document.getRoot();
  const textures = root.listTextures();
  if (textures.length > limits.textures)
    throw new Error(`${textures.length} textures exceed ${limits.textures}`);
  for (const texture of textures) {
    const mime = texture.getMimeType();
    const image = texture.getImage();
    const size =
      image &&
      (mime === 'image/png' || mime === 'image/jpeg') &&
      ImageUtils.getMimeType(image) === mime
        ? ImageUtils.getSize(image, mime)
        : null;
    if (
      !size ||
      !size.every((edge) => Number.isSafeInteger(edge) && edge > 0 && edge <= limits.textureEdge)
    ) {
      throw new Error(
        `${texture.getName() || 'Texture'} must be an embedded PNG/JPEG within ${limits.textureEdge}px (got ${size?.join('x') ?? mime})`,
      );
    }
  }
  let primitives = 0;
  let triangles = 0;
  for (const node of root.listNodes()) {
    for (const primitive of node.getMesh()?.listPrimitives() ?? []) {
      const position = primitive.getAttribute('POSITION');
      const indices = primitive.getIndices()?.getArray();
      const count = indices?.length ?? position?.getCount() ?? 0;
      const textureInfo = primitive.getMaterial()?.getBaseColorTextureInfo();
      if (
        position === null ||
        count < 3 ||
        count % 3 !== 0 ||
        position.getType() !== 'VEC3' ||
        !position.getArray()?.every(Number.isFinite) ||
        indices?.some(
          (index: number) =>
            !Number.isSafeInteger(index) || index < 0 || index >= position.getCount(),
        ) ||
        (textureInfo && !primitive.getAttribute(`TEXCOORD_${textureInfo.getTexCoord()}`))
      ) {
        throw new Error(
          `Invalid triangle geometry or texture coordinates in ${node.getName() || 'mesh'}`,
        );
      }
      primitives += 1;
      triangles += count / 3;
    }
  }
  if (primitives === 0 || primitives > limits.primitives || triangles > limits.triangles) {
    throw new Error(
      `Preview has ${primitives} primitives and ${triangles} triangles (maximum ${limits.primitives} primitives and ${limits.triangles} triangles)`,
    );
  }
}
