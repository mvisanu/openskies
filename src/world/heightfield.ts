/**
 * The terrain definition — the authoritative shape of the world.
 *
 * Imported unchanged by the main thread (for ground collision, airport siting,
 * camera clamping) and by the terrain worker (for mesh generation). If these two
 * ever disagree the aircraft sinks through the ground it can see, so everything
 * here stays pure and deterministic: same seed in, same metre of elevation out.
 */

import { SimplexNoise, mulberry32 } from './noise';

export const WORLD_SEED = 20260725;

/** Sea level sits at y = 0; the water plane is drawn there. */
export const SEA_LEVEL = 0;

// Feature scales, in metres. These set how the world reads from the cockpit:
// continents span tens of kilometres, ridges a few, detail a few hundred metres.
const CONTINENT_SCALE = 42000;
const RIDGE_SCALE = 9000;
const DETAIL_SCALE = 1300;
const MOISTURE_SCALE = 6500;

const MAX_ELEVATION = 2350; // metres — high enough for snow caps, low enough to fly over
const OCEAN_DEPTH = 420;

const continentNoise = new SimplexNoise(WORLD_SEED);
const ridgeNoise = new SimplexNoise(WORLD_SEED + 1013);
const detailNoise = new SimplexNoise(WORLD_SEED + 7717);
const moistureNoise = new SimplexNoise(WORLD_SEED + 4241);

/**
 * Raw terrain before airports are levelled into it.
 * Returns metres relative to sea level; negative values are seabed.
 */
export function baseHeight(x: number, z: number): number {
  // Continent mask: a broad low-frequency field pushed through a curve so that
  // land forms a few large masses instead of noisy islands.
  const c = continentNoise.fbm(x / CONTINENT_SCALE, z / CONTINENT_SCALE, 4, 2.1, 0.5);
  const land = smoothstep(-0.12, 0.34, c); // 0 = deep ocean, 1 = solid interior

  if (land <= 0) {
    return -OCEAN_DEPTH * 0.35 - 40;
  }

  // Ridges only build where the continent is already thick, so mountains sit
  // inland rather than rising straight out of the surf.
  const ridgeMask = smoothstep(0.25, 0.95, land);
  const ridge = ridgeNoise.ridged(x / RIDGE_SCALE, z / RIDGE_SCALE, 5, 2.05, 0.48);
  const mountains = Math.pow(ridge, 1.9) * ridgeMask * MAX_ELEVATION;

  // Rolling detail, damped near the shoreline so beaches stay walkable.
  const detail = detailNoise.fbm(x / DETAIL_SCALE, z / DETAIL_SCALE, 4, 2.0, 0.5) * 55 * land;

  const shelf = land * 260 - OCEAN_DEPTH * (1 - land);

  return shelf + mountains + detail;
}

/** 0 = arid, 1 = wet. Drives forest placement and ground tint. */
export function moistureAt(x: number, z: number): number {
  return moistureNoise.fbm(x / MOISTURE_SCALE, z / MOISTURE_SCALE, 3, 2.0, 0.5) * 0.5 + 0.5;
}

// ---------------------------------------------------------------------------
// Airports
// ---------------------------------------------------------------------------

export interface AirportSite {
  id: string;
  name: string;
  x: number;
  z: number;
  elevation: number;
  /** True heading of the primary runway, radians. */
  runwayHeading: number;
}

export const RUNWAY_LENGTH = 1000;
export const RUNWAY_WIDTH = 30;
/** Terrain is fully levelled inside this radius, then blends out. */
export const APRON_RADIUS = 900;
export const BLEND_RADIUS = 2600;

const MIN_AIRPORT_SEPARATION = 20000;

const AIRPORT_NAMES: Array<[string, string]> = [
  ['OS1', 'Kestrel Field'],
  ['OS2', 'Marrow Bay'],
  ['OS3', 'Pallas Mesa'],
];

/**
 * How far out the approach corridor is checked, and the slope it is checked
 * against. A 3.2 degree path from the threshold with 45 m of clearance beneath
 * it is roughly what a light aircraft on a visual approach actually flies; if
 * terrain pokes through that, the field is unusable no matter how flat it is.
 */
