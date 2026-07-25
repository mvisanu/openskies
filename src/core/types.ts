/**
 * Shared contracts. Every module in the sim reads aircraft data through
 * `AircraftState`; only the physics step is allowed to write to it.
 *
 * World axes (Three.js, Y-up):
 *   +X = east, -Z = north, +Y = up (altitude MSL in metres, sea level = 0)
 * Heading 0 rad = north (-Z), increasing clockwise when viewed from above.
 *
 * Body axes (aircraft-local, matching the Three.js object frame):
 *   -Z = nose forward, +X = right wing, +Y = up through the canopy
 */

import type { Quaternion, Vector3 } from 'three';

// ---------------------------------------------------------------------------
// Control inputs
// ---------------------------------------------------------------------------

/** Normalised pilot demand. Written by input sources, read by physics. */
export interface ControlInputs {
  /** -1 nose down .. +1 nose up */
  elevator: number;
  /** -1 left roll .. +1 right roll */
  aileron: number;
  /** -1 left yaw .. +1 right yaw */
  rudder: number;
  /** 0 .. 1 throttle lever position (the commanded value, not delivered power) */
  throttle: number;
  /** 0 .. 1 wheel brake */
  brake: number;
  /** Flap detent index into `AircraftConfig.flapDetents` */
  flapDetent: number;
  /** true = gear down and locked */
  gearDown: boolean;
  /** Parking brake latch */
  parkingBrake: boolean;
}

export function createControlInputs(): ControlInputs {
  return {
    elevator: 0,
    aileron: 0,
    rudder: 0,
    throttle: 0,
    brake: 0,
    flapDetent: 0,
    gearDown: true,
    parkingBrake: false,
  };
}

// ---------------------------------------------------------------------------
// Aircraft state — the single source of truth
// ---------------------------------------------------------------------------

export type FlightPhase = 'ground' | 'air' | 'crashed';

export interface AircraftState {
  // --- rigid body (world frame) ---
  position: Vector3; // metres, MSL
  velocity: Vector3; // m/s
  orientation: Quaternion;
  /** rad/s in BODY frame: x = pitch rate, y = yaw rate, z = roll rate */
  angularVelocity: Vector3;

  // --- derived each physics step, read-only for everyone else ---
  /** Euler angles in radians, extracted from `orientation`. */
  pitch: number; // + = nose up
  roll: number; // + = right wing down
  heading: number; // 0 = north, clockwise, [0, 2pi)

  /** True airspeed, m/s */
  tas: number;
  /** Indicated airspeed, m/s (TAS corrected for density) */
  ias: number;
  /** Ground speed, m/s */
  groundSpeed: number;
  /** Positive = climbing, m/s */
  verticalSpeed: number;
  /** Angle of attack, radians */
  aoa: number;
  /** Sideslip angle, radians */
  sideslip: number;
  /** Load factor along body +Y, in g */
  loadFactor: number;
  /** Lateral acceleration in g — drives the turn coordinator's slip ball */
  lateralG: number;

  /** Terrain height directly below the aircraft, metres MSL */
  groundElevation: number;
  /** Height of the wheels above terrain, metres */
  altitudeAGL: number;

  // --- powerplant ---
  /** Delivered engine power fraction 0..1, lags the throttle lever */
  enginePower: number;
  rpm: number;

  // --- configuration (mirrors of the accepted control state) ---
  flapDetent: number;
  flapAngle: number; // radians, animates toward the detent
  gearDown: boolean;
  gearPosition: number; // 0 = up, 1 = down; animates

  // --- flags ---
  phase: FlightPhase;
  onGround: boolean;
  stalled: boolean;
  /** 0..1 — how deep into the stall, drives buffet intensity and the horn */
  stallSeverity: number;
  /** true for the frame a wheel first touches down */
  justTouchedDown: boolean;
  /** Vertical speed recorded at the moment of touchdown, m/s (negative = down) */
  touchdownVerticalSpeed: number;
  crashReason: string | null;

  /** Seconds since the last reset. */
  simTime: number;
}

// ---------------------------------------------------------------------------
// Aircraft configuration
// ---------------------------------------------------------------------------

export interface AircraftConfig {
  name: string;
  mass: number; // kg
  /** Moments of inertia about body x (pitch), y (yaw), z (roll), kg*m^2 */
  inertia: { pitch: number; yaw: number; roll: number };

  wingArea: number; // m^2
  wingSpan: number; // m
  chord: number; // m

  // --- lift ---
  cl0: number; // CL at zero AoA
  clAlpha: number; // per radian, linear region slope
  stallAoA: number; // radians, where the linear region breaks
  clMax: number;

  // --- drag ---
  cd0: number; // parasitic drag coefficient
  oswald: number; // Oswald efficiency factor
  /** Extra cd0 with the gear extended */
  gearDragCd: number;

  // --- control authority: peak moment coefficient at full deflection ---
  elevatorPower: number;
  aileronPower: number;
  rudderPower: number;

