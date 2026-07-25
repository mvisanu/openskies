/**
 * The two scored exercises: a landing challenge and a ring race.
 *
 * Both are deliberately thin — they observe the aircraft state and the world,
 * and never write to either. The only thing they own is their own scenery.
 */

import * as THREE from 'three';
import type { Airport, AircraftState, GameMode, Runway } from '../core/types';
import { MS_TO_FPM, M_TO_FT, KT_TO_MS, clamp } from '../core/units';
import { emit } from '../core/events';
import { runwayRelativePosition } from '../world/airports';

export interface SpawnPose {
  position: THREE.Vector3;
  heading: number;
  speed: number;
  onGround: boolean;
  pitch?: number;
  /** Configuration the challenge wants you to start with. */
  flapDetent?: number;
  gearDown?: boolean;
  throttle?: number;
}

export interface LandingScore {
  total: number;
  verticalSpeedFpm: number;
  centrelineOffset: number;
  distanceFromThreshold: number;
  detail: string;
}

/** Three statute miles out, the standard place to be told "you're on your own". */
const FINAL_DISTANCE = 4828;
const FINAL_ALTITUDE_AGL = 274; // ~900 ft, a 3.2 degree slope from 3 miles

// ---------------------------------------------------------------------------
// Landing challenge
// ---------------------------------------------------------------------------

export class LandingChallenge {
  private runway: Runway | null = null;
  private scored = false;

  /** Put the aircraft on a stabilised 3-mile final for `runway`. */
  arm(airport: Airport, runway: Runway, groundElevation: number): SpawnPose {
    this.runway = runway;
    this.scored = false;

    // Back up the runway centreline from the threshold, into the approach.
    const fx = Math.sin(runway.heading);
    const fz = -Math.cos(runway.heading);
    const position = new THREE.Vector3(
      runway.threshold.x - fx * FINAL_DISTANCE,
      groundElevation + FINAL_ALTITUDE_AGL,
      runway.threshold.z - fz * FINAL_DISTANCE,
    );

    return {
      position,
      heading: runway.heading,
      speed: 75 * KT_TO_MS, // on approach speed, not cruise
      onGround: false,
      pitch: 0,
      flapDetent: 2,
      gearDown: true,
      throttle: 0.35,
    };
  }

  get armed(): boolean {
    return this.runway !== null && !this.scored;
  }

  /**
   * Called on the touchdown event. Scores the arrival out of 100: how gently it
   * touched, how close to the centreline, and how close to the aiming point.
   * A greaser on the numbers is worth the same as one 300 m long — the touchdown
   * zone is a zone, not a spot — so the distance term has a flat-bottomed well.
   */
  score(state: AircraftState): LandingScore | null {
    if (!this.runway || this.scored) return null;

    const rel = runwayRelativePosition(this.runway, state.position);
    // Ignore arrivals nowhere near this runway; the pilot landed somewhere else.
    if (rel.alongTrack < -200 || rel.alongTrack > this.runway.length + 200) return null;
    if (Math.abs(rel.centrelineOffset) > 120) return null;

    this.scored = true;

    const fpm = Math.abs(state.touchdownVerticalSpeed * MS_TO_FPM);
    const offset = Math.abs(rel.centrelineOffset);
    const distance = rel.alongTrack;

    // Under 100 fpm is a greaser; 600 fpm is the airframe limit and scores zero.
    const softness = clamp(1 - (fpm - 100) / 500, 0, 1);
    // On the centreline is perfect; a wingspan off the side scores zero.
    const accuracy = clamp(1 - offset / 11, 0, 1);
    // The touchdown zone runs 150-450 m past the threshold.
    const inZone =
      distance < 150 ? clamp(distance / 150, 0, 1) : distance <= 450 ? 1 : clamp(1 - (distance - 450) / 400, 0, 1);

    const total = Math.round(softness * 50 + accuracy * 30 + inZone * 20);

    return {
      total,
      verticalSpeedFpm: Math.round(fpm),
      centrelineOffset: offset,
      distanceFromThreshold: distance,
      detail: `${Math.round(fpm)} fpm, ${offset.toFixed(1)} m off centre, ${Math.round(distance)} m in`,
    };
  }