const APPROACH_LENGTH = 5600;
const APPROACH_SLOPE = Math.tan(3.2 * (Math.PI / 180));
const APPROACH_CLEARANCE = 45;

/**
 * Worst terrain incursion into either approach corridor, in metres. Zero or
 * below means both ends can be flown to visually without hitting anything.
 */
function approachIncursion(x: number, z: number, elevation: number, heading: number): number {
  const fx = Math.sin(heading);
  const fz = -Math.cos(heading);
  let worst = -Infinity;

  for (let side = -1; side <= 1; side += 2) {
    for (let d = RUNWAY_LENGTH / 2 + 200; d <= APPROACH_LENGTH; d += 220) {
      // Height the aircraft would be at, this far back from the threshold.
      const allowed = elevation + (d - RUNWAY_LENGTH / 2) * APPROACH_SLOPE - APPROACH_CLEARANCE;
      const h = baseHeight(x + fx * d * side, z + fz * d * side);
      const incursion = h - allowed;
      if (incursion > worst) worst = incursion;
    }
  }
  return worst;
}

/**
 * Pick three airport sites deterministically: scan a coarse grid, keep points
 * that are inland, low enough to be buildable, and locally flat, then greedily
 * take the flattest candidates that stay 20 km apart AND have a runway heading
 * whose approaches at both ends are clear of terrain.
 */
function siteAirports(): AirportSite[] {
  const SEARCH_HALF = 60000;
  const STEP = 2000;
  const PROBE = 500;

  type Candidate = { x: number; z: number; h: number; roughness: number };
  const candidates: Candidate[] = [];

  for (let x = -SEARCH_HALF; x <= SEARCH_HALF; x += STEP) {
    for (let z = -SEARCH_HALF; z <= SEARCH_HALF; z += STEP) {
      const h = baseHeight(x, z);
      if (h < 45 || h > 900) continue; // above the surf, below the treeline

      // Sample a ring around the site; the spread tells us how much earth we
      // would have to move to put a 1 km runway here.
      let min = h;
      let max = h;
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const hh = baseHeight(x + Math.cos(ang) * PROBE, z + Math.sin(ang) * PROBE);
        if (hh < min) min = hh;
        if (hh > max) max = hh;
      }
      const roughness = max - min;
      if (roughness > 70) continue;
      candidates.push({ x, z, h, roughness });
    }
  }

  candidates.sort((a, b) => a.roughness - b.roughness);

  /**
   * Best runway heading for a site: try headings every 15 degrees and keep the
   * one whose two approach corridors are clearest. Returns null if the site is
   * boxed in on every heading, in which case it is not an airport site at all.
   */
  const bestHeading = (c: Candidate): { heading: number; incursion: number } | null => {
    let best: { heading: number; incursion: number } | null = null;
    for (let k = 0; k < 12; k++) {
      const heading = (k * Math.PI) / 12; // 0..180; a runway serves both directions
      const incursion = approachIncursion(c.x, c.z, Math.round(c.h), heading);
      if (!best || incursion < best.incursion) best = { heading, incursion };
    }
    return best && best.incursion <= 0 ? best : null;
  };

  const chosen: Array<Candidate & { heading: number }> = [];
  // Only the flattest few hundred candidates are worth the approach check; it is
  // far more expensive than the roughness probe.
  const shortlist = candidates.slice(0, 400);

  for (const c of shortlist) {
    if (chosen.length >= AIRPORT_NAMES.length) break;
    let ok = true;
    for (const s of chosen) {
      const dx = s.x - c.x;
      const dz = s.z - c.z;
      if (dx * dx + dz * dz < MIN_AIRPORT_SEPARATION * MIN_AIRPORT_SEPARATION) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    const heading = bestHeading(c);
    if (!heading) continue; // no flyable approach here

    chosen.push({ ...c, heading: heading.heading });
  }

  // Fallback: if the search came up short (very unlikely, but the sim must never
  // start with nowhere to land) place the remainder on a ring at a fixed radius
  // and take the least-bad heading available, even if it is not perfectly clear.
  const rand = mulberry32(WORLD_SEED + 991);
  while (chosen.length < AIRPORT_NAMES.length) {
    const ang = rand() * Math.PI * 2;
    const r = 25000 + chosen.length * MIN_AIRPORT_SEPARATION;
    const x = Math.cos(ang) * r;
    const z = Math.sin(ang) * r;
    const c: Candidate = { x, z, h: Math.max(60, baseHeight(x, z)), roughness: 0 };
    let heading = 0;
    let bestIncursion = Infinity;
    for (let k = 0; k < 12; k++) {
      const hdg = (k * Math.PI) / 12;
      const inc = approachIncursion(x, z, Math.round(c.h), hdg);
      if (inc < bestIncursion) {
        bestIncursion = inc;
        heading = hdg;
      }
    }
    chosen.push({ ...c, heading });
  }

  return chosen.map((c, i) => ({
    id: AIRPORT_NAMES[i][0],
    name: AIRPORT_NAMES[i][1],
    x: c.x,
    z: c.z,
    elevation: Math.round(c.h),
    runwayHeading: normaliseHeading(c.heading),
  }));
}

