/**
 * Ocean: one large flat quad at sea level that follows the camera in XZ, so the
 * water always runs to the horizon regardless of draw distance.
 *
 * Shading is a two-layer scrolling normal perturbation sampled from a
 * procedurally generated tiling normal map — enough for a convincing shimmer and
 * sun glint without a reflection pass.
 */

import * as THREE from 'three';
import { SEA_LEVEL } from './heightfield';

/** Sits a few centimetres proud of sea level; polygon offset does the rest. */
const WATER_Y = SEA_LEVEL + 0.05;

const VERTEX = /* glsl */ `
  varying vec3 vWorld;
  #include <fog_pars_vertex>
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vec4 mvPosition = viewMatrix * world;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uNormalMap;
  uniform vec3 uSunDirection;
  uniform vec3 uSunColor;
  uniform vec3 uDeepColor;
  uniform vec3 uShallowColor;
  uniform vec3 uSkyColor;
  uniform float uTime;
  varying vec3 vWorld;
  #include <fog_pars_fragment>

  vec3 sampleLayer(vec2 uv) {
    vec3 n = texture2D(uNormalMap, uv).xyz * 2.0 - 1.0;
    return n;
  }

  void main() {
    // Two layers at different scales and drift directions; the beat between them
    // is what stops the surface reading as a repeating tile.
    vec3 n1 = sampleLayer(vWorld.xz * 0.0092 + vec2(uTime * 0.011, uTime * 0.0068));
    vec3 n2 = sampleLayer(vWorld.xz * 0.0031 + vec2(-uTime * 0.0047, uTime * 0.0091));
    vec3 normal = normalize(vec3(n1.x * 0.55 + n2.x * 0.9, 3.0, n1.z * 0.55 + n2.z * 0.9));

    vec3 viewDir = normalize(cameraPosition - vWorld);
    float fresnel = pow(1.0 - clamp(dot(viewDir, normal), 0.0, 1.0), 3.4);

    // Grazing angles pick up the sky, steep angles look into the water column.
    vec3 base = mix(uDeepColor, uShallowColor, clamp(1.0 - length(vWorld.xz - cameraPosition.xz) / 9000.0, 0.0, 1.0) * 0.35);
    vec3 color = mix(base, uSkyColor, clamp(fresnel, 0.0, 0.85));

    float diffuse = clamp(dot(normal, uSunDirection), 0.0, 1.0);
    color += uSunColor * diffuse * 0.06;

    vec3 halfVec = normalize(uSunDirection + viewDir);
    float spec = pow(clamp(dot(normal, halfVec), 0.0, 1.0), 240.0);
    color += uSunColor * spec * 1.6 * clamp(uSunDirection.y * 4.0, 0.0, 1.0);

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

export class Water {
  readonly mesh: THREE.Mesh;

  private scene: THREE.Scene;
  private material: THREE.ShaderMaterial;
  private geometry: THREE.PlaneGeometry;
  private normalMap: THREE.Texture;
  private extent = 0;

  constructor(scene: THREE.Scene, drawDistance: number) {
    this.scene = scene;
    this.normalMap = makeWaterNormalTexture(128);

    this.material = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uNormalMap: { value: null },
          uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
          uSunColor: { value: new THREE.Color(0xfff0dc) },
          uDeepColor: { value: new THREE.Color(0x0f2733) },
          uShallowColor: { value: new THREE.Color(0x1d4c58) },
          uSkyColor: { value: new THREE.Color(0x8fb4d8) },
          uTime: { value: 0 },
        },
      ]),
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      fog: true,
      // The seabed crosses y = 0 exactly at the coastline; nudging the water
      // toward the camera keeps the shoreline from flickering.
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      // Strictly-less, not the default less-or-equal. The ocean now draws after
      // the terrain (see renderOrder below), and on an exact depth tie whoever
      // draws second under LEQUAL wins. Back when the water went down first the
      // terrain was second and so the ground won those ties; LessDepth hands
      // them back to the ground now that the order is reversed. Without it the
      // waterline creeps a fraction of a pixel inland at long range, where depth
      // precision runs out and the seabed and the surface land on one value.
      depthFunc: THREE.LessDepth,
    });
    // UniformsUtils.merge clones values, so the texture is assigned afterwards.
    this.material.uniforms.uNormalMap.value = this.normalMap;

    // Modestly tessellated so the per-vertex fog depth interpolates sensibly
    // across tens of kilometres.
    this.geometry = new THREE.PlaneGeometry(1, 1, 24, 24);
    this.geometry.rotateX(-Math.PI / 2);

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'water';
    this.mesh.matrixAutoUpdate = false;
    this.mesh.frustumCulled = false;
    // Drawn AFTER the terrain, not before it. The plane is 2.4x the draw distance
    // across and centred on the camera, so as a backdrop it shaded most of the
    // screen only to have the terrain paint over the top of it — a full extra
    // layer of the most expensive fragment shader in the scene. Sorting it behind
    // the terrain lets early-Z reject every pixel where there is ground in front,
    // and the ocean only pays for the water you can actually see. The image is
    // identical: depth still decides who wins, and polygonOffset still keeps the
    // shoreline from flickering.
    this.mesh.renderOrder = 1;
    scene.add(this.mesh);

    this.setDrawDistance(drawDistance);
  }

  setDrawDistance(drawDistance: number): void {
    this.extent = drawDistance * 2.4;
    this.mesh.scale.set(this.extent, 1, this.extent);
  }

  /** Tint the horizon blend toward the current sky so water and sky agree. */
  setSkyColor(color: THREE.Color): void {
    (this.material.uniforms.uSkyColor.value as THREE.Color).copy(color);
  }

  setSunColor(color: THREE.Color): void {
    (this.material.uniforms.uSunColor.value as THREE.Color).copy(color);
  }

  update(time: number, cameraPos: THREE.Vector3, sunDirection: THREE.Vector3): void {
    this.material.uniforms.uTime.value = time;
    (this.material.uniforms.uSunDirection.value as THREE.Vector3).copy(sunDirection);
    this.mesh.position.set(cameraPos.x, WATER_Y, cameraPos.z);
    this.mesh.updateMatrix();
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
    this.normalMap.dispose();
  }
}

// ---------------------------------------------------------------------------
// Procedural normal map — no external assets anywhere in this project.
// ---------------------------------------------------------------------------

/**
 * Tiling value-noise height field turned into a tangent-space normal map. Lattice
 * sizes all divide the texture size, so the result wraps seamlessly.
 */
function makeWaterNormalTexture(size: number): THREE.CanvasTexture {
  const height = new Float32Array(size * size);
  const octaves: Array<[number, number]> = [
    [8, 1],
    [16, 0.5],
    [32, 0.28],
    [64, 0.14],
  ];

  let seed = 0x9e3779b9;
  const rand = (): number => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (const [cells, amp] of octaves) {
    const lattice = new Float32Array(cells * cells);
    for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
    const scale = cells / size;
    for (let y = 0; y < size; y++) {
      const fy = y * scale;
      const y0 = Math.floor(fy) % cells;
      const y1 = (y0 + 1) % cells;
      const ty = smootherstep(fy - Math.floor(fy));
      for (let x = 0; x < size; x++) {
        const fx = x * scale;
        const x0 = Math.floor(fx) % cells;
        const x1 = (x0 + 1) % cells;
        const tx = smootherstep(fx - Math.floor(fx));
        const a = lattice[y0 * cells + x0];
        const b = lattice[y0 * cells + x1];
        const c = lattice[y1 * cells + x0];
        const d = lattice[y1 * cells + x1];
        const top = a + (b - a) * tx;
        const bottom = c + (d - c) * tx;
        height[y * size + x] += (top + (bottom - top) * ty - 0.5) * amp;
      }
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const image = ctx ? ctx.createImageData(size, size) : null;

  if (ctx && image) {
    const data = image.data;
    const strength = 2.6;
    for (let y = 0; y < size; y++) {
      const yn = ((y - 1) + size) % size;
      const yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xn = ((x - 1) + size) % size;
        const xp = (x + 1) % size;
        const dx = (height[y * size + xn] - height[y * size + xp]) * strength;
        const dz = (height[yn * size + x] - height[yp * size + x]) * strength;
        const inv = 1 / Math.hypot(dx, 1, dz);
        const o = (y * size + x) * 4;
        data[o] = Math.round((dx * inv * 0.5 + 0.5) * 255);
        data[o + 1] = Math.round((1 * inv * 0.5 + 0.5) * 255);
        data[o + 2] = Math.round((dz * inv * 0.5 + 0.5) * 255);
        data[o + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  // Raw vector data, not colour — must not go through the sRGB decode.
  texture.colorSpace = THREE.NoColorSpace;
  return texture;
}

function smootherstep(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}
