/**
 * The flight model.
 *
 * This class owns `AircraftState` outright — nothing else in the sim writes to
 * it. `step()` runs at a fixed 120 Hz and allocates nothing: every vector and
 * quaternion it needs is a preallocated field, and the event payloads are
 * mutated in place rather than built fresh.
 *
 * Frames, restated because every sign below depends on them:
 *   World  +X east, -Z north, +Y up. Heading 0 = north, clockwise positive.
 *   Body   -Z nose, +X right wing, +Y up through the canopy.
 * Body-axis rotations by the right-hand rule therefore mean:
 *   +wx = nose up, +wy = nose LEFT, +wz = LEFT roll (right wing rising).
 */

import { Quaternion, Vector3 } from 'three';
import type {
  AircraftConfig,
  AircraftState,
  ControlInputs,
  TerrainSampler,
  Wind,
} from '../core/types';
import { clamp, damp, lerp, wrap2Pi, G } from '../core/units';
import { emit } from '../core/events';
import { airDensity, iasFromTas, RHO_SEA_LEVEL } from '../physics/atmosphere';
import { dragCoefficient, liftCoefficient, smoothstep01, stallFactor } from '../physics/aerodynamics';
import {
  clearGearContactResult,
  computeGearForces,
  createGearContactResult,
} from '../physics/landingGear';
import { createAircraftState, resetAircraft, type ResetOptions } from './aircraftState';

/** Side force per radian of sideslip, referenced to wing area. Fuselage + fin. */
const CY_BETA = -0.31;

/**
 * Adverse yaw: the down-going aileron drags, so rolling right yaws left. Scaled
 * by CL because it is an induced effect — strongest slow, absent at zero lift.
 */
const ADVERSE_YAW = 0.03;

/**
 * Propeller effects, as moment arms in metres applied to the thrust force.
 * The slipstream strikes the fin from one side and the torque reaction rolls
 * left, so both want right rudder on the takeoff roll.
 *
 * They fade out with airspeed because the helix angle of the slipstream is
 * atan(swirl / V) — by cruise the corkscrew has stretched out to nothing, which
 * is also why the aircraft can be rigged to fly hands-off at one speed only.
 *
 * SIZING THE SLIPSTREAM ARM. A steady yaw moment does not push the aeroplane
 * to a steady heading offset — it puts it into a steady TURN, because nothing
 * on an aeroplane with the pedals centred can produce the balancing moment. The
 * undercarriage supplies yaw damping, so the drift settles at roughly
 * moment / gear-yaw-damping and then integrates for the length of the roll.
 * That makes this constant a direct multiplier on how far off the centreline
 * the aeroplane ends up, which is exactly how it has to be sized: the gear
 * damping is around 25 kN*m per rad/s at takeoff weight, and a ~15 second roll
 * must not wander more than a few degrees, so the moment has to stay near
 * 150 N*m against the 2.75 kN of static thrust the prop makes. 0.055 m of arm
 * gives 151 N*m — about 6% of full rudder at 55 kt, the "little bit of right
 * rudder" the type is known for. The 0.16 this used to be produced 440 N*m, a
 * moment the rudder could not match below 40 kt, and it swung the aeroplane
 * clean off the runway.
 */
const SLIPSTREAM_YAW = 0.055;
const PROP_TORQUE_ROLL = 0.05;
const PROP_EFFECT_FADE_SPEED = 45;

/**
 * Airspeeds (as axial flow along the nose, m/s) between which the aerodynamic
 * angles fade in.
 *
 * AoA and sideslip are ratios of velocity components, so at a standstill they
 * are ratios of noise: a parked aeroplane in an 8 kt tailwind reports 85 deg of
 * AoA and 20 deg of slip, which lights up the HUD, and — far worse — feeds the
 * weathercock term a 20 degree "sideslip" that is really just the wind blowing
 * on the tail, so the fin term drives the yaw instead of resisting it. Below
 * FADE_LO of forward flow there is no meaningful flow direction at all; by
 * FADE_HI (about 20 kt) there is. Since the clean stall sits at 24.7 m/s, and
 * even a fully developed stall keeps ~23 m/s of axial flow, the fade is nowhere
 * near the flight envelope and cannot soften the stall model.
 */
const AERO_ANGLE_FADE_LO = 2;
const AERO_ANGLE_FADE_HI = 10;

