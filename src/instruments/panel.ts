/**
 * The instrument panel: the certified six-pack plus the secondary cluster
 * (tachometer, flap position, gear annunciators, stall warning).
 *
 * COST
 * ----
 * The panel gets one canvas per instrument, sized at devicePixelRatio, and an
 * instrument is only repainted when the value it displays has actually moved by
 * more than a threshold expressed in that instrument's own units. Because the
 * needles are driven by the exponential filter in sixPack.ts, a value that has
 * stopped changing converges and the redraws stop by themselves — a panel in
 * stable cruise costs almost nothing, and even in a hand-flown steep turn only
 * three or four of the nine canvases are dirty on any given frame.
 *
 * `update()` allocates nothing. The only strings built are the digital readouts
 * and the ARIA labels, and both are cached against the value they were built
 * from; the ARIA labels additionally only rebuild at 2 Hz.
 */

import type { AircraftConfig, AircraftState } from '../core/types';
import { DEG, RAD, clamp } from '../core/units';
import {
  drawBezel,
  drawCenteredText,
  drawColouredArc,
  drawDrum,
  drawHub,
  drawLabel,
  drawNeedle,
  drawRadial,
  invalidateTheme,
  numStr,
  readTheme,
  withAlpha,
  type GaugeTheme,
} from './gauges';
import {
  createSmoothedInstruments,
  drawAirspeed,
  drawAltimeter,
  drawAttitude,
  drawHeading,
  drawTurnCoordinator,
  drawVerticalSpeed,
  updateInstruments,
  type SmoothedInstruments,
} from './sixPack';

type DrawFn = (
  ctx: CanvasRenderingContext2D,
  size: number,
  state: AircraftState,
  config: AircraftConfig,
  s: SmoothedInstruments,
) => void;

type Reader = (s: SmoothedInstruments, state: AircraftState) => number;
type AriaFn = (s: SmoothedInstruments, state: AircraftState, config: AircraftConfig) => string;

interface Instrument {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  draw: DrawFn;
  /** CSS pixels of the (square) drawing area. */
  cssSize: number;
  dpr: number;
  /** Primary and secondary tracked values, with their redraw thresholds. */
  v1: Reader;
  v2: Reader;
  t1: number;
  t2: number;
  l1: number;
  l2: number;
  aria: AriaFn;
  ariaCache: string;
  force: boolean;
}

/** ARIA labels refresh at 2 Hz — a screen reader cannot use 60. */
const ARIA_PERIOD = 0.5;

const ZERO: Reader = () => 0;

// ---------------------------------------------------------------------------

export class Panel {
  private readonly container: HTMLElement;
  private readonly root: HTMLDivElement;
  private readonly instruments: Instrument[] = [];
  private readonly smooth: SmoothedInstruments = createSmoothedInstruments();

  // Secondary cluster
  private readonly flapCanvas: HTMLCanvasElement;
  private readonly flapCtx: CanvasRenderingContext2D;
  private flapW = 0;
  private flapH = 0;
  private flapDpr = 1;
  private flapLast = Number.NaN;
  private flapForce = true;

  private readonly gearLamps: HTMLDivElement[] = [];
  private readonly stallLamp: HTMLDivElement;
  private lastGearCode = -1;
  private lastStall = false;

  private readonly observer: ResizeObserver | null;
  private pendingResize = true;
  private visible = true;
  private ariaTimer = 0;
  private flapAriaCache = '';

