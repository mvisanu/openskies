/**
 * Instanced low-poly conifers scattered over the forest band.
 *
 * Placement is a toroidal grid of cells around the camera: cell (cx, cz) always
 * maps to the same fixed block of instance slots, so as the camera moves a cell
 * is simply regenerated in place. No allocation, no free lists, no repacking —
 * and a hard ceiling on the instance count that quality presets can dial.
 *
 * The forest test mirrors terrain.worker.ts's classification: wet, low, shallow,
 * unpaved and above the waterline.
 */

import * as THREE from 'three';
import type { QualityPreset, Settings } from '../core/types';
import { mulberry32 } from './noise';
import { WORLD_SEED, isPaved, moistureAt, terrainHeight } from './heightfield';

const CELL = 160;
/** Trees stop at the same altitude the rock band takes over. */
const TREELINE = 1300;
const MIN_ALTITUDE = 6;
const MAX_SLOPE = 0.3;
/** Cells regenerated per frame — keeps the scatter off the frame budget. */
const CELL_BUDGET = 20;
const MAX_INSTANCES = 16000;

interface QualitySpec {
  /** Cells either side of the camera cell. */
  ringRadius: number;
  /** Trees per cell at treeDensity = 1. */
  perCell: number;
}

const QUALITY: Record<QualityPreset, QualitySpec> = {
  low: { ringRadius: 8, perCell: 14 },
  medium: { ringRadius: 12, perCell: 14 },
  high: { ringRadius: 15, perCell: 14 },
};

interface Cell {
  /** Chunk coords currently baked into this slot; NaN until first fill. */
  cx: number;
  cz: number;
  dirty: boolean;
}

export class Trees {
  private scene: THREE.Scene;
  private geometry: THREE.BufferGeometry;
  private material: THREE.MeshLambertMaterial;
  private mesh: THREE.InstancedMesh | null = null;

  private side = 0;
  private perCell = 0;
  private cells: Cell[] = [];
  private queue: number[] = [];
  private queueHead = 0;

  private quality: QualityPreset;
  private density: number;
  private shadows: boolean;
  private centreX = Number.NaN;
  private centreZ = Number.NaN;

  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  private readonly hidden = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly color = new THREE.Color();

