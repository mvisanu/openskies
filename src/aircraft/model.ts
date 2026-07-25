/**
 * Low-poly Cessna 172 built entirely from Three.js primitives plus a small
 * hand-rolled tapered-plate BufferGeometry for the flying surfaces. No external
 * assets.
 *
 * Frame matches src/core/types.ts: -Z is the nose, +X the right wing, +Y up,
 * origin at the CG. Real dimensions: 8.28 m long, 11.00 m span, 2.72 m tall.
 *
 * Livery is the project palette — #f2f2ef airframe with the sectional-chart
 * magenta #e255a0 as the accent stripe.
 */

import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Vector3,
} from 'three';
import type { AircraftState, ControlInputs } from '../core/types';
import { clamp, DEG } from '../core/units';

export interface AircraftModelParts {
  group: Group;
  propeller: Object3D;
  leftAileron?: Object3D;
  rightAileron?: Object3D;
  elevator?: Object3D;
  rudder?: Object3D;
  flaps: Object3D[];
  gearLegs: Object3D[];
}

/** Peak visual deflections. Cosmetic only — physics uses the raw commands. */
const AILERON_MAX = 20 * DEG;
const ELEVATOR_MAX = 25 * DEG;
const RUDDER_MAX = 24 * DEG;

/** Above this rpm the blades start to smear into the disc. */
const BLUR_START_RPM = 1200;
const BLUR_FULL_RPM = 2100;

const WING_ROOT_Y = 0.92;
const WING_HINGE_Z = -0.425;
const DIHEDRAL = 1.7 * DEG;

