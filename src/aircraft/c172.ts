/**
 * Cessna 172-class light single.
 *
 * ===========================================================================
 * TUNING ARITHMETIC
 * ===========================================================================
 * Fixed quantities:
 *   W    = 1100 kg * 9.80665         = 10787 N
 *   S    = 16.2 m^2
 *   b    = 11.0 m  ->  AR = b^2 / S  = 7.469
 *   rho0 = 1.225 kg/m^3
 *   q*S  = 0.5 * 1.225 * 16.2 * V^2  = 9.9225 * V^2
 *
 * Level flight needs CL = 2W / (rho * V^2 * S) = 21574 / (19.845 * V^2)
 *                       = 1087.2 / V^2
 *
 *   V = 61.7 m/s (120 KIAS, cruise)  ->  CL = 1087.2 / 3806.9 = 0.286
 *   V = 24.7 m/s ( 48 KIAS, stall)   ->  CL = 1087.2 /  610.1 = 1.782
 *
 * LIFT. The stall CL fixes the top of the lift curve: clMax = 1.78 at the
 * 15 deg break. Working back down the linear region with clAlpha = 5.7 /rad
 * (2D section slope; the wing's own 3D slope is nearer 5.0, the extra comes
 * from the 1.5 deg wing incidence being folded into the body-axis reference):
 *
 *   cl0 = clMax - clAlpha * stallAoA = 1.78 - 5.7 * 0.262 = 0.29
 *
 * That choice does something useful for free. With Cm_alpha = -1.0 and no trim
 * control in the sim, the aircraft trims hands-off wherever Cm = 0, i.e. at
 * aoa = 0, i.e. at CL = cl0 = 0.29:
 *
 *   V_trim = sqrt(1087.2 / 0.29) = 61.2 m/s = 119 KIAS
 *
 * so it settles into cruise on its own and needs back pressure to fly slower.
 *
 * DRAG. Fixed-gear CD0 for the type is about 0.033 total; split 0.025 airframe
 * + 0.008 gear so the gear parameter stays meaningful. At cruise:
 *
 *   CD_i  = CL^2 / (pi * AR * e) = 0.286^2 / (pi * 7.469 * 0.75) = 0.0046
 *   CD    = 0.033 + 0.0046 = 0.0376
 *   D     = 9.9225 * 61.7^2 * 0.0376 = 1422 N
 *
 * Thrust available at power fraction p, with T = P * eta / V:
 *
 *   T(61.7) = 134226 * p * 0.85 / 61.7 = 1849 * p
 *   p = 1422 / 1849 = 0.77
 *
 * i.e. 120 KIAS at 77% power — a textbook cruise setting. Full power balances
 * drag at about 68 m/s (133 KIAS), comfortably under the 163 KIAS Vne.
 *
 * STALL. CLmax 1.78 gives V_s1 = sqrt(1087.2 / 1.78) = 24.7 m/s = 48 KIAS,
 * which is the number we started from. With 30 deg of flap (deltaCl 0.72) the
 * model reaches CL 2.50 and stalls near 41 KIAS; the published vs0 below is the
 * placarded 43 KIAS, slightly conservative against the model because the real
 * wing also loses stall AoA as the flaps come down.
 * ===========================================================================
 */

import type { AircraftConfig } from '../core/types';
import { DEG } from '../core/units';

