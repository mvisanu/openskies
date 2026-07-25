/**
 * Landing gear contact model.
 *
 * Each wheel is an independent spring-damper strut with a tyre friction patch.
 * The three struts together are what give the aircraft its ground attitude, its
 * pitch response to braking, and the yaw stiffness that keeps it on the
 * centreline — none of that is modelled explicitly, it all falls out of putting
 * the contact forces at the right place and taking the moment about the CG.
 */

import { Quaternion, Vector3 } from 'three';
import type { AircraftConfig, AircraftState, ControlInputs, TerrainSampler } from '../core/types';
import { clamp } from '../core/units';

export interface GearContactResult {
  /** Sum of the contact forces, world frame, Newtons. */
  forceWorld: Vector3;
  /** Sum of the contact moments about the CG, BODY frame, N*m. */
  torqueBody: Vector3;
  anyContact: boolean;
  /** Deepest strut compression this step, metres. */
  maxCompression: number;
  /**
   * Height of the lowest wheel above the terrain, metres. Negative while a
   * strut is compressed. Infinity if no wheel was evaluated (gear retracted).
   */
  minClearance: number;
  /**
   * Most negative vertical velocity seen at a wheel that is touching, m/s.
   * Negative means descending; 0 means nothing was coming down. The caller
   * samples this on the airborne -> ground transition to score the landing.
   */
  hardestImpactSpeed: number;
}

export function createGearContactResult(): GearContactResult {
  return {
    forceWorld: new Vector3(),
    torqueBody: new Vector3(),
    anyContact: false,
    maxCompression: 0,
    minClearance: Number.POSITIVE_INFINITY,
    hardestImpactSpeed: 0,
  };
}

export function clearGearContactResult(out: GearContactResult): void {
  out.forceWorld.set(0, 0, 0);
  out.torqueBody.set(0, 0, 0);
  out.anyContact = false;
  out.maxCompression = 0;
  out.minClearance = Number.POSITIVE_INFINITY;
  out.hardestImpactSpeed = 0;
}

/** Nosewheel deflection at full pedal, radians (about 17 deg, as on the real aeroplane). */
const MAX_STEER = 0.3;

/**
 * Slip speeds over which friction saturates. Below these the force is
 * proportional to slip, which behaves like a damper and stops the aircraft
 * juddering when it is nearly stopped.
 *
 * The lateral band is the undercarriage's yaw stiffness in disguise: a yaw rate
 * r puts a lateral velocity r*z on every wheel, so the moment resisting the
 * swing is (mu / SIDE_SLIP_SPEED) * sum(N_i * z_i^2) * r. At 0.15 m/s the
 * aeroplane had roughly 12 kN*m per rad/s of it and an 8 kt quartering tailwind
 * walked the nose 35 degrees off the centreline during the roll. 0.10 m/s is
 * still far stiffer than a real tyre (which needs several degrees of slip
 * ANGLE), but it is what the numbers want and it stays comfortably inside the
 * explicit integrator's stability limit at 120 Hz — see the stiction note.
 */
const ROLL_SLIP_SPEED = 0.35;
const SIDE_SLIP_SPEED = 0.1;

/**
 * Side friction is an order of magnitude stiffer than rolling friction: a tyre
 * rolls happily forwards and refuses to slide sideways. This single asymmetry
 * is what makes taxiing track straight instead of skating, and it is the only
 * thing keeping the aeroplane on the centreline during the takeoff roll.
 *
 * The ceiling is set by the tipping limit, not by the rubber: with the CG
 * 1.15 m above the contact patch and the mains 2.6 m apart the aeroplane goes
 * over at 1.13 g, so 0.75 keeps a botched taxi turn a skid rather than a
 * wingtip strike while still being a believable dry-asphalt number.
 */
const SIDE_FRICTION_MU = 0.75;

