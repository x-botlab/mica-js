import type { Accessor, Material, Scene, Texture, TextureInfo } from '@gltf-transform/core';
import sharp from 'sharp';

const SIZE = 512;
const MAX_BYTES = 50 * 1024;
type Point = readonly [number, number, number];
type Raster = { readonly pixels: Buffer; readonly width: number; readonly height: number };
interface Part {
  readonly projected: readonly Point[];
  readonly indices: Accessor | null;
  readonly uv: Accessor | null;
  readonly texture: Texture | null | undefined;
  readonly info: TextureInfo | null | undefined;
  readonly material: Material | null;
}

const view = unit([1, 0.85, 1.3]);
const right = unit([view[2], 0, -view[0]]);
const up = cross(view, right);
const lightDirection = unit([-0.3, -0.55, 1]);

export async function renderDeviceCover(scene: Scene): Promise<Uint8Array> {
  const textures = new Map<Texture, Promise<Raster>>();
  const meshes = scene.listChildren().flatMap((child) => {
    const parts: Part[] = [];
    child.traverse((node) => {
      const mesh = node.getMesh();
      if (!mesh) return;
      if (node.getSkin()) throw new Error(`Cannot render skinned mesh ${node.getName()}`);
      const matrix = node.getWorldMatrix();
      for (const primitive of mesh.listPrimitives()) {
        if (primitive.getMode() !== 4 || primitive.listTargets().length > 0)
          throw new Error(`Expected static triangle geometry in ${node.getName()}`);
        const positions = primitive.getAttribute('POSITION');
        if (!positions) throw new Error(`Mesh ${node.getName()} has no positions`);
        const projected: Point[] = [];
        for (let vertex = 0; vertex < positions.getCount(); vertex++) {
          const [x, y, z] = positions.getElement(vertex, [0, 0, 0]) as [number, number, number];
          const world: Point = [
            matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
            matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
            matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
          ];
          projected.push([dot(right, world), dot(up, world), dot(view, world)]);
        }
        const material = primitive.getMaterial();
        const texture = material?.getBaseColorTexture();
        const info = material?.getBaseColorTextureInfo();
        const uv =
          texture && info ? primitive.getAttribute(`TEXCOORD_${info.getTexCoord()}`) : null;
        if (texture && !uv) throw new Error(`Missing texture coordinates in ${node.getName()}`);
        parts.push({ projected, indices: primitive.getIndices(), uv, texture, info, material });
      }
    });
    return parts;
  });

  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const { projected } of meshes) {
    for (const [x, y] of projected) {
      xMin = Math.min(xMin, x);
      xMax = Math.max(xMax, x);
      yMin = Math.min(yMin, y);
      yMax = Math.max(yMax, y);
    }
  }
  const span = Math.max(xMax - xMin, yMax - yMin);
  if (!Number.isFinite(span) || span <= 0) throw new Error('No visible geometry');
  const scale = (SIZE * 0.86) / span;
  const xOrigin = (xMin + xMax) / 2;
  const yOrigin = (yMin + yMax) / 2;
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const depth = new Float64Array(SIZE * SIZE).fill(-Infinity);

  for (const { projected, indices, uv, texture, info, material } of meshes) {
    let image: Raster | undefined;
    if (texture) {
      const decoding = textures.get(texture) ?? decode(texture);
      textures.set(texture, decoding);
      image = await decoding;
    }
    const color = material?.getBaseColorFactor() ?? [1, 1, 1, 1];
    const vertices: Point[] = projected.map(([x, y, z]) => [
      SIZE / 2 + (x - xOrigin) * scale,
      SIZE / 2 - (y - yOrigin) * scale,
      z * scale,
    ]);
    const count = indices?.getCount() ?? vertices.length;
    if (count % 3 !== 0) throw new Error('Incomplete triangle');
    for (let index = 0; index < count; index += 3) {
      const ia = indices?.getScalar(index) ?? index;
      const ib = indices?.getScalar(index + 1) ?? index + 1;
      const ic = indices?.getScalar(index + 2) ?? index + 2;
      const a = vertices[ia];
      const b = vertices[ib];
      const c = vertices[ic];
      if (!a || !b || !c) throw new Error('Triangle index is out of range');
      const area = edge(a, b, c[0], c[1]);
      if (Math.abs(area) < 1e-8) continue;
      const normal = unit(cross(subtract(b, a), subtract(c, a)));
      const light = 0.68 + 0.32 * Math.abs(dot(normal, lightDirection));
      const uvs = uv
        ? ([sampleUv(uv, ia), sampleUv(uv, ib), sampleUv(uv, ic)] as const)
        : undefined;
      const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
      const maxX = Math.min(SIZE - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
      const maxY = Math.min(SIZE - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const wa = edge(b, c, x + 0.5, y + 0.5) / area;
          const wb = edge(c, a, x + 0.5, y + 0.5) / area;
          const wc = 1 - wa - wb;
          if (wa < 0 || wb < 0 || wc < 0) continue;
          const z = a[2] * wa + b[2] * wb + c[2] * wc;
          const pixel = y * SIZE + x;
          if (z <= depth[pixel]!) continue;
          let offset = 0;
          if (image && uvs) {
            const u = uvs[0][0] * wa + uvs[1][0] * wb + uvs[2][0] * wc;
            const v = uvs[0][1] * wa + uvs[1][1] * wb + uvs[2][1] * wc;
            offset =
              4 *
              (texel(v, image.height, info?.getWrapT()) * image.width +
                texel(u, image.width, info?.getWrapS()));
          }
          const alpha = color[3] * (image ? image.pixels[offset + 3]! / 255 : 1);
          const mode = material?.getAlphaMode();
          if (
            (mode === 'MASK' && alpha < material!.getAlphaCutoff()) ||
            (mode === 'BLEND' && alpha < 0.05)
          )
            continue;
          depth[pixel] = z;
          for (let channel = 0; channel < 3; channel++) {
            const sampled = image ? image.pixels[offset + channel]! / 255 : 1;
            rgba[pixel * 4 + channel] = Math.round(
              255 * toSrgb(toLinear(sampled) * color[channel]! * light),
            );
          }
          rgba[pixel * 4 + 3] = mode === 'BLEND' ? Math.round(alpha * 255) : 255;
        }
      }
    }
  }

  if (!depth.some(Number.isFinite)) throw new Error('No visible pixels');
  for (const colours of [256, 128, 64]) {
    const png = await sharp(rgba, { raw: { width: SIZE, height: SIZE, channels: 4 } })
      .png({ compressionLevel: 9, palette: true, colours, dither: 0 })
      .toBuffer();
    if (png.byteLength <= MAX_BYTES) return png;
  }
  throw new Error(`PNG cover exceeds ${MAX_BYTES / 1024} KiB`);
}

async function decode(texture: Texture): Promise<Raster> {
  const image = texture.getImage();
  if (!image) throw new Error(`Missing embedded texture ${texture.getName()}`);
  const { data, info } = await sharp(image)
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { pixels: data, width: info.width, height: info.height };
}

function sampleUv(uv: Accessor, index: number): [number, number] {
  return uv.getElement(index, [0, 0]) as [number, number];
}

function texel(value: number, size: number, wrap = 10497): number {
  if (wrap === 10497) value -= Math.floor(value);
  if (wrap === 33648) value = 1 - Math.abs((((value % 2) + 2) % 2) - 1);
  return Math.min(size - 1, Math.max(0, Math.floor(value * size)));
}

function edge(a: Point, b: Point, x: number, y: number): number {
  return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
}

function subtract(a: Point, b: Point): Point {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Point, b: Point): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Point, b: Point): Point {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit([x, y, z]: Point): Point {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

function toLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function toSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}
