/**
 * The six primary flight instruments, drawn on 2D canvas.
 *
 * Each `draw*` function fills a SQUARE canvas of `size` CSS pixels whose origin
 * is the top-left corner, and is responsible for its own bezel and for clearing
 * itself. Angles follow the convention documented in `gauges.ts`:
 * 0 = 12 o'clock, positive = clockwise, radians throughout.
 *
 * MECHANICAL LAG
 * --------------
 * No instrument is driven straight off the physics. A real ASI is a pressure
 * capsule, a real VSI is a calibrated leak, a real DG is a spinning mass — they
 * all lag, and lag is most of what makes a panel feel like a panel rather than
 * like a telemetry display. `SmoothedInstruments` holds one filtered value per
 * needle and `updateInstruments()` advances them with a frame-rate independent
 * exponential filter. The panel owns that struct so it can also use the filtered
 * values for its redraw threshold test: when the needles settle, the filter
 * converges, the values stop changing, and the panel stops repainting.
 *
 * Display units are stored in the smoothing struct, not SI. Converting once per
 * frame at the filter is cheaper than converting at every tick label, and it
 * means the thresholds in panel.ts are expressed in the units a pilot would
 * use ("redraw if the altimeter moved half a foot").
 */

import type { AircraftConfig, AircraftState } from '../core/types';
import { DEG, MS_TO_FPM, MS_TO_KT, M_TO_FT, RAD, clamp, damp, wrap2Pi, wrapPi } from '../core/units';
import {
  TAU,
  drawBezel,
  drawCenteredText,
  drawColouredArc,
  drawDrum,
  drawHub,
  drawLabel,
  drawNeedle,
  drawRadial,
  drawTickArc,
  mixHex,
  numStr,
  readTheme,
  withAlpha,
  type GaugeTheme,
} from './gauges';

// ---------------------------------------------------------------------------
// Smoothing state
// ---------------------------------------------------------------------------

export interface SmoothedInstruments {
  /** Indicated airspeed, knots. */
  ias: number;
  /** Radians, + nose up. */
  pitch: number;
  /** Radians, + right wing down. */
  roll: number;
  /** Feet MSL. */
  altitude: number;
  /** Rate of turn, degrees per second, + right. */
  turnRate: number;
  /** Lateral acceleration in g, drives the slip ball. */
  slip: number;
  /** Radians, [0, 2pi). */
  heading: number;
  /** Feet per minute, + climbing. */
  vs: number;
  /** Engine RPM. */
  rpm: number;
  /** Flap deflection, radians. */
  flap: number;

  /** Previous heading, for differentiating the turn rate. */
  prevHeading: number;
  primed: boolean;
}

export function createSmoothedInstruments(): SmoothedInstruments {
  return {
    ias: 0,
    pitch: 0,
    roll: 0,
    altitude: 0,
    turnRate: 0,
    slip: 0,
    heading: 0,
    vs: 0,
    rpm: 0,
    flap: 0,
    prevHeading: 0,
    primed: false,
  };
}

// Filter rates, per second. Higher = stiffer. Chosen to match the instrument:
// the attitude gyro is nearly instant, the ASI has a little pneumatic lag, and
// the VSI is deliberately the slowest thing on the panel because it works by
// measuring how fast a calibrated leak bleeds pressure out of a case.
const RATE_IAS = 4.5;
const RATE_ATTITUDE = 16;
const RATE_ALT = 6;
const RATE_TURN = 4;
const RATE_SLIP = 3.5;
const RATE_HDG = 9;
const RATE_VS = 1.4;
const RATE_RPM = 7;
const RATE_FLAP = 10;

