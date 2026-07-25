/**
 * Chunked terrain with a concentric-ring (geoclipmap style) LOD.
 *
 * Why rings and not a quadtree: every level is a fixed 4x4 block of same-size
 * chunks snapped to its own grid, and the block of level L always lands exactly on
 * the level L+1 chunk grid. That makes "is this coarse chunk fully covered by the
 * finer level?" an exact integer test — no partial overlaps, no cracks to stitch,
 * no rebalancing. Chunk count is constant per level so the worker load and the
 * draw-call budget are known ahead of time.
 *
 * Vertex resolution is constant per chunk, so doubling the chunk size per level
 * automatically halves the vertex density with distance. Level joins are covered
 * by a skirt hanging off each chunk edge (see terrain.worker.ts).
 */

import * as THREE from 'three';
import type { QualityPreset, Settings, TerrainSampler } from '../core/types';
import { isPaved as pavedAt, terrainHeight } from './heightfield';
import type { TerrainChunkRequest, TerrainChunkResult } from './terrain.worker';

/** Edge length of the finest LOD chunk, metres. */
const BASE_CHUNK = 1024;
/** Vertices per side. Distant rings get coarser for free via the doubling size. */
const RESOLUTION: Record<QualityPreset, number> = { low: 33, medium: 49, high: 65 };
/** Chunks per side in every level's block. Must stay even for the coverage test. */
const BLOCK = 4;
const MAX_JOBS_IN_FLIGHT = 4;
const MAX_UPLOADS_PER_FRAME = 2;
const MAX_LEVELS = 9;
/** Re-evaluate the chunk set only after the camera has moved this far. */
const REBUILD_EPSILON = BASE_CHUNK * 0.2;

interface Chunk {
  key: number;
  level: number;
  cx: number;
  cz: number;
  size: number;
  mesh: THREE.Mesh;
  /** Generation stamp for mark-and-sweep of the desired set. */
  stamp: number;
  ready: boolean;
  /** Job id if a worker is currently building this chunk, else 0. */
  jobId: number;
  /** Squared distance to the camera, used to order the dispatch queue. */
  priority: number;
}

function chunkKey(level: number, cx: number, cz: number): number {
  // Safe-integer packing: |cx|,|cz| never approach 32768 at these chunk sizes.
  return ((cx + 32768) * 65536 + (cz + 32768)) * MAX_LEVELS + level;
}

export class Terrain implements TerrainSampler {
  readonly group = new THREE.Group();

  private scene: THREE.Scene;
  private material: THREE.MeshLambertMaterial;
  private workers: Worker[] = [];
  private workerLoad: number[] = [];

  private resolution: number;
  private levels: number;
  private quality: QualityPreset;
  private drawDistance: number;
  private shadows: boolean;

  private vertexCount = 0;
  private index: THREE.BufferAttribute | null = null;

  private active = new Map<number, Chunk>();
  private jobs = new Map<number, Chunk>();
  private pending: Chunk[] = [];
  /** Flat scratch of (level, cx, cz, priority) for chunks to create this rebuild. */
  private missing: number[] = [];
  private inbox: TerrainChunkResult[] = [];
  private meshPool: THREE.Mesh[] = [];

  private nextJobId = 1;
  private stamp = 0;
  private lastRebuildX = Infinity;
  private lastRebuildZ = Infinity;
  private disposed = false;

