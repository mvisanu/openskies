/**
 * Sky dome, sun lighting and a screen-space lens flare.
 *
 * Everything is driven by one number: time of day. The sun's elevation sets the
 * dome gradient, the directional light colour and intensity, the fog tint that
 * main.ts reads back, and how far the stars come up.
 */

import * as THREE from 'three';
import { clamp } from '../core/units';

export interface SkyState {
  sunDirection: THREE.Vector3;
  horizonColor: THREE.Color;
  zenithColor: THREE.Color;
  fogColor: THREE.Color;
  sunIntensity: number;
}

/** Dome radius. Follows the camera, so it only has to sit inside the far plane. */
const DOME_RADIUS = 4000;
const GHOSTS = 6;
/** Position of each ghost along the sun -> screen-centre line. */
const GHOST_T = [-0.32, 0.22, 0.42, 0.66, 0.92, 1.28];
const GHOST_SIZE = [0.13, 0.035, 0.055, 0.028, 0.075, 0.045];
const GHOST_COLOR = [0xffe9c0, 0x8fd0ff, 0xffb37a, 0x9effc0, 0xff8fa8, 0x9fb4ff];

const DOME_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    // Pin every dome vertex to the far plane so the dome can be depth-tested
    // against the world without its own 4 km radius occluding terrain 30 km out.
    // Combined with LessEqualDepth and a renderOrder after the opaque scenery,
    // this turns the sky from a full-screen prepass into a fill of whatever
    // terrain and water did not already cover.
    gl_Position.z = gl_Position.w;
  }
`;

const DOME_FRAGMENT = /* glsl */ `
  uniform vec3 uHorizon;
  uniform vec3 uZenith;
  uniform vec3 uGround;
  uniform vec3 uSunColor;
  uniform vec3 uSunDirection;
  uniform float uNight;
  varying vec3 vDir;

  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }

  void main() {
    vec3 dir = normalize(vDir);
    float h = dir.y;

    vec3 color = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.55));
    // Below the horizon the dome fades to a haze band so the terrain edge and
    // the sky meet in the same colour.
    color = mix(color, uGround, smoothstep(0.0, -0.14, h));

    float sd = dot(dir, uSunDirection);
    float above = clamp(uSunDirection.y * 6.0 + 0.35, 0.0, 1.0);

    // Broad atmospheric glow, then a tight halo, then the disc itself.
    color += uSunColor * pow(max(sd, 0.0), 9.0) * 0.30 * above;
    color += uSunColor * pow(max(sd, 0.0), 700.0) * 1.10 * above;
    float disc = smoothstep(0.99962, 0.99984, sd);
    color = mix(color, uSunColor * 2.4, disc * above);

    if (uNight > 0.004 && h > -0.02) {
      vec3 sp = dir * 230.0;
      vec3 cell = floor(sp);
      float r = hash13(cell);
      if (r > 0.9715) {
        vec3 jitter = vec3(hash13(cell + 11.3), hash13(cell + 23.7), hash13(cell + 37.1));
        float d = length(sp - cell - jitter);
        float star = smoothstep(0.17, 0.0, d) * (0.3 + 0.7 * fract(r * 91.0));
        color += vec3(0.82, 0.88, 1.0) * star * uNight * smoothstep(-0.02, 0.06, h);
      }
    }

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const FLARE_VERTEX = /* glsl */ `
  attribute float aGhost;
  attribute vec2 aCorner;
  uniform vec2 uGhostPos[${GHOSTS}];
  uniform float uGhostSize[${GHOSTS}];
  uniform vec3 uGhostColor[${GHOSTS}];
  uniform float uAspect;
  varying vec2 vUv;
  varying vec3 vTint;
  void main() {
    int gi = int(aGhost);
    vec2 centre = uGhostPos[gi];
    float s = uGhostSize[gi];
    vTint = uGhostColor[gi];
    vUv = aCorner * 0.5 + 0.5;
    // Written straight into clip space: the flare has no world position at all.
    gl_Position = vec4(centre + vec2(aCorner.x * s / uAspect, aCorner.y * s), 0.0, 1.0);
  }
`;

