/**
 * International Standard Atmosphere.
 *
 * Two layers are enough for a light aircraft: the troposphere (linear lapse to
 * 11 km) and the isothermal stratosphere above it. A C172 will never see the
 * second one, but the airspeed maths stays well behaved if someone spawns high.
 */

/** Sea level density, kg/m^3. */
export const RHO_SEA_LEVEL = 1.225;

const P0 = 101325; // Pa
const T0 = 288.15; // K
const LAPSE = 0.0065; // K/m
const R_AIR = 287.05287; // J/(kg*K), specific gas constant for dry air
const G0 = 9.80665; // m/s^2
const TROPOPAUSE = 11000; // m

/** T at the tropopause: 216.65 K. */
const T_TROPOPAUSE = T0 - LAPSE * TROPOPAUSE;

/**
 * Exponent of the hydrostatic pressure relation, g / (L * R) = 5.25588.
 * Pressure falls faster than temperature because the column above thins too.
 */
const PRESSURE_EXPONENT = G0 / (LAPSE * R_AIR);

/** Pressure at 11 km, 22632 Pa. */
const P_TROPOPAUSE = P0 * Math.pow(T_TROPOPAUSE / T0, PRESSURE_EXPONENT);

export function temperatureK(altitudeMeters: number): number {
  if (altitudeMeters < TROPOPAUSE) return T0 - LAPSE * altitudeMeters;
  return T_TROPOPAUSE;
}

export function pressurePa(altitudeMeters: number): number {
  if (altitudeMeters < TROPOPAUSE) {
    return P0 * Math.pow(temperatureK(altitudeMeters) / T0, PRESSURE_EXPONENT);
  }
  // Isothermal layer: pressure decays exponentially with a constant scale height.
  return P_TROPOPAUSE * Math.exp((-G0 * (altitudeMeters - TROPOPAUSE)) / (R_AIR * T_TROPOPAUSE));
}

/** Ideal gas law. Returns 1.2250 kg/m^3 at sea level. */
export function airDensity(altitudeMeters: number): number {
  return pressurePa(altitudeMeters) / (R_AIR * temperatureK(altitudeMeters));
}

/**
 * The pitot tube measures dynamic pressure, not speed, so it under-reads as the
 * air thins: IAS = TAS * sqrt(rho / rho0). Roughly 2% per 1000 ft.
 */
export function iasFromTas(tas: number, altitude: number): number {
  return tas * Math.sqrt(airDensity(altitude) / RHO_SEA_LEVEL);
}

export function tasFromIas(ias: number, altitude: number): number {
  return ias * Math.sqrt(RHO_SEA_LEVEL / airDensity(altitude));
}