/**
 * Static thrust ceiling. T = P*eta/V is unbounded as V -> 0, so cap it with
 * momentum theory: T_ideal = cbrt(2 * rho * A * P^2) for a 1.9 m disc, times a
 * figure of merit of 0.55 for a real fixed-pitch prop. That lands near 2.7 kN
 * at full power, which is what a 180 HP 172 pulls against the chocks.
 */
const PROP_DISC_AREA = 2.84;
const PROP_FIGURE_OF_MERIT = 0.55;

/** Reference speed in the P/V thrust law; below this the ceiling takes over. */
const THRUST_REF_SPEED = 12;

/** The engine still makes this fraction of power at the idle stop — enough to creep. */
const IDLE_POWER_FRACTION = 0.03;

/** Nose-down Cm at a fully developed stall: this is the break. */
const STALL_PITCH_DOWN = 0.22;
/** Roll-off toward the slipping wing, and the small bias that picks a side. */
const STALL_ROLL_ASYM = 0.035;
const STALL_ROLL_BIAS = 0.008;
/** Ailerons lose most of their bite once the tips are separated. */
const STALL_AILERON_LOSS = 0.55;

/** Below this wheel height the gear model runs; above it the wheels are clear. */
const GEAR_ACTIVE_AGL = 3;
/** Airframe strike checks only matter close in. */
const STRIKE_CHECK_AGL = 20;

/** Seconds of clear air before a bounce counts as a real liftoff. */
const LIFTOFF_DEBOUNCE = 0.2;

/** Flap and gear transit times, seconds for the full travel. */
const FLAP_TRANSIT = 2.0;
const GEAR_TRANSIT = 3.0;

/** Roll angle on the ground beyond which a wingtip is definitely in the dirt. */
const GROUND_BANK_LIMIT = 80 * (Math.PI / 180);

/**
 * Airframe extremities in body coordinates: spinner, both wingtips, tailcone.
 * If one of these is under the terrain, something that is not a wheel has hit
 * the ground. Deliberately clear of the static ground line so that sitting on
 * the chocks or rotating steeply does not trip them.
 */
const STRIKE_PROBES: ReadonlyArray<readonly [number, number, number]> = [
  [0, -0.3, -2.2], // spinner / cowl
  [-5.5, 0.55, 0.2], // left wingtip
  [5.5, 0.55, 0.2], // right wingtip
  [0, -0.1, 2.9], // tailcone
];

export class Aircraft {
  readonly state: AircraftState;
  readonly config: AircraftConfig;

  // --- scratch: allocated once, reused every step ---
  private readonly qInv = new Quaternion();
  private readonly dq = new Quaternion();
  private readonly windVec = new Vector3();
  private readonly airVel = new Vector3();
  private readonly vBody = new Vector3();
  private readonly forceBody = new Vector3();
  private readonly forceWorld = new Vector3();
  private readonly momentBody = new Vector3();
  private readonly nose = new Vector3();
  private readonly up = new Vector3();
  private readonly right = new Vector3();
  private readonly tmp = new Vector3();
  private readonly gearForces = createGearContactResult();

  // Event payloads. Reused so the hot loop stays allocation free; handlers must
  // read what they need synchronously rather than retaining the object.
  private readonly touchdownPayload = {
    verticalSpeed: 0,
    centrelineOffset: 0,
    distanceFromThreshold: 0,
  };
  private readonly stallPayload = { stalled: false };
  private readonly crashPayload = { reason: '' };
  private readonly liftoffPayload = {} as Record<string, never>;

  // --- derived config, computed once ---
  private readonly maxFlapAngle: number;
  private readonly flapRate: number;
  /** Distance from the CG down to the lowest wheel, for the AGL readout. */
  private readonly wheelDrop: number;
  private readonly staticThrustFull: number;

  // Interpolated flap increments for the current (animating) flap angle.
  private flapCl = 0;
  private flapCd = 0;
  private flapCm = 0;

  private airborneFor = 0;

  constructor(config: AircraftConfig) {
    this.config = config;
    this.state = createAircraftState();

    const detents = config.flapDetents;
    this.maxFlapAngle = detents.length > 0 ? detents[detents.length - 1].angle : 0;
    this.flapRate = this.maxFlapAngle > 0 ? this.maxFlapAngle / FLAP_TRANSIT : 0;

    let lowest = 0;
    for (let i = 0; i < config.gear.length; i++) {
      if (config.gear[i].offset[1] < lowest) lowest = config.gear[i].offset[1];
    }
    this.wheelDrop = -lowest;

    this.staticThrustFull =
      PROP_FIGURE_OF_MERIT *
      Math.cbrt(2 * RHO_SEA_LEVEL * PROP_DISC_AREA * config.maxPowerWatts * config.maxPowerWatts);
  }

