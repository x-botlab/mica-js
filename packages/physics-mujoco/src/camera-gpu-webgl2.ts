import type { CompiledCameraRayTable } from './camera-optics.js';
import type { CompiledGroundOpticalTexture, CompiledSceneTape } from './optical.js';

/** Default `pixels * geoms` threshold above which WebGL2-PBO GPU rasterization engages. */
export const GPU_RASTER_PIXEL_GEOM_THRESHOLD = 4_000_000;

export interface GpuGeomPoolInput {
  readonly activeCount: number;
  readonly poseVersion: number;
  readonly bodyIds: Int32Array;
  readonly shapeKind: Uint8Array;
  readonly shapeP0: Float64Array;
  readonly shapeP1: Float64Array;
  readonly shapeP2: Float64Array;
  readonly pxJ: Float64Array;
  readonly pyJ: Float64Array;
  readonly pzJ: Float64Array;
  readonly rmat: Float64Array;
  readonly boundRadiusM: Float64Array;
  readonly samplerMeta: readonly GpuGeomSamplerInput[];
}

export interface GpuGeomSamplerInput {
  readonly isZAligned: boolean;
  readonly fallbackColor: readonly [number, number, number] | undefined;
  readonly fallbackReflectance: number | undefined;
  readonly hasRasterMap: boolean;
}

export interface GpuRenderCameraRequest {
  readonly width: number;
  readonly height: number;
  readonly nearM: number;
  readonly farM: number;
  readonly farMm: number;
  readonly format: 'gray' | 'rgb' | 'depth';
  readonly excludeBodyId: number;
  readonly rayTable: CompiledCameraRayTable;
  readonly camOxJ: number;
  readonly camOyJ: number;
  readonly camOzJ: number;
  readonly fwdX: number;
  readonly fwdY: number;
  readonly fwdZ: number;
  readonly rightX: number;
  readonly rightY: number;
  readonly rightZ: number;
  readonly upX: number;
  readonly upY: number;
  readonly upZ: number;
  readonly groundEnabled: boolean;
  readonly groundYM: number;
  readonly groundTex: CompiledGroundOpticalTexture | undefined;
  readonly tapes: readonly CompiledSceneTape[] | undefined;
  readonly pool: GpuGeomPoolInput;
  readonly outDepth: Float32Array | undefined;
  readonly outBytes: Uint8Array | undefined;
}

export interface Webgl2GpuBackend {
  readonly available: boolean;
  renderFrame(req: GpuRenderCameraRequest): boolean;
  dispose(): void;
}

export type Webgl2ContextProvider = (
  width: number,
  height: number,
) => WebGL2RenderingContext | null;

interface CachedRayTableTex {
  readonly texture: WebGLTexture;
  readonly width: number;
  readonly height: number;
}

interface CachedGroundTex {
  readonly texture: WebGLTexture;
  readonly width: number;
  readonly height: number;
  readonly isRgba: boolean;
}

interface CachedTapesTex {
  readonly metaTex: WebGLTexture;
  readonly segTex: WebGLTexture;
  readonly tapeCount: number;
  readonly totalSegs: number;
}

const VERT_SRC = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID & 1) * 4 - 1, (gl_VertexID & 2) * 2 - 1);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uRayTableTex;
uniform sampler2D uGeomDataTex;
uniform sampler2D uGroundTex;
uniform sampler2D uTapeMetaTex;
uniform sampler2D uTapeSegTex;

uniform ivec2 uImageSize;
uniform int uGeomCount;
uniform int uExcludeBodyId;
uniform int uFormat;        // 0 = gray, 1 = rgb, 2 = depth
uniform int uRadialDepth;
uniform int uGroundEnabled;
uniform float uGroundYM;
uniform int uHasGroundTex;
uniform vec2 uGroundTexSizeMm;
uniform ivec2 uGroundTexDims;
uniform int uGroundTexRepeat;
uniform int uGroundTexIsRgba;
uniform int uTapeCount;

uniform vec3 uCamOriginJ;
uniform vec3 uCamFwdJ;
uniform vec3 uCamRightJ;
uniform vec3 uCamUpJ;
uniform float uNearM;
uniform float uFarM;
uniform float uFarMm;

out vec4 fragColor;

float jsRound(float v) {
  return floor(v + 0.5);
}

vec4 packFloat32Bits(float v) {
  uint bits = floatBitsToUint(v);
  return vec4(
    float(bits & 255u) / 255.0,
    float((bits >> 8u) & 255u) / 255.0,
    float((bits >> 16u) & 255u) / 255.0,
    float((bits >> 24u) & 255u) / 255.0
  );
}