  constructor(container: HTMLElement) {
    this.container = container;

    const root = document.createElement('div');
    root.className = 'os-panel';
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Primary flight instrument panel');
    this.root = root;

    // --- six-pack, in the certified arrangement ---
    // Top:    airspeed | attitude | altimeter
    // Bottom: turn co. | heading  | vertical speed
    const sixpack = document.createElement('div');
    sixpack.className = 'os-sixpack';
    root.appendChild(sixpack);

    // Two flex rows rather than a 3x2 grid: a flex row has a definite height,
    // so `height:100% + aspect-ratio:1` on the canvas gives a genuinely square
    // element. A grid cell would leave the element rectangular and the square
    // backing store would then be stretched into an ellipse by the browser.
    const rowTop = document.createElement('div');
    rowTop.className = 'os-inst-row';
    sixpack.appendChild(rowTop);
    const rowBottom = document.createElement('div');
    rowBottom.className = 'os-inst-row';
    sixpack.appendChild(rowBottom);

    this.addInstrument(
      rowTop,
      'os-inst',
      drawAirspeed,
      (s) => s.ias,
      ZERO,
      0.05,
      1,
      (s) => `Airspeed ${Math.round(s.ias)} knots`,
    );
    this.addInstrument(
      rowTop,
      'os-inst',
      drawAttitude,
      (s) => s.pitch,
      (s) => s.roll,
      0.0025,
      0.0025,
      ariaAttitude,
    );
    this.addInstrument(
      rowTop,
      'os-inst',
      drawAltimeter,
      (s) => s.altitude,
      ZERO,
      0.4,
      1,
      (s) => `Altitude ${Math.round(s.altitude / 10) * 10} feet`,
    );
    this.addInstrument(
      rowBottom,
      'os-inst',
      drawTurnCoordinator,
      (s) => s.turnRate,
      (s) => s.slip,
      0.02,
      0.0015,
      ariaTurn,
    );
    this.addInstrument(
      rowBottom,
      'os-inst',
      drawHeading,
      (s) => s.heading,
      ZERO,
      0.0015,
      1,
      (s) => `Heading ${Math.round(s.heading * RAD) % 360} degrees`,
    );
    this.addInstrument(
      rowBottom,
      'os-inst',
      drawVerticalSpeed,
      (s) => s.vs,
      ZERO,
      1.5,
      1,
      (s) => `Vertical speed ${Math.round(s.vs / 10) * 10} feet per minute`,
    );

    // --- secondary cluster ---
    const cluster = document.createElement('div');
    cluster.className = 'os-cluster';
    root.appendChild(cluster);

    // Same reason as the six-pack rows: the tach needs a parent with a definite
    // height before `height:100% + aspect-ratio:1` can square it up.
    const stack = document.createElement('div');
    stack.className = 'os-cluster-stack';
    cluster.appendChild(stack);

    const tachRow = document.createElement('div');
    tachRow.className = 'os-inst-row';
    stack.appendChild(tachRow);

    this.addInstrument(
      tachRow,
      'os-inst os-tach',
      drawTachometer,
      (s) => s.rpm,
      ZERO,
      1.5,
      1,
      (s) => `Engine ${Math.round(s.rpm / 10) * 10} R P M`,
    );

    const annun = document.createElement('div');
    annun.className = 'os-annun';
    stack.appendChild(annun);

    const gearBlock = document.createElement('div');
    gearBlock.className = 'os-gear';
    gearBlock.setAttribute('role', 'status');
    gearBlock.setAttribute('aria-label', 'Landing gear');
    annun.appendChild(gearBlock);
    const gearNames = ['NOSE', 'LEFT', 'RIGHT'];
    for (let i = 0; i < gearNames.length; i++) {
      const lamp = document.createElement('div');
      lamp.className = 'os-lamp is-off';
      lamp.textContent = gearNames[i];
      gearBlock.appendChild(lamp);
      this.gearLamps.push(lamp);
    }

    const stall = document.createElement('div');
    stall.className = 'os-lamp os-lamp-wide os-lamp-stall is-off';
    stall.textContent = 'STALL';
    stall.setAttribute('role', 'status');
    annun.appendChild(stall);
    this.stallLamp = stall;

    const flap = document.createElement('canvas');
    flap.className = 'os-flaps';
    flap.setAttribute('role', 'img');
    flap.setAttribute('aria-label', 'Flaps up');
    cluster.appendChild(flap);
    this.flapCanvas = flap;
    this.flapCtx = get2d(flap);

    container.appendChild(root);

    // The panel starts visible, so publish that fact immediately: the HUD sizes
    // itself off this class and would otherwise draw its bottom row of readouts
    // underneath the instruments until the first setVisible() call.
    document.body.classList.add('os-panel-visible');

    this.observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            this.pendingResize = true;
          })
        : null;
    this.observer?.observe(root);
  }

  // -------------------------------------------------------------------------

  private addInstrument(
    parent: HTMLElement,
    className: string,
    draw: DrawFn,
    v1: Reader,
    v2: Reader,
    t1: number,
    t2: number,
    aria: AriaFn,
  ): void {
    const canvas = document.createElement('canvas');
    canvas.className = className;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '');
    parent.appendChild(canvas);
    this.instruments.push({
      canvas,
      ctx: get2d(canvas),
      draw,
      cssSize: 0,
      dpr: 1,
      v1,
      v2,
      t1,
      t2,
      l1: Number.NaN,
      l2: Number.NaN,
      aria,
      ariaCache: '',
      force: true,
    });
  }

  // -------------------------------------------------------------------------

  update(state: AircraftState, config: AircraftConfig, dt: number): void {
    if (!this.visible) return;
    if (this.pendingResize) this.resize();

    updateInstruments(this.smooth, state, dt);
    const s = this.smooth;

    for (let i = 0; i < this.instruments.length; i++) {
      const inst = this.instruments[i];
      if (inst.cssSize <= 0) continue;
      const a = inst.v1(s, state);
      const b = inst.v2(s, state);
      if (!inst.force && Math.abs(a - inst.l1) < inst.t1 && Math.abs(b - inst.l2) < inst.t2) {
        continue;
      }
      inst.l1 = a;
      inst.l2 = b;
      inst.force = false;
      inst.ctx.setTransform(inst.dpr, 0, 0, inst.dpr, 0, 0);
      inst.draw(inst.ctx, inst.cssSize, state, config, s);
    }

    // --- flap gauge ---
    if (this.flapW > 0 && (this.flapForce || Math.abs(s.flap - this.flapLast) > 0.002)) {
      this.flapLast = s.flap;
      this.flapForce = false;
      this.flapCtx.setTransform(this.flapDpr, 0, 0, this.flapDpr, 0, 0);
      drawFlaps(this.flapCtx, this.flapW, this.flapH, config, s);
    }

    // --- annunciators: DOM, but only touched when the state actually changes ---
    // 0 = up (dark), 1 = in transit (amber), 2 = down and locked (green).
    const p = state.gearPosition;
    const gearCode = p >= 0.99 ? 2 : p <= 0.01 ? 0 : 1;
    if (gearCode !== this.lastGearCode) {
      this.lastGearCode = gearCode;
      for (let i = 0; i < this.gearLamps.length; i++) {
        const lamp = this.gearLamps[i];
        lamp.classList.toggle('is-green', gearCode === 2);
        lamp.classList.toggle('is-amber', gearCode === 1);
        lamp.classList.toggle('is-off', gearCode === 0);
      }
    }
    if (state.stalled !== this.lastStall) {
      this.lastStall = state.stalled;
      this.stallLamp.classList.toggle('is-red', state.stalled);
      this.stallLamp.classList.toggle('is-off', !state.stalled);
    }

    // --- accessibility ---
    this.ariaTimer += dt;
    if (this.ariaTimer >= ARIA_PERIOD) {
      this.ariaTimer = 0;
      for (let i = 0; i < this.instruments.length; i++) {
        const inst = this.instruments[i];
        const label = inst.aria(s, state, config);
        if (label !== inst.ariaCache) {
          inst.ariaCache = label;
          inst.canvas.setAttribute('aria-label', label);
        }
      }
      const detent = config.flapDetents[clamp(state.flapDetent, 0, config.flapDetents.length - 1)];
      const flapLabel = detent !== undefined ? detent.label : '';
      if (flapLabel !== this.flapAriaCache) {
        this.flapAriaCache = flapLabel;
        this.flapCanvas.setAttribute(
          'aria-label',
          flapLabel === 'UP' ? 'Flaps up' : `Flaps ${flapLabel} degrees`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------

  setVisible(v: boolean): void {
    if (v === this.visible) return;
    this.visible = v;
    this.root.classList.toggle('is-hidden', !v);
    this.root.setAttribute('aria-hidden', v ? 'false' : 'true');
    // The HUD reserves space for the panel off this class so the two can never
    // overlap, even if a future camera mode shows both.
    document.body.classList.toggle('os-panel-visible', v);
    if (v) {
      this.pendingResize = true;
      this.forceAll();
    }
  }

  /**
   * Re-measure every canvas and reallocate its backing store. Layout reads are
   * expensive, so this runs on ResizeObserver notifications only, never per
   * frame.
   */
  resize(): void {
    this.pendingResize = false;
    invalidateTheme();
    const dpr = window.devicePixelRatio || 1;

    for (let i = 0; i < this.instruments.length; i++) {
      const inst = this.instruments[i];
      const c = inst.canvas;
      // The instruments are square; take the smaller side so a mid-transition
      // layout never draws an ellipse.
      const side = Math.min(c.clientWidth, c.clientHeight);
      if (side <= 0) {
        inst.cssSize = 0;
        continue;
      }
      const px = Math.round(side * dpr);
      if (c.width !== px || c.height !== px) {
        c.width = px;
        c.height = px;
      }
      inst.cssSize = side;
      inst.dpr = dpr;
      inst.force = true;
    }

    const fw = this.flapCanvas.clientWidth;
    const fh = this.flapCanvas.clientHeight;
    if (fw > 0 && fh > 0) {
      const pw = Math.round(fw * dpr);
      const ph = Math.round(fh * dpr);
      if (this.flapCanvas.width !== pw || this.flapCanvas.height !== ph) {
        this.flapCanvas.width = pw;
        this.flapCanvas.height = ph;
      }
      this.flapW = fw;
      this.flapH = fh;
      this.flapDpr = dpr;
      this.flapForce = true;
    } else {
      this.flapW = 0;
    }
  }

  private forceAll(): void {
    for (let i = 0; i < this.instruments.length; i++) this.instruments[i].force = true;
    this.flapForce = true;
    this.lastGearCode = -1;
  }

  dispose(): void {
    this.observer?.disconnect();
    document.body.classList.remove('os-panel-visible');
    if (this.root.parentNode === this.container) this.container.removeChild(this.root);
    this.instruments.length = 0;
    this.gearLamps.length = 0;
  }
}

// ---------------------------------------------------------------------------
// ARIA helpers (cold path — called at 2 Hz)
// ---------------------------------------------------------------------------

function ariaAttitude(s: SmoothedInstruments): string {
  const pitch = Math.round(s.pitch * RAD);
  const bank = Math.round(s.roll * RAD);
  const bankWord = bank === 0 ? 'wings level' : `bank ${Math.abs(bank)} ${bank > 0 ? 'right' : 'left'}`;
  return `Attitude: pitch ${Math.abs(pitch)} degrees ${pitch >= 0 ? 'up' : 'down'}, ${bankWord}`;
}

function ariaTurn(s: SmoothedInstruments): string {
  const rate = Math.round(s.turnRate * 10) / 10;
  const dir = rate > 0.1 ? 'right' : rate < -0.1 ? 'left' : 'straight';
  const ball = s.slip > 0.02 ? 'slipping' : s.slip < -0.02 ? 'skidding' : 'coordinated';
  return `Turn ${Math.abs(rate)} degrees per second ${dir}, ${ball}`;
}

// ---------------------------------------------------------------------------
// Tachometer
// ---------------------------------------------------------------------------

/** Bottom of the green (normal operating) band — a placarded number. */
const TACH_GREEN_LO = 2100;
const TACH_A0 = -140 * DEG;
const TACH_A1 = 140 * DEG;

let tachText = '';
let tachTextVal = Number.NaN;

// The needle shadow is derived from a token, so it is a string that has to be
// built — once per theme, never per redraw.
let shadowFor: GaugeTheme | null = null;
let shadowCol = '';
function needleShadow(t: GaugeTheme): string {
  if (shadowFor !== t) {
    shadowFor = t;
    shadowCol = withAlpha(t.face, 0.75);
  }
  return shadowCol;
}

function tachAngle(rpm: number, dialMax: number): number {
  return TACH_A0 + (clamp(rpm, 0, dialMax) / dialMax) * (TACH_A1 - TACH_A0);
}

function drawTachometer(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const f = tachFonts(size, t);
  ctx.clearRect(0, 0, size, size);
  ctx.translate(size / 2, size / 2);
  const r = drawBezel(ctx, size / 2);

  // Give the dial a little headroom past the redline so the limit is visibly a
  // limit and not the end of the scale.
  const dialMax = Math.ceil((config.maxRpm * 1.1) / 500) * 500;

  const rArc = r * 0.8;
  const arcW = r * 0.08;
  drawColouredArc(
    ctx,
    rArc,
    tachAngle(TACH_GREEN_LO, dialMax),
    tachAngle(config.maxRpm, dialMax),
    arcW,
    t.green,
  );
  drawColouredArc(ctx, rArc, tachAngle(config.maxRpm, dialMax), TACH_A1, arcW, t.red);

  const rTick = r * 0.93;
  for (let rpm = 0; rpm <= dialMax; rpm += 100) {
    const major = rpm % 500 === 0;
    drawRadial(
      ctx,
      tachAngle(rpm, dialMax),
      rTick - r * (major ? 0.15 : 0.08),
      rTick,
      r * (major ? 0.028 : 0.016),
      major ? t.marking : t.markingDim,
    );
    if (major) {
      drawLabel(ctx, numStr(rpm / 100), r * 0.64, tachAngle(rpm, dialMax), f.num, t.marking, false);
    }
  }

  drawCenteredText(ctx, 'RPM  HUNDREDS', 0, -r * 0.36, f.legend, t.markingDim);

  const shown = Math.round(s.rpm / 10) * 10;
  if (shown !== tachTextVal) {
    tachTextVal = shown;
    tachText = numStr(shown);
  }
  drawDrum(ctx, -r * 0.29, r * 0.3, r * 0.58, r * 0.22, tachText, f.data, t.face, t.marking, t.bezel);

  drawNeedle(ctx, tachAngle(s.rpm, dialMax), r * 0.78, r * 0.05, 'long', t.needle, needleShadow(t));
  drawHub(ctx, r * 0.06, t.face, t.marking);
}

interface TachFonts {
  num: string;
  legend: string;
  data: string;
}
const tachFontCache = new Map<number, TachFonts>();
function tachFonts(size: number, t: GaugeTheme): TachFonts {
  let f = tachFontCache.get(size);
  if (f === undefined) {
    if (tachFontCache.size > 16) tachFontCache.clear();
    f = {
      num: `600 ${(size * 0.085).toFixed(1)}px ${t.fontDisplay}`,
      legend: `500 ${(size * 0.048).toFixed(1)}px ${t.fontDisplay}`,
      data: `600 ${(size * 0.075).toFixed(1)}px ${t.fontData}`,
    };
    tachFontCache.set(size, f);
  }
  return f;
}

// ---------------------------------------------------------------------------
// Flap position indicator
// ---------------------------------------------------------------------------

interface FlapFonts {
  label: string;
  title: string;
}
const flapFontCache = new Map<number, FlapFonts>();
function flapFonts(h: number, t: GaugeTheme): FlapFonts {
  let f = flapFontCache.get(h);
  if (f === undefined) {
    if (flapFontCache.size > 16) flapFontCache.clear();
    f = {
      label: `600 ${(h * 0.055).toFixed(1)}px ${t.fontDisplay}`,
      title: `500 ${(h * 0.048).toFixed(1)}px ${t.fontDisplay}`,
    };
    flapFontCache.set(h, f);
  }
  return f;
}

/**
 * A vertical scale with one index per detent, UP at the top, and a pointer at
 * the live flap angle — which lags the selected detent, because the flap motor
 * takes several seconds to run and the pilot needs to see that it is still
 * moving.
 */
function drawFlaps(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const f = flapFonts(h, t);
  ctx.clearRect(0, 0, w, h);

  ctx.fillStyle = t.bezel;
  ctx.fillRect(0, 0, w, h);
  const pad = Math.max(2, w * 0.08);
  ctx.fillStyle = t.face;
  ctx.fillRect(pad, pad, w - pad * 2, h - pad * 2);

  const detents = config.flapDetents;
  const last = detents[detents.length - 1];
  const maxAngle = last !== undefined && last.angle > 0 ? last.angle : 1;

  const top = h * 0.16;
  const bottom = h * 0.9;
  const railX = w * 0.62;

  drawCenteredText(ctx, 'FLAPS', w * 0.5, h * 0.075, f.title, t.markingDim);

  ctx.strokeStyle = t.markingDim;
  ctx.lineWidth = Math.max(1, w * 0.035);
  ctx.beginPath();
  ctx.moveTo(railX, top);
  ctx.lineTo(railX, bottom);
  ctx.stroke();

  ctx.font = f.label;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < detents.length; i++) {
    const dt = detents[i];
    const y = top + (dt.angle / maxAngle) * (bottom - top);
    ctx.beginPath();
    ctx.moveTo(railX - w * 0.14, y);
    ctx.lineTo(railX + w * 0.14, y);
    ctx.lineWidth = Math.max(1, w * 0.05);
    ctx.strokeStyle = t.marking;
    ctx.stroke();
    ctx.fillStyle = t.markingDim;
    ctx.fillText(dt.label, railX - w * 0.2, y);
  }

  // Pointer: a solid triangle riding the rail from the right.
  const py = top + (clamp(s.flap, 0, maxAngle) / maxAngle) * (bottom - top);
  const px = railX + w * 0.16;
  ctx.beginPath();
  ctx.moveTo(px, py);
  ctx.lineTo(px + w * 0.22, py - w * 0.13);
  ctx.lineTo(px + w * 0.22, py + w * 0.13);
  ctx.closePath();
  // Flaps extended is a caution-worthy configuration, not a fault: the pointer
  // stays cream and only the fact of deflection is shown.
  ctx.fillStyle = t.marking;
  ctx.fill();
}

// ---------------------------------------------------------------------------

function get2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) throw new Error('OpenSkies: 2D canvas context unavailable');
  return ctx;
}
