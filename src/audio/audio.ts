/**
 * Fully synthesised sound. No sample files, no base64 blobs — every voice is
 * built from oscillators, one procedurally generated noise buffer, and filters.
 *
 * Signal flow:
 *
 *   engine osc stack -> lowpass -> engineGain  --.
 *   noise loop       -> lowpass -> windGain    --+--> bus -> compressor -> master -> out
 *   horn osc pair    ->           hornGain     --|
 *   one-shot bursts  -> filter  -> env gain    --'
 *
 * The compressor sits ahead of the master gain so a hard landing ducks the mix
 * instead of clipping the output.
 *
 * Every method is safe to call when the AudioContext could not be created or is
 * blocked by autoplay policy: `ready` gates the whole class and each entry point
 * returns early.
 */

import { on } from '../core/events';
import type { AircraftState, ControlInputs, Settings } from '../core/types';
import { clamp, MS_TO_KT } from '../core/units';
import { CESSNA_172 } from '../aircraft/c172';

/**
 * rpm -> fundamental. A fixed-pitch two-blade prop fires a pressure pulse per
 * blade per revolution, so the perceived fundamental is the blade passage
 * frequency: f0 = rpm / 60 * blades = rpm / 30.
 *
 *   idle    700 rpm ->  23.3 Hz
 *   cruise 2400 rpm ->  80.0 Hz
 *   full   2700 rpm ->  90.0 Hz
 *
 * The fundamental alone is below most speakers, so the stack adds 2x, 3x and a
 * slightly detuned 4.5x partial. At cruise that is 80 / 160 / 240 / 360 Hz,
 * which is where a Lycoming O-360 actually lives.
 */
const PROP_BLADES = 2;
function rpmToFundamental(rpm: number): number {
  return Math.max(8, (rpm / 60) * PROP_BLADES);
}

const HARMONICS: ReadonlyArray<{ ratio: number; detune: number; gain: number; type: OscillatorType }> = [
  { ratio: 1, detune: 0, gain: 0.9, type: 'sawtooth' },
  { ratio: 2, detune: 5, gain: 0.5, type: 'sawtooth' },
  { ratio: 3, detune: -7, gain: 0.28, type: 'sine' },
  { ratio: 4.5, detune: 11, gain: 0.16, type: 'triangle' },
];

/**
 * AudioParam smoothing constant. Direct per-frame assignment to a param steps
 * its value at frame boundaries, which is audible as zipper noise; setTargetAtTime
 * hands the interpolation to the audio thread and it runs at sample rate.
 */
