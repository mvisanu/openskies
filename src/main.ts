/**
 * OpenSkies — entry point and the loop that ties every module together.
 *
 * The shape of the frame, and the one rule that matters:
 *
 *   Physics runs at a FIXED 120 Hz on an accumulator. It never sees the render
 *   delta. Render reads the aircraft's previous and current pose and
 *   interpolates between them by whatever fraction of a step is left over.
 *   Everything else — cameras, instruments, audio, scenery — reads the
 *   aircraft state; nothing but Aircraft.step writes to it.
 */

import * as THREE from 'three';

import './styles/tokens.css';
import './styles/ui.css';
import './instruments/instruments.css';

import { Aircraft } from './aircraft/aircraft';
import { CESSNA_172 } from './aircraft/c172';
import { InputManager } from './aircraft/input';
import { createAircraftParts, updateModel, type AircraftModelParts } from './aircraft/model';
import { AudioEngine } from './audio/audio';
import { CameraRig } from './cameras/cameraRig';
import {
  LandingChallenge,
  RingRace,
  airborneSpawn,
  runwaySpawn,
  scoreKeyFor,
  type SpawnPose,
} from './challenges/challenges';
import { emit, on } from './core/events';
import type { Airport, GameMode, Runway, Settings, SpawnRequest } from './core/types';
import { MS_TO_KT, M_TO_FT, clamp } from './core/units';
import { Hud } from './instruments/hud';
import { Panel } from './instruments/panel';
import type { DebugStats } from './ui/debugOverlay';
import { loadBestScore, saveBestScore } from './ui/storage';
import { UiManager } from './ui/ui';
import { World } from './world/world';

/** 120 Hz. Decoupled from the display refresh rate by construction. */
const PHYSICS_HZ = 120;
const FIXED_DT = 1 / PHYSICS_HZ;
/** Never try to catch up more than this much wall time in one frame. */
const MAX_FRAME_TIME = 0.25;

const CRASH_RESET_DELAY = 2.6;

class Game {
  private readonly app: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;

  private readonly aircraft = new Aircraft(CESSNA_172);
  private readonly parts: AircraftModelParts;
  private readonly world: World;
  private readonly rig: CameraRig;
  private readonly input: InputManager;
  private readonly audio = new AudioEngine();
  private readonly panel: Panel;
  private readonly hud: Hud;
  private readonly ui: UiManager;

  private readonly landing = new LandingChallenge();
  private readonly ringRace: RingRace;

  private settings: Settings;
  private mode: GameMode = 'free';
  private lastSpawn: SpawnPose | null = null;
  private lastSpawnRequest: SpawnRequest | null = null;

  private running = false;
  private paused = true;
  private accumulator = 0;
  private lastTime = 0;
  private elapsed = 0;
  private crashTimer = 0;

  // --- render interpolation ---
  private readonly prevPosition = new THREE.Vector3();
  private readonly prevQuaternion = new THREE.Quaternion();
  private readonly renderPosition = new THREE.Vector3();
  private readonly renderQuaternion = new THREE.Quaternion();

  // --- frame statistics ---
  private readonly frameTimes = new Float32Array(120);
  private frameIndex = 0;
  private frameCount = 0;
  private physicsMs = 0;
  private physicsSteps = 0;
  private readonly stats: DebugStats = {
    fps: 0,
    fps1Low: 0,
    frameMs: 0,
    physicsMs: 0,
    physicsSteps: 0,
    drawCalls: 0,
    triangles: 0,
    chunks: 0,
  };

  private readonly teardown: Array<() => void> = [];
  private readonly onResize = () => this.resize();

  constructor(app: HTMLElement) {
    this.app = app;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.tabIndex = 0;
    app.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.6, 90000);
    this.scene.add(this.camera);

    // The UI owns settings persistence, so read the stored values back from it
    // rather than keeping a second copy in sync.
    this.ui = new UiManager(app, {
      onStart: (mode, spawn) => this.startFlight(mode, spawn),
      onResume: () => this.setPaused(false),
      onRestart: () => this.restart(),
      onChangeAirport: () => this.setPaused(true),
      onSettingsChange: (s) => this.applySettings(s),
    });
    this.settings = this.ui.settings;

    this.world = new World(this.scene, this.settings);
    this.ringRace = new RingRace(this.scene);

    this.parts = createAircraftParts();
    this.scene.add(this.parts.group);

    this.rig = new CameraRig(this.camera, this.parts.group);
    this.input = new InputManager(this.renderer.domElement, {
      onDebugToggle: () => this.ui.debug.toggle(),
    });