/** Advance every filtered needle value. Allocates nothing. */
export function updateInstruments(s: SmoothedInstruments, state: AircraftState, dt: number): void {
  const iasKt = state.ias * MS_TO_KT;
  const altFt = state.position.y * M_TO_FT;
  const vsFpm = state.verticalSpeed * MS_TO_FPM;

  if (!s.primed) {
    s.primed = true;
    s.ias = iasKt;
    s.pitch = state.pitch;
    s.roll = state.roll;
    s.altitude = altFt;
    s.heading = wrap2Pi(state.heading);
    s.prevHeading = state.heading;
    s.vs = vsFpm;
    s.rpm = state.rpm;
    s.flap = state.flapAngle;
    s.turnRate = 0;
    s.slip = state.lateralG;
    return;
  }

  if (dt <= 0) return;

  s.ias = damp(s.ias, iasKt, RATE_IAS, dt);
  s.pitch = damp(s.pitch, state.pitch, RATE_ATTITUDE, dt);
  s.roll = damp(s.roll, state.roll, RATE_ATTITUDE, dt);
  s.altitude = damp(s.altitude, altFt, RATE_ALT, dt);
  s.vs = damp(s.vs, vsFpm, RATE_VS, dt);
  s.rpm = damp(s.rpm, state.rpm, RATE_RPM, dt);
  s.flap = damp(s.flap, state.flapAngle, RATE_FLAP, dt);
  s.slip = damp(s.slip, state.lateralG, RATE_SLIP, dt);

  // Heading has to be filtered the short way round the compass, or the card
  // spins the wrong way through north.
  const dHdg = wrapPi(state.heading - s.heading);
  s.heading = wrap2Pi(s.heading + dHdg * (1 - Math.exp(-RATE_HDG * dt)));

  // Rate of turn is the derivative of heading, not a body rate: the turn
  // needle reads the rate the aircraft is changing DIRECTION over the ground,
  // which in a steep bank is well above the body yaw rate.
  const rawRate = wrapPi(state.heading - s.prevHeading) / dt;
  s.prevHeading = state.heading;
  s.turnRate = damp(s.turnRate, rawRate * RAD, RATE_TURN, dt);
}

// ---------------------------------------------------------------------------
// Per-size font + derived colour caches
// ---------------------------------------------------------------------------

interface Fonts {
  /** Large dial numerals. */
  numLg: string;
  /** Standard dial numerals. */
  num: string;
  /** Small dial numerals and cardinal letters. */
  numSm: string;
  /** Secondary lettering ("NO PITCH INFORMATION", "UP", "DN"). */
  legend: string;
  /** Digital readouts — tabular monospace. */
  data: string;
  dataSm: string;
}

const fontCache = new Map<number, Fonts>();

/** Font strings are only rebuilt when an instrument changes pixel size. */
function fontsFor(size: number, t: GaugeTheme): Fonts {
  let f = fontCache.get(size);
  if (f === undefined) {
    if (fontCache.size > 32) fontCache.clear();
    f = {
      numLg: `600 ${(size * 0.115).toFixed(1)}px ${t.fontDisplay}`,
      num: `600 ${(size * 0.088).toFixed(1)}px ${t.fontDisplay}`,
      numSm: `500 ${(size * 0.066).toFixed(1)}px ${t.fontDisplay}`,
      legend: `500 ${(size * 0.05).toFixed(1)}px ${t.fontDisplay}`,
      data: `600 ${(size * 0.095).toFixed(1)}px ${t.fontData}`,
      dataSm: `500 ${(size * 0.062).toFixed(1)}px ${t.fontData}`,
    };
    fontCache.set(size, f);
  }
  return f;
}

interface Derived {
  /** Attitude indicator sky: the cyan token pulled down toward the dial face. */
  sky: string;
  /** Attitude indicator ground: the amber token pulled down until it is brown. */
  ground: string;
  /** Needle drop shadow. */
  shadow: string;
  /** Pitch ladder / horizon line. */
  horizon: string;
}

let derivedFor: GaugeTheme | null = null;
let derived: Derived = { sky: '', ground: '', shadow: '', horizon: '' };