const PARAM_TAU = 0.06;
const HORN_HZ = 800;
const NOISE_SECONDS = 2;

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private ready = false;
  private disposed = false;
  private volume = 1;

  private master: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private bus: GainNode | null = null;

  private engineGain: GainNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private readonly engineOscs: OscillatorNode[] = [];

  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windSource: AudioBufferSourceNode | null = null;

  private hornGain: GainNode | null = null;
  private readonly hornOscs: OscillatorNode[] = [];

  private noiseBuffer: AudioBuffer | null = null;

  /** Deferred one-shots requested before start(); collapsed to a single flag. */
  private readonly unsubscribe: Array<() => void> = [];

  constructor() {
    this.unsubscribe.push(
      on('aircraft:gear', (p) => this.playGearClunk(p.down)),
      on('aircraft:touchdown', (p) => this.playTouchdown(p.verticalSpeed)),
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Must be called from a user gesture — browsers block context creation otherwise. */
  async start(): Promise<void> {
    if (this.disposed || this.ready) {
      await this.resume();
      return;
    }
    const Ctor =
      typeof window !== 'undefined'
        ? window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!Ctor) return;

    try {
      const ctx = new Ctor();
      this.ctx = ctx;
      this.buildGraph(ctx);
      this.ready = true;
      if (ctx.state === 'suspended') await ctx.resume();
    } catch {
      // Blocked or unsupported: stay silent rather than break the sim.
      this.ctx = null;
      this.ready = false;
    }
  }

  setVolume(v: number): void {
    this.volume = clamp(v, 0, 1);
    if (!this.ready || !this.master || !this.ctx) return;
    this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, PARAM_TAU);
  }

  async suspend(): Promise<void> {
    if (!this.ctx || !this.ready) return;
    try {
      await this.ctx.suspend();
    } catch {
      /* nothing to do */
    }
  }

  async resume(): Promise<void> {
    if (!this.ctx || !this.ready) return;
    try {
      await this.ctx.resume();
    } catch {
      /* nothing to do */
    }
  }

  dispose(): void {
    this.disposed = true;
    for (let i = 0; i < this.unsubscribe.length; i++) this.unsubscribe[i]();
    this.unsubscribe.length = 0;

    for (let i = 0; i < this.engineOscs.length; i++) {
      try {
        this.engineOscs[i].stop();
      } catch {
        /* already stopped */
      }
    }
    for (let i = 0; i < this.hornOscs.length; i++) {
      try {
        this.hornOscs[i].stop();
      } catch {
        /* already stopped */
      }
    }
    this.engineOscs.length = 0;
    this.hornOscs.length = 0;
    try {
      this.windSource?.stop();
    } catch {
      /* already stopped */
    }
    this.windSource = null;

    const ctx = this.ctx;
    this.ctx = null;
    this.ready = false;
    if (ctx) void ctx.close().catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Per-frame
  // -------------------------------------------------------------------------

  update(state: AircraftState, controls: ControlInputs, settings: Settings, dt: number): void {
    if (!this.ready || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    void controls;
    void dt;

    if (this.master) {
      const target = clamp(settings.masterVolume, 0, 1) * this.volume;
      this.master.gain.setTargetAtTime(target, now, PARAM_TAU);
    }

    // --- engine ---
    const f0 = rpmToFundamental(state.rpm);
    for (let i = 0; i < this.engineOscs.length; i++) {
      this.engineOscs[i].frequency.setTargetAtTime(f0 * HARMONICS[i].ratio, now, PARAM_TAU);
    }
    if (this.engineFilter) {
      // Opening the filter with power is what makes the engine "bite" on
      // throttle-up rather than just get louder.
      const cutoff = 320 + state.enginePower * 2600;
      this.engineFilter.frequency.setTargetAtTime(cutoff, now, PARAM_TAU);
    }
    if (this.engineGain) {
      const running = state.rpm > CESSNA_172.idleRpm * 0.4 ? 1 : 0;
      const level = running * (0.09 + 0.34 * state.enginePower);
      this.engineGain.gain.setTargetAtTime(level, now, PARAM_TAU);
    }

    // --- wind rush ---
    const kt = state.ias * MS_TO_KT;
    if (this.windFilter) {
      this.windFilter.frequency.setTargetAtTime(240 + kt * 16, now, PARAM_TAU);
    }
    if (this.windGain) {
      // Silent taxiing, present by 90 kt, loud near Vne.
      const w = clamp((kt - 35) / 105, 0, 1);
      this.windGain.gain.setTargetAtTime(w * w * 0.42, now, PARAM_TAU);
    }

    // --- stall horn ---
    if (this.hornGain) {
      const horn = clamp(state.stallSeverity, 0, 1);
      this.hornGain.gain.setTargetAtTime(horn * 0.16, now, 0.04);
    }
  }

  // -------------------------------------------------------------------------
  // Graph
  // -------------------------------------------------------------------------

  private buildGraph(ctx: AudioContext): void {
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(ctx.destination);

    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -18;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 6;
    this.compressor.attack.value = 0.004;
    this.compressor.release.value = 0.18;
    this.compressor.connect(this.master);

    this.bus = ctx.createGain();
    this.bus.gain.value = 1;
    this.bus.connect(this.compressor);

    this.noiseBuffer = this.makeNoiseBuffer(ctx);

    // --- engine stack ---
    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 400;
    this.engineFilter.Q.value = 0.9;

    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0;
    this.engineFilter.connect(this.engineGain);
    this.engineGain.connect(this.bus);

    for (let i = 0; i < HARMONICS.length; i++) {
      const h = HARMONICS[i];
      const osc = ctx.createOscillator();
      osc.type = h.type;
      osc.frequency.value = rpmToFundamental(CESSNA_172.idleRpm) * h.ratio;
      osc.detune.value = h.detune;
      const g = ctx.createGain();
      g.gain.value = h.gain;
      osc.connect(g);
      g.connect(this.engineFilter);
      osc.start();
      this.engineOscs.push(osc);
    }

    // --- wind ---
    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'lowpass';
    this.windFilter.frequency.value = 300;
    this.windFilter.Q.value = 0.7;

    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    this.windFilter.connect(this.windGain);
    this.windGain.connect(this.bus);

    if (this.noiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      src.connect(this.windFilter);
      src.start();
      this.windSource = src;
    }

    // --- stall horn: two close tones so it beats slightly, like the real reed ---
    this.hornGain = ctx.createGain();
    this.hornGain.gain.value = 0;
    const hornShaper = ctx.createBiquadFilter();
    hornShaper.type = 'bandpass';
    hornShaper.frequency.value = HORN_HZ;
    hornShaper.Q.value = 4;
    hornShaper.connect(this.hornGain);
    this.hornGain.connect(this.bus);

    for (let i = 0; i < 2; i++) {
      const osc = ctx.createOscillator();
      osc.type = i === 0 ? 'square' : 'sine';
      osc.frequency.value = i === 0 ? HORN_HZ : HORN_HZ * 1.008;
      osc.connect(hornShaper);
      osc.start();
      this.hornOscs.push(osc);
    }
  }

  /** One buffer of white noise, generated once and looped by every noise voice. */
  private makeNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
    try {
      const len = Math.floor(ctx.sampleRate * NOISE_SECONDS);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      return buf;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // One-shots (event driven, so allocation here is not in the hot loop)
  // -------------------------------------------------------------------------

  private playGearClunk(down: boolean): void {
    if (!this.ready || !this.ctx || !this.bus || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;

    // Mechanical rattle.
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    noise.loop = false;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = down ? 900 : 1400;
    bp.Q.value = 2.2;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.45, t + 0.006);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    noise.connect(bp).connect(ng).connect(this.bus);
    noise.start(t, Math.random() * 1.5, 0.3);
    noise.stop(t + 0.3);

    // Low thump underneath it.
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(120, t);
    thump.frequency.exponentialRampToValueAtTime(52, t + 0.14);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t);
    tg.gain.exponentialRampToValueAtTime(0.4, t + 0.008);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    thump.connect(tg).connect(this.bus);
    thump.start(t);
    thump.stop(t + 0.3);
  }

  private playTouchdown(verticalSpeed: number): void {
    if (!this.ready || !this.ctx || !this.bus || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    // Greaser to arrival: 0..1 against the structural limit.
    const hardness = clamp(Math.abs(verticalSpeed) / CESSNA_172.maxTouchdownRate, 0.05, 1);
    const dur = 0.28 + hardness * 0.4;

    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    noise.loop = true;

    // Resonant sweep downward = the tyre spinning up and settling.
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 7 + hardness * 6;
    bp.frequency.setValueAtTime(1800 + hardness * 2200, t);
    bp.frequency.exponentialRampToValueAtTime(320, t + dur);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12 + hardness * 0.5, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    noise.connect(bp).connect(g).connect(this.bus);
    noise.start(t, Math.random() * 1.5);
    noise.stop(t + dur + 0.05);

    // Gear compression thud, louder the harder the arrival.
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(90 + hardness * 40, t);
    thud.frequency.exponentialRampToValueAtTime(38, t + 0.18);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t);
    tg.gain.exponentialRampToValueAtTime(0.15 + hardness * 0.55, t + 0.01);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    thud.connect(tg).connect(this.bus);
    thud.start(t);
    thud.stop(t + 0.35);
  }
}
