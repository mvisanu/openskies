/**
 * Coefficient model for a straight-wing light single.
 *
 * Everything here is a pure function of the current flow state: no history, no
 * allocation, no state writes. The integrator calls these several times per
 * step at 120 Hz, so they stay branch-light and free of object churn.
 */

import type { AircraftConfig } from '../core/types';

/**
 * A fully separated wing behaves like a flat plate: CL = sin(2a), peaking at
 * 45 degrees. Real wings do a little better than the ideal plate.
 */
const FLAT_PLATE_CL = 1.05;

/** Post-stall drag from the separated wake, at CD units per unit of sin(aoa). */
const SEPARATION_CD = 0.9;

/** CL at the break has fallen to this fraction by 1.5x the stall AoA. */
const POST_STALL_RETENTION = 0.7;

/** Hermite fade, clamped to [0, 1]. Zero slope at both ends, so blends do not kink. */
export function smoothstep01(x: number): number {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}

/**
 * Lift curve: linear up to the stall break, then a sharp drop into a shallow
 * flat-plate region.
 *
 * The point of keeping a flat-plate tail rather than letting CL go to zero is
 * recoverability — a deeply stalled wing still carries roughly a third of its
 * peak lift, which is why lowering the nose gets you flying again instead of
 * dropping like a brick.
 *
 * Negative AoA is handled on the same footing: the break happens at -stallAoA,
 * but because the section is cambered (cl0 > 0) the negative peak is smaller in
 * magnitude, exactly as it should be.
 */
export function liftCoefficient(aoaRad: number, cfg: AircraftConfig, deltaCl: number): number {
  const a = aoaRad < 0 ? -aoaRad : aoaRad;
  const brk = cfg.stallAoA;

  if (a <= brk) {
    return cfg.cl0 + cfg.clAlpha * aoaRad + deltaCl;
  }

  const sign = aoaRad < 0 ? -1 : 1;

  // CL the linear region would have produced at the break, on this branch.
  const peak = cfg.cl0 + deltaCl + cfg.clAlpha * brk * sign;

  // First 0.5x of stall AoA past the break: the sharp part of the departure.
  const drop = smoothstep01((a - brk) / (0.5 * brk));
  let cl = peak * (1 - (1 - POST_STALL_RETENTION) * drop);

  // Beyond ~1.5x stall AoA the wing is fully separated; fade into flat plate,
  // reaching it by 3x stall AoA (~45 deg) where the two curves nearly meet.
  const blend = smoothstep01((a - 1.5 * brk) / (1.5 * brk));
  if (blend > 0) {
    const plate = FLAT_PLATE_CL * Math.sin(2 * a) * sign;
    cl += (plate - cl) * blend;
  }

  return cl;
}

/**
 * Drag polar: parasitic + configuration + induced + separation.
 *
 * The induced term is the standard CL^2 / (pi * AR * e). The separation term is
 * what makes a stall expensive: past the break, drag climbs far faster than the
 * lift that is left, which is why an unrecognised stall bleeds energy so fast.
 */
export function dragCoefficient(
  cl: number,
  aoaRad: number,
  cfg: AircraftConfig,
  deltaCd: number,
  gearPosition: number,
  stallFactor: number,
): number {
  const aspectRatio = (cfg.wingSpan * cfg.wingSpan) / cfg.wingArea;
  const induced = (cl * cl) / (Math.PI * aspectRatio * cfg.oswald);
  const separation = SEPARATION_CD * stallFactor * Math.abs(Math.sin(aoaRad));
  return cfg.cd0 + deltaCd + gearPosition * cfg.gearDragCd + induced + separation;
}

/**
 * How far into the departure we are: 0 at the break, 1 by 1.5x the stall AoA.
 * Drives separation drag, buffet, control degradation and the stall break.
 */
export function stallFactor(aoaRad: number, cfg: AircraftConfig): number {
  const a = aoaRad < 0 ? -aoaRad : aoaRad;
  return smoothstep01((a - cfg.stallAoA) / (0.5 * cfg.stallAoA));
}