  reset(): void {
    this.scored = false;
  }
}

// ---------------------------------------------------------------------------
// Ring race
// ---------------------------------------------------------------------------

const RING_COUNT = 10;
const RING_RADIUS = 55;
const RING_SPACING = 1600;

interface Ring {
  mesh: THREE.Mesh;
  centre: THREE.Vector3;
  /** Unit vector the pilot should be travelling when passing through. */
  normal: THREE.Vector3;
  passed: boolean;
}

export class RingRace {
  private group = new THREE.Group();
  private rings: Ring[] = [];
  private scene: THREE.Scene;
  private geometry: THREE.TorusGeometry;
  private pendingMat: THREE.MeshBasicMaterial;
  private activeMat: THREE.MeshBasicMaterial;
  private clearedMat: THREE.MeshBasicMaterial;

  private readonly prevPos = new THREE.Vector3();
  private readonly toRing = new THREE.Vector3();
  private readonly hit = new THREE.Vector3();

  private nextIndex = 0;
  private running = false;
  private startTime = 0;
  private elapsed = 0;
  private havePrev = false;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ring-race';
    this.group.visible = false;
    scene.add(this.group);

    this.geometry = new THREE.TorusGeometry(RING_RADIUS, 2.4, 8, 40);
    // Sectional-chart magenta for the ring you are being asked to fly through,
    // dimmed for the ones queued behind it, green once it is behind you.
    this.activeMat = new THREE.MeshBasicMaterial({ color: 0xe255a0, fog: false });
    this.pendingMat = new THREE.MeshBasicMaterial({ color: 0x8e3565, fog: false, transparent: true, opacity: 0.55 });
    this.clearedMat = new THREE.MeshBasicMaterial({ color: 0x47d68c, fog: false, transparent: true, opacity: 0.3 });
  }

  /**
   * Lay a course out ahead of the airport: a gentle S with altitude changes, so
   * it takes turning and climbing rather than one long straight line.
   */
  build(airport: Airport, runway: Runway, heightAt: (x: number, z: number) => number): SpawnPose {
    this.clear();

    const fx = Math.sin(runway.heading);
    const fz = -Math.cos(runway.heading);
    const rx = Math.cos(runway.heading);
    const rz = Math.sin(runway.heading);

    let x = runway.threshold.x + fx * 2500;
    let z = runway.threshold.z + fz * 2500;
    let bearing = runway.heading;

    for (let i = 0; i < RING_COUNT; i++) {
      // Alternating turns of increasing bite, so the course reads as a course.
      const turn = Math.sin(i * 1.1) * 0.42;
      bearing += turn;

      const dx = Math.sin(bearing);
      const dz = -Math.cos(bearing);
      x += dx * RING_SPACING;
      z += dz * RING_SPACING;

      const ground = heightAt(x, z);
      const y = Math.max(ground + 180, airport.elevation + 240 + Math.sin(i * 0.9) * 160);

      const centre = new THREE.Vector3(x, y, z);
      const normal = new THREE.Vector3(dx, 0, dz).normalize();

      const mesh = new THREE.Mesh(this.geometry, i === 0 ? this.activeMat : this.pendingMat);
      mesh.position.copy(centre);
      // A torus lies in its own XY plane, so face it down the direction of travel.
      mesh.lookAt(centre.clone().add(normal));
      this.group.add(mesh);

      this.rings.push({ mesh, centre, normal, passed: false });
    }

    // Unused, but keeps the axis vectors honest if the course shape is changed.
    void rx;
    void rz;

    this.group.visible = true;
    this.nextIndex = 0;
    this.running = false;
    this.elapsed = 0;
    this.havePrev = false;

    return {
      position: new THREE.Vector3(
        runway.threshold.x + fx * 300,
        airport.elevation + 1.4,
        runway.threshold.z + fz * 300,
      ),
      heading: runway.heading,
      speed: 0,
      onGround: true,
      throttle: 0,
    };
  }

  get active(): boolean {
    return this.rings.length > 0;
  }

  get timeSeconds(): number {
    return this.elapsed;
  }

  get progress(): { passed: number; total: number } {
    return { passed: this.nextIndex, total: this.rings.length };
  }

  /**
   * Detect a pass by testing whether the aircraft crossed the ring's plane
   * between the previous frame and this one, and whether the crossing point
   * landed inside the hoop. Testing the swept segment rather than proximity is
   * what stops a fast aircraft tunnelling straight through at 120 kt.
   */
  update(state: AircraftState, dt: number): void {
    if (!this.rings.length) return;

    if (!this.havePrev) {
      this.prevPos.copy(state.position);
      this.havePrev = true;
      return;
    }

    if (this.running) this.elapsed += dt;

    const ring = this.rings[this.nextIndex];
    if (ring) {
      this.toRing.copy(this.prevPos).sub(ring.centre);
      const before = this.toRing.dot(ring.normal);
      this.toRing.copy(state.position).sub(ring.centre);
      const after = this.toRing.dot(ring.normal);

      if (before < 0 && after >= 0) {
        // Interpolate to the exact plane crossing, then measure how far off centre.
        const t = before / (before - after);
        this.hit.copy(state.position).sub(this.prevPos).multiplyScalar(t).add(this.prevPos);
        if (this.hit.distanceTo(ring.centre) <= RING_RADIUS) {
          ring.passed = true;
          ring.mesh.material = this.clearedMat;
          this.nextIndex++;
          if (!this.running) {
            this.running = true;
            this.elapsed = 0;
          }
          const next = this.rings[this.nextIndex];
          if (next) next.mesh.material = this.activeMat;
          emit('challenge:ring', { index: this.nextIndex, total: this.rings.length });

          if (this.nextIndex >= this.rings.length) {
            this.running = false;
            emit('challenge:complete', {
              mode: 'ring-race',
              score: this.elapsed,
              detail: `${this.elapsed.toFixed(1)} s`,
            });
          }
        }
      }
    }

    this.prevPos.copy(state.position);
  }

  clear(): void {
    for (const r of this.rings) this.group.remove(r.mesh);
    this.rings.length = 0;
    this.group.visible = false;
    this.nextIndex = 0;
    this.running = false;
    this.elapsed = 0;
    this.havePrev = false;
  }

  dispose(): void {
    this.clear();
    this.scene.remove(this.group);
    this.geometry.dispose();
    this.activeMat.dispose();
    this.pendingMat.dispose();
    this.clearedMat.dispose();
  }
}