const FLARE_FRAGMENT = /* glsl */ `
  uniform sampler2D uTexture;
  uniform float uOpacity;
  varying vec2 vUv;
  varying vec3 vTint;
  void main() {
    float a = texture2D(uTexture, vUv).a;
    gl_FragColor = vec4(vTint * a * uOpacity, 1.0);
  }
`;

export class Sky {
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;

  private scene: THREE.Scene;
  private dome: THREE.Mesh;
  private domeGeometry: THREE.SphereGeometry;
  private domeMaterial: THREE.ShaderMaterial;

  private flare: THREE.Mesh;
  private flareGeometry: THREE.BufferGeometry;
  private flareMaterial: THREE.ShaderMaterial;
  private flareTexture: THREE.Texture;

  private hours = 10;
  private readonly skyState: SkyState = {
    sunDirection: new THREE.Vector3(0, 1, 0),
    horizonColor: new THREE.Color(),
    zenithColor: new THREE.Color(),
    fogColor: new THREE.Color(),
    sunIntensity: 1,
  };

  private groundHaze = new THREE.Color();
  private sunColor = new THREE.Color();

  // Preallocated scratch — update() runs every frame.
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpColorA = new THREE.Color();
  private readonly tmpColorB = new THREE.Color();
  private readonly ghostPos: THREE.Vector2[] = [];

