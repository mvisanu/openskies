/**
 * Chase-camera head-up display.
 *
 * A HUD earns its place by being almost invisible. Everything here is a thin
 * stroke pushed out to the edges of the frame: tapes down the left and right
 * margins, a heading scale along the top, three small readouts along the
 * bottom, and a boresight marker in the middle that is deliberately tiny. There
 * is no reticle, no frame, no boxed panels of telemetry — the point of the
 * chase camera is to look at the aeroplane and the terrain.
 *
 * Colour: structure (tapes, ticks, tick labels, the boresight) is drawn in
 * radium cream so it reads as part of the instrument set. The magenta accent is
 * spent only on the three boxed digital values and the bug markers, which is
 * the one place in the whole cockpit where a modern colour is allowed, and it
 * stays rare enough to keep meaning "this is the number".
 *
 * Allocation: `update()` runs every frame and allocates nothing. Tick labels go
 * through the memoised `numStr()`; each boxed readout caches its string against
 * the integer it was built from and only rebuilds when that integer changes.
 */

import type { AircraftState, Wind } from '../core/types';
import { DEG, MS_TO_FPM, MS_TO_KT, M_TO_FT, RAD, clamp, wrap2Pi } from '../core/units';
import { TAU, invalidateTheme, numStr, readTheme, withAlpha, type GaugeTheme } from './gauges';

interface HudFonts {
  tape: string;
  box: string;
  label: string;
  warn: string;
}

/** Stall AoA the AoA readout ramps against, until main.ts supplies the real one. */
const DEFAULT_STALL_AOA = 15 * DEG;

/** Knots visible top-to-bottom on the airspeed tape. */
const IAS_TAPE_SPAN = 60;
/** Feet visible top-to-bottom on the altitude tape. */
const ALT_TAPE_SPAN = 1000;
/** Degrees visible left-to-right on the heading tape. */
const HDG_TAPE_SPAN = 60;

/** Stall annunciator flash rate, Hz. */
const FLASH_HZ = 2.5;

export class Hud {
  private readonly container: HTMLElement;
  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly observer: ResizeObserver | null;

  private w = 0;
  private h = 0;
  private dpr = 1;
  private pendingResize = true;
  private visible = true;

  private fonts: HudFonts = { tape: '', box: '', label: '', warn: '' };

  // --- layout, recomputed on resize ---
  private margin = 24;
  private tapeH = 200;
  private tapeW = 320;
  private scale = 1;
  private leftX = 0;
  private rightX = 0;
  private topY = 0;
  private cx = 0;
  private cy = 0;
  private boxW = 62;
  private boxH = 24;
  /** Cached translucent backing for the readout boxes — rebuilt on resize. */
  private boxFill = 'transparent';
  /** Stall AoA the AoA colour ramp measures against. */
  private stallAoa = DEFAULT_STALL_AOA;

  // --- cached readout strings ---
  private iasStr = '0';
  private iasVal = Number.NaN;
  private altStr = '0';
  private altVal = Number.NaN;
  private hdgStr = '000';
  private hdgVal = Number.NaN;
  private aoaStr = '0.0';
  private aoaVal = Number.NaN;
  private thrStr = '0';
  private thrVal = Number.NaN;
  private gStr = '1.0';
  private gVal = Number.NaN;
  private windStr = '0';
  private windVal = Number.NaN;

  // --- G-meter peak hold ---
  private gPeak = 1;
  private lastSimTime = 0;

  private flashPhase = 0;
  private readonly reduceMotion: boolean;