function derive(t: GaugeTheme): Derived {
  if (derivedFor !== t) {
    derivedFor = t;
    derived = {
      sky: mixHex(t.cyan, t.face, 0.42),
      ground: mixHex(t.amber, t.face, 0.6),
      shadow: withAlpha(t.face, 0.75),
      horizon: t.marking,
    };
  }
  return derived;
}

/**
 * Start every instrument the same way: clear, centre, bezel.
 *
 * The caller is responsible for having reset the context transform to the plain
 * devicePixelRatio scale first (`ctx.setTransform(dpr, 0, 0, dpr, 0, 0)`), which
 * panel.ts does once per instrument per frame. Reading the transform back here
 * would allocate a DOMMatrix every frame, which is exactly what this panel is
 * not allowed to do.
 */
function begin(ctx: CanvasRenderingContext2D, size: number): number {
  ctx.clearRect(0, 0, size, size);
  ctx.translate(size / 2, size / 2);
  return drawBezel(ctx, size / 2);
}

// ===========================================================================
// 1. Airspeed indicator
// ===========================================================================

/**
 * Scale layout. 40 kt sits at the 7 o'clock position and the scale runs 300
 * degrees clockwise to 180 kt at 5 o'clock, which is how a light-single ASI is
 * laid out — the useful approach speeds get the whole left-hand side of the
 * dial where they are easiest to read at a glance.
 */
const ASI_MIN_KT = 40;
const ASI_MAX_KT = 180;
const ASI_A0 = -150 * DEG;
const ASI_A1 = 150 * DEG;

/**
 * Vfe and Vno are placarded numbers, not derivable from the aerodynamic model,
 * so they live here. Everything else on the dial (the bottom of the white arc,
 * the bottom of the green arc, the red line) is read out of the aircraft config
 * so the markings can never disagree with the physics.
 */
const VFE_KT = 85; // top of the white (flap operating) arc
const VNO_KT = 129; // top of the green arc / bottom of the yellow caution band

const ASI_LABELS = [40, 60, 80, 100, 120, 140, 160, 180];

function asiAngle(kt: number): number {
  const k = clamp(kt, ASI_MIN_KT, ASI_MAX_KT);
  return ASI_A0 + ((k - ASI_MIN_KT) / (ASI_MAX_KT - ASI_MIN_KT)) * (ASI_A1 - ASI_A0);
}

export function drawAirspeed(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const d = derive(t);
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  const vs0 = config.vs0 * MS_TO_KT;
  const vs1 = config.vs1 * MS_TO_KT;
  const vne = config.vne * MS_TO_KT;

  // Range arcs. The white arc sits inboard of the others exactly as it does on
  // the real dial, because it overlaps the bottom of the green arc.
  const rArc = r * 0.82;
  const arcW = r * 0.075;
  drawColouredArc(ctx, rArc - arcW * 1.15, asiAngle(vs0), asiAngle(VFE_KT), arcW, t.marking);
  drawColouredArc(ctx, rArc, asiAngle(vs1), asiAngle(VNO_KT), arcW, t.green);
  drawColouredArc(ctx, rArc, asiAngle(VNO_KT), asiAngle(vne), arcW, t.amber);

  // Vne: a radial red line, never an arc — it is a limit, not a range.
  drawRadial(ctx, asiAngle(vne), rArc - arcW * 0.6, rArc + arcW * 0.75, r * 0.035, t.red);

  // Ticks: every 10 kt minor, every 20 kt major with a numeral.
  const rTick = r * 0.94;
  for (let kt = ASI_MIN_KT; kt <= ASI_MAX_KT; kt += 10) {
    const major = kt % 20 === 0;
    drawRadial(
      ctx,
      asiAngle(kt),
      rTick - r * (major ? 0.15 : 0.09),
      rTick,
      r * (major ? 0.028 : 0.017),
      major ? t.marking : t.markingDim,
    );
  }
  for (let i = 0; i < ASI_LABELS.length; i++) {
    const kt = ASI_LABELS[i];
    drawLabel(ctx, numStr(kt), r * 0.66, asiAngle(kt), f.num, t.marking, false);
  }

  drawCenteredText(ctx, 'KNOTS', 0, -r * 0.34, f.legend, t.markingDim);
  drawCenteredText(ctx, 'AIRSPEED', 0, r * 0.4, f.legend, t.markingDim);

  drawNeedle(ctx, asiAngle(s.ias), r * 0.8, r * 0.05, 'long', t.needle, d.shadow);
  drawHub(ctx, r * 0.06, t.face, t.marking);
}