/**
 * How much cornering force the nosewheel develops compared with a main, per
 * unit of load on it. 0.7 * 0.75 = 0.525 — near enough what every wheel used to
 * get, so nosewheel steering authority is unchanged; what has moved is the
 * mains, which now grip like the bigger tyres they are.
 *
 * The split matters for more than tuning. Give every tyre the same grip and the
 * undercarriage has *no* directional stiffness whatsoever: the load-weighted
 * centre of the tyre side forces sits at
 *
 *   z_cp = sum(N_i * z_i) / sum(N_i)
 *
 * and sum(N_i * z_i) is exactly the pitch moment balance of the parked
 * aeroplane, which is zero by definition. The side-force centre lands precisely
 * on the CG, so sliding the aeroplane sideways produces no restoring yaw moment
 * at all. A real nosewheel is nothing like a main — a small tyre carrying a
 * quarter of the weight on a castoring leg with trail, whose job is to follow —
 * and weakening it puts z_cp about 0.1 m behind the CG, which is the difference
 * between an aeroplane that tracks and one that wanders.
 */
const NOSE_SIDE_GRIP = 0.7;

/**
 * A tyre that is not moving at all grips harder than one that is. Without this
 * a parked aircraft creeps away under any residual torque — propeller
 * slipstream alone is enough. Gated on the total speed of the contact patch,
 * not the lateral component: a wheel rolling down the runway is not stuck, even
 * when it happens to be tracking straight.
 *
 * Stiction raises how much the patch can HOLD, not how stiffly it holds it, so
 * the slip band is widened by the same factor below. Without that the lateral
 * spring rate triples the moment the aircraft stops, and at 120 Hz a stationary
 * 1100 kg aeroplane on three tripled struts is past the explicit integrator's
 * stability limit — it rings instead of sitting still.
 */
const STICTION_GAIN = 2.0;
const STICTION_SPEED = 0.3;

/** A wheel with the brake hard on stops rolling, so its slip band collapses. */
const BRAKE_SLIP_TIGHTENING = 0.7;

/** Total friction available at the patch. Beyond this the tyre skids. */
const FRICTION_CIRCLE_MU = 1.0;

/** Grass and dirt roll worse and brake worse than asphalt. */
const UNPAVED_ROLL_MULT = 4.0;
const UNPAVED_BRAKE_MULT = 0.6;

/** Bump stop past full travel, as a multiple of the strut rate. */
const BUMP_STOP_RATIO = 10;

const _r = new Vector3();
const _wheel = new Vector3();
const _pointVel = new Vector3();
const _omegaWorld = new Vector3();
const _force = new Vector3();
const _torque = new Vector3();
const _fwd = new Vector3();
const _rollDir = new Vector3();
const _qInv = new Quaternion();

/**
 * Accumulate the contact forces and moments for every wheel. Writes into `out`;
 * allocates nothing.
 */
