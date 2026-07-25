/**
 * World facade: owns every scenery subsystem and drives them from one update.
 *
 * main.ts talks to this and to nothing underneath it, apart from reading
 * `terrain` as the TerrainSampler for physics and `airports` for spawn points and
 * landing scoring.
 */

import * as THREE from 'three';
import type { Settings } from '../core/types';
import { Airports } from './airports';
import { Clouds } from './clouds';
import { Sky } from './sky';
import { Terrain } from './terrain';
import { Trees } from './trees';
import { Water } from './water';
import { WindField } from './wind';

/** Fog starts this fraction of the way out and is opaque at the draw distance. */
const FOG_NEAR_FRACTION = 0.28;
const FOG_FAR_FRACTION = 0.99;

export class World {
  readonly terrain: Terrain;
  readonly sky: Sky;
  readonly airports: Airports;
  readonly wind: WindField;
  readonly water: Water;
  readonly clouds: Clouds;
  readonly trees: Trees;

  private scene: THREE.Scene;
  private fog: THREE.Fog;
  private elapsed = 0;
  private timeOfDay: number;

  private readonly shadeColor = new THREE.Color();

  constructor(scene: THREE.Scene, settings: Settings) {
    this.scene = scene;
    this.timeOfDay = settings.timeOfDay;

    this.wind = new WindField(settings);
    this.sky = new Sky(scene, settings.shadows);
    this.sky.setTimeOfDay(settings.timeOfDay);

    this.terrain = new Terrain(scene, settings);
    this.water = new Water(scene, settings.drawDistance);
    this.clouds = new Clouds(scene, settings);
    this.trees = new Trees(scene, settings);
    this.airports = new Airports(scene);

    // Fog is created before anything renders, so no material needs recompiling.
    this.fog = new THREE.Fog(
      this.sky.state.fogColor.getHex(),
      settings.drawDistance * FOG_NEAR_FRACTION,
      settings.drawDistance * FOG_FAR_FRACTION,
    );
    scene.fog = this.fog;
    this.syncAtmosphere(settings);
    this.airports.updateWind(this.wind.current);
  }

  update(dt: number, cameraPos: THREE.Vector3, aircraftPos: THREE.Vector3, settings: Settings): void {
    this.elapsed += dt;

    if (settings.timeOfDay !== this.timeOfDay) {
      this.timeOfDay = settings.timeOfDay;
      this.sky.setTimeOfDay(settings.timeOfDay);
      this.syncAtmosphere(settings);
    }

    this.wind.update(dt);
    this.sky.update(dt, cameraPos);
    this.terrain.update(cameraPos, settings);
    this.water.update(this.elapsed, cameraPos, this.sky.state.sunDirection);
    this.clouds.update(dt, cameraPos, this.wind.current, settings);
    this.trees.update(cameraPos, settings);
    this.airports.updateWind(this.wind.current);
    this.airports.update(aircraftPos);
  }

  applySettings(settings: Settings): void {
    this.wind.applySettings(settings);
    this.sky.setShadows(settings.shadows);
    this.sky.setTimeOfDay(settings.timeOfDay);
    this.timeOfDay = settings.timeOfDay;
    this.water.setDrawDistance(settings.drawDistance);
    this.clouds.applySettings(settings);
    this.syncAtmosphere(settings);
    // Terrain and trees pick their own changes up from the next update().
  }

  /** Keeps fog, water tint and cloud shading agreeing with the current sky. */
  private syncAtmosphere(settings: Settings): void {
    const state = this.sky.state;
    this.fog.color.copy(state.fogColor);
    this.fog.near = settings.drawDistance * FOG_NEAR_FRACTION;
    this.fog.far = settings.drawDistance * FOG_FAR_FRACTION;

    this.water.setSkyColor(state.horizonColor);
    this.water.setSunColor(this.sky.sunLight.color);

    // Cloud undersides pick up the horizon, cooled and darkened.
    this.shadeColor.copy(state.horizonColor).multiplyScalar(0.55);
    this.clouds.setLighting(this.sky.sunLight.color, this.shadeColor);
  }

  dispose(): void {
    this.airports.dispose();
    this.trees.dispose();
    this.clouds.dispose();
    this.water.dispose();
    this.terrain.dispose();
    this.sky.dispose();
    this.scene.fog = null;
  }
}