// ===========================================================================
// 2. Attitude indicator
// ===========================================================================

/** Degrees of pitch visible from the centre of the dial to its rim. */
const AI_PITCH_RANGE = 26;
/** Bank scale marks. 60 is the last one; past that the card runs out of dial. */
const AI_BANK_MARKS = [10, 20, 30, 60];
const AI_LADDER_LABELS = [10, 20, 30];

export function drawAttitude(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  _config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const d = derive(t);
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  const pxPerDeg = r / AI_PITCH_RANGE;

  // --- the moving card, clipped to the glass ---
  ctx.save();
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, TAU);
  ctx.clip();

  ctx.save();
  // The card rolls OPPOSITE the aircraft: the gyro holds the horizon level, so
  // in a right bank the horizon line's right end rises on the dial.
  ctx.rotate(-s.roll);
  // ...and translates DOWN as the nose comes up, for the same reason.
  ctx.translate(0, s.pitch * RAD * pxPerDeg);

  const far = r * 3;
  ctx.fillStyle = d.sky;
  ctx.fillRect(-far, -far, far * 2, far);
  ctx.fillStyle = d.ground;
  ctx.fillRect(-far, 0, far * 2, far);

  ctx.beginPath();
  ctx.moveTo(-far, 0);
  ctx.lineTo(far, 0);
  ctx.lineWidth = Math.max(1, r * 0.018);
  ctx.strokeStyle = d.horizon;
  ctx.stroke();

  // Pitch ladder: full-width bars every 10 degrees with a numeral either side,
  // half-width bars every 5.
  ctx.lineWidth = Math.max(1, r * 0.012);
  ctx.strokeStyle = t.marking;
  ctx.font = f.numSm;
  ctx.fillStyle = t.marking;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let deg = -40; deg <= 40; deg += 5) {
    if (deg === 0) continue;
    const y = -deg * pxPerDeg;
    if (Math.abs(y) > r * 1.1) continue;
    const major = deg % 10 === 0;
    const half = major ? r * 0.3 : r * 0.14;
    ctx.beginPath();
    ctx.moveTo(-half, y);
    ctx.lineTo(half, y);
    ctx.stroke();
    if (major && AI_LADDER_LABELS.indexOf(Math.abs(deg)) >= 0) {
      const label = numStr(Math.abs(deg));
      ctx.fillText(label, -half - r * 0.1, y);
      ctx.fillText(label, half + r * 0.1, y);
    }
  }

  ctx.restore();

  // --- sky pointer: rides the card, points up at the fixed bank scale ---
  ctx.save();
  ctx.rotate(-s.roll);
  const spR = r * 0.82;
  const spW = r * 0.075;
  ctx.beginPath();
  ctx.moveTo(0, -spR);
  ctx.lineTo(-spW, -spR + spW * 1.5);
  ctx.lineTo(spW, -spR + spW * 1.5);
  ctx.closePath();
  ctx.fillStyle = t.marking;
  ctx.fill();
  ctx.restore();

  ctx.restore(); // end clip

  // --- fixed bank scale on the case ---
  for (let i = 0; i < AI_BANK_MARKS.length; i++) {
    const m = AI_BANK_MARKS[i] * DEG;
    const len = AI_BANK_MARKS[i] === 30 || AI_BANK_MARKS[i] === 60 ? r * 0.12 : r * 0.08;
    const w = AI_BANK_MARKS[i] === 30 || AI_BANK_MARKS[i] === 60 ? r * 0.026 : r * 0.018;
    drawRadial(ctx, -m, r - len, r, w, t.marking);
    drawRadial(ctx, m, r - len, r, w, t.marking);
  }
  // 0 bank: the fixed index triangle at the top of the case, pointing down at
  // the card so it reads against the sky pointer that rises to meet it.
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.86);
  ctx.lineTo(-r * 0.075, -r * 0.99);
  ctx.lineTo(r * 0.075, -r * 0.99);
  ctx.closePath();
  ctx.fillStyle = t.marking;
  ctx.fill();

  // --- fixed aircraft symbol: wings and dot. It never moves. ---
  const wing = r * 0.52;
  const wingIn = r * 0.16;
  const thick = Math.max(1.5, r * 0.035);
  ctx.strokeStyle = t.marking;
  ctx.lineWidth = thick;
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(-wing, 0);
  ctx.lineTo(-wingIn, 0);
  ctx.moveTo(wingIn, 0);
  ctx.lineTo(wing, 0);
  // The little downturned tips that make it read as an aeroplane and not a dash.
  ctx.moveTo(-wing, 0);
  ctx.lineTo(-wing, r * 0.1);
  ctx.moveTo(wing, 0);
  ctx.lineTo(wing, r * 0.1);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, thick * 0.9, 0, TAU);
  ctx.fillStyle = t.marking;
  ctx.fill();
}

