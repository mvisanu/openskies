/**
 * Airport scenery and the Airport/Runway data the rest of the sim flies to.
 *
 * The pavement geometry here mirrors `heightfield.isPaved()` exactly — runway
 * centred on the site, a 12 m half-width taxiway stub from the runway edge out to
 * v = 140, and a 90 m half-width apron from v = 140 to v = 250, where v is
 * measured across the runway. If the two ever drift apart the wheels would find
 * asphalt friction on grass, so treat that function as the spec.
 *
 * Runway-aligned coordinates used throughout:
 *   u = metres along the runway heading (0 = midpoint)
 *   v = metres to the right of the heading
 * A mesh with rotation.y = -heading maps local -Z to +u and local +X to +v, which
 * is the same convention the aircraft body frame uses.
 */

import * as THREE from 'three';
import type { Airport, Runway, Wind } from '../core/types';
import { clamp } from '../core/units';
import {
  RUNWAY_LENGTH,
  RUNWAY_WIDTH,
  airportSites,
  normaliseHeading,
  runwayDesignator,
} from './heightfield';

/** Pavement rides just above the levelled terrain to stop z-fighting. */
const PAVEMENT_LIFT = 0.06;
const TAXIWAY_HALF_WIDTH = 12;
const TAXIWAY_END = 140;
const APRON_HALF_WIDTH = 90;
const APRON_END = 250;

/** Standard PAPI: the four units bracket a 3-degree glidepath. */
const PAPI_ANGLES = [2.5, 2.833, 3.167, 3.5].map((d) => (d * Math.PI) / 180);
/** Distance from the landing threshold to the PAPI array. */
const PAPI_ALONG = 300;

interface WindsockRig {
  yaw: THREE.Object3D;
  tilt: THREE.Object3D;
  /** Parent anchor's runway heading — the sock yaws in WORLD space, not local. */
  anchorHeading: number;
}

interface PapiRig {
  lights: THREE.Mesh[];
  materials: THREE.MeshBasicMaterial[];
  /** World position of each unit. */
  positions: THREE.Vector3[];
  /** Unit vector pointing back down the approach path. */
  approachX: number;
  approachZ: number;
}

export class Airports {
  private scene: THREE.Scene;
  private group = new THREE.Group();
  private data: Airport[] = [];
  private windsocks: WindsockRig[] = [];
  private papi: PapiRig | null = null;

  private materials: THREE.Material[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private textures: THREE.Texture[] = [];

  private readonly tmp = new THREE.Vector3();
  private readonly red = new THREE.Color(0xff2418);
  private readonly white = new THREE.Color(0xfff4e0);

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'airports';
    scene.add(this.group);

    const asphalt = this.track(
      new THREE.MeshLambertMaterial({ map: this.trackTexture(makeAsphaltTexture(128)), fog: true }),
    );
    const concrete = this.track(new THREE.MeshLambertMaterial({ color: 0x9a968d, fog: true }));
    const hangarWall = this.track(new THREE.MeshLambertMaterial({ color: 0x8d9298, fog: true }));
    const hangarRoof = this.track(new THREE.MeshLambertMaterial({ color: 0x5c636b, fog: true }));
    const poleMat = this.track(new THREE.MeshLambertMaterial({ color: 0xd8d8d8, fog: true }));

    const sites = airportSites();
    for (let i = 0; i < sites.length; i++) {
      const site = sites[i];
      const heading = site.runwayHeading;
      const y = site.elevation;
      const hasPapi = i === 0;

      const anchor = new THREE.Group();
      anchor.position.set(site.x, y, site.z);
      // -Z along the runway heading, +X across to the right.
      anchor.rotation.y = -heading;
      this.group.add(anchor);

      this.buildRunway(anchor, heading);
      this.buildTaxiwayAndApron(anchor, asphalt, concrete);
      this.buildHangars(anchor, hangarWall, hangarRoof);
      this.windsocks.push(this.buildWindsock(anchor, poleMat, heading));
      if (hasPapi) this.buildPapi(anchor, site.x, site.z, y, heading);

      const fx = Math.sin(heading);
      const fz = -Math.cos(heading);
      const halfLength = RUNWAY_LENGTH / 2;
      const primary: Runway = {
        designator: runwayDesignator(heading),
        reciprocal: runwayDesignator(heading + Math.PI),
        heading,
        threshold: { x: site.x - fx * halfLength, y, z: site.z - fz * halfLength },
        length: RUNWAY_LENGTH,
        width: RUNWAY_WIDTH,
        hasPapi,
      };
      const opposite: Runway = {
        designator: runwayDesignator(heading + Math.PI),
        reciprocal: runwayDesignator(heading),
        heading: normaliseHeading(heading + Math.PI),
        threshold: { x: site.x + fx * halfLength, y, z: site.z + fz * halfLength },
        length: RUNWAY_LENGTH,
        width: RUNWAY_WIDTH,
        hasPapi: false,
      };

      this.data.push({
        id: site.id,
        name: site.name,
        position: { x: site.x, y, z: site.z },
        elevation: y,
        runways: [primary, opposite],
      });
    }
  }

