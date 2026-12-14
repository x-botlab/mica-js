import {
  ColorUtils,
  Document,
  Logger,
  NodeIO,
  Verbosity,
  type GLTF,
  type Node,
  type Scene,
} from '@gltf-transform/core';
import { copyToDocument } from '@gltf-transform/functions';
import type { UnifiedDeviceManifest } from '@mica-js/document/fused';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import sharp from 'sharp';
import { openDevicePackage, releaseIntegrity } from '../fused/package.js';
import { resolveInstanceProperties } from '../fused/properties.js';
import { createRegistration } from '../view3d/registration.js';
import type {
  View3DModule,
  View3DNode,
  View3DNodeHandle,
  View3DRenderScene,
} from '../view3d/types.js';
import { createRelease, type DevicePackageFile } from './unified-package.js';
import { renderDeviceCover } from './device-cover.js';

export const GENERATED_COVER_PATH = 'preview/cover.png';

export async function generateDeviceCover(
  manifest: UnifiedDeviceManifest,
  files: readonly DevicePackageFile[],
  entry: string,
): Promise<Uint8Array> {
  const release = createRelease(manifest, files);
  const lock = {
    id: release.id,
    version: release.version,
    integrity: await releaseIntegrity(release),
  };
  const bytesByPath = new Map(files.map(({ path, data }) => [path, data]));
  const device = await openDevicePackage(
    {
      async open() {
        return {
          lock,
          files: release.files,
          async read(path) {
            return new Uint8Array(bytesByPath.get(path)!);
          },
        };
      },
    },
    lock,
  );
  const { props } = await resolveInstanceProperties({
    instanceId: 'preview',
    package: device,
    descriptors: Object.fromEntries(
      Object.entries(manifest.properties ?? {}).filter(
        ([, property]) => property.default !== undefined,
      ),
    ),
    overrides: {},
    irProperties: new Map(),
    pointer: ['properties'],
  });

  const io = new NodeIO();
  const document = new Document().setLogger(new Logger(Verbosity.WARN));
  const scene = document.createScene('Device preview');
  const buffer = document.createBuffer();
  const nodes = new Map<Node, string | undefined>();
  const models = new Map<string, Promise<Document>>();
  const newNode = (input: View3DNode): Node => {
    const node = document.createNode(input.id);
    setPose(node, input.pose);
    nodes.set(node, input.body);
    return node;
  };

  const renderer: View3DRenderScene = {
    dispose() {},
    place() {},
    addMesh(_id, mesh) {
      const node = newNode(mesh);
      const color: [number, number, number, number] = [1, 1, 1, 1];
      ColorUtils.hexToFactor(Number.parseInt(mesh.color.slice(1), 16), color);
      const material = document
        .createMaterial(mesh.id)
        .setBaseColorFactor(color)
        .setMetallicFactor(0)
        .setDoubleSided(true);
      const count = mesh.verticesMm.length;
      const primitive = document
        .createPrimitive()
        .setMaterial(material)
        .setAttribute(
          'POSITION',
          document
            .createAccessor()
            .setBuffer(buffer)
            .setType('VEC3')
            .setArray(
              Float32Array.from(
                mesh.verticesMm.flatMap((point) => point.map((value) => value / 1000)),
              ),
            ),
        )
        .setIndices(
          document
            .createAccessor()
            .setBuffer(buffer)
            .setType('SCALAR')
            .setArray(
              count <= 65536 ? Uint16Array.from(mesh.triangles) : Uint32Array.from(mesh.triangles),
            ),
        );
      node.setMesh(document.createMesh(mesh.id).addPrimitive(primitive));
      let image: ReturnType<typeof encodeRaster> | undefined;
      let texture: ReturnType<Document['createTexture']> | undefined;
      const handle: View3DNodeHandle = {
        setEmissive() {},
        updateTexture(raster) {
          if (!mesh.uvs) throw new Error(`Mesh ${mesh.id} requires UV coordinates for its texture`);
          image = encodeRaster(raster);
          void image.catch(() => {});
        },
      };
      if (mesh.uvs) {
        primitive.setAttribute(
          'TEXCOORD_0',
          document
            .createAccessor()
            .setBuffer(buffer)
            .setType('VEC2')
            .setArray(Float32Array.from(mesh.uvs.flat())),
        );
      }
      if (mesh.texture) handle.updateTexture(mesh.texture);
      pendingTextures.push(async () => {
        if (image === undefined) return;
        texture ??= document.createTexture(mesh.id).setMimeType('image/png');
        material.setBaseColorTexture(texture.setImage(await image));
      });
      return handle;
    },
    async loadGlb(_id, input, bytes) {
      const node = newNode(input);
      let model = models.get(input.src);
      if (model === undefined) {
        requireEmbeddedGlb(bytes);
        model = io.readBinary(bytes);
        models.set(input.src, model);
      }
      const source = await model;
      const root = source.getRoot();
      const sourceScene = root.getDefaultScene() ?? root.listScenes()[0];
      if (!sourceScene) throw new Error(`GLB ${input.src} has no scene`);
      const children = sourceScene.listChildren();
      const copies = copyToDocument(document, source, children);
      for (const child of children) node.addChild(copies.get(child) as Node);
      return {
        setEmissive() {},
        updateTexture() {
          throw new Error('Cannot update a GLB texture through this handle');
        },
      };
    },
  };
  const pendingTextures: Array<() => Promise<void>> = [];
  const registration = createRegistration(
    renderer,
    { id: 'preview', device: lock.id },
    undefined,
    device,
    props,
  );
  const bundled = bytesByPath.get(entry);
  if (!bundled) throw new Error(`Missing bundled 3D entry ${entry}`);
  const module = (await import(
    `data:text/javascript;base64,${Buffer.from(bundled).toString('base64')}`
  )) as View3DModule;
  try {
    const instance = await module.create(registration.context);
    if (instance === null || typeof instance !== 'object')
      throw new Error('create(ctx) must return an instance object');
    try {
      const placement = await registration.finish();
      attachNodes(document, scene, nodes, placement.bodies);
      await Promise.all(pendingTextures.map((finish) => finish()));
    } finally {
      instance.dispose?.();
    }
  } finally {
    await registration.drain();
  }

  return renderDeviceCover(scene);
}

