import type { ModelImuSample } from '@mica-js/sdk/fused';

export function hashSeed(baseSeed: number, instanceId: string, sensorId: string): number {
  let h = (baseSeed ^ 2166136261) >>> 0;
  for (const text of [instanceId, '\u0000', sensorId]) {
    for (let i = 0; i < text.length; i += 1) {
      h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
    }
  }
  return h || 1;
}

export function createNormalSampler(seed: number): () => number {
  let state = seed >>> 0;
  const nextUniform = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u1 = Math.max(1e-12, nextUniform());
    const u2 = nextUniform();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

export function addImuNoise(
  sample: ModelImuSample,
  spec: { readonly accelStdMmS2?: number; readonly gyroStdRadS?: number } | undefined,
  next: () => number,
): ModelImuSample {
  const vec = ([x, y, z]: readonly [number, number, number], std = 0) =>
    [
      x + (std > 0 ? next() * std : 0),
      y + (std > 0 ? next() * std : 0),
      z + (std > 0 ? next() * std : 0),
    ] as const;
  return {
    accelMmS2: vec(sample.accelMmS2, spec?.accelStdMmS2),
    gyroRadS: vec(sample.gyroRadS, spec?.gyroStdRadS),
    orientation: sample.orientation,
  };
}