  get airports(): Airport[] {
    return this.data;
  }

  // -------------------------------------------------------------------------
  // Scenery construction
  // -------------------------------------------------------------------------

  private buildRunway(anchor: THREE.Object3D, heading: number): void {
    const texture = this.trackTexture(makeRunwayTexture(heading));
    const material = this.track(
      new THREE.MeshLambertMaterial({
        map: texture,
        fog: true,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2,
      }),
    );
    const geometry = this.trackGeometry(new THREE.PlaneGeometry(RUNWAY_WIDTH, RUNWAY_LENGTH, 1, 8));
    geometry.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.y = PAVEMENT_LIFT;
    mesh.receiveShadow = true;
    anchor.add(mesh);
  }

  /**
   * Local X spans v (across the runway), local Z spans -u. Both slabs are laid
   * out from the isPaved() bounds so the visual and physical footprints agree.
   */
  private buildTaxiwayAndApron(
    anchor: THREE.Object3D,
    asphalt: THREE.Material,
    concrete: THREE.Material,
  ): void {
    const stubStart = RUNWAY_WIDTH / 2;
    const stubLength = TAXIWAY_END - stubStart;
    const stub = this.trackGeometry(new THREE.PlaneGeometry(stubLength, TAXIWAY_HALF_WIDTH * 2));
    stub.rotateX(-Math.PI / 2);
    const stubMesh = new THREE.Mesh(stub, asphalt);
    stubMesh.position.set(stubStart + stubLength / 2, PAVEMENT_LIFT, 0);
    stubMesh.receiveShadow = true;
    anchor.add(stubMesh);

    const apronLength = APRON_END - TAXIWAY_END;
    const apron = this.trackGeometry(new THREE.PlaneGeometry(apronLength, APRON_HALF_WIDTH * 2));
    apron.rotateX(-Math.PI / 2);
    const apronMesh = new THREE.Mesh(apron, concrete);
    apronMesh.position.set(TAXIWAY_END + apronLength / 2, PAVEMENT_LIFT, 0);
    apronMesh.receiveShadow = true;
    anchor.add(apronMesh);

    // Taxiway centreline: a thin strip riding a hair above the asphalt.
    const lineMat = this.track(new THREE.MeshBasicMaterial({ color: 0xd8b83c, fog: true }));
    const line = this.trackGeometry(new THREE.PlaneGeometry(APRON_END - stubStart, 0.9));
    line.rotateX(-Math.PI / 2);
    const lineMesh = new THREE.Mesh(line, lineMat);
    lineMesh.position.set(stubStart + (APRON_END - stubStart) / 2, PAVEMENT_LIFT + 0.02, 0);
    anchor.add(lineMesh);
  }