  constructor(scene: THREE.Scene, shadows: boolean) {
    this.scene = scene;

    this.domeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uHorizon: { value: new THREE.Color(0xa9c6e8) },
        uZenith: { value: new THREE.Color(0x2f6bbf) },
        uGround: { value: new THREE.Color(0x7d8a94) },
        uSunColor: { value: new THREE.Color(0xfff4e2) },
        uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
        uNight: { value: 0 },
      },
      vertexShader: DOME_VERTEX,
      fragmentShader: DOME_FRAGMENT,
      side: THREE.BackSide,
      depthWrite: false,
      // Depth-tested at the far plane (see DOME_VERTEX). LessEqual is required:
      // the dome writes exactly the cleared depth value.
      depthTest: true,
      depthFunc: THREE.LessEqualDepth,
      fog: false,
    });

    this.domeGeometry = new THREE.SphereGeometry(DOME_RADIUS, 32, 20);
    this.dome = new THREE.Mesh(this.domeGeometry, this.domeMaterial);
    this.dome.name = 'sky';
    this.dome.matrixAutoUpdate = false;
    this.dome.frustumCulled = false;
    // Last of the opaque queue, so terrain, trees and water have already filled
    // the depth buffer. Still ahead of everything transparent (clouds at 10, the
    // flare at 1000), which is where the sky has to be.
    this.dome.renderOrder = 900;
    scene.add(this.dome);

    this.sunLight = new THREE.DirectionalLight(0xfff4e2, 2.4);
    this.sunLight.name = 'sun';
    this.sunLight.castShadow = shadows;
    this.sunLight.shadow.mapSize.set(1024, 1024);
    const shadowCam = this.sunLight.shadow.camera;
    shadowCam.left = -220;
    shadowCam.right = 220;
    shadowCam.top = 220;
    shadowCam.bottom = -220;
    shadowCam.near = 1;
    shadowCam.far = 3000;
    shadowCam.updateProjectionMatrix();
    this.sunLight.shadow.bias = -0.0008;
    scene.add(this.sunLight);
    scene.add(this.sunLight.target);

    this.hemiLight = new THREE.HemisphereLight(0x8fb4d8, 0x5a533f, 1.0);
    scene.add(this.hemiLight);

    this.flareTexture = makeFlareTexture(128);
    this.flareGeometry = makeFlareGeometry(GHOSTS);
    const ghostColors: THREE.Color[] = [];
    const ghostSizes: number[] = [];
    for (let i = 0; i < GHOSTS; i++) {
      ghostColors.push(new THREE.Color(GHOST_COLOR[i]));
      ghostSizes.push(GHOST_SIZE[i]);
      this.ghostPos.push(new THREE.Vector2(2, 2));
    }
    this.flareMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTexture: { value: this.flareTexture },
        uOpacity: { value: 0 },
        uAspect: { value: 1.777 },
        uGhostPos: { value: this.ghostPos },
        uGhostSize: { value: ghostSizes },
        uGhostColor: { value: ghostColors },
      },
      vertexShader: FLARE_VERTEX,
      fragmentShader: FLARE_FRAGMENT,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      fog: false,
    });

    this.flare = new THREE.Mesh(this.flareGeometry, this.flareMaterial);
    this.flare.name = 'lens-flare';
    this.flare.frustumCulled = false;
    this.flare.renderOrder = 1000;
    this.flare.matrixAutoUpdate = false;
    // The flare needs the active camera to work in screen space, and this is the
    // only hook that hands it over without main.ts having to pass it down.
    this.flare.onBeforeRender = (_r, _s, camera) => this.layoutFlare(camera);
    scene.add(this.flare);

    this.setTimeOfDay(this.hours);
  }

  get state(): SkyState {
    return this.skyState;
  }

  get timeOfDay(): number {
    return this.hours;
  }

  setShadows(enabled: boolean): void {
    this.sunLight.castShadow = enabled;
  }

  /** 0..24. Drives sun position, sky gradient, light colour and star fade. */
  setTimeOfDay(hours: number): void {
    this.hours = ((hours % 24) + 24) % 24;

    // Sun rises due east at 06:00, peaks in the south at 12:00, sets due west at
    // 18:00. Heading convention: 0 = north (-Z), increasing clockwise.
    const t = ((this.hours - 6) / 12) * Math.PI;
    const elevation = Math.sin(t) * (62 * (Math.PI / 180));
    const azimuth = Math.PI / 2 + ((this.hours - 6) / 12) * Math.PI;
    const ce = Math.cos(elevation);
    const dir = this.skyState.sunDirection;
    dir.set(ce * Math.sin(azimuth), Math.sin(elevation), -ce * Math.cos(azimuth)).normalize();

    const e = dir.y;
    const day = smoothstep01(-0.06, 0.26, e);
    const night = 1 - smoothstep01(-0.16, 0.04, e);
    // Peaks as the sun crosses the horizon, either way.
    const dusk = Math.exp(-(e / 0.13) * (e / 0.13)) * (1 - night * 0.55);

    // Zenith: navy at night -> deep blue at noon.
    this.skyState.zenithColor.copy(this.tmpColorA.setHex(0x050a1c)).lerp(this.tmpColorB.setHex(0x2d68bd), day);
    // Horizon: pale blue by day, dragged toward orange around sunrise/sunset.
    this.skyState.horizonColor.copy(this.tmpColorA.setHex(0x0b1226)).lerp(this.tmpColorB.setHex(0xadc8e6), day);
    this.skyState.horizonColor.lerp(this.tmpColorA.setHex(0xe8894a), dusk * 0.8);

    this.groundHaze.copy(this.skyState.horizonColor).lerp(this.tmpColorA.setHex(0x6b7078), 0.35 * day);

    // Fog picks up the horizon, desaturated a touch so distant terrain does not
    // turn blue-purple at dusk.
    this.skyState.fogColor.copy(this.skyState.horizonColor).lerp(this.skyState.zenithColor, 0.22);

    // Sunlight: deep orange on the deck, neutral warm overhead.
    this.sunColor.copy(this.tmpColorA.setHex(0xff8a42)).lerp(this.tmpColorB.setHex(0xfff4e2), smoothstep01(0.02, 0.35, e));
    this.skyState.sunIntensity = 2.6 * smoothstep01(-0.05, 0.24, e);

    const u = this.domeMaterial.uniforms;
    (u.uHorizon.value as THREE.Color).copy(this.skyState.horizonColor);
    (u.uZenith.value as THREE.Color).copy(this.skyState.zenithColor);
    (u.uGround.value as THREE.Color).copy(this.groundHaze);
    (u.uSunColor.value as THREE.Color).copy(this.sunColor);
    (u.uSunDirection.value as THREE.Vector3).copy(dir);
    u.uNight.value = night;

    this.sunLight.color.copy(this.sunColor);
    this.sunLight.intensity = this.skyState.sunIntensity;

    this.hemiLight.color.copy(this.skyState.horizonColor);
    this.hemiLight.groundColor.copy(this.tmpColorA.setHex(0x4a4536)).multiplyScalar(0.4 + 0.6 * day);
    this.hemiLight.intensity = 0.28 + 0.62 * day;
  }

  update(dt: number, cameraPos?: THREE.Vector3): void {
    void dt;
    if (cameraPos) {
      this.dome.position.copy(cameraPos);
      this.dome.updateMatrix();
      // Directional light is infinitely far away; only the shadow frustum cares
      // where it sits, so anchor both to the camera.
      this.sunLight.target.position.copy(cameraPos);
      this.sunLight.target.updateMatrixWorld();
      this.sunLight.position.copy(cameraPos).addScaledVector(this.skyState.sunDirection, 1500);
    }
  }

  /**
   * Places the ghost chain in NDC along the line from the projected sun to the
   * screen centre. Called from onBeforeRender because that is where the active
   * camera is available; uniforms are uploaded straight after.
   */
  private layoutFlare(camera: THREE.Camera): void {
    const dir = this.skyState.sunDirection;
    const uniforms = this.flareMaterial.uniforms;

    // Behind the camera or below the horizon: nothing to draw.
    this.tmpVec.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const facing = this.tmpVec.dot(dir);
    if (facing <= 0.02 || dir.y <= -0.01) {
      uniforms.uOpacity.value = 0;
      return;
    }

    this.tmpVec.copy(camera.position).addScaledVector(dir, 1000).project(camera);
    const sx = this.tmpVec.x;
    const sy = this.tmpVec.y;

    for (let i = 0; i < GHOSTS; i++) {
      const t = GHOST_T[i];
      this.ghostPos[i].set(sx * (1 - t), sy * (1 - t));
    }

    const e = camera.projectionMatrix.elements;
    uniforms.uAspect.value = e[0] !== 0 ? e[5] / e[0] : 1;

    // Fade with sun elevation, how far off-axis it is, and how close to the
    // screen edge — a flare from a sun you can barely see reads as a bug.
    const elevationFade = smoothstep01(-0.01, 0.1, dir.y);
    const axisFade = smoothstep01(0.02, 0.45, facing);
    const edgeFade = 1 - smoothstep01(0.85, 1.35, Math.max(Math.abs(sx), Math.abs(sy)));
    uniforms.uOpacity.value = 0.55 * elevationFade * axisFade * edgeFade;
  }

  dispose(): void {
    this.flare.onBeforeRender = () => {};
    this.scene.remove(this.dome);
    this.scene.remove(this.flare);
    this.scene.remove(this.sunLight);
    this.scene.remove(this.sunLight.target);
    this.scene.remove(this.hemiLight);
    this.domeGeometry.dispose();
    this.domeMaterial.dispose();
    this.flareGeometry.dispose();
    this.flareMaterial.dispose();
    this.flareTexture.dispose();
    this.sunLight.dispose();
    this.hemiLight.dispose();
  }
}