let cachedSites: AirportSite[] | null = null;

export function airportSites(): AirportSite[] {
  if (!cachedSites) cachedSites = siteAirports();
  return cachedSites;
}

// ---------------------------------------------------------------------------
// Final terrain height (base terrain with airports levelled in)
// ---------------------------------------------------------------------------

/** Authoritative ground elevation in metres MSL at a world XZ position. */
export function terrainHeight(x: number, z: number): number {
  const base = baseHeight(x, z);
  const sites = airportSites();

  let h = base;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const dx = x - s.x;
    const dz = z - s.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > BLEND_RADIUS) continue;
    // 1 inside the apron, easing to 0 at the blend radius.
    const t = 1 - smoothstep(APRON_RADIUS, BLEND_RADIUS, d);
    h = h + (s.elevation - h) * t;
  }
  return h;
}

/** Surface normal, from central differences on `terrainHeight`. */
export function terrainNormal(x: number, z: number, eps = 4): [number, number, number] {
  const hl = terrainHeight(x - eps, z);
  const hr = terrainHeight(x + eps, z);
  const hd = terrainHeight(x, z - eps);
  const hu = terrainHeight(x, z + eps);
  const nx = hl - hr;
  const ny = 2 * eps;
  const nz = hd - hu;
  const inv = 1 / Math.hypot(nx, ny, nz);
  return [nx * inv, ny * inv, nz * inv];
}

/** 0 = flat, 1 = vertical. Used for rock/snow classification. */
export function terrainSlope(x: number, z: number): number {
  const n = terrainNormal(x, z, 12);
  return 1 - n[1];
}

// ---------------------------------------------------------------------------
// Pavement
// ---------------------------------------------------------------------------

/**
 * true if this point is asphalt. Runway, a taxiway stub running off the midpoint
 * and the apron square it leads to. Physics uses this for rolling friction and
 * the terrain shader uses it to lay down grey.
 */
export function isPaved(x: number, z: number): boolean {
  const sites = airportSites();
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const dx = x - s.x;
    const dz = z - s.z;
    if (Math.abs(dx) > 1400 || Math.abs(dz) > 1400) continue;

    // Rotate into runway-aligned space: u along the runway, v across it.
    const cos = Math.cos(s.runwayHeading);
    const sin = Math.sin(s.runwayHeading);
    const u = dx * sin - dz * cos;
    const v = dx * cos + dz * sin;

    if (Math.abs(u) <= RUNWAY_LENGTH / 2 && Math.abs(v) <= RUNWAY_WIDTH / 2) return true;
    // Taxiway stub: from the runway midpoint, 120 m out to the apron.
    if (Math.abs(u) <= 12 && v > RUNWAY_WIDTH / 2 && v <= 140) return true;
    // Apron.
    if (Math.abs(u) <= 90 && v > 140 && v <= 250) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function normaliseHeading(a: number): number {
  const t = a % (Math.PI * 2);
  return t < 0 ? t + Math.PI * 2 : t;
}

/** Runway designator from a true heading, e.g. 0.5 rad -> "03". */
export function runwayDesignator(headingRad: number): string {
  const deg = (normaliseHeading(headingRad) * 180) / Math.PI;
  let n = Math.round(deg / 10);
  if (n === 0) n = 36;
  return String(n).padStart(2, '0');
}
