/**
 * Construction and reset of the aircraft state block.
 *
 * These are the only two places outside the physics step that are allowed to
 * write `AircraftState`, and both of them run between frames, never inside one.
 */

import { Quaternion, Vector3 } from 'three';
import type { AircraftState } from '../core/types';

export function createAircraftState(): AircraftState {
  return {
    position: new Vector3(),
    velocity: new Vector3(),
    orientation: new Quaternion(),
    angularVelocity: new Vector3(),

    pitch: 0,
    roll: 0,
    heading: 0,

    tas: 0,
    ias: 0,
    groundSpeed: 0,
    verticalSpeed: 0,
    aoa: 0,
    sideslip: 0,
    loadFactor: 1,
    lateralG: 0,

    groundElevation: 0,
    altitudeAGL: 0,

    enginePower: 0,
    rpm: 0,

    flapDetent: 0,
    flapAngle: 0,
    gearDown: true,
    gearPosition: 1,

    phase: 'ground',
    onGround: true,
    stalled: false,
    stallSeverity: 0,
    justTouchedDown: false,
    touchdownVerticalSpeed: 0,
    crashReason: null,

    simTime: 0,
  };
}

export interface ResetOptions {
  position: Vector3;
  /** Compass heading in radians, 0 = north. */
  heading: number;
  /** Speed along the nose, m/s. */
  speed: number;
  onGround: boolean;
  /** Nose-up pitch attitude in radians. Defaults to level. */
  pitch?: number;
}

const UP = new Vector3(0, 1, 0);
const RIGHT = new Vector3(1, 0, 0);
const _nose = new Vector3();
const _tilt = new Quaternion();

/**
 * Put the aircraft somewhere clean: attitude from heading and pitch, velocity
 * straight down the nose, every accumulated flag and rate cleared.
 */
export function resetAircraft(state: AircraftState, opts: ResetOptions): void {
  const pitch = opts.pitch ?? 0;

  state.position.copy(opts.position);
  state.angularVelocity.set(0, 0, 0);

  // Yaw about world +Y is the negative of compass heading: rotating the default
  // -Z nose by +theta swings it west, while heading counts clockwise to the east.
  state.orientation.setFromAxisAngle(UP, -opts.heading);
  _tilt.setFromAxisAngle(RIGHT, pitch);
  state.orientation.multiply(_tilt).normalize();

  _nose.set(0, 0, -1).applyQuaternion(state.orientation);
  state.velocity.copy(_nose).multiplyScalar(opts.speed);

  state.pitch = pitch;
  state.roll = 0;
  state.heading = opts.heading;

  state.tas = opts.speed;
  state.ias = opts.speed;
  state.groundSpeed = Math.hypot(state.velocity.x, state.velocity.z);
  state.verticalSpeed = state.velocity.y;
  state.aoa = 0;
  state.sideslip = 0;
  state.loadFactor = 1;
  state.lateralG = 0;

  state.groundElevation = 0;
  state.altitudeAGL = 0;

  // Spawning airborne implies the engine is already making cruise power;
  // spawning on the ground implies it is at idle.
  state.enginePower = opts.onGround ? 0 : 0.75;
  state.rpm = 0;

  state.flapDetent = 0;
  state.flapAngle = 0;
  state.gearDown = true;
  state.gearPosition = 1;

  state.phase = opts.onGround ? 'ground' : 'air';
  state.onGround = opts.onGround;
  state.stalled = false;
  state.stallSeverity = 0;
  state.justTouchedDown = false;
  state.touchdownVerticalSpeed = 0;
  state.crashReason = null;

  state.simTime = 0;
}