export const CESSNA_172: AircraftConfig = {
  name: 'Cessna 172',
  mass: 1100,
  // Roll is the lightest axis (mass close to the roll axis), yaw the heaviest.
  inertia: { pitch: 1900, yaw: 2500, roll: 1300 },

  wingArea: 16.2,
  wingSpan: 11.0,
  chord: 1.47,

  // --- lift: see the arithmetic above ---
  cl0: 0.29,
  clAlpha: 5.7,
  stallAoA: 15 * DEG,
  clMax: 1.78,

  // --- drag ---
  cd0: 0.025,
  oswald: 0.75,
  /** Fixed gear, so this is small — but it is still ~24% of the parasitic drag. */
  gearDragCd: 0.008,

  // --- control authority, as peak moment coefficients at full deflection ---
  // Full aft elevator commands Cm = 0.36, which against Cm_alpha = -1.0 trims
  // at aoa = 0.36 rad = 20.6 deg — past the 15 deg break, so the stick can
  // still stall the wing, but not by the margin it used to. At 0.45 the stick
  // commanded 26 deg of AoA, and on the takeoff roll that was a runaway: the
  // moment the nosewheel came off the ground the only thing left holding the
  // nose down was the mains' short arm, so the aeroplane rotated straight
  // through the 23 deg tailstrike angle while still on its wheels and reported
  // "Struck the terrain".
  elevatorPower: 0.36,
  // Cl_da / -Cl_p * 2V/b = 0.055/0.55 * 2*61.7/11 = 1.12 rad/s = 64 deg/s at
  // cruise, falling to ~26 deg/s near the stall. Controls go soft slow.
  aileronPower: 0.055,
  // Full rudder holds Cn_dr / Cn_beta = 0.028 / 0.08 = 0.35 rad = 20 deg of slip.
  rudderPower: 0.028,

  // --- damping derivatives ---
  // Pitch damping is chord-referenced (Cm_q), yaw and roll span-referenced
  // (Cn_r, Cl_p) — hence the difference in magnitude. Cm_q = -18 puts the short
  // period at ~5.4 rad/s with a damping ratio near 0.6.
  pitchDamping: 18,
  yawDamping: 0.12,
  rollDamping: 0.55,

  // --- static stability ---
  /** Cn_beta: weathercock. Dutch roll at ~3.6 rad/s against Izz = 2500. */
  yawStability: 0.08,
  /** Cl_beta: dihedral effect. Slip right, roll left — this is what makes it turn on rudder alone. */
  rollStability: 0.09,
  /** -Cm_alpha: static margin. 1.0 /rad is a comfortably stable light single. */
  pitchStability: 1.0,

  // --- powerplant: Lycoming O-360, 180 HP ---
  maxPowerWatts: 134226,
  /** Fixed-pitch cruise prop; 0.85 is about right at cruise, optimistic slow. */
  propEfficiency: 0.85,
  spoolTime: 2.0,
  idleRpm: 700,
  maxRpm: 2700,

  // --- flaps: UP plus three deflected detents ---
  flapDetents: [
    { label: 'UP', angle: 0, deltaCl: 0, deltaCd: 0, deltaCm: 0 },
    { label: '10', angle: 10 * DEG, deltaCl: 0.3, deltaCd: 0.012, deltaCm: -0.02 },
    { label: '20', angle: 20 * DEG, deltaCl: 0.55, deltaCd: 0.035, deltaCm: -0.04 },
    { label: '30', angle: 30 * DEG, deltaCl: 0.72, deltaCd: 0.075, deltaCm: -0.06 },
  ],

  // --- landing gear: fixed tricycle ---
  // Body frame: -Z is forward, so the nosewheel sits at negative z and the mains
  // behind the CG at positive z.
  //
  // WHEELBASE. 1.60 m nose to mains, which is the real 65 inches, split 1.15
  // ahead / 0.45 behind so the nosewheel carries 0.45/1.60 = 28% of the weight.
  // The 0.45 m is the rotation arm: with the nosewheel light, the only thing
  // resisting the elevator is (W - L) acting on that arm, so it sets how hard
  // the aeroplane is to rotate and — more to the point — how hard it is to
  // OVER-rotate. At the 0.30 m this used to be, the restraint was two thirds of
  // what it should be and full aft elevator pitched the aeroplane through the
  // tailstrike angle on the runway.
  //
  // STRUT LENGTHS. The nose leg reaches 0.01 m lower than the mains, which with
  // the static compressions (nose 67 mm, mains 86 mm) leaves the aeroplane
  // sitting 1.0 deg NOSE UP on the chocks. That sign matters: cl0 = 0.29 is
  // referenced to the body axis with the wing's 1.5 deg of incidence already
  // folded in, so a nose-DOWN ground attitude subtracts from the incidence the
  // wing is supposed to have. The nose leg used to be the SHORTER of the two
  // and the aeroplane sat 1.1 deg nose down, throwing away 40% of the lift the
  // wing makes during the roll — which is why with the yoke neutral it would
  // still be on the wheels at 100 kt.
  gear: [
    { name: 'nose', offset: [0, -1.16, -1.15], travel: 0.28, steerable: true, braked: false },
    { name: 'left', offset: [-1.3, -1.15, 0.45], travel: 0.28, steerable: false, braked: true },
    { name: 'right', offset: [1.3, -1.15, 0.45], travel: 0.28, steerable: false, braked: true },
  ],
  // Three struts at 45 kN/m carry 10787 N at ~80 mm of static compression, well
  // inside the 280 mm of travel, leaving the rest for the arrival.
  gearSpringK: 45000,
  // 2 * sqrt(k_total * m) = 24.4 kN per (m/s) critical; 6500 per strut gives a
  // damping ratio of ~0.8 — firm, settles in one cycle, does not pogo.
  gearDamping: 6500,
  rollingFriction: 0.02,
  brakeFriction: 0.5,
  /** 50 kt: above this the nosewheel is unloaded and steering does nothing. */
  steeringCutoff: 25.7,

  // --- limits ---
  vne: 83.9, // 163 KIAS
  vs0: 22.1, // 43 KIAS, full flap
  vs1: 24.7, // 48 KIAS, clean
  maxTouchdownRate: 3.048, // 600 fpm
};
