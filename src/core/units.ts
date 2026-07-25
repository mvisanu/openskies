/**
 * Unit conversions. The simulation works in SI internally (metres, m/s, radians,
 * kilograms, Newtons). Anything shown to the pilot is converted at the edge, in
 * the instrument or HUD that draws it — never stored converted.
 */

export const M_TO_FT = 3.280839895;
export const FT_TO_M = 1 / M_TO_FT;

/** metres/second -> knots */
export const MS_TO_KT = 1.943844492;
export const KT_TO_MS = 1 / MS_TO_KT;

/** metres/second -> feet per minute */
export const MS_TO_FPM = M_TO_FT * 60;
export const FPM_TO_MS = 1 / MS_TO_FPM;

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;

export const G = 9.80665; // m/s^2

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Frame-rate independent exponential smoothing. `rate` is per-second. */
export function damp(current: number, target: number, rate: number, dt: number): number {
  return lerp(current, target, 1 - Math.exp(-rate * dt));
}

/** Wrap radians to [0, 2pi). */
export function wrap2Pi(a: number): number {
  const t = a % (Math.PI * 2);
  return t < 0 ? t + Math.PI * 2 : t;
}

/** Wrap radians to (-pi, pi]. */
export function wrapPi(a: number): number {
  let t = wrap2Pi(a);
  if (t > Math.PI) t -= Math.PI * 2;
  return t;
}

/** Compass degrees 0..360, where 0 = north. */
export function headingDeg(headingRad: number): number {
  return wrap2Pi(headingRad) * RAD;
}