  constructor(scene: THREE.Scene, settings: Settings) {
    this.scene = scene;
    this.quality = settings.quality;
    this.density = settings.treeDensity;
    this.shadows = settings.shadows;

    this.geometry = makeTreeGeometry();
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true, fog: true });
    this.rebuild();
  }

  update(cameraPos: THREE.Vector3, settings: Settings): void {
    if (settings.quality !== this.quality || settings.treeDensity !== this.density) {
      this.quality = settings.quality;
      this.density = settings.treeDensity;
      this.rebuild();
    }
    if (settings.shadows !== this.shadows) {
      this.shadows = settings.shadows;
      if (this.mesh) this.mesh.castShadow = this.shadows;
    }
    if (!this.mesh || this.perCell === 0) return;

    const cx = Math.floor(cameraPos.x / CELL);
    const cz = Math.floor(cameraPos.z / CELL);
    if (cx !== this.centreX || cz !== this.centreZ) {
      this.centreX = cx;
      this.centreZ = cz;
      this.markDirty();
    }

    this.processQueue();
  }

  /** Re-queues any slot whose cached cell no longer matches the desired ring. */
  private markDirty(): void {
    const half = (this.side - 1) / 2;
    this.queue.length = 0;
    this.queueHead = 0;
    for (let j = 0; j < this.side; j++) {
      for (let i = 0; i < this.side; i++) {
        const wantX = this.centreX - half + i;
        const wantZ = this.centreZ - half + j;
        // Toroidal mapping: which slot holds this cell is fixed by its coords.
        const slot = wrap(wantX, this.side) + wrap(wantZ, this.side) * this.side;
        const cell = this.cells[slot];
        if (cell.cx !== wantX || cell.cz !== wantZ) {
          cell.cx = wantX;
          cell.cz = wantZ;
          cell.dirty = true;
          this.queue.push(slot);
        }
      }
    }
    // Nearest cells first so the ground immediately around the aircraft fills in.
    this.queue.sort((a, b) => this.slotDistance(a) - this.slotDistance(b));
  }

  private slotDistance(slot: number): number {
    const cell = this.cells[slot];
    const dx = cell.cx - this.centreX;
    const dz = cell.cz - this.centreZ;
    return dx * dx + dz * dz;
  }

  private processQueue(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    let done = 0;
    let changed = false;
    while (this.queueHead < this.queue.length && done < CELL_BUDGET) {
      const slot = this.queue[this.queueHead++];
      const cell = this.cells[slot];
      if (cell.dirty) {
        this.fillCell(slot, cell);
        cell.dirty = false;
        changed = true;
        // Upload only the slice this cell owns. A bare `needsUpdate` re-sends the
        // whole instance buffer — a few hundred kB of matrices the GPU may still
        // be reading from the frame in flight, which stalls the driver hard
        // enough to show up as a dropped frame every time the camera crosses a
        // cell boundary. The toroidal layout makes each cell one contiguous run,
        // so the ranges are exact and three merges adjacent ones for us.
        const base = slot * this.perCell;
        mesh.instanceMatrix.addUpdateRange(base * 16, this.perCell * 16);
        if (mesh.instanceColor) mesh.instanceColor.addUpdateRange(base * 3, this.perCell * 3);
      }
      done++;
    }
    if (this.queueHead >= this.queue.length && this.queue.length > 0) {
      this.queue.length = 0;
      this.queueHead = 0;
    }
    if (changed) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private fillCell(slot: number, cell: Cell): void {
    const mesh = this.mesh;
    if (!mesh) return;

    // Deterministic per cell: the same patch of forest every time you fly over.
    const rand = mulberry32((WORLD_SEED ^ (Math.imul(cell.cx, 73856093) ^ Math.imul(cell.cz, 19349663))) >>> 0);
    const base = slot * this.perCell;
    let used = 0;

    for (let k = 0; k < this.perCell; k++) {
      const x = (cell.cx + rand()) * CELL;
      const z = (cell.cz + rand()) * CELL;
      const roll = rand();
      const sizeRoll = rand();
      const spinRoll = rand();

      // Cheapest rejections first.
      const moisture = moistureAt(x, z);
      if (moisture < 0.42) continue;
      if (roll > (moisture - 0.42) * 3.6) continue;

      const h = terrainHeight(x, z);
      if (h < MIN_ALTITUDE || h > TREELINE) continue;
      if (isPaved(x, z)) continue;

      // Slope from a two-tap forward difference — no allocation, same shape as
      // heightfield.terrainSlope.
      const eps = 12;
      const sx = h - terrainHeight(x + eps, z);
      const sz = h - terrainHeight(x, z + eps);
      const inv = 1 / Math.hypot(sx, eps, sz);
      if (1 - eps * inv > MAX_SLOPE) continue;

      const s = 0.75 + sizeRoll * 0.85;
      this.position.set(x, h, z);
      this.quaternion.setFromAxisAngle(UP, spinRoll * Math.PI * 2);
      this.scale.set(s, s * (0.85 + sizeRoll * 0.4), s);
      this.matrix.compose(this.position, this.quaternion, this.scale);
      mesh.setMatrixAt(base + used, this.matrix);

      // Drier ground gives yellower, sparser-looking trees.
      const tone = 0.78 + moisture * 0.32;
      this.color.setRGB(tone * (1.12 - moisture * 0.2), tone, tone * 0.86);
      mesh.setColorAt(base + used, this.color);
      used++;
    }

    for (let k = used; k < this.perCell; k++) mesh.setMatrixAt(base + k, this.hidden);
  }

  private rebuild(): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.mesh = null;
    }

    const spec = QUALITY[this.quality];
    this.side = spec.ringRadius * 2 + 1;
    this.perCell = Math.max(0, Math.round(spec.perCell * Math.min(1, Math.max(0, this.density))));

    // Trim the ring rather than the per-cell count if the cap would be exceeded:
    // sparse trees over a wide area read better than a dense island.
    while (this.perCell > 0 && this.side * this.side * this.perCell > MAX_INSTANCES && this.side > 5) {
      this.side -= 2;
    }
    const count = this.side * this.side * this.perCell;
    if (count === 0) {
      this.cells.length = 0;
      return;
    }

    const mesh = new THREE.InstancedMesh(this.geometry, this.material, count);
    mesh.name = 'trees';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = this.shadows;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    // Everything starts hidden; cells fill in over the next few frames.
    for (let i = 0; i < count; i++) mesh.setMatrixAt(i, this.hidden);
    this.color.setRGB(1, 1, 1);
    for (let i = 0; i < count; i++) mesh.setColorAt(i, this.color);
    // setColorAt creates the attribute with the default static usage; it is
    // rewritten cell by cell for the rest of the flight, so tell the driver.
    if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(mesh);
    this.mesh = mesh;

    this.cells.length = 0;
    for (let i = 0; i < this.side * this.side; i++) this.cells.push({ cx: Number.NaN, cz: Number.NaN, dirty: false });
    this.centreX = Number.NaN;
    this.centreZ = Number.NaN;
    this.queue.length = 0;
    this.queueHead = 0;
  }

  dispose(): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.mesh = null;
    }
    this.geometry.dispose();
    this.material.dispose();
  }
}