bool intersectBoxLocal(
  vec3 oL,
  vec3 dL,
  vec3 h,
  float tMin,
  float tMax,
  out float outT,
  out vec3 outN
) {
  float enter = tMin;
  float exit = tMax;
  vec3 hitN = vec3(0.0);

  // X slab
  if (abs(dL.x) < 1e-12) {
    if (oL.x < -h.x || oL.x > h.x) return false;
  } else {
    float inv = 1.0 / dL.x;
    float t1 = (-h.x - oL.x) * inv;
    float t2 = (h.x - oL.x) * inv;
    float s = -1.0;
    if (t1 > t2) { float tmp = t1; t1 = t2; t2 = tmp; s = 1.0; }
    if (t1 > enter) { enter = t1; hitN = vec3(s, 0.0, 0.0); }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  // Y slab
  if (abs(dL.y) < 1e-12) {
    if (oL.y < -h.y || oL.y > h.y) return false;
  } else {
    float inv = 1.0 / dL.y;
    float t1 = (-h.y - oL.y) * inv;
    float t2 = (h.y - oL.y) * inv;
    float s = -1.0;
    if (t1 > t2) { float tmp = t1; t1 = t2; t2 = tmp; s = 1.0; }
    if (t1 > enter) { enter = t1; hitN = vec3(0.0, s, 0.0); }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  // Z slab
  if (abs(dL.z) < 1e-12) {
    if (oL.z < -h.z || oL.z > h.z) return false;
  } else {
    float inv = 1.0 / dL.z;
    float t1 = (-h.z - oL.z) * inv;
    float t2 = (h.z - oL.z) * inv;
    float s = -1.0;
    if (t1 > t2) { float tmp = t1; t1 = t2; t2 = tmp; s = 1.0; }
    if (t1 > enter) { enter = t1; hitN = vec3(0.0, 0.0, s); }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  if (enter <= tMin || enter > tMax) return false;
  outT = enter;
  outN = hitN;
  return true;
}

bool intersectSphereLocal(
  vec3 oL,
  vec3 dL,
  float r,
  float tMin,
  float tMax,
  out float outT,
  out vec3 outN
) {
  float b = dot(oL, dL);
  float c = dot(oL, oL) - r * r;
  float disc = b * b - c;
  if (disc < 0.0) return false;
  float s = sqrt(disc);
  float t = -b - s;
  if (t <= tMin) t = -b + s;
  if (t <= tMin || t > tMax) return false;
  outT = t;
  outN = (oL + t * dL) / r;
  return true;
}

bool intersectCylinderLocal(
  vec3 oL,
  vec3 dL,
  float r,
  float halfZ,
  float tMin,
  float tMax,
  out float outT,
  out vec3 outN
) {
  float bestT = tMax;
  vec3 bestN = vec3(0.0);
  bool hit = false;

  float a = dL.x * dL.x + dL.y * dL.y;
  if (a > 1e-12) {
    float b = oL.x * dL.x + oL.y * dL.y;
    float c = oL.x * oL.x + oL.y * oL.y - r * r;
    float disc = b * b - a * c;
    if (disc >= 0.0) {
      float s = sqrt(disc);
      float invA = 1.0 / a;
      float t0 = (-b - s) * invA;
      if (t0 > tMin && t0 < bestT && abs(oL.z + t0 * dL.z) <= halfZ) {
        bestT = t0;
        bestN = vec3((oL.x + t0 * dL.x) / r, (oL.y + t0 * dL.y) / r, 0.0);
        hit = true;
      } else {
        float t1 = (-b + s) * invA;
        if (t1 > tMin && t1 < bestT && abs(oL.z + t1 * dL.z) <= halfZ) {
          bestT = t1;
          bestN = vec3((oL.x + t1 * dL.x) / r, (oL.y + t1 * dL.y) / r, 0.0);
          hit = true;
        }
      }
    }
  }

  if (abs(dL.z) > 1e-12) {
    float invDz = 1.0 / dL.z;
    float rSq = r * r;
    float tCapNeg = (-halfZ - oL.z) * invDz;
    if (tCapNeg > tMin && tCapNeg < bestT) {
      vec2 p = oL.xy + tCapNeg * dL.xy;
      if (dot(p, p) <= rSq) {
        bestT = tCapNeg;
        bestN = vec3(0.0, 0.0, -1.0);
        hit = true;
      }
    }
    float tCapPos = (halfZ - oL.z) * invDz;
    if (tCapPos > tMin && tCapPos < bestT) {
      vec2 p = oL.xy + tCapPos * dL.xy;
      if (dot(p, p) <= rSq) {
        bestT = tCapPos;
        bestN = vec3(0.0, 0.0, 1.0);
        hit = true;
      }
    }
  }

  if (!hit) return false;
  outT = bestT;
  outN = bestN;
  return true;
}

bool intersectCapsuleLocal(
  vec3 oL,
  vec3 dL,
  float r,
  float halfZ,
  float tMin,
  float tMax,
  out float outT,
  out vec3 outN
) {
  float bestT = tMax;
  vec3 bestN = vec3(0.0);
  bool hit = false;

  float a = dL.x * dL.x + dL.y * dL.y;
  if (a > 1e-12) {
    float b = oL.x * dL.x + oL.y * dL.y;
    float c = oL.x * oL.x + oL.y * oL.y - r * r;
    float disc = b * b - a * c;
    if (disc >= 0.0) {
      float tCand = (-b - sqrt(disc)) / a;
      if (tCand > tMin && tCand < bestT && abs(oL.z + tCand * dL.z) <= halfZ) {
        bestT = tCand;
        bestN = vec3((oL.x + tCand * dL.x) / r, (oL.y + tCand * dL.y) / r, 0.0);
        hit = true;
      }
    }
  }

  float st;
  vec3 sn;
  if (intersectSphereLocal(vec3(oL.xy, oL.z + halfZ), dL, r, tMin, bestT, st, sn)) {
    bestT = st; bestN = sn; hit = true;
  }
  if (intersectSphereLocal(vec3(oL.xy, oL.z - halfZ), dL, r, tMin, bestT, st, sn)) {
    bestT = st; bestN = sn; hit = true;
  }

  if (!hit) return false;
  outT = bestT;
  outN = bestN;
  return true;
}

bool sampleGroundTex(vec3 hitPosM, out vec3 outRgb) {
  float xMm = hitPosM.x * 1000.0;
  float zMm = -hitPosM.y * 1000.0;
  float u = xMm / uGroundTexSizeMm.x + 0.5;
  float v = zMm / uGroundTexSizeMm.y + 0.5;
  if (uGroundTexRepeat != 0) {
    u = fract(u);
    v = fract(v);
  } else if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
    return false;
  }

  float w = float(uGroundTexDims.x);
  float h = float(uGroundTexDims.y);
  float fx = clamp(u * w - 0.5, 0.0, w - 1.0);
  float fy = clamp(v * h - 0.5, 0.0, h - 1.0);
  int x0 = int(floor(fx));
  int x1 = min(uGroundTexDims.x - 1, x0 + 1);
  float tx = fx - float(x0);
  int y0 = int(floor(fy));
  int y1 = min(uGroundTexDims.y - 1, y0 + 1);
  float ty = fy - float(y0);

  vec4 c00 = texelFetch(uGroundTex, ivec2(x0, y0), 0);
  vec4 c10 = texelFetch(uGroundTex, ivec2(x1, y0), 0);
  vec4 c01 = texelFetch(uGroundTex, ivec2(x0, y1), 0);
  vec4 c11 = texelFetch(uGroundTex, ivec2(x1, y1), 0);

  if (uGroundTexIsRgba == 0) {
    float g0 = mix(c00.r, c10.r, tx);
    float g1 = mix(c01.r, c11.r, tx);
    float g = clamp(mix(g0, g1, ty), 0.0, 1.0);
    outRgb = vec3(g);
    return true;
  }

  vec4 row0 = mix(c00, c10, tx);
  vec4 row1 = mix(c01, c11, tx);
  vec4 rgba = clamp(mix(row0, row1, ty), 0.0, 1.0);
  if (rgba.a < 1.0) {
    outRgb = rgba.rgb * rgba.a + vec3(0.24) * (1.0 - rgba.a);
  } else {
    outRgb = rgba.rgb;
  }
  return true;
}

bool sampleTapes(vec3 posMicaMm, out vec3 outRgb) {
  for (int ti = uTapeCount - 1; ti >= 0; ti -= 1) {
    vec4 bounds0 = texelFetch(uTapeMetaTex, ivec2(0, ti), 0);
    vec4 bounds1 = texelFetch(uTapeMetaTex, ivec2(1, ti), 0);
    vec4 info = texelFetch(uTapeMetaTex, ivec2(2, ti), 0);
    if (posMicaMm.x < bounds0.x || posMicaMm.x > bounds0.y ||
        posMicaMm.y < bounds0.z || posMicaMm.y > bounds0.w ||
        posMicaMm.z < bounds1.x || posMicaMm.z > bounds1.y) {
      continue;
    }
    int firstSeg = int(bounds1.z);
    int segCount = int(bounds1.w);
    float maxDistSq = info.w;
    for (int si = 0; si < segCount; si += 1) {
      vec4 s0 = texelFetch(uTapeSegTex, ivec2(0, firstSeg + si), 0);
      vec4 s1 = texelFetch(uTapeSegTex, ivec2(1, firstSeg + si), 0);
      vec3 a = s0.xyz;
      vec3 b = vec3(s0.w, s1.xy);
      float lenSq = s1.z;
      vec3 ab = b - a;
      float t = 0.0;
      if (lenSq > 1e-6) {
        t = clamp(dot(posMicaMm - a, ab) / lenSq, 0.0, 1.0);
      }
      vec3 c = a + t * ab;
      if (abs(posMicaMm.y - c.y) > 12.0) continue;
      float dxH = posMicaMm.x - c.x;
      float dzH = posMicaMm.z - c.z;
      if (dxH * dxH + dzH * dzH <= maxDistSq) {
        outRgb = info.xyz;
        return true;
      }
    }
  }
  return false;
}

void main() {
  int px = int(gl_FragCoord.x);
  int py = int(gl_FragCoord.y);
  if (px >= uImageSize.x || py >= uImageSize.y) discard;

  vec4 rayInfo = texelFetch(uRayTableTex, ivec2(px, py), 0);
  if (rayInfo.w < 0.0) {
    fragColor = uFormat == 2 ? packFloat32Bits(uFarMm) : vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 rLocal = rayInfo.xyz;
  float vGain = rayInfo.w;
  vec3 dirJ = uCamFwdJ * rLocal.z + uCamRightJ * rLocal.x + uCamUpJ * rLocal.y;

  float tMin = uRadialDepth != 0 ? uNearM : uNearM / rLocal.z;
  float bestT = uRadialDepth != 0 ? uFarM : uFarM / rLocal.z;
  bool hitGround = false;
  int hitSlot = -1;
  vec3 hitLocalN = vec3(0.0);

  if (uGroundEnabled != 0 && abs(dirJ.z) > 1e-12) {
    float tGround = (uGroundYM - uCamOriginJ.z) / dirJ.z;
    if (tGround > tMin && tGround < bestT) {
      bestT = tGround;
      hitGround = true;
    }
  }

  for (int slot = 0; slot < uGeomCount; slot += 1) {
    vec4 t0 = texelFetch(uGeomDataTex, ivec2(0, slot), 0);
    vec4 t1 = texelFetch(uGeomDataTex, ivec2(1, slot), 0);
    if (int(t1.w) == uExcludeBodyId) continue;

    vec3 gr = t0.xyz - uCamOriginJ;
    float rad = t0.w;
    float proj = dot(gr, dirJ);
    if (proj < -rad || proj > bestT + rad) continue;
    float rSq = dot(gr, gr);
    if (rSq - proj * proj > rad * rad) continue;

    vec4 t2 = texelFetch(uGeomDataTex, ivec2(2, slot), 0);
    vec4 t3 = texelFetch(uGeomDataTex, ivec2(3, slot), 0);
    vec4 t4 = texelFetch(uGeomDataTex, ivec2(4, slot), 0);

    vec3 col0 = vec3(t1.x, t2.x, t3.x);
    vec3 col1 = vec3(t1.y, t2.y, t3.y);
    vec3 col2 = vec3(t1.z, t2.z, t3.z);
    vec3 oL = vec3(-dot(col0, gr), -dot(col1, gr), -dot(col2, gr));
    vec3 dL = vec3(dot(col0, dirJ), dot(col1, dirJ), dot(col2, dirJ));

    int kind = int(t2.w);
    float candT = bestT;
    vec3 candN = vec3(0.0);
    bool didHit = false;
    if (kind == 0) {
      didHit = intersectBoxLocal(oL, dL, vec3(t3.w, t4.x, t4.y), tMin, bestT, candT, candN);
    } else if (kind == 1) {
      didHit = intersectSphereLocal(oL, dL, t3.w, tMin, bestT, candT, candN);
    } else if (kind == 2) {
      didHit = intersectCylinderLocal(oL, dL, t3.w, t4.x, tMin, bestT, candT, candN);
    } else {
      didHit = intersectCapsuleLocal(oL, dL, t3.w, t4.x, tMin, bestT, candT, candN);
    }

    if (didHit && candT < bestT) {
      bestT = candT;
      hitGround = false;
      hitSlot = slot;
      hitLocalN = candN;
    }
  }

  if (uFormat == 2) {
    float depthMm = (!hitGround && hitSlot < 0)
      ? uFarMm
      : (uRadialDepth != 0 ? bestT * 1000.0 : bestT * rLocal.z * 1000.0);
    fragColor = packFloat32Bits(depthMm);
    return;
  }

  vec3 sunDir = normalize(vec3(0.35, 0.85, 0.4));
  vec3 outRgb = vec3(20.0, 26.0, 36.0);

  if (hitGround) {
    float groundShade = 0.35 + 0.65 * max(0.0, sunDir.y);
    vec3 hitPosM = uCamOriginJ + bestT * dirJ;
    vec3 surfRgb = vec3(0.0);
    bool sampled = false;
    if (uTapeCount > 0) {
      sampled = sampleTapes(vec3(hitPosM.x * 1000.0, uGroundYM * 1000.0, -hitPosM.y * 1000.0), surfRgb);
    }
    if (!sampled && uHasGroundTex != 0) {
      sampled = sampleGroundTex(hitPosM, surfRgb);
    }
    if (sampled) {
      float scale = groundShade * 255.0;
      outRgb = clamp(vec3(jsRound(surfRgb.r * scale), jsRound(surfRgb.g * scale), jsRound(surfRgb.b * scale)), 0.0, 255.0);
    } else {
      float hitZM = -hitPosM.y;
      int cx = int(floor(hitPosM.x * 5.0));
      int cz = int(floor(hitZM * 5.0));
      float checker = ((cx + cz) & 1) == 0 ? 0.28 : 0.2;
      float v = min(255.0, jsRound(checker * groundShade * 255.0));
      outRgb = vec3(v);
    }
  } else if (hitSlot >= 0) {
    vec4 t1 = texelFetch(uGeomDataTex, ivec2(1, hitSlot), 0);
    vec4 t2 = texelFetch(uGeomDataTex, ivec2(2, hitSlot), 0);
    vec4 t3 = texelFetch(uGeomDataTex, ivec2(3, hitSlot), 0);
    vec4 t5 = texelFetch(uGeomDataTex, ivec2(5, hitSlot), 0);
    vec3 nJ = vec3(dot(t1.xyz, hitLocalN), dot(t2.xyz, hitLocalN), dot(t3.xyz, hitLocalN));
    float ndotl = max(0.0, nJ.x * sunDir.x + nJ.z * sunDir.y - nJ.y * sunDir.z);
    float shade = 0.35 + 0.65 * ndotl;

    vec3 baseRgb = t5.xyz;
    if (uTapeCount > 0) {
      vec3 hitPosM = uCamOriginJ + bestT * dirJ;
      vec3 tapeRgb = vec3(0.0);
      if (sampleTapes(vec3(hitPosM.x * 1000.0, hitPosM.z * 1000.0, -hitPosM.y * 1000.0), tapeRgb)) {
        baseRgb = tapeRgb;
      }
    }
    float scale = shade * 255.0;
    outRgb = clamp(vec3(jsRound(baseRgb.r * scale), jsRound(baseRgb.g * scale), jsRound(baseRgb.b * scale)), 0.0, 255.0);
  }

  if (vGain < 1.0) {
    outRgb = vec3(jsRound(outRgb.r * vGain), jsRound(outRgb.g * vGain), jsRound(outRgb.b * vGain));
  }

  if (uFormat == 0) {
    float luma = jsRound(0.2126 * outRgb.r + 0.7152 * outRgb.g + 0.0722 * outRgb.b);
    fragColor = vec4(luma / 255.0, luma / 255.0, luma / 255.0, 1.0);
  } else {
    fragColor = vec4(outRgb / 255.0, 1.0);
  }
}`;

function defaultWebgl2ContextProvider(
  width: number,
  height: number,
): WebGL2RenderingContext | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
      return canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
    } catch {
      return null;
    }
  }
  return null;
}

class Webgl2PboRasterizer implements Webgl2GpuBackend {
  public available = false;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private fboTex: WebGLTexture | null = null;
  private fboW = 0;
  private fboH = 0;

  private pbo0: WebGLBuffer | null = null;
  private pbo1: WebGLBuffer | null = null;
  private pboIndex = 0;
  private pboBytes = 0;
  private stagingRgba = new Uint8Array(0);

  private geomTex: WebGLTexture | null = null;
  private geomTexCap = 0;
  private uploadedPool: GpuGeomPoolInput | undefined;
  private uploadedPoseVersion = -1;
  private geomUploadBuf = new Float32Array(0);

  private rayTableCache = new WeakMap<CompiledCameraRayTable, CachedRayTableTex>();
  private groundTexCache = new WeakMap<CompiledGroundOpticalTexture, CachedGroundTex>();
  private tapesCache = new WeakMap<readonly CompiledSceneTape[], CachedTapesTex>();

  private loc: Record<string, WebGLUniformLocation | null> = {};

  public constructor(provider: Webgl2ContextProvider = defaultWebgl2ContextProvider) {
    const gl = provider(1, 1);
    if (gl === null) return;
    if (typeof gl.PIXEL_PACK_BUFFER !== 'number' || typeof gl.getBufferSubData !== 'function') {
      return;
    }
    this.gl = gl;
    if (!this.initPipeline(gl)) {
      this.dispose();
      return;
    }
    this.available = true;
  }

  private compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const shader = gl.createShader(type);
    if (shader === null) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  private initPipeline(gl: WebGL2RenderingContext): boolean {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (vs === null || fs === null) {
      if (vs !== null) gl.deleteShader(vs);
      if (fs !== null) gl.deleteShader(fs);
      return false;
    }
    const prog = gl.createProgram();
    if (prog === null) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return false;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return false;
    }

    const vao = gl.createVertexArray();
    const fbo = gl.createFramebuffer();
    const fboTex = gl.createTexture();
    const pbo0 = gl.createBuffer();
    const pbo1 = gl.createBuffer();
    const geomTex = gl.createTexture();
    if (
      vao === null ||
      fbo === null ||
      fboTex === null ||
      pbo0 === null ||
      pbo1 === null ||
      geomTex === null
    ) {
      gl.deleteProgram(prog);
      return false;
    }

    this.program = prog;
    this.vao = vao;
    this.fbo = fbo;
    this.fboTex = fboTex;
    this.pbo0 = pbo0;
    this.pbo1 = pbo1;
    this.geomTex = geomTex;

    const uniformNames = [
      'uRayTableTex',
      'uGeomDataTex',
      'uGroundTex',
      'uTapeMetaTex',
      'uTapeSegTex',
      'uImageSize',
      'uGeomCount',
      'uExcludeBodyId',
      'uFormat',
      'uRadialDepth',
      'uGroundEnabled',
      'uGroundYM',
      'uHasGroundTex',
      'uGroundTexSizeMm',
      'uGroundTexDims',
      'uGroundTexRepeat',
      'uGroundTexIsRgba',
      'uTapeCount',
      'uCamOriginJ',
      'uCamFwdJ',
      'uCamRightJ',
      'uCamUpJ',
      'uNearM',
      'uFarM',
      'uFarMm',
    ];
    for (const name of uniformNames) {
      this.loc[name] = gl.getUniformLocation(prog, name);
    }

    return true;
  }

  private ensureTargets(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (this.fboW !== width || this.fboH !== height) {
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        return false;
      }
      this.fboW = width;
      this.fboH = height;
    }

    const neededBytes = width * height * 4;
    if (this.pboBytes !== neededBytes) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo0);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, neededBytes, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo1);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, neededBytes, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.pboBytes = neededBytes;
      if (this.stagingRgba.length < neededBytes) {
        this.stagingRgba = new Uint8Array(neededBytes);
      }
    }
    return true;
  }

  private getOrUploadRayTable(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    rayTable: CompiledCameraRayTable,
  ): WebGLTexture | null {
    const existing = this.rayTableCache.get(rayTable);
    if (existing !== undefined && existing.width === width && existing.height === height) {
      return existing.texture;
    }
    const tex = gl.createTexture();
    if (tex === null) return null;
    const pixelCount = width * height;
    const buf = new Float32Array(pixelCount * 4);
    const { rayDirs, validMask, vignetteGain } = rayTable;
    for (let i = 0; i < pixelCount; i += 1) {
      const i3 = i * 3;
      const i4 = i * 4;
      buf[i4] = rayDirs[i3]!;
      buf[i4 + 1] = rayDirs[i3 + 1]!;
      buf[i4 + 2] = rayDirs[i3 + 2]!;
      buf[i4 + 3] =
        validMask !== undefined && validMask[i] === 0
          ? -1
          : vignetteGain !== undefined
            ? vignetteGain[i]!
            : 1;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, buf);
    this.rayTableCache.set(rayTable, { texture: tex, width, height });
    return tex;
  }

  private getOrUploadGroundTex(
    gl: WebGL2RenderingContext,
    groundTex: CompiledGroundOpticalTexture,
  ): CachedGroundTex | null {
    const existing = this.groundTexCache.get(groundTex);
    if (existing !== undefined) return existing;
    const tex = gl.createTexture();
    if (tex === null) return null;
    const { width, height, format, data } = groundTex.raster;
    const isRgba = format === 'rgba';
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (isRgba) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    } else {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i += 1) {
        const g = data[i] ?? 0;
        const i4 = i * 4;
        rgba[i4] = g;
        rgba[i4 + 1] = g;
        rgba[i4 + 2] = g;
        rgba[i4 + 3] = 255;
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    }
    const entry: CachedGroundTex = { texture: tex, width, height, isRgba };
    this.groundTexCache.set(groundTex, entry);
    return entry;
  }

  private getOrUploadTapes(
    gl: WebGL2RenderingContext,
    tapes: readonly CompiledSceneTape[],
  ): CachedTapesTex | null {
    const existing = this.tapesCache.get(tapes);
    if (existing !== undefined) return existing;
    const tapeCount = tapes.length;
    let totalSegs = 0;
    for (let ti = 0; ti < tapeCount; ti += 1) {
      totalSegs += tapes[ti]!.segments.length;
    }
    const metaTex = gl.createTexture();
    const segTex = gl.createTexture();
    if (metaTex === null || segTex === null) return null;

    const metaBuf = new Float32Array(Math.max(1, tapeCount) * 3 * 4);
    const segBuf = new Float32Array(Math.max(1, totalSegs) * 2 * 4);
    let segCursor = 0;
    for (let ti = 0; ti < tapeCount; ti += 1) {
      const tape = tapes[ti]!;
      const mBase = ti * 12;
      metaBuf[mBase] = tape.minX;
      metaBuf[mBase + 1] = tape.maxX;
      metaBuf[mBase + 2] = tape.minY;
      metaBuf[mBase + 3] = tape.maxY;
      metaBuf[mBase + 4] = tape.minZ;
      metaBuf[mBase + 5] = tape.maxZ;
      metaBuf[mBase + 6] = segCursor;
      metaBuf[mBase + 7] = tape.segments.length;
      metaBuf[mBase + 8] = tape.color[0];
      metaBuf[mBase + 9] = tape.color[1];
      metaBuf[mBase + 10] = tape.color[2];
      metaBuf[mBase + 11] = tape.halfWidthMm * tape.halfWidthMm;

      for (let si = 0; si < tape.segments.length; si += 1) {
        const seg = tape.segments[si]!;
        const sBase = segCursor * 8;
        segBuf[sBase] = seg.ax;
        segBuf[sBase + 1] = seg.ay;
        segBuf[sBase + 2] = seg.az;
        segBuf[sBase + 3] = seg.bx;
        segBuf[sBase + 4] = seg.by;
        segBuf[sBase + 5] = seg.bz;
        segBuf[sBase + 6] = seg.lenSq;
        segCursor += 1;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, metaTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      3,
      Math.max(1, tapeCount),
      0,
      gl.RGBA,
      gl.FLOAT,
      metaBuf,
    );

    gl.bindTexture(gl.TEXTURE_2D, segTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      2,
      Math.max(1, totalSegs),
      0,
      gl.RGBA,
      gl.FLOAT,
      segBuf,
    );

    const entry: CachedTapesTex = { metaTex, segTex, tapeCount, totalSegs };
    this.tapesCache.set(tapes, entry);
    return entry;
  }

  private uploadGeomsIfNeeded(gl: WebGL2RenderingContext, pool: GpuGeomPoolInput): void {
    const count = pool.activeCount;
    if (
      this.uploadedPool === pool &&
      this.uploadedPoseVersion === pool.poseVersion &&
      this.geomTexCap >= count
    ) {
      return;
    }

    const floatsNeeded = Math.max(1, count) * 6 * 4;
    if (this.geomUploadBuf.length < floatsNeeded) {
      this.geomUploadBuf = new Float32Array(floatsNeeded);
    }
    const buf = this.geomUploadBuf;
    const {
      bodyIds,
      shapeKind,
      shapeP0,
      shapeP1,
      shapeP2,
      pxJ,
      pyJ,
      pzJ,
      rmat,
      boundRadiusM,
      samplerMeta,
    } = pool;

    for (let slot = 0; slot < count; slot += 1) {
      const b = slot * 24;
      const s9 = slot * 9;
      // Texel 0: (pxJ, pyJ, pzJ, boundRadiusM)
      buf[b] = pxJ[slot]!;
      buf[b + 1] = pyJ[slot]!;
      buf[b + 2] = pzJ[slot]!;
      buf[b + 3] = boundRadiusM[slot]!;
      // Texel 1: (r00, r01, r02, bodyId)
      buf[b + 4] = rmat[s9]!;
      buf[b + 5] = rmat[s9 + 1]!;
      buf[b + 6] = rmat[s9 + 2]!;
      buf[b + 7] = bodyIds[slot]!;
      // Texel 2: (r10, r11, r12, shapeKind)
      buf[b + 8] = rmat[s9 + 3]!;
      buf[b + 9] = rmat[s9 + 4]!;
      buf[b + 10] = rmat[s9 + 5]!;
      buf[b + 11] = shapeKind[slot]!;
      // Texel 3: (r20, r21, r22, shapeP0)
      buf[b + 12] = rmat[s9 + 6]!;
      buf[b + 13] = rmat[s9 + 7]!;
      buf[b + 14] = rmat[s9 + 8]!;
      buf[b + 15] = shapeP0[slot]!;
      // Texel 4: (shapeP1, shapeP2, 0, 0)
      buf[b + 16] = shapeP1[slot]!;
      buf[b + 17] = shapeP2[slot]!;
      buf[b + 18] = 0;
      buf[b + 19] = 0;
      // Texel 5: (albedoR, albedoG, albedoB, 0)
      const sm = samplerMeta[slot];
      let r = 0.65;
      let g = 0.65;
      let bl = 0.65;
      if (sm !== undefined) {
        if (sm.fallbackColor !== undefined) {
          r = sm.fallbackColor[0];
          g = sm.fallbackColor[1];
          bl = sm.fallbackColor[2];
        } else if (sm.fallbackReflectance !== undefined) {
          r = sm.fallbackReflectance;
          g = sm.fallbackReflectance;
          bl = sm.fallbackReflectance;
        }
      }
      buf[b + 20] = r;
      buf[b + 21] = g;
      buf[b + 22] = bl;
      buf[b + 23] = 0;
    }

    gl.bindTexture(gl.TEXTURE_2D, this.geomTex);
    if (this.geomTexCap < count) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        6,
        Math.max(1, count),
        0,
        gl.RGBA,
        gl.FLOAT,
        buf.subarray(0, Math.max(1, count) * 24),
      );
      this.geomTexCap = count;
    } else {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        6,
        Math.max(1, count),
        gl.RGBA,
        gl.FLOAT,
        buf.subarray(0, Math.max(1, count) * 24),
      );
    }
    this.uploadedPool = pool;
    this.uploadedPoseVersion = pool.poseVersion;
  }

  public renderFrame(req: GpuRenderCameraRequest): boolean {
    if (!this.available || this.gl === null || this.program === null) return false;
    const gl = this.gl;
    if (gl.isContextLost()) {
      this.available = false;
      return false;
    }

    // Fall back transparently to CPU if any geom uses a per-geom raster texture map
    const count = req.pool.activeCount;
    for (let i = 0; i < count; i += 1) {
      if (req.pool.samplerMeta[i]?.hasRasterMap) return false;
    }

    const { width, height } = req;
    if (!this.ensureTargets(gl, width, height)) return false;

    const rayTex = this.getOrUploadRayTable(gl, width, height, req.rayTable);
    if (rayTex === null) return false;

    let groundTexEntry: CachedGroundTex | null = null;
    if (req.groundTex !== undefined) {
      groundTexEntry = this.getOrUploadGroundTex(gl, req.groundTex);
      if (groundTexEntry === null) return false;
    }

    let tapesEntry: CachedTapesTex | null = null;
    if (req.tapes !== undefined && req.tapes.length > 0) {
      tapesEntry = this.getOrUploadTapes(gl, req.tapes);
      if (tapesEntry === null) return false;
    }

    this.uploadGeomsIfNeeded(gl, req.pool);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rayTex);
    gl.uniform1i(this.loc.uRayTableTex!, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.geomTex);
    gl.uniform1i(this.loc.uGeomDataTex!, 1);

    if (groundTexEntry !== null) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, groundTexEntry.texture);
      gl.uniform1i(this.loc.uGroundTex!, 2);
    }
    if (tapesEntry !== null) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, tapesEntry.metaTex);
      gl.uniform1i(this.loc.uTapeMetaTex!, 3);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, tapesEntry.segTex);
      gl.uniform1i(this.loc.uTapeSegTex!, 4);
    }

    gl.uniform2i(this.loc.uImageSize!, width, height);
    gl.uniform1i(this.loc.uGeomCount!, count);
    gl.uniform1i(this.loc.uExcludeBodyId!, req.excludeBodyId);
    gl.uniform1i(this.loc.uFormat!, req.format === 'depth' ? 2 : req.format === 'rgb' ? 1 : 0);
    gl.uniform1i(this.loc.uRadialDepth!, req.rayTable.radialDepth ? 1 : 0);
    gl.uniform1i(this.loc.uGroundEnabled!, req.groundEnabled ? 1 : 0);
    gl.uniform1f(this.loc.uGroundYM!, req.groundYM);

    if (groundTexEntry !== null && req.groundTex !== undefined) {
      gl.uniform1i(this.loc.uHasGroundTex!, 1);
      gl.uniform2f(this.loc.uGroundTexSizeMm!, req.groundTex.sizeMm[0], req.groundTex.sizeMm[1]);
      gl.uniform2i(this.loc.uGroundTexDims!, groundTexEntry.width, groundTexEntry.height);
      gl.uniform1i(this.loc.uGroundTexRepeat!, req.groundTex.repeat ? 1 : 0);
      gl.uniform1i(this.loc.uGroundTexIsRgba!, groundTexEntry.isRgba ? 1 : 0);
    } else {
      gl.uniform1i(this.loc.uHasGroundTex!, 0);
    }
    gl.uniform1i(this.loc.uTapeCount!, tapesEntry !== null ? tapesEntry.tapeCount : 0);

    gl.uniform3f(this.loc.uCamOriginJ!, req.camOxJ, req.camOyJ, req.camOzJ);
    gl.uniform3f(this.loc.uCamFwdJ!, req.fwdX, req.fwdY, req.fwdZ);
    gl.uniform3f(this.loc.uCamRightJ!, req.rightX, req.rightY, req.rightZ);
    gl.uniform3f(this.loc.uCamUpJ!, req.upX, req.upY, req.upZ);
    gl.uniform1f(this.loc.uNearM!, req.nearM);
    gl.uniform1f(this.loc.uFarM!, req.farM);
    gl.uniform1f(this.loc.uFarMm!, req.farMm);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pack FBO RGBA8 output into rotating PIXEL_PACK_BUFFER PBO
    this.pboIndex ^= 1;
    const activePbo = this.pboIndex === 0 ? this.pbo0 : this.pbo1;
    const pixelCount = width * height;
    const byteCount = pixelCount * 4;
    const staging = this.stagingRgba.subarray(0, byteCount);

    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, activePbo);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, staging);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

    if (req.format === 'depth') {
      const dst = req.outDepth!;
      const f32View = new Float32Array(staging.buffer, staging.byteOffset, pixelCount);
      dst.set(f32View);
    } else if (req.format === 'rgb') {
      const dst = req.outBytes!;
      for (let i = 0; i < pixelCount; i += 1) {
        const s4 = i * 4;
        const d3 = i * 3;
        dst[d3] = staging[s4]!;
        dst[d3 + 1] = staging[s4 + 1]!;
        dst[d3 + 2] = staging[s4 + 2]!;
      }
    } else {
      const dst = req.outBytes!;
      for (let i = 0; i < pixelCount; i += 1) {
        dst[i] = staging[i * 4]!;
      }
    }

    return true;
  }

  public dispose(): void {
    const gl = this.gl;
    if (gl !== null) {
      if (this.program !== null) gl.deleteProgram(this.program);
      if (this.vao !== null) gl.deleteVertexArray(this.vao);
      if (this.fbo !== null) gl.deleteFramebuffer(this.fbo);
      if (this.fboTex !== null) gl.deleteTexture(this.fboTex);
      if (this.pbo0 !== null) gl.deleteBuffer(this.pbo0);
      if (this.pbo1 !== null) gl.deleteBuffer(this.pbo1);
      if (this.geomTex !== null) gl.deleteTexture(this.geomTex);
    }
    this.available = false;
    this.gl = null;
    this.program = null;
    this.vao = null;
    this.fbo = null;
    this.fboTex = null;
    this.pbo0 = null;
    this.pbo1 = null;
    this.geomTex = null;
  }
}

let customProvider: Webgl2ContextProvider | undefined;
let sharedBackend: Webgl2GpuBackend | undefined;
let initializedDefault = false;

export function createWebgl2CameraBackend(provider?: Webgl2ContextProvider): Webgl2GpuBackend {
  return new Webgl2PboRasterizer(provider);
}

/**
 * Installs (or clears when `undefined`) a custom WebGL2 context provider for GPU rasterization tests.
 * Resets the cached lazy GPU backend so the next threshold-eligible render re-probes cleanly.
 */
export function setWebgl2ContextProviderForTest(provider: Webgl2ContextProvider | undefined): void {
  if (sharedBackend !== undefined) {
    sharedBackend.dispose();
    sharedBackend = undefined;
  }
  customProvider = provider;
  initializedDefault = false;
}

export function shouldUseGpuCameraRasterizer(
  width: number,
  height: number,
  geomCount: number,
  threshold = GPU_RASTER_PIXEL_GEOM_THRESHOLD,
): boolean {
  return geomCount > 0 && width * height * geomCount >= threshold;
}

export function tryRenderCameraFrameWithWebgl2Pbo(req: GpuRenderCameraRequest): boolean {
  if (!shouldUseGpuCameraRasterizer(req.width, req.height, req.pool.activeCount)) {
    return false;
  }
  if (!initializedDefault) {
    initializedDefault = true;
    sharedBackend = new Webgl2PboRasterizer(customProvider ?? defaultWebgl2ContextProvider);
  }
  if (sharedBackend === undefined || !sharedBackend.available) {
    return false;
  }
  return sharedBackend.renderFrame(req);
}