  reset(opts: ResetOptions): void {
    resetAircraft(this.state, opts);
    this.airborneFor = opts.onGround ? 0 : LIFTOFF_DEBOUNCE;
    clearGearContactResult(this.gearForces);
    this.flapCl = 0;
    this.flapCd = 0;
    this.flapCm = 0;
  }

  /** Advance ONE fixed physics step. `dt` is always the same value (1/120). */
  step(dt: number, controls: ControlInputs, terrain: TerrainSampler, wind: Wind, elapsed: number): void {
    const s = this.state;
    const cfg = this.config;

    s.justTouchedDown = false;
    s.simTime += dt;

    // A wreck stays where it stopped. main.ts decides when to put it back.
    if (s.phase === 'crashed') return;

    // -----------------------------------------------------------------------
    // Configuration: the levers move at their own pace, the aerodynamics
    // follow the surfaces rather than the switch.
    // -----------------------------------------------------------------------
    const detentIndex = clamp(Math.round(controls.flapDetent), 0, cfg.flapDetents.length - 1) | 0;
    s.flapDetent = detentIndex;
    s.gearDown = controls.gearDown;

    const flapTarget = cfg.flapDetents[detentIndex].angle;
    const flapStep = this.flapRate * dt;
    if (s.flapAngle < flapTarget) s.flapAngle = Math.min(flapTarget, s.flapAngle + flapStep);
    else if (s.flapAngle > flapTarget) s.flapAngle = Math.max(flapTarget, s.flapAngle - flapStep);

    const gearTarget = controls.gearDown ? 1 : 0;
    const gearStep = dt / GEAR_TRANSIT;
    if (s.gearPosition < gearTarget) s.gearPosition = Math.min(1, s.gearPosition + gearStep);
    else if (s.gearPosition > gearTarget) s.gearPosition = Math.max(0, s.gearPosition - gearStep);

    this.resolveFlapAero(s.flapAngle);

    // -----------------------------------------------------------------------
    // Ground reference
    // -----------------------------------------------------------------------
    s.groundElevation = terrain.heightAt(s.position.x, s.position.z);
    s.altitudeAGL = s.position.y - this.wheelDrop - s.groundElevation;

    // -----------------------------------------------------------------------
    // Engine
    // -----------------------------------------------------------------------
    s.enginePower = damp(s.enginePower, clamp(controls.throttle, 0, 1), 1 / cfg.spoolTime, dt);
    s.rpm = lerp(cfg.idleRpm, cfg.maxRpm, s.enginePower);

    // -----------------------------------------------------------------------
    // Air-relative velocity
    // -----------------------------------------------------------------------
    // The wind blows FROM directionFrom, so the air moves toward the reciprocal.
    const windTo = wind.directionFrom + Math.PI;
    this.windVec.set(Math.sin(windTo), 0, -Math.cos(windTo)).multiplyScalar(wind.speed);

    if (wind.turbulence > 0) {
      // Three sines per axis at incommensurate frequencies: cheap, deterministic,
      // and low-frequency enough to read as air rather than as vibration.
      const gust = wind.turbulence * (2 + wind.speed * 0.5);
      this.windVec.x +=
        gust *
        (Math.sin(elapsed * 0.83) * 0.6 +
          Math.sin(elapsed * 2.17 + 1.7) * 0.3 +
          Math.sin(elapsed * 5.31 + 0.4) * 0.1);
      this.windVec.y +=
        gust *
        0.6 *
        (Math.sin(elapsed * 0.61 + 2.2) * 0.6 +
          Math.sin(elapsed * 1.87 + 0.9) * 0.3 +
          Math.sin(elapsed * 4.43 + 2.8) * 0.1);
      this.windVec.z +=
        gust *
        (Math.sin(elapsed * 0.71 + 4.1) * 0.6 +
          Math.sin(elapsed * 1.97 + 3.3) * 0.3 +
          Math.sin(elapsed * 4.79 + 1.1) * 0.1);
    }

    this.airVel.copy(s.velocity).sub(this.windVec);
    const tas = this.airVel.length();

    this.qInv.copy(s.orientation).invert();
    this.vBody.copy(this.airVel).applyQuaternion(this.qInv);

    // Forward speed is -vz. Clamping it away from zero keeps AoA inside
    // (-pi/2, pi/2) instead of flipping sign if the aircraft is blown backwards.
    // The fade is on the axial component rather than on TAS so that air arriving
    // from behind — a tailwind on the runway — counts as no flow at all, which
    // is exactly what it is as far as the wing and the fin are concerned.
    const axialFlow = -this.vBody.z;
    const angleFade = smoothstep01(
      (axialFlow - AERO_ANGLE_FADE_LO) / (AERO_ANGLE_FADE_HI - AERO_ANGLE_FADE_LO),
    );
    let aoa = 0;
    let sideslip = 0;
    if (angleFade > 0) {
      aoa = angleFade * Math.atan2(-this.vBody.y, Math.max(axialFlow, 0.1));
      sideslip = angleFade * Math.asin(clamp(this.vBody.x / Math.max(tas, 1e-3), -1, 1));
    }

    // -----------------------------------------------------------------------
    // Thrust
    // -----------------------------------------------------------------------
    // P = T*V, so T = P*eta/V: thrust falls off as the aeroplane speeds up,
    // which is why the last 10 knots of top speed are so expensive.
    const powerFraction = IDLE_POWER_FRACTION + (1 - IDLE_POWER_FRACTION) * s.enginePower;
    let thrust = (cfg.maxPowerWatts * powerFraction * cfg.propEfficiency) / Math.max(tas, THRUST_REF_SPEED);
    const thrustCeiling = this.staticThrustFull * Math.cbrt(powerFraction * powerFraction);
    if (thrust > thrustCeiling) thrust = thrustCeiling;

    // -----------------------------------------------------------------------
    // Aerodynamic forces, body frame
    // -----------------------------------------------------------------------
    const rho = airDensity(s.position.y);
    const q = 0.5 * rho * tas * tas;
    const qS = q * cfg.wingArea;

    const cl = liftCoefficient(aoa, cfg, this.flapCl);
    const stallF = stallFactor(aoa, cfg);
    const cd = dragCoefficient(cl, aoa, cfg, this.flapCd, s.gearPosition, stallF);

    const lift = qS * cl;
    const drag = qS * cd;
    const sideForce = qS * CY_BETA * sideslip;

    this.forceBody.set(0, 0, 0);
    if (tas > 0.5) {
      // Drag opposes the relative wind; lift is perpendicular to it, inside the
      // plane of symmetry. In body axes that perpendicular is (0, -vz, vy).
      const inPlane = Math.hypot(this.vBody.y, this.vBody.z);
      const invPlane = inPlane > 1e-4 ? 1 / inPlane : 0;
      const invV = 1 / tas;

      this.forceBody.x += -this.vBody.x * invV * drag + sideForce;
      this.forceBody.y += -this.vBody.z * invPlane * lift + -this.vBody.y * invV * drag;
      this.forceBody.z += this.vBody.y * invPlane * lift + -this.vBody.z * invV * drag;
    }
    // Thrust acts along the nose.
    this.forceBody.z -= thrust;

    // -----------------------------------------------------------------------
    // Moments, body frame
    // -----------------------------------------------------------------------
    // Every control term is multiplied by q, so authority falls with the square
    // of speed. That is most of what "the controls go soft" actually means.
    const qSc = qS * cfg.chord;
    const qSb = qS * cfg.wingSpan;
    // Damping derivatives are non-dimensionalised on 2V; floor it so that a
    // near-stationary aircraft is not given infinite rotational damping.
    const twoV = Math.max(2 * tas, 20);
    const w = s.angularVelocity;

    const elevator = clamp(controls.elevator, -1, 1);
    const aileron = clamp(controls.aileron, -1, 1);
    const rudder = clamp(controls.rudder, -1, 1);
    const aileronEffective = 1 - STALL_AILERON_LOSS * stallF;

    let mx =
      qSc *
      (cfg.elevatorPower * elevator +
        this.flapCm -
        cfg.pitchStability * aoa -
        cfg.pitchDamping * ((w.x * cfg.chord) / twoV));

    // +My is nose LEFT, so right rudder and a nose-right restoring moment are
    // both negative.
    let my =
      qSb *
      (-cfg.rudderPower * rudder -
        cfg.yawStability * sideslip -
        cfg.yawDamping * ((w.y * cfg.wingSpan) / twoV) +
        ADVERSE_YAW * cl * aileron);

    // +Mz is LEFT roll, so right aileron is negative. Dihedral rolls away from
    // the slip, which is positive here.
    let mz =
      qSb *
      (-cfg.aileronPower * aileron * aileronEffective +
        cfg.rollStability * sideslip -
        cfg.rollDamping * ((w.z * cfg.wingSpan) / twoV));

    const propFade = clamp(1 - tas / PROP_EFFECT_FADE_SPEED, 0, 1);
    my += SLIPSTREAM_YAW * thrust * propFade;
    mz += PROP_TORQUE_ROLL * thrust * propFade;

    if (stallF > 0) {
      // The break: the wing root stalls first, the tail is still flying, and the
      // nose drops. Strong enough to be unmistakable, weak enough that full aft
      // stick can hold a mushing descent rather than locking out recovery.
      mx -= qSc * STALL_PITCH_DOWN * stallF;
      // The wing into the slip stalls deeper and drops. The constant bias is the
      // slipstream asymmetry, and it is what stops a perfectly symmetric stall
      // from sitting there refusing to pick a wing.
      mz -= qSb * STALL_ROLL_ASYM * stallF * clamp(sideslip * 8, -1, 1);
      mz += qSb * STALL_ROLL_BIAS * stallF;
    }

    this.momentBody.set(mx, my, mz);

    // -----------------------------------------------------------------------
    // Landing gear
    // -----------------------------------------------------------------------
    if (s.altitudeAGL < GEAR_ACTIVE_AGL) {
      computeGearForces(s, cfg, controls, terrain, this.gearForces);
    } else {
      clearGearContactResult(this.gearForces);
    }
    this.momentBody.add(this.gearForces.torqueBody);

    // -----------------------------------------------------------------------
    // Sum forces
    // -----------------------------------------------------------------------
    this.forceWorld.copy(this.forceBody).applyQuaternion(s.orientation);
    this.forceWorld.add(this.gearForces.forceWorld);

    // Load factor is specific force, so it is read before gravity goes in — an
    // aircraft in free fall reads zero g, not one.
    this.tmp.copy(this.forceWorld).applyQuaternion(this.qInv);
    const weight = cfg.mass * G;
    s.loadFactor = this.tmp.y / weight;
    s.lateralG = this.tmp.x / weight;

    this.forceWorld.y -= weight;

    // -----------------------------------------------------------------------
    // Integrate — semi-implicit Euler, velocity first so position uses the new one
    // -----------------------------------------------------------------------
    const invMass = 1 / cfg.mass;
    s.velocity.x += this.forceWorld.x * invMass * dt;
    s.velocity.y += this.forceWorld.y * invMass * dt;
    s.velocity.z += this.forceWorld.z * invMass * dt;
    s.position.addScaledVector(s.velocity, dt);

    w.x += (this.momentBody.x / cfg.inertia.pitch) * dt;
    w.y += (this.momentBody.y / cfg.inertia.yaw) * dt;
    w.z += (this.momentBody.z / cfg.inertia.roll) * dt;

    // Quaternion rate: q' = q * (0, w/2). At 120 Hz the small-angle form is
    // accurate to well under a milliradian per step; renormalise regardless,
    // because the error accumulates and a drifting quaternion shears the world.
    this.dq.set((w.x * dt) / 2, (w.y * dt) / 2, (w.z * dt) / 2, 1);
    s.orientation.multiply(this.dq).normalize();

    // -----------------------------------------------------------------------
    // Derived attitude
    // -----------------------------------------------------------------------
    this.nose.set(0, 0, -1).applyQuaternion(s.orientation);
    this.up.set(0, 1, 0).applyQuaternion(s.orientation);
    this.right.set(1, 0, 0).applyQuaternion(s.orientation);

    s.pitch = Math.asin(clamp(this.nose.y, -1, 1));
    // Compass direction the nose points, not an Euler yaw: they differ once the
    // aircraft is banked and pitched, and the HSI must show the former.
    s.heading = wrap2Pi(Math.atan2(this.nose.x, -this.nose.z));
    s.roll = Math.atan2(-this.right.y, this.up.y);

    // -----------------------------------------------------------------------
    // Derived flight data
    // -----------------------------------------------------------------------
    s.tas = tas;
    s.ias = iasFromTas(tas, s.position.y);
    s.groundSpeed = Math.hypot(s.velocity.x, s.velocity.z);
    s.verticalSpeed = s.velocity.y;
    s.aoa = aoa;
    s.sideslip = sideslip;

    s.groundElevation = terrain.heightAt(s.position.x, s.position.z);
    // Near the ground the gear model has already measured every wheel against
    // the terrain, so use the real lowest-wheel clearance rather than the
    // level-attitude estimate — the HUD and the landing scorer both want zero
    // to mean "on the wheels".
    s.altitudeAGL = Number.isFinite(this.gearForces.minClearance)
      ? this.gearForces.minClearance
      : s.position.y - this.wheelDrop - s.groundElevation;

    // -----------------------------------------------------------------------
    // Ground contact, touchdown, liftoff
    // -----------------------------------------------------------------------
    const contact = this.gearForces.anyContact;
    if (contact) this.airborneFor = 0;
    else this.airborneFor += dt;

    const wasOnGround = s.onGround;
    // A short debounce so that a skip down the runway is one landing, not four.
    const nowOnGround = this.airborneFor < LIFTOFF_DEBOUNCE;
    s.onGround = nowOnGround;

    if (nowOnGround && !wasOnGround) {
      const impact =
        this.gearForces.hardestImpactSpeed < 0 ? this.gearForces.hardestImpactSpeed : s.verticalSpeed;
      s.touchdownVerticalSpeed = impact;
      s.justTouchedDown = true;
      this.touchdownPayload.verticalSpeed = impact;
      // main.ts owns the runway geometry and fills these in before it reports.
      this.touchdownPayload.centrelineOffset = 0;
      this.touchdownPayload.distanceFromThreshold = 0;
      emit('aircraft:touchdown', this.touchdownPayload);
    } else if (!nowOnGround && wasOnGround) {
      emit('aircraft:liftoff', this.liftoffPayload);
    }

    s.phase = nowOnGround ? 'ground' : 'air';

    // -----------------------------------------------------------------------
    // Stall
    // -----------------------------------------------------------------------
    const stalledNow = !nowOnGround && Math.abs(aoa) > cfg.stallAoA;
    s.stallSeverity = nowOnGround ? 0 : stallF;
    if (stalledNow !== s.stalled) {
      s.stalled = stalledNow;
      this.stallPayload.stalled = stalledNow;
      emit('aircraft:stall', this.stallPayload);
    }

    // -----------------------------------------------------------------------
    // Crash checks
    // -----------------------------------------------------------------------
    if (s.justTouchedDown && -s.touchdownVerticalSpeed > cfg.maxTouchdownRate) {
      this.crash('Landed too hard');
      return;
    }
    if (nowOnGround && Math.abs(s.roll) > GROUND_BANK_LIMIT) {
      this.crash('Rolled over on the ground');
      return;
    }
    if (s.altitudeAGL < STRIKE_CHECK_AGL && this.airframeStruckGround(terrain)) {
      this.crash('Struck the terrain');
    }
  }

