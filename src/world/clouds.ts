/**
 * Two layers of billboarded cumulus puffs.
 *
 * Each "cloud" is a cluster of jittered sprites sharing a centre. The whole layer
 * drifts with the wind by translating the layer group, not by rewriting instance
 * data — so the per-frame cost is one matrix update, and the instance buffer is
 * only touched when a cluster wraps around to the other side of the camera.
 */

import * as THREE from 'three';
import type { QualityPreset, Settings, Wind } from '../core/types';
import { mulberry32 } from './noise';
import { WORLD_SEED } from './heightfield';

interface LayerSpec {
  altitude: number;
  /** Multiplier on the wind speed — upper cloud decks run faster. */
  driftScale: number;
  scale: number;
  opacity: number;
}

const LAYERS: LayerSpec[] = [
  { altitude: 1200, driftScale: 1.0, scale: 1.0, opacity: 0.82 },
  { altitude: 2800, driftScale: 1.55, scale: 1.45, opacity: 0.6 },
];

interface QualitySpec {
  clusters: number;
  puffs: number;
  radius: number;
}

const QUALITY: Record<QualityPreset, QualitySpec> = {
  low: { clusters: 26, puffs: 8, radius: 9000 },
  medium: { clusters: 46, puffs: 11, radius: 15000 },
  high: { clusters: 70, puffs: 14, radius: 21000 },
};