// ===========================================================================
// 3. Altimeter
// ===========================================================================

const ALT_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

// Cached digital readout — recomputed only when the displayed value changes.
let altText = '';
let altTextVal = Number.NaN;

export function drawAltimeter(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  _config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const d = derive(t);
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  // Ticks: 50 of them, one per 20 ft, majors every 100 ft with a numeral 0-9.
  const rTick = r * 0.94;
  drawTickArc(ctx, rTick, r * 0.07, 0, TAU - TAU / 50, 49, r * 0.014, t.markingDim);
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    drawRadial(ctx, a, rTick - r * 0.15, rTick, r * 0.03, t.marking);
    drawLabel(ctx, ALT_DIGITS[i], r * 0.68, a, f.num, t.marking, false);
  }

  drawCenteredText(ctx, 'ALT  FEET', 0, -r * 0.36, f.legend, t.markingDim);

  // Kollsman-style aperture. On the real instrument this shows the barometric
  // setting; in a sim the altitude itself is the number you actually want, and
  // reading three overlapping needles at 200 kt is not a game mechanic.
  const altFt = s.altitude;
  const shown = Math.round(altFt / 10) * 10;
  if (shown !== altTextVal) {
    altTextVal = shown;
    altText = numStr(shown);
  }
  // Sized and placed to sit between the 2 and 3 numerals rather than on top of
  // them — the aperture is cut through the dial at 3 o'clock, and the dial does
  // not print a numeral where there is no dial left to print on.
  const dw = r * 0.6;
  const dh = r * 0.22;
  drawDrum(ctx, r * 0.34, -dh / 2, dw, dh, altText, f.dataSm, t.face, t.marking, t.bezel);

  // Three hands. The scale of each is one full turn per decade:
  //   long thin hand  -> hundreds     (one turn per 1000 ft)
  //   short fat hand  -> thousands    (one turn per 10 000 ft)
  //   pointer hand    -> ten-thousands(one turn per 100 000 ft)
  const wrapped = ((altFt % 100000) + 100000) % 100000;
  const aTenK = (wrapped / 100000) * TAU;
  const aK = ((wrapped % 10000) / 10000) * TAU;
  const aH = ((wrapped % 1000) / 1000) * TAU;

  drawNeedle(ctx, aTenK, r * 0.5, r * 0.022, 'pointer', t.marking, d.shadow);
  drawNeedle(ctx, aK, r * 0.52, r * 0.075, 'short', t.needle, d.shadow);
  drawNeedle(ctx, aH, r * 0.86, r * 0.045, 'long', t.needle, d.shadow);
  drawHub(ctx, r * 0.06, t.face, t.marking);
}