  // -------------------------------------------------------------------------

  /**
   * Blend the flap increments across the detent table using the *animated*
   * angle, so lift and trim arrive with the surfaces instead of snapping in the
   * moment the switch moves.
   */
  private resolveFlapAero(angle: number): void {
    const d = this.config.flapDetents;
    if (d.length === 0) {
      this.flapCl = 0;
      this.flapCd = 0;
      this.flapCm = 0;
      return;
    }

    let i = 0;
    while (i < d.length - 1 && angle > d[i + 1].angle) i++;

    const lo = d[i];
    const hi = d[i + 1 < d.length ? i + 1 : i];
    const span = hi.angle - lo.angle;
    const t = span > 1e-6 ? clamp((angle - lo.angle) / span, 0, 1) : 0;

    this.flapCl = lerp(lo.deltaCl, hi.deltaCl, t);
    this.flapCd = lerp(lo.deltaCd, hi.deltaCd, t);
    this.flapCm = lerp(lo.deltaCm, hi.deltaCm, t);
  }

  /** true if any non-gear extremity is below the terrain. */
  private airframeStruckGround(terrain: TerrainSampler): boolean {
    const s = this.state;
    for (let i = 0; i < STRIKE_PROBES.length; i++) {
      const p = STRIKE_PROBES[i];
      this.tmp.set(p[0], p[1], p[2]).applyQuaternion(s.orientation).add(s.position);
      if (this.tmp.y < terrain.heightAt(this.tmp.x, this.tmp.z)) return true;
    }
    return false;
  }

  private crash(reason: string): void {
    const s = this.state;
    s.phase = 'crashed';
    s.crashReason = reason;
    s.stalled = false;
    s.stallSeverity = 0;
    this.crashPayload.reason = reason;
    emit('sim:crash', this.crashPayload);
  }
}