// ---------------------------------------------------------------------------
// Shared spawn helpers
// ---------------------------------------------------------------------------

/** Sitting on the numbers, lined up, brakes off, engine at idle. */
export function runwaySpawn(airport: Airport, runway: Runway, heightAt: (x: number, z: number) => number): SpawnPose {
  const fx = Math.sin(runway.heading);
  const fz = -Math.cos(runway.heading);
  const x = runway.threshold.x + fx * 90;
  const z = runway.threshold.z + fz * 90;
  return {
    position: new THREE.Vector3(x, heightAt(x, z) + 1.35, z),
    heading: runway.heading,
    speed: 0,
    onGround: true,
    throttle: 0,
    flapDetent: 0,
    gearDown: true,
  };
}

/** Airborne start: 3,000 ft, 100 kt, trimmed, pointed down the primary runway. */
export function airborneSpawn(airport: Airport, altitudeFt: number, speedKt: number): SpawnPose {
  const runway = airport.runways[0];
  const heading = runway ? runway.heading : 0;
  return {
    position: new THREE.Vector3(airport.position.x, altitudeFt / M_TO_FT, airport.position.z),
    heading,
    speed: speedKt * KT_TO_MS,
    onGround: false,
    pitch: 0,
    throttle: 0.62,
    flapDetent: 0,
    gearDown: true,
  };
}

export function scoreKeyFor(mode: GameMode): string {
  return mode === 'landing-challenge' ? 'landing' : mode === 'ring-race' ? 'ring-race' : 'free';
}