// ---------------------------------------------------------------------------
// Procedural assets
// ---------------------------------------------------------------------------

function makeFlareGeometry(ghosts: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  const corners = new Float32Array(ghosts * 4 * 2);
  const ids = new Float32Array(ghosts * 4);
  const index = new Uint16Array(ghosts * 6);
  const quad = [-1, -1, 1, -1, 1, 1, -1, 1];

  for (let g = 0; g < ghosts; g++) {
    for (let v = 0; v < 4; v++) {
      corners[(g * 4 + v) * 2] = quad[v * 2];
      corners[(g * 4 + v) * 2 + 1] = quad[v * 2 + 1];
      ids[g * 4 + v] = g;
    }
    const b = g * 4;
    const o = g * 6;
    index[o] = b;
    index[o + 1] = b + 1;
    index[o + 2] = b + 2;
    index[o + 3] = b;
    index[o + 4] = b + 2;
    index[o + 5] = b + 3;
  }

  // `position` is required by three's shader prefix even though it is unused.
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ghosts * 4 * 3), 3));
  geometry.setAttribute('aCorner', new THREE.BufferAttribute(corners, 2));
  geometry.setAttribute('aGhost', new THREE.BufferAttribute(ids, 1));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  return geometry;
}

/** Soft radial disc with a faint rim, drawn into a canvas. */
function makeFlareTexture(size: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const r = size / 2;
    const gradient = ctx.createRadialGradient(r, r, 0, r, r, r);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.22, 'rgba(255,255,255,0.55)');
    gradient.addColorStop(0.62, 'rgba(255,255,255,0.12)');
    gradient.addColorStop(0.82, 'rgba(255,255,255,0.22)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}