const VERTEX = /* glsl */ `
  attribute vec3 aCentre;
  attribute float aScale;
  attribute float aOpacity;
  attribute vec3 aTint;
  varying vec2 vUv;
  varying float vOpacity;
  varying vec3 vTint;
  #include <fog_pars_vertex>
  void main() {
    vUv = uv;
    vOpacity = aOpacity;
    vTint = aTint;
    // Billboard in view space: the quad always squares up to the camera.
    vec4 mvPosition = modelViewMatrix * vec4(aCentre, 1.0);
    mvPosition.xy += position.xy * aScale;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uTexture;
  uniform float uLayerOpacity;
  uniform vec3 uSunColor;
  uniform vec3 uShadeColor;
  varying vec2 vUv;
  varying float vOpacity;
  varying vec3 vTint;
  #include <fog_pars_fragment>
  void main() {
    float a = texture2D(uTexture, vUv).a * vOpacity * uLayerOpacity;
    if (a < 0.004) discard;
    // Cheap vertical shading: lit on top, cooler underneath.
    vec3 color = mix(uShadeColor, uSunColor, clamp(vUv.y * 0.85 + 0.25, 0.0, 1.0)) * vTint;
    gl_FragColor = vec4(color, a);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

interface Cluster {
  x: number;
  z: number;
  y: number;
  /** First instance slot owned by this cluster. */
  base: number;
  count: number;
}

interface Layer {
  spec: LayerSpec;
  group: THREE.Group;
  mesh: THREE.Mesh;
  geometry: THREE.InstancedBufferGeometry;
  material: THREE.ShaderMaterial;
  centre: THREE.InstancedBufferAttribute;
  scale: THREE.InstancedBufferAttribute;
  opacity: THREE.InstancedBufferAttribute;
  tint: THREE.InstancedBufferAttribute;
  clusters: Cluster[];
  dirty: boolean;
}

export class Clouds {
  private scene: THREE.Scene;
  private layers: Layer[] = [];
  private texture: THREE.Texture;
  private quality: QualityPreset;
  private radius = 0;
  private rand: () => number;

  constructor(scene: THREE.Scene, settings: Settings) {
    this.scene = scene;
    this.quality = settings.quality;
    this.rand = mulberry32(WORLD_SEED + 5501);
    this.texture = makePuffTexture(128);
    this.build(settings.quality);
  }

  applySettings(settings: Settings): void {
    if (settings.quality !== this.quality) {
      this.quality = settings.quality;
      this.teardown();
      this.build(settings.quality);
    }
  }

  /** Match the puff lighting to the current sun so clouds do not look pasted on. */
  setLighting(sunColor: THREE.Color, shadeColor: THREE.Color): void {
    for (const layer of this.layers) {
      (layer.material.uniforms.uSunColor.value as THREE.Color).copy(sunColor);
      (layer.material.uniforms.uShadeColor.value as THREE.Color).copy(shadeColor);
    }
  }

  update(dt: number, cameraPos: THREE.Vector3, wind: Wind, settings: Settings): void {
    this.applySettings(settings);

    // Air moves toward directionFrom + PI. Heading h -> (sin h, 0, -cos h).
    const vx = -Math.sin(wind.directionFrom) * wind.speed;
    const vz = Math.cos(wind.directionFrom) * wind.speed;

    for (const layer of this.layers) {
      layer.group.position.x += vx * layer.spec.driftScale * dt;
      layer.group.position.z += vz * layer.spec.driftScale * dt;
      layer.group.updateMatrix();

      // Wrap in the layer's own drifting frame so clusters keep surrounding the
      // camera without the count ever growing.
      const lx = cameraPos.x - layer.group.position.x;
      const lz = cameraPos.z - layer.group.position.z;
      const r = this.radius;
      const span = r * 2;

      for (const cluster of layer.clusters) {
        let moved = false;
        let dx = cluster.x - lx;
        let dz = cluster.z - lz;
        while (dx > r) {
          cluster.x -= span;
          dx -= span;
          moved = true;
        }
        while (dx < -r) {
          cluster.x += span;
          dx += span;
          moved = true;
        }
        while (dz > r) {
          cluster.z -= span;
          dz -= span;
          moved = true;
        }
        while (dz < -r) {
          cluster.z += span;
          dz += span;
          moved = true;
        }
        if (moved) {
          this.writeCluster(layer, cluster);
          layer.dirty = true;
        }
      }

      if (layer.dirty) {
        layer.centre.needsUpdate = true;
        layer.dirty = false;
      }
    }
  }

  // -------------------------------------------------------------------------

  private build(quality: QualityPreset): void {
    const spec = QUALITY[quality];
    this.radius = spec.radius;

    for (const layerSpec of LAYERS) {
      const instances = spec.clusters * spec.puffs;
      const geometry = makeQuadGeometry();
      const centre = new THREE.InstancedBufferAttribute(new Float32Array(instances * 3), 3);
      const scale = new THREE.InstancedBufferAttribute(new Float32Array(instances), 1);
      const opacity = new THREE.InstancedBufferAttribute(new Float32Array(instances), 1);
      const tint = new THREE.InstancedBufferAttribute(new Float32Array(instances * 3), 3);
      centre.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('aCentre', centre);
      geometry.setAttribute('aScale', scale);
      geometry.setAttribute('aOpacity', opacity);
      geometry.setAttribute('aTint', tint);
      geometry.instanceCount = instances;

      const material = new THREE.ShaderMaterial({
        uniforms: THREE.UniformsUtils.merge([
          THREE.UniformsLib.fog,
          {
            uTexture: { value: null },
            uLayerOpacity: { value: layerSpec.opacity },
            uSunColor: { value: new THREE.Color(0xfff6e8) },
            uShadeColor: { value: new THREE.Color(0x8a97ab) },
          },
        ]),
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        fog: true,
        side: THREE.DoubleSide,
      });
      material.uniforms.uTexture.value = this.texture;

      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 10;
      mesh.matrixAutoUpdate = false;

      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      group.add(mesh);
      this.scene.add(group);

      const layer: Layer = {
        spec: layerSpec,
        group,
        mesh,
        geometry,
        material,
        centre,
        scale,
        opacity,
        tint,
        clusters: [],
        dirty: false,
      };

      for (let i = 0; i < spec.clusters; i++) {
        const cluster: Cluster = {
          x: (this.rand() * 2 - 1) * spec.radius,
          z: (this.rand() * 2 - 1) * spec.radius,
          y: layerSpec.altitude + (this.rand() * 2 - 1) * layerSpec.altitude * 0.12,
          base: i * spec.puffs,
          count: spec.puffs,
        };
        layer.clusters.push(cluster);
        this.writeCluster(layer, cluster);
      }
      centre.needsUpdate = true;
      scale.needsUpdate = true;
      opacity.needsUpdate = true;
      tint.needsUpdate = true;

      this.layers.push(layer);
    }
  }

  /** Lays a cloud-shaped blob of puffs around the cluster centre. */
  private writeCluster(layer: Layer, cluster: Cluster): void {
    const rand = this.rand;
    const base = layer.spec.scale;
    const centre = layer.centre.array as Float32Array;
    const scale = layer.scale.array as Float32Array;
    const opacity = layer.opacity.array as Float32Array;
    const tint = layer.tint.array as Float32Array;

    // Wider than tall, drifting downward at the edges — reads as cumulus rather
    // than a ball of cotton wool.
    const spreadX = 320 + rand() * 620;
    const spreadZ = 320 + rand() * 620;
    const spreadY = 60 + rand() * 130;

    for (let p = 0; p < cluster.count; p++) {
      const i = cluster.base + p;
      const t = p / cluster.count;
      const fx = (rand() * 2 - 1) * spreadX;
      const fz = (rand() * 2 - 1) * spreadZ;
      const edge = Math.min(1, Math.hypot(fx / spreadX, fz / spreadZ));

      centre[i * 3] = cluster.x + fx;
      centre[i * 3 + 1] = cluster.y + (rand() * 2 - 1) * spreadY - edge * spreadY * 0.7;
      centre[i * 3 + 2] = cluster.z + fz;

      scale[i] = (280 + rand() * 340) * base * (1 - edge * 0.35);
      opacity[i] = (0.5 + rand() * 0.5) * (1 - t * 0.15);

      const grey = 0.92 + rand() * 0.08;
      tint[i * 3] = grey;
      tint[i * 3 + 1] = grey;
      tint[i * 3 + 2] = Math.min(1, grey * 1.02);
    }

    layer.scale.needsUpdate = true;
    layer.opacity.needsUpdate = true;
    layer.tint.needsUpdate = true;
  }

  private teardown(): void {
    for (const layer of this.layers) {
      this.scene.remove(layer.group);
      layer.geometry.dispose();
      layer.material.dispose();
    }
    this.layers.length = 0;
  }

  dispose(): void {
    this.teardown();
    this.texture.dispose();
  }
}

// ---------------------------------------------------------------------------

/** Unit quad in XY, built by hand so nothing has to be disposed twice. */
function makeQuadGeometry(): THREE.InstancedBufferGeometry {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3),
  );
  geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  return geometry;
}

/** Soft radial falloff with a slightly bitten edge, so puffs are not perfect discs. */
function makePuffTexture(size: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const r = size / 2;
    const gradient = ctx.createRadialGradient(r, r * 1.06, 0, r, r, r);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.35, 'rgba(255,255,255,0.86)');
    gradient.addColorStop(0.68, 'rgba(255,255,255,0.34)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);

    // A handful of lighter lobes break the circular silhouette.
    const rand = mulberry32(WORLD_SEED + 77);
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 10; i++) {
      const a = rand() * Math.PI * 2;
      const d = r * (0.55 + rand() * 0.45);
      const rr = r * (0.12 + rand() * 0.2);
      const g2 = ctx.createRadialGradient(r + Math.cos(a) * d, r + Math.sin(a) * d, 0, r + Math.cos(a) * d, r + Math.sin(a) * d, rr);
      g2.addColorStop(0, 'rgba(0,0,0,0.5)');
      g2.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g2;
      ctx.fillRect(0, 0, size, size);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  return texture;
}