  constructor(container: HTMLElement) {
    this.container = container;

    const root = document.createElement('div');
    root.className = 'os-hud';
    root.setAttribute('aria-hidden', 'true'); // the panel carries the ARIA data
    this.root = root;

    const canvas = document.createElement('canvas');
    canvas.className = 'os-hud-canvas';
    root.appendChild(canvas);
    this.canvas = canvas;

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('OpenSkies: 2D canvas context unavailable');
    this.ctx = ctx;

    container.appendChild(root);

    this.reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            this.pendingResize = true;
          })
        : null;
    this.observer?.observe(root);
  }

  // -------------------------------------------------------------------------

  /** Point the AoA colour ramp at the real aircraft's stall angle. */
  setStallAoa(rad: number): void {
    if (rad > 0) this.stallAoa = rad;
  }

  setVisible(v: boolean): void {
    if (v === this.visible) return;
    this.visible = v;
    this.root.classList.toggle('is-hidden', !v);
    if (v) this.pendingResize = true;
  }

  dispose(): void {
    this.observer?.disconnect();
    if (this.root.parentNode === this.container) this.container.removeChild(this.root);
  }

  // -------------------------------------------------------------------------

  private resize(): void {
    this.pendingResize = false;
    invalidateTheme();

    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    if (w <= 0 || h <= 0) {
      this.w = 0;
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    this.w = w;
    this.h = h;
    this.dpr = dpr;

    const t = readTheme();
    const scale = clamp(Math.min(w / 1280, h / 800), 0.72, 1.35);
    this.scale = scale;
    this.fonts = {
      tape: `500 ${(12 * scale).toFixed(1)}px ${t.fontData}`,
      box: `600 ${(19 * scale).toFixed(1)}px ${t.fontData}`,
      label: `600 ${(11 * scale).toFixed(1)}px ${t.fontDisplay}`,
      warn: `700 ${(22 * scale).toFixed(1)}px ${t.fontDisplay}`,
    };
    this.boxFill = withAlpha(t.face, 0.55);

    this.margin = clamp(w * 0.05, 18, 72);
    this.boxW = 66 * scale;
    this.boxH = 26 * scale;
    this.tapeH = clamp(h * 0.42, 130, 380);
    this.tapeW = clamp(w * 0.42, 200, 520);
    this.cx = w * 0.5;
    this.cy = h * 0.5;
    this.leftX = this.margin + this.boxW;
    this.rightX = w - this.margin - this.boxW;
    this.topY = this.margin * 0.85 + 26 * scale;
  }

  // -------------------------------------------------------------------------

  update(state: AircraftState, wind: Wind, dt: number): void {
    if (!this.visible) return;
    if (this.pendingResize) this.resize();
    if (this.w <= 0) return;

    // A sim reset winds the clock back; that is the cue to release the peak-G
    // hold, exactly as pressing the reset knob on a real accelerometer does.
    if (state.simTime < this.lastSimTime) this.gPeak = 1;
    this.lastSimTime = state.simTime;
    if (state.loadFactor > this.gPeak) this.gPeak = state.loadFactor;

    this.flashPhase += dt;
    if (this.flashPhase > 1000) this.flashPhase = 0;

    const ctx = this.ctx;
    const t = readTheme();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';

    this.drawAirspeedTape(t, state);
    this.drawAltitudeTape(t, state);
    this.drawHeadingTape(t, state, wind);
    this.drawBoresight(t);
    this.drawAoa(t, state);
    this.drawThrottleAndG(t, state);
    if (state.stalled) this.drawStallWarning(t);
  }

  // -------------------------------------------------------------------------
  // Left: airspeed tape
  // -------------------------------------------------------------------------

  private drawAirspeedTape(t: GaugeTheme, state: AircraftState): void {
    const ctx = this.ctx;
    const kt = state.ias * MS_TO_KT;
    const x = this.leftX;
    const top = this.cy - this.tapeH / 2;
    const bot = this.cy + this.tapeH / 2;
    const pxPerKt = this.tapeH / IAS_TAPE_SPAN;
    const tick = 9 * this.scale;

    ctx.strokeStyle = t.marking;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bot);
    ctx.stroke();

    ctx.font = this.fonts.tape;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const half = IAS_TAPE_SPAN / 2;
    const lo = Math.ceil((kt - half) / 5) * 5;
    const mask = this.boxH * 0.62;
    ctx.beginPath();
    for (let v = lo; v <= kt + half; v += 5) {
      if (v < 0) continue;
      const y = this.cy - (v - kt) * pxPerKt;
      const major = v % 10 === 0;
      ctx.moveTo(x - (major ? tick : tick * 0.55), y);
      ctx.lineTo(x, y);
      if (major && Math.abs(y - this.cy) > mask) {
        ctx.fillText(numStr(v), x - tick - 4 * this.scale, y);
      }
    }
    ctx.strokeStyle = t.markingDim;
    ctx.stroke();

    // Boxed current value, in the magenta accent.
    const shown = Math.round(kt);
    if (shown !== this.iasVal) {
      this.iasVal = shown;
      this.iasStr = numStr(shown);
    }
    this.drawBox(t, x - this.boxW, this.cy - this.boxH / 2, this.boxW, this.boxH, this.iasStr, 1);

    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'center';
    ctx.fillText('KIAS', x - this.boxW / 2, top - 10 * this.scale);
  }

  // -------------------------------------------------------------------------
  // Right: altitude tape + VSI chevron
  // -------------------------------------------------------------------------

  private drawAltitudeTape(t: GaugeTheme, state: AircraftState): void {
    const ctx = this.ctx;
    const ft = state.position.y * M_TO_FT;
    const x = this.rightX;
    const top = this.cy - this.tapeH / 2;
    const bot = this.cy + this.tapeH / 2;
    const pxPerFt = this.tapeH / ALT_TAPE_SPAN;
    const tick = 9 * this.scale;

    ctx.strokeStyle = t.marking;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bot);
    ctx.stroke();

    ctx.font = this.fonts.tape;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    const half = ALT_TAPE_SPAN / 2;
    const lo = Math.ceil((ft - half) / 50) * 50;
    const mask = this.boxH * 0.62;
    ctx.beginPath();
    for (let v = lo; v <= ft + half; v += 50) {
      const y = this.cy - (v - ft) * pxPerFt;
      const major = v % 100 === 0;
      ctx.moveTo(x, y);
      ctx.lineTo(x + (major ? tick : tick * 0.55), y);
      if (major && Math.abs(y - this.cy) > mask) {
        ctx.fillText(numStr(v), x + tick + 4 * this.scale, y);
      }
    }
    ctx.strokeStyle = t.markingDim;
    ctx.stroke();

    const shown = Math.round(ft / 10) * 10;
    if (shown !== this.altVal) {
      this.altVal = shown;
      this.altStr = numStr(shown);
    }
    this.drawBox(t, x, this.cy - this.boxH / 2, this.boxW, this.boxH, this.altStr, -1);

    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'center';
    ctx.fillText('FT MSL', x + this.boxW / 2, top - 10 * this.scale);

    // VSI: a single chevron sliding on the outboard side of the tape. Direction
    // is the whole message; the exact rate is not worth a scale here.
    const fpm = state.verticalSpeed * MS_TO_FPM;
    if (Math.abs(fpm) > 40) {
      const cxv = x - 14 * this.scale;
      const y = this.cy - clamp(fpm / 2000, -1, 1) * (this.tapeH / 2);
      const s = 6 * this.scale;
      const dir = fpm > 0 ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(cxv - s, y - dir * s * 0.5);
      ctx.lineTo(cxv, y + dir * s * 0.5);
      ctx.lineTo(cxv + s, y - dir * s * 0.5);
      ctx.strokeStyle = t.magenta;
      ctx.lineWidth = Math.max(1.5, 1.6 * this.scale);
      ctx.stroke();
    }
  }

  // -------------------------------------------------------------------------
  // Top: heading tape + wind
  // -------------------------------------------------------------------------

  private drawHeadingTape(t: GaugeTheme, state: AircraftState, wind: Wind): void {
    const ctx = this.ctx;
    const hdg = wrap2Pi(state.heading) * RAD;
    const y = this.topY;
    const left = this.cx - this.tapeW / 2;
    const right = this.cx + this.tapeW / 2;
    const pxPerDeg = this.tapeW / HDG_TAPE_SPAN;
    const tick = 8 * this.scale;

    ctx.strokeStyle = t.marking;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();

    ctx.font = this.fonts.tape;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const half = HDG_TAPE_SPAN / 2;
    const lo = Math.ceil((hdg - half) / 5) * 5;
    ctx.beginPath();
    for (let v = lo; v <= hdg + half; v += 5) {
      const x = this.cx + (v - hdg) * pxPerDeg;
      const major = v % 10 === 0;
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + (major ? tick : tick * 0.55));
      if (major) {
        // Tapes are labelled in tens, the way every heading scale is: "27" is
        // 270 degrees. Two digits are quicker to read at a glance than three.
        const tens = ((Math.round(v) / 10) % 36 + 36) % 36;
        ctx.fillText(numStr(tens === 0 ? 36 : tens), x, y + tick + 3 * this.scale);
      }
    }
    ctx.strokeStyle = t.markingDim;
    ctx.stroke();

    const shown = Math.round(hdg) % 360;
    if (shown !== this.hdgVal) {
      this.hdgVal = shown;
      this.hdgStr = shown < 10 ? `00${shown}` : shown < 100 ? `0${shown}` : numStr(shown);
    }
    const bx = this.cx - this.boxW / 2;
    const by = y - this.boxH - 6 * this.scale;
    this.drawBox(t, bx, by, this.boxW, this.boxH, this.hdgStr, 0);

    // Index caret under the box, pointing at the tape.
    ctx.beginPath();
    ctx.moveTo(this.cx, y - 1);
    ctx.lineTo(this.cx - 5 * this.scale, y - 6 * this.scale);
    ctx.lineTo(this.cx + 5 * this.scale, y - 6 * this.scale);
    ctx.closePath();
    ctx.fillStyle = t.magenta;
    ctx.fill();

    this.drawWind(t, state, wind, right + 26 * this.scale, y + 4 * this.scale);
  }

  /**
   * Wind arrow, drawn relative to the nose: straight down the display means the
   * wind is on the nose. `wind.directionFrom` is the direction it blows FROM,
   * so the arrow — which shows where the air is going — points at
   * (directionFrom - heading) + 180 degrees in aircraft-relative terms.
   */
  private drawWind(t: GaugeTheme, state: AircraftState, wind: Wind, x: number, y: number): void {
    const ctx = this.ctx;
    const r = 13 * this.scale;
    const rel = wrap2Pi(wind.directionFrom - state.heading + Math.PI);

    ctx.strokeStyle = t.markingDim;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.beginPath();
    ctx.arc(x, y + r, r, 0, TAU);
    ctx.stroke();

    ctx.save();
    ctx.translate(x, y + r);
    ctx.rotate(rel);
    ctx.strokeStyle = t.marking;
    ctx.lineWidth = Math.max(1.4, 1.5 * this.scale);
    ctx.beginPath();
    ctx.moveTo(0, r * 0.8);
    ctx.lineTo(0, -r * 0.8);
    ctx.moveTo(-r * 0.4, -r * 0.35);
    ctx.lineTo(0, -r * 0.8);
    ctx.lineTo(r * 0.4, -r * 0.35);
    ctx.stroke();
    ctx.restore();

    const kt = Math.round(wind.speed * MS_TO_KT);
    if (kt !== this.windVal) {
      this.windVal = kt;
      this.windStr = numStr(kt);
    }
    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(this.windStr, x, y + r * 2 + 4 * this.scale);
  }

  // -------------------------------------------------------------------------
  // Centre
  // -------------------------------------------------------------------------

  /** Boresight only: two short wings and a dot. It must not obscure anything. */
  private drawBoresight(t: GaugeTheme): void {
    const ctx = this.ctx;
    const inner = 9 * this.scale;
    const outer = 26 * this.scale;
    ctx.strokeStyle = t.marking;
    ctx.lineWidth = Math.max(1.2, 1.4 * this.scale);
    ctx.beginPath();
    ctx.moveTo(this.cx - outer, this.cy);
    ctx.lineTo(this.cx - inner, this.cy);
    ctx.moveTo(this.cx + inner, this.cy);
    ctx.lineTo(this.cx + outer, this.cy);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, Math.max(1.2, 1.6 * this.scale), 0, TAU);
    ctx.fillStyle = t.marking;
    ctx.fill();
  }

  // -------------------------------------------------------------------------
  // Bottom left: angle of attack
  // -------------------------------------------------------------------------

  private drawAoa(t: GaugeTheme, state: AircraftState): void {
    const ctx = this.ctx;
    const deg = state.aoa * RAD;
    const ratio = clamp(state.aoa / this.stallAoa, -1, 1.4);
    // Certified meaning only: cream while there is margin, amber as the margin
    // gets thin, red once the wing is at or past its limit.
    const color = ratio >= 0.95 ? t.red : ratio >= 0.78 ? t.amber : t.marking;

    const tenths = Math.round(deg * 10);
    if (tenths !== this.aoaVal) {
      this.aoaVal = tenths;
      this.aoaStr = (tenths / 10).toFixed(1);
    }

    const x = this.margin;
    const y = this.h - this.margin;

    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('AOA', x, y - 20 * this.scale);

    ctx.font = this.fonts.box;
    ctx.fillStyle = color;
    ctx.fillText(this.aoaStr, x, y);

    // A short margin bar: filled proportion = fraction of the stall angle used.
    const barW = 54 * this.scale;
    const barY = y + 7 * this.scale;
    ctx.strokeStyle = t.markingDim;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.strokeRect(x, barY, barW, 4 * this.scale);
    ctx.fillStyle = color;
    ctx.fillRect(x, barY, barW * clamp(ratio, 0, 1), 4 * this.scale);
  }

  // -------------------------------------------------------------------------
  // Bottom right: throttle + G meter
  // -------------------------------------------------------------------------

  private drawThrottleAndG(t: GaugeTheme, state: AircraftState): void {
    const ctx = this.ctx;
    const x = this.w - this.margin;
    const y = this.h - this.margin;

    const pct = Math.round(state.enginePower * 100);
    if (pct !== this.thrVal) {
      this.thrVal = pct;
      this.thrStr = numStr(pct);
    }
    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('THR %', x, y - 20 * this.scale);
    ctx.font = this.fonts.box;
    ctx.fillStyle = t.magenta;
    ctx.fillText(this.thrStr, x, y);

    // --- mini G meter, -1 .. +4 g, with a peak-hold tick ---
    const barW = 74 * this.scale;
    const barX = x - barW;
    const barY = y + 7 * this.scale;
    const barH = 4 * this.scale;
    const gToX = (g: number): number => barX + ((clamp(g, -1, 4) + 1) / 5) * barW;

    ctx.strokeStyle = t.markingDim;
    ctx.lineWidth = Math.max(1, this.scale);
    ctx.strokeRect(barX, barY, barW, barH);

    // 1 g index — where the needle sits in level flight.
    ctx.beginPath();
    ctx.moveTo(gToX(1), barY);
    ctx.lineTo(gToX(1), barY + barH);
    ctx.stroke();

    ctx.fillStyle = t.magenta;
    const gx = gToX(state.loadFactor);
    ctx.fillRect(gx - 1.2 * this.scale, barY - 2 * this.scale, 2.4 * this.scale, barH + 4 * this.scale);

    // Peak hold: cream, taller, and it does not fall back.
    const px = gToX(this.gPeak);
    ctx.fillStyle = t.marking;
    ctx.fillRect(px - 0.8 * this.scale, barY - 4 * this.scale, 1.6 * this.scale, barH + 8 * this.scale);

    const gTenths = Math.round(state.loadFactor * 10);
    if (gTenths !== this.gVal) {
      this.gVal = gTenths;
      this.gStr = (gTenths / 10).toFixed(1);
    }
    ctx.font = this.fonts.label;
    ctx.fillStyle = t.markingDim;
    ctx.textAlign = 'right';
    ctx.fillText('G', barX - 6 * this.scale, barY + barH);
    ctx.textAlign = 'left';
    ctx.fillText(this.gStr, barX + barW + 6 * this.scale, barY + barH);
  }

  // -------------------------------------------------------------------------

  private drawStallWarning(t: GaugeTheme): void {
    // Flashing is the point of an annunciator, but it is also the single most
    // vestibular-hostile thing on screen, so reduced-motion users get it steady.
    const on = this.reduceMotion ? true : Math.sin(this.flashPhase * FLASH_HZ * TAU) > 0;
    if (!on) return;

    const ctx = this.ctx;
    const y = this.cy - 62 * this.scale;
    ctx.font = this.fonts.warn;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = 92 * this.scale;
    const h = 30 * this.scale;
    ctx.strokeStyle = t.red;
    ctx.lineWidth = Math.max(1.4, 1.6 * this.scale);
    ctx.strokeRect(this.cx - w / 2, y - h / 2, w, h);
    ctx.fillStyle = t.red;
    ctx.fillText('STALL', this.cx, y + 1);
  }

  // -------------------------------------------------------------------------

  /**
   * A boxed digital value. `notch` = 1 puts the pointer on the right edge,
   * -1 on the left, 0 for no pointer.
   */
  private drawBox(
    t: GaugeTheme,
    x: number,
    y: number,
    w: number,
    h: number,
    text: string,
    notch: number,
  ): void {
    const ctx = this.ctx;
    // A whisper of the dial face behind the digits so the tape ticks passing
    // underneath do not turn the number into noise.
    ctx.fillStyle = this.boxFill;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = t.magenta;
    ctx.lineWidth = Math.max(1, 1.2 * this.scale);
    ctx.strokeRect(x, y, w, h);

    if (notch !== 0) {
      const ex = notch > 0 ? x + w : x;
      const p = 5 * this.scale * notch;
      ctx.beginPath();
      ctx.moveTo(ex + p, y + h / 2);
      ctx.lineTo(ex, y + h / 2 - p * notch);
      ctx.lineTo(ex, y + h / 2 + p * notch);
      ctx.closePath();
      ctx.fillStyle = t.magenta;
      ctx.fill();
    }

    ctx.font = this.fonts.box;
    ctx.fillStyle = t.magenta;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y + h * 0.55);
  }
}