  private buildHangars(anchor: THREE.Object3D, wall: THREE.Material, roof: THREE.Material): void {
    const body = this.trackGeometry(new THREE.BoxGeometry(22, 9, 30));
    const cap = this.trackGeometry(new THREE.BoxGeometry(23.5, 1.6, 31.5));
    // Spread along u across the back of the apron, clear of the taxiway line.
    const slots = [-58, 0, 58];
    for (const u of slots) {
      const group = new THREE.Group();
      // Local X = v: park them near the far edge of the apron.
      group.position.set(215, 0, -u);
      const hangar = new THREE.Mesh(body, wall);
      hangar.position.y = 4.5;
      hangar.castShadow = true;
      hangar.receiveShadow = true;
      group.add(hangar);
      const top = new THREE.Mesh(cap, roof);
      top.position.y = 9.6;
      top.castShadow = true;
      group.add(top);
      anchor.add(group);
    }
  }

  private buildWindsock(anchor: THREE.Object3D, poleMat: THREE.Material, heading: number): WindsockRig {
    const rig = new THREE.Group();
    // Beside the taxiway, clear of the runway strip.
    rig.position.set(150, 0, -60);
    anchor.add(rig);

    const poleGeo = this.trackGeometry(new THREE.CylinderGeometry(0.16, 0.22, 8, 6));
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.y = 4;
    pole.castShadow = true;
    rig.add(pole);

    // The sock hangs off the top of the pole in WORLD yaw, so it lives in its own
    // group rather than inheriting the runway rotation.
    const yaw = new THREE.Object3D();
    yaw.position.y = 8;
    rig.add(yaw);
    const tilt = new THREE.Object3D();
    yaw.add(tilt);

    const sockGeo = this.trackGeometry(new THREE.ConeGeometry(1.1, 5.2, 8, 1, true));
    // Cone points +Y by default; lay it along -Z so tilt about X raises the tip.
    sockGeo.rotateX(-Math.PI / 2);
    sockGeo.translate(0, 0, -2.6);
    const sockMat = this.track(
      new THREE.MeshLambertMaterial({ color: 0xf05a1e, side: THREE.DoubleSide, fog: true }),
    );
    const sock = new THREE.Mesh(sockGeo, sockMat);
    tilt.add(sock);

    return { yaw, tilt, anchorHeading: heading };
  }

  private buildPapi(
    anchor: THREE.Object3D,
    siteX: number,
    siteZ: number,
    elevation: number,
    heading: number,
  ): void {
    const boxGeo = this.trackGeometry(new THREE.BoxGeometry(1.5, 0.9, 1.2));
    const housing = this.track(new THREE.MeshLambertMaterial({ color: 0x2c2f33, fog: true }));
    const lightGeo = this.trackGeometry(new THREE.SphereGeometry(0.42, 8, 6));

    const fx = Math.sin(heading);
    const fz = -Math.cos(heading);
    const rx = Math.cos(heading);
    const rz = Math.sin(heading);

    const u = -RUNWAY_LENGTH / 2 + PAPI_ALONG;
    const lights: THREE.Mesh[] = [];
    const materials: THREE.MeshBasicMaterial[] = [];
    const positions: THREE.Vector3[] = [];

    for (let i = 0; i < 4; i++) {
      // Left of the landing direction, spaced outward from the runway edge.
      const v = -(RUNWAY_WIDTH / 2 + 9 + i * 6);
      const unit = new THREE.Group();
      unit.position.set(v, 0, -u);
      anchor.add(unit);

      const box = new THREE.Mesh(boxGeo, housing);
      box.position.y = 0.5;
      unit.add(box);

      const material = this.track(new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false }));
      const light = new THREE.Mesh(lightGeo, material);
      light.position.set(0, 0.62, -0.7);
      unit.add(light);

