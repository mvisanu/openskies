/**
 * Camera rig. Four modes, one shared shake/terrain-clamp/FOV pipeline.
 *
 * Everything the rig needs each frame comes from `AircraftState`, which is the
 * single source of truth; the rig never writes to it. All vector/quaternion
 * scratch is preallocated — `update()` performs no allocation.
 */

import { Euler, Object3D, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import { emit, on } from '../core/events';
import type { AircraftState } from '../core/types';
import { clamp, damp, DEG } from '../core/units';
import { CESSNA_172 } from '../aircraft/c172';

export type CameraMode = 'chase' | 'cockpit' | 'orbit' | 'tower';

const MODE_ORDER: readonly CameraMode[] = ['chase', 'cockpit', 'orbit', 'tower'];

function isCameraMode(m: string): m is CameraMode {
  return m === 'chase' || m === 'cockpit' || m === 'orbit' || m === 'tower';
}

// --- chase ---------------------------------------------------------------
/** Behind (+Z is aft in the body frame) and above, in the heading-aligned frame. */
const CHASE_BACK = 14.0;
const CHASE_UP = 3.4;
/** Position lags; the look target catches up faster, so the aircraft leads the shot. */
const CHASE_POS_RATE = 3.0;
const CHASE_LOOK_RATE = 6.5;
/** How much of the aircraft's roll is mirrored by the camera. */
const CHASE_ROLL_BLEND = 0.25;
/** Metres ahead of the CG the chase camera aims. */
const CHASE_LEAD = 12;

// --- cockpit -------------------------------------------------------------
const EYE_FORWARD = 0.55; // metres ahead of the CG (-Z)
const EYE_UP = 0.58;
const FREE_LOOK_YAW_LIMIT = 120 * DEG;
const FREE_LOOK_PITCH_LIMIT = 70 * DEG;
/** Seconds of no look input before the view springs back to centre. */
const LOOK_IDLE_DELAY = 0.35;
const LOOK_RECENTRE_RATE = 3.2;

// --- orbit ---------------------------------------------------------------
const ORBIT_DISTANCE = 24;
const ORBIT_IDLE_DELAY = 1.5;
const ORBIT_AUTO_RATE = 0.09; // rad/s
const ORBIT_EL_LIMIT = 78 * DEG;

// --- tower ---------------------------------------------------------------
const TOWER_EYE_HEIGHT = 14;
const TOWER_LATERAL = 220;
/** Beyond this range the tower hops ahead of the aircraft to keep the shot useful. */
const TOWER_MAX_RANGE = 4000;
const TOWER_LEAD = 900;

// --- shared --------------------------------------------------------------
const MIN_TERRAIN_CLEARANCE = 2;
const FOV_CHASE_MIN = 60;
const FOV_CHASE_MAX = 72;
const FOV_COCKPIT = 55;
const FOV_ORBIT = 60;
const FOV_TOWER = 34;
const FOV_RATE = 2.5;
const SHAKE_DECAY = 4.5;

export class CameraRig {
  readonly camera: PerspectiveCamera;
  readonly aircraftObject: Object3D;

  private _mode: CameraMode = 'chase';

  // --- preallocated scratch ---
  private readonly desired = new Vector3();
  private readonly smoothPos = new Vector3();
  private readonly lookTarget = new Vector3();
  private readonly smoothLook = new Vector3();
  private readonly forward = new Vector3();
  private readonly right = new Vector3();
  private readonly tmp = new Vector3();
  private readonly towerPos = new Vector3();
  private readonly lastGroundPos = new Vector3();
  private readonly headingQuat = new Quaternion();
  private readonly lookQuat = new Quaternion();
  private readonly scratchEuler = new Euler(0, 0, 0, 'YXZ');

  // --- free-look state ---
  private freeYaw = 0;
  private freePitch = 0;
  private lookIdle = 0;
  private orbitAzimuth = Math.PI * 0.25;
  private orbitElevation = 14 * DEG;

  // --- shake ---
  private shake = 0;
  private shakeTime = 0;
  private readonly reducedMotion: boolean;

  private initialised = false;
  private towerPlaced = false;
  /** Set on a mode change or reset: the smoothed rig state is stale, snap it. */
  private reseed = true;
  private readonly unsubscribe: Array<() => void> = [];

  constructor(camera: PerspectiveCamera, aircraftObject: Object3D) {
    this.camera = camera;
    this.aircraftObject = aircraftObject;

    // Buffet and landing thumps are exactly the kind of motion that triggers
    // vestibular discomfort, so honour the OS preference and scale them out.
    this.reducedMotion =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
        : false;

    this.unsubscribe.push(
      on('camera:changed', this.onCameraEvent),
      on('sim:reset', () => {
        this.initialised = false;
        this.towerPlaced = false;
        this.reseed = true;
        this.shake = 0;
      }),
      on('aircraft:touchdown', (p) => {
        const severity = clamp(Math.abs(p.verticalSpeed) / CESSNA_172.maxTouchdownRate, 0, 1);
        this.addShake(0.25 + severity * 0.75);
      }),
    );
  }

  get mode(): CameraMode {
    return this._mode;
  }

  next(): void {
    const i = MODE_ORDER.indexOf(this._mode);
    this.setMode(MODE_ORDER[(i + 1) % MODE_ORDER.length]);
  }

  setMode(m: CameraMode): void {
    if (m === this._mode) return;
    this._mode = m;
    this.freeYaw = 0;
    this.freePitch = 0;
    this.lookIdle = 0;
    this.reseed = true;
    // No interior model exists, so from the cockpit eyepoint the exterior shell
    // would sit in front of the pilot. Hide it while inside.
    this.aircraftObject.visible = m !== 'cockpit';
    emit('camera:changed', { mode: m });
  }

  /** One-shot shake impulse, 0..1-ish. Buffet is added separately from stall severity. */
  addShake(intensity: number): void {
    if (!(intensity > 0)) return;
    this.shake = Math.min(1.5, this.shake + intensity);
  }

  dispose(): void {
    for (let i = 0; i < this.unsubscribe.length; i++) this.unsubscribe[i]();
    this.unsubscribe.length = 0;
  }

  /**
   * `lookDelta` is the free-look accumulated since the last `consumeLook()`.
   * The rig only reads it; the owner of the InputManager clears it.
   */
  update(
    dt: number,
    state: AircraftState,
    lookDelta: { yaw: number; pitch: number },
    terrainHeightAt: (x: number, z: number) => number,
  ): void {
    const step = dt > 0.1 ? 0.1 : dt;
    this.shakeTime += step;

    if (!this.initialised) {
      this.smoothPos.copy(state.position);
      this.smoothLook.copy(state.position);
      this.lastGroundPos.copy(state.position);
      this.initialised = true;
    }
    if (state.onGround) this.lastGroundPos.copy(state.position);

    this.accumulateLook(lookDelta, step);

    // Nose direction in world space, reused by several modes.
    this.forward.set(0, 0, -1).applyQuaternion(state.orientation);

    switch (this._mode) {
      case 'chase':
        this.updateChase(step, state);
        break;
      case 'cockpit':
        this.updateCockpit(state);
        break;
      case 'orbit':
        this.updateOrbit(step, state);
        break;
      case 'tower':
        this.updateTower(state, terrainHeightAt);
        break;
    }

    // The camera may never end up inside the hill it is looking over.
    const ground = terrainHeightAt(this.camera.position.x, this.camera.position.z);
    if (this.camera.position.y < ground + MIN_TERRAIN_CLEARANCE) {
      this.camera.position.y = ground + MIN_TERRAIN_CLEARANCE;
    }

    this.aim(state);
    this.applyShake(step, state);
    this.updateFov(step, state);
  }

  // -------------------------------------------------------------------------
  // Modes
  // -------------------------------------------------------------------------

  private updateChase(step: number, state: AircraftState): void {
    // Heading only, never full attitude: if the rig inherited roll, a 45 deg
    // bank would spin the horizon around the screen and make the view unusable.
    // Body -Z is north at heading 0 and heading increases clockwise from above,
    // so the Three.js yaw about +Y is the negated heading.
    this.scratchEuler.set(0, -state.heading, 0, 'YXZ');
    this.headingQuat.setFromEuler(this.scratchEuler);

    this.desired.set(0, CHASE_UP, CHASE_BACK).applyQuaternion(this.headingQuat).add(state.position);
    this.lookTarget.copy(this.forward).multiplyScalar(CHASE_LEAD).add(state.position);

    if (this.reseed) {
      // Coming from another mode the smoothed state is meaningless; snapping is
      // far less jarring than a two-second swoop across the map.
      this.smoothPos.copy(this.desired);
      this.smoothLook.copy(this.lookTarget);
      this.reseed = false;
    }

    // Position lags harder than the aim point, so in a turn the aircraft slides
    // toward the outside of frame before the camera swings round behind it.
    this.smoothPos.x = damp(this.smoothPos.x, this.desired.x, CHASE_POS_RATE, step);
    this.smoothPos.y = damp(this.smoothPos.y, this.desired.y, CHASE_POS_RATE, step);
    this.smoothPos.z = damp(this.smoothPos.z, this.desired.z, CHASE_POS_RATE, step);

    this.smoothLook.x = damp(this.smoothLook.x, this.lookTarget.x, CHASE_LOOK_RATE, step);
    this.smoothLook.y = damp(this.smoothLook.y, this.lookTarget.y, CHASE_LOOK_RATE, step);
    this.smoothLook.z = damp(this.smoothLook.z, this.lookTarget.z, CHASE_LOOK_RATE, step);

    this.camera.position.copy(this.smoothPos);
  }

  private updateCockpit(state: AircraftState): void {
    this.tmp.set(0, EYE_UP, -EYE_FORWARD).applyQuaternion(state.orientation);
    this.camera.position.copy(state.position).add(this.tmp);
  }

  private updateOrbit(step: number, state: AircraftState): void {
    if (this.lookIdle > ORBIT_IDLE_DELAY) this.orbitAzimuth += ORBIT_AUTO_RATE * step;

    const ce = Math.cos(this.orbitElevation);
    this.desired.set(
      Math.sin(this.orbitAzimuth) * ce * ORBIT_DISTANCE,
      Math.sin(this.orbitElevation) * ORBIT_DISTANCE,
      Math.cos(this.orbitAzimuth) * ce * ORBIT_DISTANCE,
    );
    this.camera.position.copy(state.position).add(this.desired);
    this.smoothLook.copy(state.position);
  }

  private updateTower(state: AircraftState, terrainHeightAt: (x: number, z: number) => number): void {
    if (!this.towerPlaced) {
      this.placeTower(this.lastGroundPos, terrainHeightAt);
      this.towerPlaced = true;
    } else {
      const dx = state.position.x - this.towerPos.x;
      const dz = state.position.z - this.towerPos.z;
      if (dx * dx + dz * dz > TOWER_MAX_RANGE * TOWER_MAX_RANGE) {
        // Hop ahead of the aircraft rather than watching it shrink to a dot.
        this.tmp.copy(state.velocity);
        this.tmp.y = 0;
        if (this.tmp.lengthSq() < 1) this.tmp.copy(this.forward).setY(0);
        if (this.tmp.lengthSq() < 1e-6) this.tmp.set(0, 0, -1);
        this.tmp.normalize().multiplyScalar(TOWER_LEAD).add(state.position);
        this.placeTower(this.tmp, terrainHeightAt);
      }
    }
    this.camera.position.copy(this.towerPos);
    this.smoothLook.copy(state.position);
  }

  private placeTower(around: Vector3, terrainHeightAt: (x: number, z: number) => number): void {
    // Offset to the side of the flight path so the aircraft crosses the frame
    // instead of flying straight at the lens.
    this.right.set(-this.forward.z, 0, this.forward.x);
    if (this.right.lengthSq() < 1e-6) this.right.set(1, 0, 0);
    this.right.normalize().multiplyScalar(TOWER_LATERAL);
    this.towerPos.copy(around).add(this.right);
    this.towerPos.y = terrainHeightAt(this.towerPos.x, this.towerPos.z) + TOWER_EYE_HEIGHT;
  }

  // -------------------------------------------------------------------------
  // Shared pipeline
  // -------------------------------------------------------------------------

  private accumulateLook(lookDelta: { yaw: number; pitch: number }, step: number): void {
    const active = lookDelta.yaw !== 0 || lookDelta.pitch !== 0;
    if (active) {
      this.lookIdle = 0;
      if (this._mode === 'orbit') {
        this.orbitAzimuth += lookDelta.yaw;
        this.orbitElevation = clamp(this.orbitElevation + lookDelta.pitch, -ORBIT_EL_LIMIT, ORBIT_EL_LIMIT);
      } else {
        this.freeYaw = clamp(this.freeYaw + lookDelta.yaw, -FREE_LOOK_YAW_LIMIT, FREE_LOOK_YAW_LIMIT);
        this.freePitch = clamp(
          this.freePitch + lookDelta.pitch,
          -FREE_LOOK_PITCH_LIMIT,
          FREE_LOOK_PITCH_LIMIT,
        );
      }
    } else {
      this.lookIdle += step;
      if (this.lookIdle > LOOK_IDLE_DELAY) {
        this.freeYaw = damp(this.freeYaw, 0, LOOK_RECENTRE_RATE, step);
        this.freePitch = damp(this.freePitch, 0, LOOK_RECENTRE_RATE, step);
      }
    }
  }

  private aim(state: AircraftState): void {
    if (this._mode === 'cockpit') {
      // Rigidly attached to the full attitude, then offset by the free-look in
      // the aircraft's own frame so the pilot's head turns with the airframe.
      this.scratchEuler.set(this.freePitch, this.freeYaw, 0, 'YXZ');
      this.lookQuat.setFromEuler(this.scratchEuler);
      this.camera.quaternion.copy(state.orientation).multiply(this.lookQuat);
      return;
    }

    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.smoothLook);

    if (this._mode === 'chase') {
      // A camera roll of +r about its local +Z (which points backward out of the
      // screen) reads as the aircraft rolling by -r, hence the sign.
      this.camera.rotateZ(-state.roll * CHASE_ROLL_BLEND);
    }
  }

  private applyShake(step: number, state: AircraftState): void {
    this.shake = damp(this.shake, 0, SHAKE_DECAY, step);
    if (this.reducedMotion) return;

    const buffet = state.stallSeverity * 0.65;
    const amount = this.shake + buffet;
    if (amount < 1e-3) return;

    // Two incommensurate frequencies per axis: cheap, deterministic, and it does
    // not read as a repeating wobble the way a single sine does.
    const t = this.shakeTime;
    const nx = Math.sin(t * 37.1) * Math.sin(t * 13.7);
    const ny = Math.sin(t * 29.3 + 1.7) * Math.sin(t * 11.1);
    const nz = Math.sin(t * 43.7 + 0.4) * Math.sin(t * 17.3);

    this.camera.rotateX(nx * 0.011 * amount);
    this.camera.rotateY(ny * 0.009 * amount);
    this.camera.rotateZ(nz * 0.014 * amount);

    this.tmp.set(nx, ny, nz).multiplyScalar(0.05 * amount);
    this.camera.position.add(this.tmp);
  }

  private updateFov(step: number, state: AircraftState): void {
    let target: number;
    switch (this._mode) {
      case 'chase': {
        // Widening with speed sells the sense of speed; damped so it does not
        // pump on every gust of airspeed noise.
        const f = clamp(state.ias / CESSNA_172.vne, 0, 1);
        target = FOV_CHASE_MIN + (FOV_CHASE_MAX - FOV_CHASE_MIN) * f;
        break;
      }
      case 'cockpit':
        target = FOV_COCKPIT;
        break;
      case 'orbit':
        target = FOV_ORBIT;
        break;
      default:
        target = FOV_TOWER;
        break;
    }
    const next = damp(this.camera.fov, target, FOV_RATE, step);
    if (Math.abs(next - this.camera.fov) > 0.01) {
      this.camera.fov = next;
      this.camera.updateProjectionMatrix();
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /**
   * The input layer does not know the mode list, so it publishes the sentinel
   * `{ mode: 'next' }` and the rig resolves it. `setMode` re-emits the resolved
   * mode; the guard at the top of `setMode` stops that echo from looping.
   */
  private onCameraEvent = (p: { mode: string }): void => {
    if (p.mode === 'next') {
      this.next();
      return;
    }
    if (isCameraMode(p.mode)) this.setMode(p.mode);
  };
}