  // --- damping derivatives (resist body rotation) ---
  pitchDamping: number;
  yawDamping: number;
  rollDamping: number;

  /** Weathercock stability: yaw moment per radian of sideslip */
  yawStability: number;
  /** Dihedral effect: roll moment per radian of sideslip */
  rollStability: number;
  /** Pitch stability: nose-down moment per radian of AoA */
  pitchStability: number;

  // --- powerplant ---
  maxPowerWatts: number;
  propEfficiency: number;
  /** Seconds for the engine to reach commanded power (spool lag) */
  spoolTime: number;
  idleRpm: number;
  maxRpm: number;

  // --- flaps: one entry per detent ---
  flapDetents: FlapDetent[];

  // --- landing gear ---
  /** Contact points in body coordinates, metres */
  gear: GearPoint[];
  gearSpringK: number; // N/m
  gearDamping: number; // N/(m/s)
  rollingFriction: number;
  brakeFriction: number;
  /** Above this ground speed (m/s) nosewheel steering fades out */
  steeringCutoff: number;

  // --- limits ---
  vne: number; // m/s IAS
  vs0: number; // m/s IAS, stall speed full flap
  vs1: number; // m/s IAS, stall speed clean
  /** Vertical speed (m/s, positive number) above which touchdown is a crash */
  maxTouchdownRate: number;
}

export interface FlapDetent {
  label: string;
  /** Flap deflection in radians (for the visual + the panel gauge) */
  angle: number;
  /** Added to CL */
  deltaCl: number;
  /** Added to cd0 */
  deltaCd: number;
  /** Nose-down pitching moment coefficient added by the flap */
  deltaCm: number;
}

export interface GearPoint {
  name: 'nose' | 'left' | 'right';
  /** Position in body frame, metres */
  offset: [number, number, number];
  /** Suspension travel, metres */
  travel: number;
  /** Can this wheel steer? */
  steerable: boolean;
  /** Does this wheel have a brake? */
  braked: boolean;
}

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

/** What physics needs to know about the ground. Implemented by the terrain module. */
export interface TerrainSampler {
  /** Height in metres MSL at a world XZ position. Must be cheap and synchronous. */
  heightAt(x: number, z: number): number;
  /** Upward surface normal at a world XZ position. */
  normalAt(x: number, z: number, out: Vector3): Vector3;
  /** true if this point is paved (runway/taxiway/apron) — changes friction and drag. */
  isPaved(x: number, z: number): boolean;
}

export interface Wind {
  /** Direction the wind is coming FROM, radians, 0 = north */
  directionFrom: number;
  /** m/s */
  speed: number;
  /** 0..1 turbulence intensity */
  turbulence: number;
}

export interface Runway {
  /** e.g. "09" */
  designator: string;
  /** Opposite end, e.g. "27" */
  reciprocal: string;
  /** True heading of `designator` end, radians */
  heading: number;
  /** Threshold position of the `designator` end, world coords */
  threshold: { x: number; y: number; z: number };
  length: number; // m
  width: number; // m
  hasPapi: boolean;
}

export interface Airport {
  id: string; // e.g. "OS1"
  name: string;
  /** Centre of the airport, world coords */
  position: { x: number; y: number; z: number };
  elevation: number; // m MSL
  runways: Runway[];
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type QualityPreset = 'low' | 'medium' | 'high';

export interface Settings {
  quality: QualityPreset;
  /** Terrain draw distance in metres */
  drawDistance: number;
  /** 0..1 multiplier on scattered vegetation */
  treeDensity: number;
  shadows: boolean;

  /** Control response scaling, 0.2..2 */
  pitchSensitivity: number;
  rollSensitivity: number;
  yawSensitivity: number;
  invertPitch: boolean;

  windDirectionDeg: number;
  windSpeedKt: number;
  turbulence: number;

  /** Hours 0..24 */
  timeOfDay: number;

  masterVolume: number;
  hudEnabled: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  quality: 'medium',
  drawDistance: 30000,
  treeDensity: 0.6,
  shadows: true,
  pitchSensitivity: 1,
  rollSensitivity: 1,
  yawSensitivity: 1,
  invertPitch: false,
  windDirectionDeg: 270,
  windSpeedKt: 8,
  turbulence: 0.15,
  timeOfDay: 10,
  masterVolume: 0.7,
  hudEnabled: true,
};

export const QUALITY_PRESETS: Record<QualityPreset, Partial<Settings>> = {
  low: { drawDistance: 14000, treeDensity: 0.15, shadows: false },
  medium: { drawDistance: 30000, treeDensity: 0.6, shadows: true },
  high: { drawDistance: 45000, treeDensity: 1.0, shadows: true },
};

// ---------------------------------------------------------------------------
// Spawn
// ---------------------------------------------------------------------------

export type SpawnRequest =
  | { kind: 'runway'; airportId: string; runwayDesignator: string }
  | { kind: 'airborne'; airportId: string; altitudeFt: number; speedKt: number };

export type GameMode = 'free' | 'landing-challenge' | 'ring-race';