export function computeGearForces(
  state: AircraftState,
  cfg: AircraftConfig,
  controls: ControlInputs,
  terrain: TerrainSampler,
  out: GearContactResult,
): void {
  clearGearContactResult(out);

  if (state.gearPosition <= 0.01) return;

  // Body rates are in the body frame; contact point velocities need them in world.
  _omegaWorld.copy(state.angularVelocity).applyQuaternion(state.orientation);

  // Heading vector, flattened onto the ground plane: the direction a wheel with
  // no steering input wants to roll.
  _fwd.set(0, 0, -1).applyQuaternion(state.orientation);
  _fwd.y = 0;
  if (_fwd.lengthSq() < 1e-8) {
    _fwd.set(0, 0, -1);
  } else {
    _fwd.normalize();
  }

  const groundSpeed = Math.hypot(state.velocity.x, state.velocity.z);

  // Steering authority fades out with speed — at taxi speed the nosewheel
  // points the aeroplane, by rotation speed it is the rudder doing the work.
  // Squared, because the lateral acceleration a given steer angle demands grows
  // with V^2 and a linear fade still asks for more grip than the tyres have.
  const steerFade = clamp(1 - groundSpeed / cfg.steeringCutoff, 0, 1);
  const steer = MAX_STEER * clamp(controls.rudder, -1, 1) * steerFade * steerFade;
  const steerCos = Math.cos(steer);
  const steerSin = Math.sin(steer);

  const brakeCmd = controls.parkingBrake ? 1 : clamp(controls.brake, 0, 1);
  // Struts only carry load when they are down and locked.
  const extension = state.gearPosition;

  for (let i = 0; i < cfg.gear.length; i++) {
    const g = cfg.gear[i];

    _r.set(g.offset[0], g.offset[1], g.offset[2]).applyQuaternion(state.orientation);
    _wheel.copy(state.position).add(_r);

    const ground = terrain.heightAt(_wheel.x, _wheel.z);
    const compression = ground - _wheel.y;
    if (-compression < out.minClearance) out.minClearance = -compression;
    if (compression <= 0) continue;

    // Velocity of the contact point: CG velocity plus the rotation about it.
    _pointVel.copy(_omegaWorld).cross(_r).add(state.velocity);
    const vertical = _pointVel.y;

    // Spring + damper, with a stiff bump stop once the strut is bottomed out.
    let normal = cfg.gearSpringK * Math.min(compression, g.travel) - cfg.gearDamping * vertical;
    if (compression > g.travel) {
      normal += BUMP_STOP_RATIO * cfg.gearSpringK * (compression - g.travel);
    }
    // A tyre can push but never pull: on the rebound the strut simply unloads.
    if (normal <= 0) continue;
    normal *= extension;

    const paved = terrain.isPaved(_wheel.x, _wheel.z);

    // The wheel's rolling axis, steered for the nosewheel.
    if (g.steerable) {
      _rollDir.set(
        _fwd.x * steerCos - _fwd.z * steerSin,
        0,
        _fwd.z * steerCos + _fwd.x * steerSin,
      );
    } else {
      _rollDir.copy(_fwd);
    }
    // Right-hand lateral axis of this wheel (rollDir rotated 90 deg clockwise).
    const sideX = -_rollDir.z;
    const sideZ = _rollDir.x;

    const vRoll = _pointVel.x * _rollDir.x + _pointVel.z * _rollDir.z;
    const vSide = _pointVel.x * sideX + _pointVel.z * sideZ;

    let muRoll = cfg.rollingFriction * (paved ? 1 : UNPAVED_ROLL_MULT);
    let rollSlip = ROLL_SLIP_SPEED;
    if (g.braked && brakeCmd > 0) {
      muRoll += cfg.brakeFriction * brakeCmd * (paved ? 1 : UNPAVED_BRAKE_MULT);
      rollSlip *= 1 - BRAKE_SLIP_TIGHTENING * brakeCmd;
    }

    const patchSpeed = Math.hypot(vRoll, vSide);
    const stiction = 1 + STICTION_GAIN * (1 - clamp(patchSpeed / STICTION_SPEED, 0, 1));
    const muSide = SIDE_FRICTION_MU * (g.steerable ? NOSE_SIDE_GRIP : 1) * stiction;
    // Widened in step with the stiction gain so the lateral spring rate — and
    // with it the stiffness the integrator sees — stays constant.
    const sideSlip = SIDE_SLIP_SPEED * stiction;

    let fRoll = -normal * muRoll * clamp(vRoll / rollSlip, -1, 1);
    let fSide = -normal * muSide * clamp(vSide / sideSlip, -1, 1);

    // Friction circle: the patch cannot deliver more grip than it has, so hard
    // braking in a turn lets the aircraft slide rather than pivot on rails.
    // The circle never clips the stiction band, otherwise a parked aircraft
    // would slide after all.
    const grip = normal * Math.max(FRICTION_CIRCLE_MU, muSide);
    const demand = Math.hypot(fRoll, fSide);
    if (demand > grip && demand > 1e-6) {
      const scale = grip / demand;
      fRoll *= scale;
      fSide *= scale;
    }

    _force.set(
      _rollDir.x * fRoll + sideX * fSide,
      normal,
      _rollDir.z * fRoll + sideZ * fSide,
    );

    out.forceWorld.add(_force);

    // Moment about the CG. Accumulated in world here, rotated into body once
    // the loop is done — cheaper than converting per wheel.
    _torque.copy(_r).cross(_force);
    out.torqueBody.add(_torque);

    out.anyContact = true;
    if (compression > out.maxCompression) out.maxCompression = compression;
    if (vertical < out.hardestImpactSpeed) out.hardestImpactSpeed = vertical;
  }

  if (out.anyContact) {
    _qInv.copy(state.orientation).invert();
    out.torqueBody.applyQuaternion(_qInv);
  }
}