interface PropMaterials {
  blade: MeshStandardMaterial;
  disc: MeshStandardMaterial;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

/**
 * A swept, tapered flat plate: span along +Y from the root at y=0, chord along
 * Z, thickness along X. Used for the wings and the empennage — a scaled box
 * cannot taper, and a full aerofoil section is not worth the vertices here.
 */
function taperedPlate(
  rootChord: number,
  tipChord: number,
  span: number,
  sweep: number,
  thickness: number,
): BufferGeometry {
  const t = thickness * 0.5;
  const rc = rootChord * 0.5;
  const tc = tipChord * 0.5;
  const positions = new Float32Array([
    -t, 0, -rc,
    t, 0, -rc,
    t, 0, rc,
    -t, 0, rc,
    -t, span, sweep - tc,
    t, span, sweep - tc,
    t, span, sweep + tc,
    -t, span, sweep + tc,
  ]);
  // Winding chosen so every face normal points out of the solid.
  const indices = [
    0, 1, 2, 0, 2, 3, // root cap (-Y)
    4, 6, 5, 4, 7, 6, // tip cap (+Y)
    0, 4, 5, 0, 5, 1, // leading edge (-Z)
    2, 6, 7, 2, 7, 3, // trailing edge (+Z)
    1, 5, 6, 1, 6, 2, // +X face
    3, 7, 4, 3, 4, 0, // -X face
  ];
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function mesh(geo: BufferGeometry, mat: MeshStandardMaterial, x = 0, y = 0, z = 0): Mesh {
  const m = new Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

/** A cylinder spanning two points — wing struts and gear legs. */
function tube(
  from: Vector3,
  to: Vector3,
  radius: number,
  mat: MeshStandardMaterial,
): Mesh {
  const dir = new Vector3().subVectors(to, from);
  const len = dir.length();
  const m = new Mesh(new CylinderGeometry(radius, radius, len, 7), mat);
  m.position.copy(from).addScaledVector(dir, 0.5);
  m.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), dir.normalize());
  m.castShadow = true;
  return m;
}

function wheel(radius: number, width: number, tyre: MeshStandardMaterial, hub: MeshStandardMaterial): Group {
  const g = new Group();
  const tyreMesh = mesh(new CylinderGeometry(radius, radius, width, 14), tyre);
  tyreMesh.rotation.z = Math.PI * 0.5; // axle along X
  g.add(tyreMesh);
  const hubMesh = mesh(new CylinderGeometry(radius * 0.45, radius * 0.45, width * 1.15, 10), hub);
  hubMesh.rotation.z = Math.PI * 0.5;
  g.add(hubMesh);
  return g;
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function createAircraftParts(): AircraftModelParts {
  const white = new MeshStandardMaterial({ color: 0xf2f2ef, metalness: 0.18, roughness: 0.44 });
  const magenta = new MeshStandardMaterial({ color: 0xe255a0, metalness: 0.22, roughness: 0.38 });
  const glass = new MeshStandardMaterial({
    color: 0x121920,
    metalness: 0.55,
    roughness: 0.12,
    transparent: true,
    opacity: 0.72,
  });
  const metal = new MeshStandardMaterial({ color: 0x8a949c, metalness: 0.78, roughness: 0.32 });
  const dark = new MeshStandardMaterial({ color: 0x2b363f, metalness: 0.45, roughness: 0.55 });
  const tyre = new MeshStandardMaterial({ color: 0x1b1e21, metalness: 0.04, roughness: 0.92 });
  const bladeMat = new MeshStandardMaterial({
    color: 0x22282c,
    metalness: 0.62,
    roughness: 0.38,
    transparent: true,
    opacity: 1,
  });
  const discMat = new MeshStandardMaterial({
    color: 0xc6ced4,
    metalness: 0.1,
    roughness: 0.9,
    transparent: true,
    opacity: 0,
    side: DoubleSide,
    depthWrite: false,
  });

  const group = new Group();
  group.name = 'c172';

  // --- fuselage ------------------------------------------------------------
  // Cowl: narrow at the front, blending into the cabin. CylinderGeometry runs
  // along +Y, so a +90 deg rotation about X puts radiusTop at the aft end.
  const cowl = mesh(new CylinderGeometry(0.62, 0.5, 1.4, 10), white, 0, 0.05, -2.55);
  cowl.rotation.x = Math.PI * 0.5;
  group.add(cowl);

  const cabin = mesh(new BoxGeometry(1.05, 1.3, 2.6), white, 0, 0.05, -0.55);
  group.add(cabin);

  // Roof fairing carrying the wing.
  group.add(mesh(new BoxGeometry(0.92, 0.34, 1.5), white, 0, 0.76, -0.95));

  const tailCone = mesh(new CylinderGeometry(0.28, 0.62, 2.4, 10), white, 0, 0.1, 1.95);
  tailCone.rotation.x = Math.PI * 0.5;
  group.add(tailCone);

  // --- cabin glass ---------------------------------------------------------
  // Slightly proud of the fuselage so it reads as a window band, not a decal.
  group.add(mesh(new BoxGeometry(1.08, 0.5, 1.85), glass, 0, 0.42, -0.5));
  const windshield = mesh(new BoxGeometry(1.0, 0.62, 0.5), glass, 0, 0.45, -1.62);
  windshield.rotation.x = -26 * DEG;
  group.add(windshield);

  // --- livery --------------------------------------------------------------
  group.add(mesh(new BoxGeometry(1.07, 0.14, 2.55), magenta, 0, -0.18, -0.55));
  const tailStripe = mesh(new BoxGeometry(0.95, 0.13, 2.3), magenta, 0, -0.02, 1.9);
  tailStripe.rotation.x = 4 * DEG;
  group.add(tailStripe);

  // --- spinner and propeller ----------------------------------------------
  const spinner = mesh(new ConeGeometry(0.24, 0.55, 12), white, 0, 0.05, -3.3);
  spinner.rotation.x = -Math.PI * 0.5; // apex forward (-Z)
  group.add(spinner);

  const propeller = new Group();
  propeller.position.set(0, 0.05, -3.32);
  for (let i = 0; i < 2; i++) {
    const sign = i === 0 ? 1 : -1;
    const blade = mesh(new BoxGeometry(0.11, 0.9, 0.035), bladeMat, 0, sign * 0.5, 0);
    blade.rotation.y = sign * 14 * DEG; // blade pitch
    propeller.add(blade);
  }
  const disc = mesh(new CircleGeometry(0.95, 24), discMat, 0, 0, 0.02);
  disc.castShadow = false;
  disc.receiveShadow = false;
  propeller.add(disc);
  propeller.userData.propMaterials = { blade: bladeMat, disc: discMat } satisfies PropMaterials;
  group.add(propeller);

  // --- wings ---------------------------------------------------------------
  const halfSpan = 5.45;
  const wingGeo = taperedPlate(1.15, 0.85, halfSpan, 0.1, 0.15);
  const flaps: Object3D[] = [];
  let leftAileron: Object3D | undefined;
  let rightAileron: Object3D | undefined;

  for (let s = 0; s < 2; s++) {
    const sign = s === 0 ? 1 : -1; // +1 = right wing

    const panel = mesh(wingGeo, white, 0, WING_ROOT_Y, -1.0);
    // The plate is built spanwise along +Y; rotating -90 deg about Z lays it out
    // along +X, and easing off by the dihedral angle tilts the tip up.
    panel.rotation.z = sign * -(Math.PI * 0.5 - DIHEDRAL);
    group.add(panel);

    // Magenta wing-tip flash.
    const tipY = WING_ROOT_Y + halfSpan * Math.sin(DIHEDRAL);
    group.add(mesh(new BoxGeometry(0.3, 0.16, 0.9), magenta, sign * (halfSpan - 0.15), tipY, -0.85));

    // Strut from the lower fuselage to the wing at ~48% span.
    const strutTop = new Vector3(sign * 2.6, WING_ROOT_Y + 2.6 * Math.sin(DIHEDRAL) - 0.09, -0.95);
    const strutBottom = new Vector3(sign * 0.5, -0.45, -0.7);
    group.add(tube(strutBottom, strutTop, 0.055, metal));

    // Flap: inboard, hinged at the wing trailing edge.
    const flapHinge = new Group();
    flapHinge.position.set(sign * 1.95, WING_ROOT_Y + 1.95 * Math.sin(DIHEDRAL) - 0.02, WING_HINGE_Z);
    flapHinge.add(mesh(new BoxGeometry(2.2, 0.07, 0.42), white, 0, 0, 0.21));
    group.add(flapHinge);
    flaps.push(flapHinge);

    // Aileron: outboard, same hinge line.
    const ailHinge = new Group();
    ailHinge.position.set(sign * 4.3, WING_ROOT_Y + 4.3 * Math.sin(DIHEDRAL) - 0.02, WING_HINGE_Z + 0.06);
    ailHinge.add(mesh(new BoxGeometry(2.0, 0.07, 0.4), white, 0, 0, 0.2));
    group.add(ailHinge);
    if (sign > 0) rightAileron = ailHinge;
    else leftAileron = ailHinge;
  }

  // --- vertical tail -------------------------------------------------------
  const fin = mesh(taperedPlate(1.55, 0.85, 1.35, 0.55, 0.12), white, 0, 0.5, 3.25);
  group.add(fin);
  group.add(mesh(new BoxGeometry(0.14, 0.22, 0.8), magenta, 0, 1.78, 3.85));
  // Dorsal fillet.
  const dorsal = mesh(new BoxGeometry(0.1, 0.34, 1.1), white, 0, 0.38, 2.55);
  dorsal.rotation.x = -14 * DEG;
  group.add(dorsal);

  const rudder = new Group();
  rudder.position.set(0, 0.55, 3.9);
  rudder.add(mesh(taperedPlate(0.62, 0.46, 1.3, 0.12, 0.1), white, 0, 0, 0.31));
  group.add(rudder);

  // --- horizontal tail -----------------------------------------------------
  const stabGeo = taperedPlate(0.95, 0.62, 1.7, 0.16, 0.1);
  for (let s = 0; s < 2; s++) {
    const sign = s === 0 ? 1 : -1;
    const half = mesh(stabGeo, white, 0, 0.24, 3.35);
    half.rotation.z = sign * -Math.PI * 0.5;
    group.add(half);
  }
  const elevator = new Group();
  elevator.position.set(0, 0.24, 3.83);
  elevator.add(mesh(new BoxGeometry(3.4, 0.07, 0.46), white, 0, 0, 0.23));
  group.add(elevator);

  // --- landing gear (fixed tricycle, contact points from CESSNA_172.gear) ---
  const gearLegs: Object3D[] = [];

  const nose = new Group();
  nose.add(tube(new Vector3(0, -0.42, -1.0), new Vector3(0, -0.88, -1.02), 0.06, metal));
  const noseWheel = wheel(0.22, 0.13, tyre, metal);
  noseWheel.position.set(0, -0.88, -1.02);
  nose.add(noseWheel);
  group.add(nose);
  gearLegs.push(nose);

  for (let s = 0; s < 2; s++) {
    const sign = s === 0 ? -1 : 1; // left first, matching CESSNA_172.gear order
    const leg = new Group();
    leg.add(tube(new Vector3(sign * 0.4, -0.5, 0.3), new Vector3(sign * 1.3, -0.89, 0.3), 0.07, dark));
    const w = wheel(0.26, 0.15, tyre, metal);
    w.position.set(sign * 1.3, -0.89, 0.3);
    leg.add(w);
    // Speed fairing.
    leg.add(mesh(new BoxGeometry(0.2, 0.24, 0.6), white, sign * 1.3, -0.86, 0.3));
    group.add(leg);
    gearLegs.push(leg);
  }

  return { group, propeller, leftAileron, rightAileron, elevator, rudder, flaps, gearLegs };
}

export function createAircraftModel(): Group {
  return createAircraftParts().group;
}

// ---------------------------------------------------------------------------
// Animation
// ---------------------------------------------------------------------------

/**
 * Per-frame animation. Pure property writes — nothing here allocates.
 */
export function updateModel(
  parts: AircraftModelParts,
  state: AircraftState,
  controls: ControlInputs,
  dt: number,
): void {
  const step = dt > 0.1 ? 0.1 : dt;

  // --- propeller ---
  // rpm -> rad/s is rpm/60 * 2pi. Spun at a tenth of true rate: beyond a few
  // hundred rpm the render rate aliases anyway, and the blur disc carries the
  // impression of speed far better than a strobing blade.
  const propRate = (state.rpm / 60) * Math.PI * 2 * 0.1;
  let a = parts.propeller.rotation.z - propRate * step;
  if (a < -Math.PI * 2) a += Math.PI * 2;
  else if (a > Math.PI * 2) a -= Math.PI * 2;
  parts.propeller.rotation.z = a;

  const mats = parts.propeller.userData.propMaterials as PropMaterials | undefined;
  if (mats) {
    const blur = clamp((state.rpm - BLUR_START_RPM) / (BLUR_FULL_RPM - BLUR_START_RPM), 0, 1);
    mats.blade.opacity = 1 - 0.82 * blur;
    mats.disc.opacity = 0.34 * blur;
  }

  // --- control surfaces ---
  // Trailing edge extends +Z from each hinge, so a positive rotation about the
  // hinge X axis drives it down.
  if (parts.rightAileron) parts.rightAileron.rotation.x = -controls.aileron * AILERON_MAX;
  if (parts.leftAileron) parts.leftAileron.rotation.x = controls.aileron * AILERON_MAX;
  if (parts.elevator) parts.elevator.rotation.x = -controls.elevator * ELEVATOR_MAX;
  if (parts.rudder) parts.rudder.rotation.y = controls.rudder * RUDDER_MAX;

  for (let i = 0; i < parts.flaps.length; i++) {
    parts.flaps[i].rotation.x = state.flapAngle;
  }

  // --- gear ---
  // The 172's gear is fixed, so `gearPosition` only ever drives the spring legs
  // splaying under load; the array is exposed for retractable variants.
  const squat = state.onGround ? clamp((state.loadFactor - 1) * 0.035, -0.02, 0.06) : 0;
  for (let i = 1; i < parts.gearLegs.length; i++) {
    parts.gearLegs[i].rotation.z = (i === 1 ? squat : -squat);
  }
}
