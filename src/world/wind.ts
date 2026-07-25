/**
 * Wind field.
 *
 * `current` is a single stable object mutated in place — the physics step reads
 * it every iteration and must never chase a new allocation. Direction and speed
 * wander slowly around the configured steady value so the windsock breathes and
 * long finals are not perfectly repeatable; turbulence intensity passes straight
 * through from settings for the gust model to consume.
 */

import type { Settings, Wind } from '../core/types';
import { DEG, KT_TO_MS, clamp, damp, wrap2Pi, wrapPi } from '../core/units';
import { SimplexNoise } from './noise';
import { WORLD_SEED } from './heightfield';

/** Peak wander either side of the steady direction, radians. */
const DIRECTION_WANDER = 14 * DEG;
/** Peak wander as a fraction of the steady speed. */
const SPEED_WANDER = 0.22;
/** How fast the wander pattern evolves, in noise units per second. */
const WANDER_RATE = 0.035;

export class WindField {
  readonly current: Wind = { directionFrom: 0, speed: 0, turbulence: 0 };

  private steadyDirection = 0;
  private steadySpeed = 0;
  private time = 0;
  private noise = new SimplexNoise(WORLD_SEED + 8123);

  constructor(settings: Settings) {
    this.applySettings(settings);
    // Start on the steady value rather than easing in from zero.
    this.current.directionFrom = this.steadyDirection;
    this.current.speed = this.steadySpeed;
  }

  applySettings(settings: Settings): void {
    this.steadyDirection = wrap2Pi(settings.windDirectionDeg * DEG);
    this.steadySpeed = Math.max(0, settings.windSpeedKt * KT_TO_MS);
    this.current.turbulence = clamp(settings.turbulence, 0, 1);
  }

  update(dt: number): void {
    this.time += dt;
    const t = this.time * WANDER_RATE;

    // Two decorrelated noise walks: one for backing/veering, one for gust factor.
    const dirOffset = this.noise.fbm(t, 0.37, 2) * DIRECTION_WANDER;
    const speedOffset = this.noise.fbm(0.91, t, 2) * SPEED_WANDER;

    const targetDirection = this.steadyDirection + dirOffset;
    const targetSpeed = Math.max(0, this.steadySpeed * (1 + speedOffset));

    // Damp toward the target through the shortest angular path so the wind never
    // spins the long way round when the wander crosses north.
    const delta = wrapPi(targetDirection - this.current.directionFrom);
    this.current.directionFrom = wrap2Pi(this.current.directionFrom + delta * (1 - Math.exp(-1.2 * dt)));
    this.current.speed = damp(this.current.speed, targetSpeed, 0.9, dt);
  }
}
