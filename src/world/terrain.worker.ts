/**
 * Terrain mesh generator — runs off the main thread.
 *
 * This module imports `heightfield.ts` directly and calls exactly the same pure
 * functions the main thread uses for ground collision. There is no second copy of
 * the noise here: if this file and the physics ever disagreed, the aircraft would
 * sink through the ground it can see.
 *
 * Protocol: one `TerrainChunkRequest` in, one `TerrainChunkResult` out, with the
 * three vertex buffers transferred rather than copied.
 */

import { SimplexNoise } from './noise';
import { WORLD_SEED, isPaved, moistureAt, smoothstep, terrainHeight } from './heightfield';

export interface TerrainChunkRequest {
  /** Correlates the reply with the requesting chunk; monotonically increasing. */
  id: number;
  /** Chunk coordinates on this LOD level's grid (world origin = cx * size). */
  cx: number;
  cz: number;
  /** Edge length of the chunk in metres. */
  size: number;
  /** Vertices per side of the surface grid. */
  resolution: number;
}

export interface TerrainChunkResult {
  id: number;
  /** xyz triples, local to the chunk centre in XZ; Y is absolute MSL. */
  positions: Float32Array;
  normals: Float32Array;
  /** Linear-space RGB triples, ready for a `vertexColors` material. */
  colors: Float32Array;
  minY: number;
  maxY: number;
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

/**
 * Colours are authored as sRGB hex (what the eye expects) but must be handed to
 * three.js in the linear working space, otherwise everything renders washed out.
 */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearPalette(hex: number): Float32Array {
  const out = new Float32Array(3);
  out[0] = srgbToLinear(((hex >> 16) & 255) / 255);
  out[1] = srgbToLinear(((hex >> 8) & 255) / 255);
  out[2] = srgbToLinear((hex & 255) / 255);
  return out;
}

// Deliberately desaturated: this is land seen from 3000 ft through a few km of
// atmosphere, not a games-console green.
const C_SEABED = linearPalette(0x1b2a33);
const C_SAND = linearPalette(0xc7b795);
const C_FOREST = linearPalette(0x46523a);
const C_GRASS = linearPalette(0x8c8a63);
const C_ROCK = linearPalette(0x776c60);
const C_SNOW = linearPalette(0xe8edf5); // near-white, cooled slightly so shadow reads blue
const C_ASPHALT = linearPalette(0x46464a);

const tint = new Float32Array(3);

function mix(a: Float32Array, b: Float32Array, t: number, out: Float32Array): Float32Array {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

/** Breaks up large flat bands so they do not read as flat-shaded plastic. */
const variationNoise = new SimplexNoise(WORLD_SEED + 3331);

/**
 * Altitude + slope + moisture classification with smoothstep cross-fades, so the
 * bands never show up as contour rings from the air.
 */
function classify(wx: number, wz: number, h: number, slope: number, pavedness: number, out: Float32Array): void {
  const moisture = moistureAt(wx, wz);

  // Lowland: wet -> forest, dry -> grassland.
  mix(C_GRASS, C_FOREST, smoothstep(0.4, 0.62, moisture), out);

  // Beach sand from the waterline up to ~14 m.
  mix(out, C_SAND, 1 - smoothstep(2, 14, h), out);

  // Seabed below the waterline.
  mix(out, C_SEABED, 1 - smoothstep(-9, 0.4, h), out);

  // Rock wherever it is steep, or simply high.
  const rockT = Math.max(smoothstep(0.24, 0.42, slope), smoothstep(1150, 1450, h));
  mix(out, C_ROCK, rockT, out);

  // Snow only settles high AND shallow — cliff faces stay bare rock.
  const snowT = smoothstep(1700, 1980, h) * (1 - smoothstep(0.3, 0.55, slope));
  mix(out, C_SNOW, snowT, out);

  // Two octaves of tint variation, damped on snow so it stays clean.
  const v =
    variationNoise.noise2D(wx * 0.0045, wz * 0.0045) * 0.05 +
    variationNoise.noise2D(wx * 0.00068, wz * 0.00068) * 0.075;
  const k = 1 + v * (1 - snowT * 0.6);
  out[0] *= k;
  out[1] *= k;
  out[2] *= k;

  if (pavedness > 0) mix(out, C_ASPHALT, pavedness, out);
}

/**
 * Soft pavement coverage 0..1. `isPaved` is a hard predicate, so we box-filter it
 * over a few metres to keep the asphalt edge from crawling with the LOD.
 */
function pavednessAt(x: number, z: number): number {
  let p = isPaved(x, z) ? 0.5 : 0;
  if (isPaved(x + 7, z)) p += 0.125;
  if (isPaved(x - 7, z)) p += 0.125;
  if (isPaved(x, z + 7)) p += 0.125;
  if (isPaved(x, z - 7)) p += 0.125;
  return p;
}

// ---------------------------------------------------------------------------
// Mesh build
// ---------------------------------------------------------------------------

/** Skirt depth for this chunk size — see terrain.ts for why skirts, not stitching. */
export function skirtDepthFor(size: number): number {
  return Math.min(1200, Math.max(30, size * 0.15));
}

/**
 * Border walk used for the skirt ring. terrain.ts builds the matching index
 * buffer and MUST enumerate the perimeter in this exact order:
 *   top row L->R, right column top->bottom, bottom row R->L, left column bottom->top.
 */
function borderVertex(res: number, k: number): number {
  const n = res - 1;
  if (k < res) return k; // top row, j = 0
  if (k < res + n) return (k - res + 1) * res + n; // right column
  if (k < res + 2 * n) return n * res + (n - (k - res - n) - 1); // bottom row, reversed
  return (n - (k - res - 2 * n) - 1) * res; // left column, reversed
}

function build(req: TerrainChunkRequest): TerrainChunkResult {
  const res = req.resolution;
  const size = req.size;
  const step = size / (res - 1);
  const half = size * 0.5;
  const originX = req.cx * size + half;
  const originZ = req.cz * size + half;

  const surfaceCount = res * res;
  const border = 4 * (res - 1);
  const total = surfaceCount + border;

  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const colors = new Float32Array(total * 3);

  // One extra ring of samples on every side so edge vertices get real central
  // differences instead of a one-sided guess (which would show as a dark seam).
  const ext = res + 2;
  const heights = new Float64Array(ext * ext);
  for (let j = 0; j < ext; j++) {
    const wz = originZ - half + (j - 1) * step;
    for (let i = 0; i < ext; i++) {
      heights[j * ext + i] = terrainHeight(originX - half + (i - 1) * step, wz);
    }
  }

  // Slope for the *colour* classification uses a fixed epsilon rather than the
  // chunk's own vertex spacing. If it scaled with the LOD, a mountain would
  // change colour band as you flew toward it and the ring joins would show.
  const SLOPE_EPS = 14;
  // Pavement is a few tens of metres across; below this LOD it cannot resolve and
  // the sampling is pure waste.
  const wantPavement = step < 64;

  let minY = Infinity;
  let maxY = -Infinity;
  const ny = 2 * step;

  for (let j = 0; j < res; j++) {
    const wz = originZ - half + j * step;
    const lz = -half + j * step;
    for (let i = 0; i < res; i++) {
      const wx = originX - half + i * step;
      const e = (j + 1) * ext + (i + 1);
      const h = heights[e];
      const v = j * res + i;
      const o = v * 3;

      positions[o] = -half + i * step;
      positions[o + 1] = h;
      positions[o + 2] = lz;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;

      // Mesh normal from the generated grid, so shading matches the geometry
      // that was actually built at this LOD.
      const nx = heights[e - 1] - heights[e + 1];
      const nz = heights[e - ext] - heights[e + ext];
      const inv = 1 / Math.hypot(nx, ny, nz);
      normals[o] = nx * inv;
      normals[o + 1] = ny * inv;
      normals[o + 2] = nz * inv;

      // LOD-stable slope for classification (forward differences, fixed eps).
      const sx = h - terrainHeight(wx + SLOPE_EPS, wz);
      const sz = h - terrainHeight(wx, wz + SLOPE_EPS);
      const sInv = 1 / Math.hypot(sx, SLOPE_EPS, sz);
      const slope = 1 - SLOPE_EPS * sInv;

      classify(wx, wz, h, slope, wantPavement ? pavednessAt(wx, wz) : 0, tint);
      colors[o] = tint[0];
      colors[o + 1] = tint[1];
      colors[o + 2] = tint[2];
    }
  }

  // Skirt: duplicate the perimeter and drop it. Cheap, and it hides the vertical
  // crack between LOD rings without any stitching geometry.
  const drop = skirtDepthFor(size);
  for (let k = 0; k < border; k++) {
    const src = borderVertex(res, k) * 3;
    const dst = (surfaceCount + k) * 3;
    positions[dst] = positions[src];
    positions[dst + 1] = positions[src + 1] - drop;
    positions[dst + 2] = positions[src + 2];
    normals[dst] = normals[src];
    normals[dst + 1] = normals[src + 1];
    normals[dst + 2] = normals[src + 2];
    colors[dst] = colors[src];
    colors[dst + 1] = colors[src + 1];
    colors[dst + 2] = colors[src + 2];
  }

  return { id: req.id, positions, normals, colors, minY, maxY };
}

// ---------------------------------------------------------------------------
// Worker plumbing
// ---------------------------------------------------------------------------

interface WorkerScope {
  addEventListener(type: 'message', listener: (ev: MessageEvent<TerrainChunkRequest>) => void): void;
  postMessage(message: TerrainChunkResult, transfer: Transferable[]): void;
}

const ctx = self as unknown as WorkerScope;

ctx.addEventListener('message', (ev) => {
  const result = build(ev.data);
  ctx.postMessage(result, [result.positions.buffer, result.normals.buffer, result.colors.buffer]);
});
