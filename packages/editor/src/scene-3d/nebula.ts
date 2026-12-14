import {
  Data3DTexture,
  DoubleSide,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  RedFormat,
  RepeatWrapping,
  ShaderMaterial,
} from 'three';

// Sample a small, repeatable volume in world directions so there are no UV seams at the poles.
function createNoise() {
  const size = 64;
  const data = new Uint8Array(size ** 3);
  let seed = 731;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const texture = new Data3DTexture(data, size, size, size);
  texture.format = RedFormat;
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.wrapS = texture.wrapT = texture.wrapR = RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

const skyFragment = /* glsl */ `
  uniform highp sampler3D noiseMap;
  varying vec3 ray;

  float clouds(vec3 p) {
    float density = 0.0;
    float weight = 0.5;
    for (int i = 0; i < 6; i++) {
      density += weight * texture(noiseMap, p).r;
      p = p.yzx * 2.07 + 0.13;
      weight *= 0.55;
    }
    return density;
  }

  float stars(vec3 p, float pixel) {
    vec3 cell = floor(p);
    vec3 seed = fract(cell * vec3(0.1031, 0.1030, 0.0973));
    seed += dot(seed, seed.yzx + 33.33);
    vec3 offset = fract((seed.xxy + seed.yzz) * seed.zyx);
    vec3 delta = fract(p) - (0.25 + 0.5 * offset);
    vec3 dir = normalize(p);
    float depth = dot(delta, dir);
    float d = length(delta - depth * dir);
    float bright = pow(offset.x, 8.0);
    float radius = min(0.15, pixel * (0.95 + bright));
    float core = (1.0 - smoothstep(0.0, radius, d)) * (0.55 + bright);
    return (core + bright * 0.25 * exp(-18.0 * d)) * (1.0 - smoothstep(0.02, 0.17, abs(depth)));
  }

  void main() {
    vec3 dir = normalize(ray);
    float pixel = length(dFdy(dir));
    vec3 haze = vec3(0.115, 0.18, 0.285);
    vec3 color = mix(haze, vec3(0.028, 0.052, 0.103), smoothstep(0.0, 0.48, -dir.y));
    if (dir.y > -0.04) {
      float east = dot(dir.xz, vec2(0.7071, -0.7071));
      float warp = clouds(dir * 0.12) - 0.54;
      float band = dir.y - 0.10 - east * 0.17 + warp * 0.32;
      float dust = clouds(dir * 0.37 + warp * 0.025);
      float gas = exp(-95.0 * band * band) * smoothstep(0.31, 0.86, dust);
      vec3 tint = mix(vec3(0.045, 0.43, 0.78), vec3(0.59, 0.24, 0.77),
                      smoothstep(-0.36, 0.32, east + warp));
      vec3 space = vec3(0.018, 0.033, 0.085) + tint * gas * 0.82;
      space += vec3(0.61, 0.56, 0.76) * gas * gas * 0.42;
      space += vec3(0.79, 0.88, 1.0) * (stars(dir * 42.0, pixel * 42.0)
               + 0.65 * stars(dir * 109.0, pixel * 109.0));
      color = mix(color, space, smoothstep(-0.04, 0.085, dir.y));
    }
    gl_FragColor = vec4(color, 1.0);
  }
`;

const gridFragment = /* glsl */ `
  varying vec3 world;

  float grid(vec2 p) {
    vec2 width = max(fwidth(p), vec2(0.00001));
    vec2 distanceToLine = abs(fract(p + 0.5) - 0.5) / width;
    vec2 lines = (1.0 - smoothstep(0.0, 1.0, distanceToLine))
               * (1.0 - smoothstep(0.12, 0.45, width));
    return max(lines.x, lines.y);
  }

  void main() {
    float angle = abs(normalize(world - cameraPosition).y);
    float lines = max(grid(world.xz / 10.0) * 0.6, grid(world.xz / 100.0));
    lines = max(lines, grid(world.xz / 1000.0));
    gl_FragColor = vec4(0.32, 0.52, 0.74, lines * 0.46 * smoothstep(0.015, 0.23, angle));
  }
`;

export function createNebula() {
  const geometry = new PlaneGeometry(2, 2);
  const noise = createNoise();
  const sky = new Mesh(
    geometry,
    new ShaderMaterial({
      depthWrite: false,
      uniforms: { noiseMap: { value: noise } },
      vertexShader: /* glsl */ `
        varying vec3 ray;
        void main() {
          vec2 scale = vec2(projectionMatrix[0][0], projectionMatrix[1][1]);
          // Orthographic projections share one view direction for every pixel.
          vec2 spread = projectionMatrix[3][3] == 1.0 ? vec2(0.0) : position.xy / scale;
          ray = vec3(spread, -1.0) * mat3(viewMatrix);
          gl_Position = vec4(position.xy, 1.0, 1.0);
        }
      `,
      fragmentShader: skyFragment,
    }),
  );
  sky.renderOrder = -1;
  const floor = new Mesh(
    geometry,
    new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      forceSinglePass: true,
      vertexShader: /* glsl */ `
        varying vec3 world;
        void main() {
          float height = modelMatrix[3].y;
          float extent = max(1.0, abs(cameraPosition.y - height)) * 80.0;
          world = vec3(cameraPosition.x, height, cameraPosition.z) + position.xzy * extent;
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: gridFragment,
    }),
  );
  floor.renderOrder = -1;
  sky.frustumCulled = floor.frustumCulled = false;
  sky.raycast = floor.raycast = () => {};
  return {
    sky,
    floor,
    dispose() {
      sky.removeFromParent();
      floor.removeFromParent();
      geometry.dispose();
      sky.material.dispose();
      floor.material.dispose();
      noise.dispose();
    },
  };
}