// ===========================================================================
// 4. Turn coordinator
// ===========================================================================

/** A standard-rate turn is 3 deg/sec — 360 degrees in two minutes. */
const STANDARD_RATE_DPS = 3;
/** Displayed bank of the miniature aircraft at standard rate. */
const TC_INDEX_BANK = 20 * DEG;
/** Lateral acceleration that puts the ball fully out of its cage. */
const TC_BALL_FULL_G = 0.22;

export function drawTurnCoordinator(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  _config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const d = derive(t);
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  // Index marks. The wingtip of the symbol lies at dial angle 90 + bank, so the
  // L and R marks go at 90 +/- the standard-rate bank: when a wing points at a
  // mark you are turning at exactly 3 deg/sec.
  const wingsLevelR = Math.PI / 2;
  drawRadial(ctx, -wingsLevelR, r * 0.72, r * 0.94, r * 0.03, t.marking);
  drawRadial(ctx, wingsLevelR, r * 0.72, r * 0.94, r * 0.03, t.marking);
  drawRadial(ctx, -(wingsLevelR + TC_INDEX_BANK), r * 0.72, r * 0.94, r * 0.03, t.marking);
  drawRadial(ctx, wingsLevelR + TC_INDEX_BANK, r * 0.72, r * 0.94, r * 0.03, t.marking);

  drawLabel(ctx, 'L', r * 0.62, -(wingsLevelR + TC_INDEX_BANK * 0.5), f.numSm, t.markingDim, false);
  drawLabel(ctx, 'R', r * 0.62, wingsLevelR + TC_INDEX_BANK * 0.5, f.numSm, t.markingDim, false);

  // --- miniature aircraft, banked in proportion to rate of turn ---
  const bank = clamp(s.turnRate / STANDARD_RATE_DPS, -2.2, 2.2) * TC_INDEX_BANK;
  ctx.save();
  ctx.translate(0, -r * 0.12);
  ctx.rotate(bank);
  ctx.strokeStyle = t.marking;
  ctx.lineCap = 'butt';
  ctx.lineWidth = Math.max(1.5, r * 0.045);
  ctx.beginPath();
  ctx.moveTo(-r * 0.66, 0);
  ctx.lineTo(r * 0.66, 0);
  ctx.stroke();
  ctx.lineWidth = Math.max(1.5, r * 0.035);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, -r * 0.2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.07, 0, TAU);
  ctx.fillStyle = t.marking;
  ctx.fill();
  ctx.restore();

  // --- inclinometer ---
  // The ball is a weight in a curved glass tube full of damping fluid. It hangs
  // along the RESULTANT of gravity and the inertial reaction to the aircraft's
  // lateral acceleration, so it displaces OPPOSITE that acceleration: skid the
  // tail out to the left and the ball swings right. Hence the negation below,
  // and hence "step on the ball" — push the rudder on the side the ball is on.
  const tubeR = r * 0.62;
  const tubeCy = r * 0.52;
  const tubeSpan = 34 * DEG;
  ctx.save();
  ctx.translate(0, tubeCy - tubeR);

  ctx.beginPath();
  ctx.arc(0, 0, tubeR, Math.PI / 2 - tubeSpan, Math.PI / 2 + tubeSpan);
  ctx.lineWidth = r * 0.19;
  ctx.strokeStyle = t.face;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.lineWidth = Math.max(1, r * 0.014);
  ctx.strokeStyle = t.markingDim;
  ctx.stroke();

  // The two wire cage marks: centred = coordinated.
  const cage = 5.5 * DEG;
  for (let i = -1; i <= 1; i += 2) {
    const a = Math.PI / 2 + i * cage;
    const cx = Math.cos(a);
    const cy = Math.sin(a);
    ctx.beginPath();
    ctx.moveTo(cx * (tubeR - r * 0.1), cy * (tubeR - r * 0.1));
    ctx.lineTo(cx * (tubeR + r * 0.1), cy * (tubeR + r * 0.1));
    ctx.lineWidth = Math.max(1, r * 0.02);
    ctx.strokeStyle = t.marking;
    ctx.stroke();
  }

  const ballOff = -clamp(s.slip / TC_BALL_FULL_G, -1, 1) * tubeSpan * 0.82;
  const ba = Math.PI / 2 + ballOff;
  ctx.beginPath();
  ctx.arc(Math.cos(ba) * tubeR, Math.sin(ba) * tubeR, r * 0.075, 0, TAU);
  ctx.fillStyle = t.marking;
  ctx.fill();
  ctx.restore();

  // The legend is on the real instrument for a reason: a turn coordinator is
  // not an attitude indicator and must not be flown as one.
  drawCenteredText(ctx, 'NO PITCH INFORMATION', 0, r * 0.86, f.legend, t.markingDim);
  drawCenteredText(ctx, '2 MIN', 0, -r * 0.62, f.legend, t.markingDim);
}