      lights.push(light);
      materials.push(material);
      positions.push(new THREE.Vector3(siteX + fx * u + rx * v, elevation + 0.62, siteZ + fz * u + rz * v));
    }

    this.papi = { lights, materials, positions, approachX: fx, approachZ: fz };
  }

  // -------------------------------------------------------------------------
  // Per-frame updates
  // -------------------------------------------------------------------------

  /** Points every windsock downwind and inflates it with wind speed. */
  updateWind(wind: Wind): void {
    // Air travels toward directionFrom + PI; a mesh built along -Z needs
    // rotation.y = -heading to face that way.
    const downwind = normaliseHeading(wind.directionFrom + Math.PI);
    // Hangs limp at calm, level at roughly 15 kt.
    const inflate = clamp(wind.speed / 7.5, 0, 1);
    const tilt = -(1 - inflate) * 1.05;
    for (const rig of this.windsocks) {
      // Subtract the anchor's rotation so the result is a world-space heading.
      rig.yaw.rotation.y = rig.anchorHeading - downwind;
      rig.tilt.rotation.x = tilt;
    }
  }

  /** Recolours the PAPI array from the aircraft's approach angle. */
  update(aircraftPos: THREE.Vector3): void {
    const papi = this.papi;
    if (!papi) return;

    for (let i = 0; i < papi.positions.length; i++) {
      const light = papi.positions[i];
      this.tmp.subVectors(aircraftPos, light);
      // Along-track distance back down the approach; behind the unit is negative.
      const along = -(this.tmp.x * papi.approachX + this.tmp.z * papi.approachZ);
      const height = this.tmp.y;
      // On the ground, or past the array, everything reads white.
      const angle = along > 30 ? Math.atan2(height, along) : Math.PI / 2;
      const material = papi.materials[i];
      if (angle >= PAPI_ANGLES[i]) material.color.copy(this.white);
      else material.color.copy(this.red);
    }
  }

  // -------------------------------------------------------------------------

  private track<T extends THREE.Material>(material: T): T {
    this.materials.push(material);
    return material;
  }

  private trackGeometry<T extends THREE.BufferGeometry>(geometry: T): T {
    this.geometries.push(geometry);
    return geometry;
  }

  private trackTexture(texture: THREE.Texture): THREE.Texture {
    this.textures.push(texture);
    return texture;
  }

  dispose(): void {
    this.scene.remove(this.group);
    this.group.clear();
    for (const m of this.materials) m.dispose();
    for (const g of this.geometries) g.dispose();
    for (const t of this.textures) t.dispose();
    this.materials.length = 0;
    this.geometries.length = 0;
    this.textures.length = 0;
    this.papi = null;
    this.windsocks.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Runway-relative geometry helper (main.ts scores landings with this)
// ---------------------------------------------------------------------------

/**
 * `alongTrack` is metres past the threshold measured along the runway heading;
 * `centrelineOffset` is signed lateral distance, positive to the right of the
 * landing direction.
 */
export function runwayRelativePosition(
  runway: Runway,
  pos: THREE.Vector3,
): { alongTrack: number; centrelineOffset: number } {
  const fx = Math.sin(runway.heading);
  const fz = -Math.cos(runway.heading);
  const dx = pos.x - runway.threshold.x;
  const dz = pos.z - runway.threshold.z;
  return {
    alongTrack: dx * fx + dz * fz,
    // Right vector is the heading rotated 90 degrees clockwise.
    centrelineOffset: dx * Math.cos(runway.heading) + dz * Math.sin(runway.heading),
  };
}

// ---------------------------------------------------------------------------
// Procedural textures
// ---------------------------------------------------------------------------

function makeAsphaltTexture(size: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#3f4044';
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < size * 22; i++) {
      const v = Math.random() * 0.5 + 0.5;
      ctx.fillStyle = `rgba(${Math.round(90 * v)},${Math.round(92 * v)},${Math.round(96 * v)},0.35)`;
      ctx.fillRect(Math.random() * size, Math.random() * size, 1, 1);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(8, 8);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * Runway markings drawn into a canvas — far cheaper than geometry for dashes,
 * piano keys and numerals.
 *
 * Texture space: u across the runway (0 = left edge looking down the heading),
 * v along it. CanvasTexture flips Y, so canvas row 0 lands at v = 1, which is the
 * far (reciprocal) end. The designator numerals therefore read upright as drawn
 * at the near end, and are rotated 180 degrees at the far end so they read
 * correctly for a pilot landing the other way.
 */
function makeRunwayTexture(heading: number): THREE.CanvasTexture {
  const W = 256;
  const H = 2048;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const pxAcross = W / RUNWAY_WIDTH;
  const pxAlong = H / RUNWAY_LENGTH;
  /** u (metres along, 0 = midpoint) -> canvas y */
  const cy = (u: number): number => (0.5 - u / RUNWAY_LENGTH) * H;
  /** v (metres across, 0 = centreline) -> canvas x */
  const cx = (v: number): number => (v / RUNWAY_WIDTH + 0.5) * W;

  if (ctx) {
    ctx.fillStyle = '#3d3e42';
    ctx.fillRect(0, 0, W, H);

    // Wear and tear so the surface is not a flat grey slab.
    for (let i = 0; i < 9000; i++) {
      const v = Math.random();
      ctx.fillStyle = `rgba(${Math.round(70 + 50 * v)},${Math.round(72 + 50 * v)},${Math.round(78 + 50 * v)},0.16)`;
      ctx.fillRect(Math.random() * W, Math.random() * H, 2, 2);
    }
    // Touchdown rubber at both ends.
    for (const end of [-1, 1]) {
      const g = ctx.createLinearGradient(0, cy(end * 460), 0, cy(end * 300));
      g.addColorStop(0, 'rgba(20,20,22,0.42)');
      g.addColorStop(1, 'rgba(20,20,22,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, Math.min(cy(end * 460), cy(end * 300)), W, Math.abs(cy(end * 460) - cy(end * 300)));
    }

    ctx.fillStyle = '#e9e9e6';

    // Edge stripes.
    const edge = 0.9 * pxAcross;
    ctx.fillRect(cx(-RUNWAY_WIDTH / 2 + 0.6), cy(490), edge, 980 * pxAlong);
    ctx.fillRect(cx(RUNWAY_WIDTH / 2 - 1.5), cy(490), edge, 980 * pxAlong);

    // Dashed centreline: 30 m stripe, 20 m gap.
    const stripeW = 1.4 * pxAcross;
    for (let u = -420; u <= 400; u += 50) {
      ctx.fillRect(cx(0) - stripeW / 2, cy(u + 30), stripeW, 30 * pxAlong);
    }

    // Threshold piano keys at both ends: eight 1.8 m bars, 30 m long.
    for (const end of [-1, 1]) {
      const start = end * (RUNWAY_LENGTH / 2 - 6);
      const y0 = Math.min(cy(start), cy(start - end * 30));
      for (let b = 0; b < 8; b++) {
        const v = -12 + b * 3.2;
        ctx.fillRect(cx(v), y0, 1.8 * pxAcross, 30 * pxAlong);
      }
    }

    // Aiming point blocks, 300 m in from each threshold.
    for (const end of [-1, 1]) {
      const u = end * (RUNWAY_LENGTH / 2 - 300);
      const y0 = Math.min(cy(u), cy(u - end * 45));
      for (const v of [-10.5, 4.5]) {
        ctx.fillRect(cx(v), y0, 6 * pxAcross, 45 * pxAlong);
      }
    }

    // Designators. `heading` is landed on from the -u end, so its numerals sit at
    // the -u end and read with +u as "up" (i.e. upright in canvas space).
    drawDesignator(ctx, runwayDesignator(heading), cx(0), cy(-RUNWAY_LENGTH / 2 + 60), false, pxAcross, pxAlong);
    drawDesignator(
      ctx,
      runwayDesignator(heading + Math.PI),
      cx(0),
      cy(RUNWAY_LENGTH / 2 - 60),
      true,
      pxAcross,
      pxAlong,
    );
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  return texture;
}

/**
 * Draws a two-digit designator scaled into a metre-sized box. The canvas is
 * heavily anisotropic (8 px/m across, 2 px/m along), so the glyphs have to be
 * stretched to compensate rather than drawn at a uniform font size.
 */
function drawDesignator(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  flip: boolean,
  pxAcross: number,
  pxAlong: number,
): void {
  const targetWidth = 11 * pxAcross; // metres across
  const targetHeight = 20 * pxAlong; // metres along
  ctx.save();
  ctx.translate(x, y);
  if (flip) ctx.rotate(Math.PI);
  ctx.font = 'bold 100px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const measured = ctx.measureText(text).width || 100;
  // 100px of this font is about 72px of cap height.
  ctx.scale(targetWidth / measured, targetHeight / 72);
  ctx.fillStyle = '#f2f2ef';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}