  constructor(scene: THREE.Scene, settings: Settings) {
    this.scene = scene;
    this.quality = settings.quality;
    this.resolution = RESOLUTION[settings.quality];
    this.drawDistance = settings.drawDistance;
    this.levels = levelsFor(settings.drawDistance);
    this.shadows = settings.shadows;

    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, fog: true });

    this.group.name = 'terrain';
    this.group.matrixAutoUpdate = false;
    scene.add(this.group);

    this.buildIndex();
    this.spawnWorkers();
  }

  /** Far edge of guaranteed terrain coverage — match scene.fog to this. */
  get farDistance(): number {
    return this.drawDistance;
  }

  /** Chunks currently resident and drawn. Reported in the debug overlay. */
  get chunkCount(): number {
    return this.active.size;
  }

  // -------------------------------------------------------------------------
  // TerrainSampler — routed straight at the pure functions so physics and
  // visuals can never disagree.
  // -------------------------------------------------------------------------

  heightAt(x: number, z: number): number {
    return terrainHeight(x, z);
  }

  normalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    // Same central difference and epsilon as heightfield.terrainNormal, inlined
    // only to avoid the tuple allocation on every physics step.
    const eps = 4;
    const nx = terrainHeight(x - eps, z) - terrainHeight(x + eps, z);
    const ny = 2 * eps;
    const nz = terrainHeight(x, z - eps) - terrainHeight(x, z + eps);
    const inv = 1 / Math.hypot(nx, ny, nz);
    return out.set(nx * inv, ny * inv, nz * inv);
  }

  isPaved(x: number, z: number): boolean {
    return pavedAt(x, z);
  }

  // -------------------------------------------------------------------------
  // Frame update
  // -------------------------------------------------------------------------

  update(cameraPos: THREE.Vector3, settings: Settings): void {
    if (this.disposed) return;

    let force = false;
    if (settings.quality !== this.quality) {
      this.quality = settings.quality;
      this.setResolution(RESOLUTION[settings.quality]);
      force = true;
    }
    if (settings.drawDistance !== this.drawDistance) {
      this.drawDistance = settings.drawDistance;
      this.levels = levelsFor(settings.drawDistance);
      force = true;
    }
    if (settings.shadows !== this.shadows) {
      this.shadows = settings.shadows;
      this.applyShadowFlag();
    }

    const dx = cameraPos.x - this.lastRebuildX;
    const dz = cameraPos.z - this.lastRebuildZ;
    if (force || dx * dx + dz * dz > REBUILD_EPSILON * REBUILD_EPSILON) {
      this.lastRebuildX = cameraPos.x;
      this.lastRebuildZ = cameraPos.z;
      this.rebuildChunkSet(cameraPos);
    }

    this.drainInbox();
    this.dispatch();
  }

  /**
   * Mark-and-sweep the desired chunk set. Costs a few hundred integer ops and
   * only runs when the camera has actually moved a meaningful distance.
   *
   * Order matters: mark, then sweep, then create. Creating first would drain the
   * mesh pool before the outgoing chunks had returned theirs to it, and the pool
   * would ratchet up by a few meshes on every rebuild.
   */
  private rebuildChunkSet(cameraPos: THREE.Vector3): void {
    const stamp = ++this.stamp;
    this.pending.length = 0;
    this.missing.length = 0;

    for (let level = 0; level < this.levels; level++) {
      const size = BASE_CHUNK * (1 << level);
      const ax = cameraPos.x / size;
      const az = cameraPos.z / size;

      // Snap the block origin to an EVEN chunk index. That guarantees the block
      // (4 chunks) lines up with 2 whole chunks of the next level up, which is
      // what makes the coverage test below exact.
      const x0 = 2 * Math.round((ax - BLOCK / 2) / 2);
      const z0 = 2 * Math.round((az - BLOCK / 2) / 2);

      // The level below covers exactly these two chunk indices per axis.
      const covX = Math.round(ax) - 1;
      const covZ = Math.round(az) - 1;

      for (let jz = 0; jz < BLOCK; jz++) {
        const cz = z0 + jz;
        const coveredZ = level > 0 && (cz === covZ || cz === covZ + 1);
        for (let ix = 0; ix < BLOCK; ix++) {
          const cx = x0 + ix;
          if (coveredZ && level > 0 && (cx === covX || cx === covX + 1)) continue;

          const key = chunkKey(level, cx, cz);
          const existing = this.active.get(key);
          const ddx = cx * size + size * 0.5 - cameraPos.x;
          const ddz = cz * size + size * 0.5 - cameraPos.z;
          const dist = ddx * ddx + ddz * ddz;

          if (existing) {
            existing.stamp = stamp;
            existing.priority = dist;
            if (!existing.ready && existing.jobId === 0) this.pending.push(existing);
            continue;
          }

          this.missing.push(level, cx, cz, dist);
        }
      }
    }

    // Sweep anything that fell out of the set, returning meshes to the pool.
    for (const chunk of this.active.values()) {
      if (chunk.stamp !== stamp) this.release(chunk);
    }

    for (let i = 0; i < this.missing.length; i += 4) {
      const level = this.missing[i];
      const cx = this.missing[i + 1];
      const cz = this.missing[i + 2];
      const chunk: Chunk = {
        key: chunkKey(level, cx, cz),
        level,
        cx,
        cz,
        size: BASE_CHUNK * (1 << level),
        mesh: this.acquireMesh(),
        stamp,
        ready: false,
        jobId: 0,
        priority: this.missing[i + 3],
      };
      this.active.set(chunk.key, chunk);
      this.pending.push(chunk);
    }

    // Nearest first: the ground under the aircraft matters more than the horizon.
    this.pending.sort(comparePriority);
  }

  private dispatch(): void {
    if (this.workers.length === 0) return;
    while (this.pending.length > 0 && this.jobs.size < MAX_JOBS_IN_FLIGHT) {
      const chunk = this.pending.shift();
      if (!chunk || chunk.ready || chunk.jobId !== 0) continue;
      if (!this.active.has(chunk.key)) continue;

      const id = this.nextJobId++;
      chunk.jobId = id;
      this.jobs.set(id, chunk);

      // Least-loaded worker.
      let w = 0;
      for (let i = 1; i < this.workers.length; i++) if (this.workerLoad[i] < this.workerLoad[w]) w = i;
      this.workerLoad[w]++;

      const req: TerrainChunkRequest = {
        id,
        cx: chunk.cx,
        cz: chunk.cz,
        size: chunk.size,
        resolution: this.resolution,
      };
      this.workers[w].postMessage(req);
    }
  }

  /** Upload at most a couple of meshes per frame — a full ring at once hitches. */
  private drainInbox(): void {
    let uploads = 0;
    while (this.inbox.length > 0 && uploads < MAX_UPLOADS_PER_FRAME) {
      const result = this.inbox.shift();
      if (!result) break;
      const chunk = this.jobs.get(result.id);
      this.jobs.delete(result.id);
      // Stale: the chunk was swept, or the resolution changed under us.
      if (!chunk || !this.active.has(chunk.key)) continue;
      if (result.positions.length !== this.vertexCount * 3) continue;
      chunk.jobId = 0;
      this.upload(chunk, result);
      uploads++;
    }
  }

  private upload(chunk: Chunk, result: TerrainChunkResult): void {
    const geometry = chunk.mesh.geometry;
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    const normal = geometry.getAttribute('normal') as THREE.BufferAttribute;
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;

    (position.array as Float32Array).set(result.positions);
    (normal.array as Float32Array).set(result.normals);
    (color.array as Float32Array).set(result.colors);
    position.needsUpdate = true;
    normal.needsUpdate = true;
    color.needsUpdate = true;

    // Bounds are computed here rather than by computeBoundingSphere(), which
    // would walk every vertex again on the main thread.
    const drop = skirtDepth(chunk.size);
    const lo = result.minY - drop;
    const hi = result.maxY;
    const sphere = geometry.boundingSphere as THREE.Sphere;
    sphere.center.set(0, (lo + hi) * 0.5, 0);
    sphere.radius = Math.hypot(chunk.size * 0.7072, (hi - lo) * 0.5);

    chunk.mesh.position.set(chunk.cx * chunk.size + chunk.size * 0.5, 0, chunk.cz * chunk.size + chunk.size * 0.5);
    chunk.mesh.updateMatrix();
    chunk.mesh.visible = true;
    chunk.ready = true;
  }

  private release(chunk: Chunk): void {
    this.active.delete(chunk.key);
    if (chunk.jobId !== 0) this.jobs.delete(chunk.jobId);
    chunk.mesh.visible = false;
    chunk.ready = false;
    chunk.jobId = 0;
    this.meshPool.push(chunk.mesh);
  }

  // -------------------------------------------------------------------------
  // Geometry pooling
  // -------------------------------------------------------------------------

  private acquireMesh(): THREE.Mesh {
    const pooled = this.meshPool.pop();
    if (pooled) {
      pooled.visible = false;
      return pooled;
    }

    // Dynamic usage, not the default static: a pooled chunk geometry is rewritten
    // in full every time it is recycled into a new location, and a STATIC_DRAW
    // buffer being re-specified is the one pattern drivers refuse to pipeline.
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', dynamicAttribute(this.vertexCount * 3));
    geometry.setAttribute('normal', dynamicAttribute(this.vertexCount * 3));
    geometry.setAttribute('color', dynamicAttribute(this.vertexCount * 3));
    geometry.setIndex(this.index);
    geometry.boundingSphere = new THREE.Sphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = this.shadows;
    mesh.visible = false;
    this.group.add(mesh);
    return mesh;
  }

  /**
   * Index buffer for the surface grid plus the skirt ring. Identical for every
   * chunk at a given resolution, so one attribute is shared by all geometries.
   */
  private buildIndex(): void {
    const res = this.resolution;
    const n = res - 1;
    const surfaceCount = res * res;
    const border = 4 * n;
    this.vertexCount = surfaceCount + border;

    const triangles = n * n * 2 + border * 2;
    const array = this.vertexCount > 65535 ? new Uint32Array(triangles * 3) : new Uint16Array(triangles * 3);

    let p = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * res + i;
        const b = a + 1;
        const c = a + res;
        const d = c + 1;
        // Wound so the face normal comes out +Y.
        array[p++] = a;
        array[p++] = c;
        array[p++] = b;
        array[p++] = b;
        array[p++] = c;
        array[p++] = d;
      }
    }

    // Skirt quads, outward facing. Perimeter order must match terrain.worker.ts.
    for (let k = 0; k < border; k++) {
      const k1 = (k + 1) % border;
      const b0 = borderVertex(res, k);
      const b1 = borderVertex(res, k1);
      const s0 = surfaceCount + k;
      const s1 = surfaceCount + k1;
      array[p++] = b0;
      array[p++] = b1;
      array[p++] = s0;
      array[p++] = b1;
      array[p++] = s1;
      array[p++] = s0;
    }

    this.index = new THREE.BufferAttribute(array, 1);
  }

  private setResolution(resolution: number): void {
    if (resolution === this.resolution) return;
    this.resolution = resolution;

    // Everything in flight is now the wrong size; drop it all and start over.
    this.jobs.clear();
    this.inbox.length = 0;
    this.pending.length = 0;
    for (const chunk of this.active.values()) {
      this.group.remove(chunk.mesh);
      chunk.mesh.geometry.dispose();
    }
    this.active.clear();
    for (const mesh of this.meshPool) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
    }
    this.meshPool.length = 0;

    this.buildIndex();
    this.lastRebuildX = Infinity;
    this.lastRebuildZ = Infinity;
  }

  private applyShadowFlag(): void {
    for (const chunk of this.active.values()) chunk.mesh.receiveShadow = this.shadows;
    for (const mesh of this.meshPool) mesh.receiveShadow = this.shadows;
  }

  private spawnWorkers(): void {
    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    const count = Math.max(1, Math.min(3, hw - 1));
    for (let i = 0; i < count; i++) {
      const worker = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
      const slot = i;
      worker.onmessage = (ev: MessageEvent<TerrainChunkResult>) => {
        this.workerLoad[slot]--;
        this.inbox.push(ev.data);
      };
      this.workers.push(worker);
      this.workerLoad.push(0);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    this.workerLoad.length = 0;

    for (const chunk of this.active.values()) chunk.mesh.geometry.dispose();
    for (const mesh of this.meshPool) mesh.geometry.dispose();
    this.active.clear();
    this.meshPool.length = 0;
    this.jobs.clear();
    this.inbox.length = 0;
    this.pending.length = 0;

    this.group.clear();
    this.scene.remove(this.group);
    this.material.dispose();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function comparePriority(a: Chunk, b: Chunk): number {
  return a.priority - b.priority;
}

function dynamicAttribute(length: number): THREE.BufferAttribute {
  const attribute = new THREE.BufferAttribute(new Float32Array(length), 3);
  attribute.setUsage(THREE.DynamicDrawUsage);
  return attribute;
}

/**
 * Smallest number of rings whose top-level chunk size reaches the draw distance.
 * The block snapping guarantees at least one full top-level chunk of coverage in
 * every direction, so this is the conservative bound.
 */
function levelsFor(drawDistance: number): number {
  let levels = 1;
  while (levels < MAX_LEVELS && BASE_CHUNK * (1 << (levels - 1)) < drawDistance) levels++;
  return levels;
}

/** Mirrors terrain.worker.ts skirtDepthFor — kept in sync for the bounding sphere. */
function skirtDepth(size: number): number {
  return Math.min(1200, Math.max(30, size * 0.15));
}

/** Mirrors terrain.worker.ts borderVertex — the two must enumerate identically. */
function borderVertex(res: number, k: number): number {
  const n = res - 1;
  if (k < res) return k;
  if (k < res + n) return (k - res + 1) * res + n;
  if (k < res + 2 * n) return n * res + (n - (k - res - n) - 1);
  return (n - (k - res - 2 * n) - 1) * res;
}