// ===========================================================================
// 5. Heading indicator
// ===========================================================================

const HDG_CARDINALS = ['N', 'E', 'S', 'W'];
const HDG_NUMERALS = ['3', '6', '12', '15', '21', '24', '30', '33'];
/** Compass angle, in radians, of each entry in HDG_NUMERALS. */
const HDG_NUMERAL_ANGLES = [
  30 * DEG,
  60 * DEG,
  120 * DEG,
  150 * DEG,
  210 * DEG,
  240 * DEG,
  300 * DEG,
  330 * DEG,
];

export function drawHeading(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  _config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  // The CARD rotates and the index is fixed, not the other way round. That is
  // what makes the instrument usable: whatever heading you are flying sits at
  // the top, so the card is a plan view of the world seen from the cockpit and
  // a bearing you read off the left of the card really is off your left wing.
  ctx.save();
  ctx.rotate(-s.heading);

  const rTick = r * 0.92;
  for (let deg = 0; deg < 360; deg += 5) {
    const a = deg * DEG;
    const major = deg % 10 === 0;
    drawRadial(
      ctx,
      a,
      rTick - r * (major ? 0.14 : 0.08),
      rTick,
      r * (major ? 0.026 : 0.016),
      major ? t.marking : t.markingDim,
    );
  }

  for (let i = 0; i < 4; i++) {
    drawLabel(ctx, HDG_CARDINALS[i], r * 0.6, i * (Math.PI / 2), f.numLg, t.marking, true);
  }
  for (let i = 0; i < HDG_NUMERALS.length; i++) {
    drawLabel(ctx, HDG_NUMERALS[i], r * 0.62, HDG_NUMERAL_ANGLES[i], f.num, t.marking, true);
  }

  ctx.restore();

  // Fixed lubber line at the top of the case.
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.94);
  ctx.lineTo(-r * 0.07, -r * 0.94 - r * 0.12);
  ctx.lineTo(r * 0.07, -r * 0.94 - r * 0.12);
  ctx.closePath();
  ctx.fillStyle = t.marking;
  ctx.fill();

  // Fixed aircraft symbol, plan view, nose up.
  ctx.strokeStyle = t.needle;
  ctx.lineWidth = Math.max(1.5, r * 0.04);
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.42);
  ctx.lineTo(0, r * 0.34);
  ctx.moveTo(-r * 0.32, -r * 0.02);
  ctx.lineTo(r * 0.32, -r * 0.02);
  ctx.moveTo(-r * 0.13, r * 0.28);
  ctx.lineTo(r * 0.13, r * 0.28);
  ctx.stroke();
}

// ===========================================================================
// 6. Vertical speed indicator
// ===========================================================================