const UP = new THREE.Vector3(0, 1, 0);

function wrap(v: number, n: number): number {
  const m = v % n;
  return m < 0 ? m + n : m;
}

/**
 * One merged, flat-shaded conifer: a four-sided trunk and a five-sided cone.
 * 18 triangles, vertex-coloured, so the whole forest is a single draw call.
 */
function makeTreeGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];

  // Linear-space values: these land on roughly #544639 bark and #42513d needles
  // once the renderer converts to sRGB output.
  const TRUNK = [0.09, 0.062, 0.04];
  const FOLIAGE = [0.055, 0.085, 0.046];

  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    rgb: number[],
  ): void => {
    positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let i = 0; i < 3; i++) colors.push(rgb[0], rgb[1], rgb[2]);
  };

  // Trunk: 4 quads, no caps (the base is buried, the top is inside the cone).
  const tr = 0.42;
  const th = 3.0;
  for (let i = 0; i < 4; i++) {
    const a0 = (i / 4) * Math.PI * 2;
    const a1 = ((i + 1) / 4) * Math.PI * 2;
    const x0 = Math.cos(a0) * tr;
    const z0 = Math.sin(a0) * tr;
    const x1 = Math.cos(a1) * tr;
    const z1 = Math.sin(a1) * tr;
    pushTri(x0, 0, z0, x1, 0, z1, x1, th, z1, TRUNK);
    pushTri(x0, 0, z0, x1, th, z1, x0, th, z0, TRUNK);
  }

  // Foliage: a single cone with a closed base so it reads from below too.
  const fr = 2.7;
  const y0 = 2.2;
  const y1 = 10.4;
  const SEG = 5;
  for (let i = 0; i < SEG; i++) {
    const a0 = (i / SEG) * Math.PI * 2;
    const a1 = ((i + 1) / SEG) * Math.PI * 2;
    const x0 = Math.cos(a0) * fr;
    const z0 = Math.sin(a0) * fr;
    const x1 = Math.cos(a1) * fr;
    const z1 = Math.sin(a1) * fr;
    pushTri(x0, y0, z0, x1, y0, z1, 0, y1, 0, FOLIAGE);
    pushTri(x1, y0, z1, x0, y0, z0, 0, y0, 0, FOLIAGE);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}