    this.panel = new Panel(app);
    this.hud = new Hud(app);
    this.hud.setStallAoa(CESSNA_172.stallAoA);

    this.ui.setAirports(this.world.airports.airports);
    this.applySettings(this.settings);
    this.syncOverlayVisibility();

    this.teardown.push(
      on('sim:pause', (p) => this.onPauseKey(p.paused)),
      on('sim:reset', () => this.restart()),
      on('sim:crash', (p) => this.onCrash(p.reason)),
      on('aircraft:touchdown', () => this.onTouchdown()),
      on('aircraft:gear', (p) => this.ui.toast(p.down ? 'Gear down' : 'Gear up')),
      on('aircraft:flaps', (p) => this.ui.toast(`Flaps ${CESSNA_172.flapDetents[p.detent].label}`)),
      on('camera:changed', () => this.syncOverlayVisibility()),
      on('challenge:ring', (p) => this.ui.toast(`Ring ${p.index} of ${p.total}`)),
      on('challenge:complete', (p) => this.onChallengeComplete(p.mode, p.score, p.detail)),
    );

    window.addEventListener('resize', this.onResize);
    this.ui.showMainMenu();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    requestAnimationFrame(this.frame);
  }

  private startFlight(mode: GameMode, request: SpawnRequest): void {
    this.mode = mode;
    this.lastSpawnRequest = request;
    this.ringRace.clear();
    this.landing.reset();

    const pose = this.poseFor(mode, request);
    this.lastSpawn = pose;
    this.applyPose(pose);

    this.ui.hideAll();
    this.setPaused(false);

    // The AudioContext can only be created from a user gesture, and pressing
    // "Start engine" is the gesture we get.
    void this.audio.start();

    if (mode === 'landing-challenge') {
      this.ui.toast('Three-mile final. Land on the centreline, gently.');
    } else if (mode === 'ring-race') {
      this.ui.toast('Take off and fly the magenta rings. The clock starts at ring one.');
    }
  }

  private poseFor(mode: GameMode, request: SpawnRequest): SpawnPose {
    const airports = this.world.airports.airports;
    const airport = airports.find((a) => a.id === request.airportId) ?? airports[0];
    const heightAt = (x: number, z: number) => this.world.terrain.heightAt(x, z);

    if (!airport) {
      // Nowhere to spawn should be impossible, but the sim must still start.
      return airborneSpawn(
        { id: 'none', name: 'none', position: { x: 0, y: 900, z: 0 }, elevation: 0, runways: [] },
        3000,
        100,
      );
    }

    if (mode === 'ring-race') {
      const runway = this.pickRunway(airport, request);
      return this.ringRace.build(airport, runway, heightAt);
    }

    if (mode === 'landing-challenge') {
      const runway = this.pickRunway(airport, request);
      return this.landing.arm(airport, runway, airport.elevation);
    }

    if (request.kind === 'airborne') {
      return airborneSpawn(airport, request.altitudeFt, request.speedKt);
    }

    return runwaySpawn(airport, this.pickRunway(airport, request), heightAt);
  }

  private pickRunway(airport: Airport, request: SpawnRequest): Runway {
    if (request.kind === 'runway') {
      const match = airport.runways.find((r) => r.designator === request.runwayDesignator);
      if (match) return match;
    }
    return this.intoWindRunway(airport);
  }

  /**
   * The end a pilot would actually choose: the one whose heading is closest to
   * the wind it is coming from. Everything else being equal you take off and
   * land into wind, and defaulting to a downwind runway makes the sim feel
   * broken before the pilot knows why.
   */
  private intoWindRunway(airport: Airport): Runway {
    const from = this.world.wind.current.directionFrom;
    let best = airport.runways[0];
    let bestComponent = -Infinity;
    for (const r of airport.runways) {
      // cos of the angle between the runway heading and the wind origin: +1 is a
      // pure headwind, -1 a pure tailwind.
      const component = Math.cos(r.heading - from);
      if (component > bestComponent) {
        bestComponent = component;
        best = r;
      }
    }
    return best;
  }

  private applyPose(pose: SpawnPose): void {
    this.aircraft.reset({
      position: pose.position,
      heading: pose.heading,
      speed: pose.speed,
      onGround: pose.onGround,
      pitch: pose.pitch,
    });

    const c = this.input.controls;
    c.throttle = pose.throttle ?? 0;
    c.flapDetent = pose.flapDetent ?? 0;
    c.gearDown = pose.gearDown ?? true;
    c.brake = 0;
    c.parkingBrake = false;
    c.elevator = 0;
    c.aileron = 0;
    c.rudder = 0;

    // Start the configuration already where it was asked for, so an airborne
    // spawn does not begin with the flaps grinding into position.
    const s = this.aircraft.state;
    s.flapDetent = c.flapDetent;
    s.flapAngle = CESSNA_172.flapDetents[c.flapDetent].angle;
    s.gearDown = c.gearDown;
    s.gearPosition = c.gearDown ? 1 : 0;
    s.enginePower = c.throttle;

    this.prevPosition.copy(s.position);
    this.prevQuaternion.copy(s.orientation);
    this.accumulator = 0;
    this.elapsed = 0;
    this.crashTimer = 0;

    // Prime the terrain around the spawn so the first frame is not over a void.
    this.world.update(0, s.position, s.position, this.settings);
  }

  private restart(): void {
    if (this.lastSpawnRequest) {
      this.startFlight(this.mode, this.lastSpawnRequest);
    } else if (this.lastSpawn) {
      this.applyPose(this.lastSpawn);
      this.setPaused(false);
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private onPauseKey(paused: boolean): void {
    // The P key emits through the bus; the menu it opens is ours to show.
    if (paused && !this.ui.isMenuOpen) {
      this.setPaused(true);
      this.ui.showPause();
    } else if (!paused && this.ui.screen === 'pause') {
      this.ui.hideAll();
      this.setPaused(false);
    }
  }

  private setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.audio.suspend();
    } else {
      this.audio.resume();
      this.renderer.domElement.focus();
      // Drop any wall-clock time spent in the menus rather than simulating it.
      this.lastTime = performance.now();
      this.accumulator = 0;
    }
  }

  private onCrash(reason: string): void {
    this.crashTimer = CRASH_RESET_DELAY;
    this.ui.toast(reason, 'caution');
    this.rig.addShake(1);
  }

  private onTouchdown(): void {
    const state = this.aircraft.state;
    const fpm = Math.abs(state.touchdownVerticalSpeed * 196.850394);

    if (this.mode === 'landing-challenge' && this.landing.armed) {
      const result = this.landing.score(state);
      if (result) {
        emit('challenge:complete', { mode: 'landing-challenge', score: result.total, detail: result.detail });
        return;
      }
    }

    if (fpm > 400) this.ui.toast(`Firm — ${Math.round(fpm)} fpm`, 'caution');
    else if (fpm < 120) this.ui.toast(`Greaser — ${Math.round(fpm)} fpm`, 'good');
  }

  private onChallengeComplete(mode: string, score: number, detail: string): void {
    const key = scoreKeyFor(mode as GameMode);
    const isBest = saveBestScore(key, {
      value: score,
      detail,
      date: new Date().toISOString(),
    });
    const headline =
      mode === 'ring-race' ? `Course complete — ${detail}` : `Landing scored ${Math.round(score)} of 100 — ${detail}`;
    this.ui.toast(isBest ? `${headline}. New best.` : headline, 'good');

    if (!isBest) {
      const previous = loadBestScore(key);
      if (previous) this.ui.toast(`Best so far: ${previous.detail}`);
    }
  }

  private applySettings(s: Settings): void {
    this.settings = s;
    this.world.applySettings(s);
    this.audio.setVolume(s.masterVolume);
    this.renderer.shadowMap.enabled = s.shadows;
    this.syncOverlayVisibility();
  }

  private syncOverlayVisibility(): void {
    const cockpit = this.rig.mode === 'cockpit';
    this.panel.setVisible(cockpit);
    this.hud.setVisible(this.settings.hudEnabled && !cockpit);
  }

  private resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.panel.resize();
  }

  // -------------------------------------------------------------------------
  // The loop
  // -------------------------------------------------------------------------

  private frame = (now: number): void => {
    if (!this.running) return;
    requestAnimationFrame(this.frame);

    let frameTime = (now - this.lastTime) / 1000;
    this.lastTime = now;
    if (!(frameTime > 0)) frameTime = 0;
    // A tab that was backgrounded returns a huge delta. Clamping it stops the
    // accumulator from trying to simulate the whole gap in one frame.
    if (frameTime > MAX_FRAME_TIME) frameTime = MAX_FRAME_TIME;

    this.recordFrameTime(frameTime);

    const menuOpen = this.ui.isMenuOpen;
    const active = !this.paused && !menuOpen;

    this.input.update(frameTime, this.settings, active);

    if (active) {
      this.stepPhysics(frameTime);
    } else {
      this.physicsSteps = 0;
      this.physicsMs = 0;
    }

    this.interpolatePose();
    this.updateScene(frameTime, active);
    this.renderer.render(this.scene, this.camera);
    this.updateStats(frameTime);
  };

  /** Fixed-timestep accumulator. `FIXED_DT` never varies — that is the point. */
  private stepPhysics(frameTime: number): void {
    const t0 = performance.now();
    this.accumulator += frameTime;
    let steps = 0;

    const state = this.aircraft.state;
    const controls = this.input.controls;
    const terrain = this.world.terrain;
    const wind = this.world.wind.current;

    while (this.accumulator >= FIXED_DT) {
      // Snapshot the pose the render will interpolate FROM before it changes.
      this.prevPosition.copy(state.position);
      this.prevQuaternion.copy(state.orientation);

      this.aircraft.step(FIXED_DT, controls, terrain, wind, this.elapsed);
      this.elapsed += FIXED_DT;
      this.accumulator -= FIXED_DT;
      steps++;

      if (this.mode === 'ring-race') this.ringRace.update(state, FIXED_DT);

      // A pathological frame must not spiral: bail out and drop the remainder.
      if (steps >= 12) {
        this.accumulator = 0;
        break;
      }
    }

    this.physicsSteps = steps;
    this.physicsMs = performance.now() - t0;

    if (state.phase === 'crashed' && this.crashTimer > 0) {
      this.crashTimer -= frameTime;
      if (this.crashTimer <= 0) this.restart();
    }
  }

  private interpolatePose(): void {
    const state = this.aircraft.state;
    const alpha = clamp(this.accumulator / FIXED_DT, 0, 1);
    this.renderPosition.copy(this.prevPosition).lerp(state.position, alpha);
    this.renderQuaternion.copy(this.prevQuaternion).slerp(state.orientation, alpha);

    this.parts.group.position.copy(this.renderPosition);
    this.parts.group.quaternion.copy(this.renderQuaternion);
  }

  private updateScene(dt: number, active: boolean): void {
    const state = this.aircraft.state;
    const controls = this.input.controls;

    updateModel(this.parts, state, controls, dt);

    this.world.wind.update(dt);
    this.rig.update(dt, state, this.input.lookDelta, (x, z) => this.world.terrain.heightAt(x, z));
    this.input.consumeLook();

    this.world.update(dt, this.camera.position, this.renderPosition, this.settings);
    this.world.airports.updateWind(this.world.wind.current);
    this.world.airports.update(this.renderPosition);

    this.panel.update(state, CESSNA_172, dt);
    this.hud.update(state, this.world.wind.current, dt);

    if (active) this.audio.update(state, controls, this.settings, dt);
  }

  // -------------------------------------------------------------------------
  // Statistics
  // -------------------------------------------------------------------------

  private recordFrameTime(dt: number): void {
    this.frameTimes[this.frameIndex] = dt;
    this.frameIndex = (this.frameIndex + 1) % this.frameTimes.length;
    if (this.frameCount < this.frameTimes.length) this.frameCount++;
  }

  private updateStats(frameTime: number): void {
    if (!this.ui.debug.isVisible) return;

    let sum = 0;
    let worst = 0;
    for (let i = 0; i < this.frameCount; i++) {
      const t = this.frameTimes[i];
      sum += t;
      if (t > worst) worst = t;
    }

    const info = this.renderer.info.render;
    const s = this.stats;
    s.fps = sum > 0 ? this.frameCount / sum : 0;
    // The worst frame in the last two seconds is a fair stand-in for the 1% low
    // at this sample size, and it is the number that tells you about hitching.
    s.fps1Low = worst > 0 ? 1 / worst : 0;
    s.frameMs = frameTime * 1000;
    s.physicsMs = this.physicsMs;
    s.physicsSteps = this.physicsSteps;
    s.drawCalls = info.calls;
    s.triangles = info.triangles;
    s.chunks = this.world.terrain.chunkCount;

    this.ui.debug.update(s, this.aircraft.state);
  }

  dispose(): void {
    this.running = false;
    window.removeEventListener('resize', this.onResize);
    for (const fn of this.teardown) fn();
    this.input.dispose();
    this.rig.dispose();
    this.audio.dispose();
    this.panel.dispose();
    this.hud.dispose();
    this.ui.dispose();
    this.ringRace.dispose();
    this.world.dispose();
    this.renderer.dispose();
  }
}

// ---------------------------------------------------------------------------

const app = document.getElementById('app');
if (!app) throw new Error('OpenSkies: #app container is missing from index.html');

const game = new Game(app);
game.start();

// Expose the instance for debugging without polluting the module scope.
(window as unknown as { openskies: Game }).openskies = game;

void MS_TO_KT;
void M_TO_FT;