/**
 * Zero is at the 9 o'clock position and climb runs clockwise over the top.
 *
 * The scale is deliberately NON-LINEAR: the first 1000 fpm gets 110 degrees of
 * arc and the second 1000 fpm only 60. That is how the real instrument is
 * calibrated, and it is the right call — you fly an approach at 500 fpm and a
 * level-off within 100 fpm, so precision is worth having near zero, whereas
 * beyond 1000 fpm the only question is "how much too fast", which needs one
 * significant figure.
 */
const VSI_ZERO = -90 * DEG;
const VSI_SPAN_INNER = 110 * DEG; // 0 .. 1000 fpm
const VSI_SPAN_OUTER = 60 * DEG; // 1000 .. 2000 fpm
const VSI_MINOR = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1250, 1500, 1750];
const VSI_MAJOR = [500, 1000, 1500, 2000];

function vsiAngle(fpm: number): number {
  const sign = fpm < 0 ? -1 : 1;
  const m = Math.min(Math.abs(fpm), 2000);
  const d =
    m <= 1000
      ? (m / 1000) * VSI_SPAN_INNER
      : VSI_SPAN_INNER + ((m - 1000) / 1000) * VSI_SPAN_OUTER;
  return VSI_ZERO + sign * d;
}

export function drawVerticalSpeed(
  ctx: CanvasRenderingContext2D,
  size: number,
  _state: AircraftState,
  _config: AircraftConfig,
  s: SmoothedInstruments,
): void {
  const t = readTheme();
  const d = derive(t);
  const f = fontsFor(size, t);
  const r = begin(ctx, size);

  const rTick = r * 0.93;

  drawRadial(ctx, VSI_ZERO, rTick - r * 0.17, rTick, r * 0.032, t.marking);
  for (let i = 0; i < VSI_MINOR.length; i++) {
    const v = VSI_MINOR[i];
    drawRadial(ctx, vsiAngle(v), rTick - r * 0.08, rTick, r * 0.016, t.markingDim);
    drawRadial(ctx, vsiAngle(-v), rTick - r * 0.08, rTick, r * 0.016, t.markingDim);
  }
  for (let i = 0; i < VSI_MAJOR.length; i++) {
    const v = VSI_MAJOR[i];
    drawRadial(ctx, vsiAngle(v), rTick - r * 0.15, rTick, r * 0.028, t.marking);
    drawRadial(ctx, vsiAngle(-v), rTick - r * 0.15, rTick, r * 0.028, t.marking);
  }

  drawLabel(ctx, '0', r * 0.66, VSI_ZERO, f.num, t.marking, false);
  drawLabel(ctx, '1', r * 0.66, vsiAngle(1000), f.num, t.marking, false);
  drawLabel(ctx, '2', r * 0.66, vsiAngle(2000), f.num, t.marking, false);
  drawLabel(ctx, '1', r * 0.66, vsiAngle(-1000), f.num, t.marking, false);
  drawLabel(ctx, '2', r * 0.66, vsiAngle(-2000), f.num, t.marking, false);

  // The legends sit inboard of the numeral ring: the 1000 fpm numerals live at
  // 20 degrees either side of the top, which is exactly where a top-of-dial
  // legend would otherwise land.
  drawCenteredText(ctx, 'UP', r * 0.5, -r * 0.15, f.legend, t.markingDim);
  drawCenteredText(ctx, 'DN', r * 0.5, r * 0.15, f.legend, t.markingDim);
  drawCenteredText(ctx, 'VERT SPEED', 0, -r * 0.34, f.legend, t.markingDim);
  drawCenteredText(ctx, '100 FT/MIN', 0, r * 0.34, f.legend, t.markingDim);

  drawNeedle(ctx, vsiAngle(s.vs), r * 0.82, r * 0.042, 'long', t.needle, d.shadow);
  drawHub(ctx, r * 0.06, t.face, t.marking);
}