function setPose(node: Node, pose: Scene3DPose | undefined): void {
  if (pose === undefined) return;
  const [x, y, z] = pose.positionMm;
  node.setTranslation([x / 1000, y / 1000, z / 1000]).setRotation([...pose.orientation]);
}

function attachNodes(
  document: Document,
  scene: Scene,
  nodes: ReadonlyMap<Node, string | undefined>,
  bodies: readonly { readonly id: string; readonly pose: Scene3DPose }[],
) {
  const parents = new Map(
    bodies.map((body) => {
      const node = document.createNode(body.id);
      setPose(node, body.pose);
      scene.addChild(node);
      return [body.id, node];
    }),
  );
  for (const [node, body] of nodes)
    (body === undefined ? scene : parents.get(body)!).addChild(node);
}

function encodeRaster({
  width,
  height,
  format,
  data,
}: import('../view3d/types.js').View3DRasterTexture) {
  return sharp(Uint8Array.from(data), {
    raw: { width, height, channels: format === 'rgba' ? 4 : 1 },
  })
    .png()
    .toBuffer();
}

function requireEmbeddedGlb(bytes: Uint8Array): void {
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
  ) as GLTF.IGLTF;
  if (
    json.asset?.version !== '2.0' ||
    json.buffers?.length !== 1 ||
    json.buffers.some((buffer) => buffer.uri !== undefined) ||
    json.images?.some((image) => image.uri !== undefined || image.bufferView === undefined)
  )
    throw new Error('GLB geometry and images must be embedded');
}
