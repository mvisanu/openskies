/**
 * Canvas drawing primitives for the instrument panel.
 *
 * ===========================================================================
 * ANGLE CONVENTION
 * ===========================================================================
 * Every angle taken or returned by this module is in RADIANS, measured with
 *
 *     0        = straight up (12 o'clock on the dial)
 *     positive = clockwise
 *
 * so an angle of +PI/2 is 3 o'clock and -PI/2 is 9 o'clock. This is the way
 * instrument scales are actually specified ("the green arc starts 40 degrees
 * clockwise of the top") and it keeps the dial maths free of the -PI/2 offset
 * that the canvas `arc()` API needs. Use `polarX`/`polarY` to place a point and
 * `arcAngle()` when you have to hand an angle to `ctx.arc()`.
 *
 * Every helper assumes the context has ALREADY been translated so that (0, 0)
 * is the centre of the dial, and that the caller has scaled for
 * devicePixelRatio. Nothing here reads or writes module state except the theme
 * cache, so the helpers are safe to call in any order.
 *
 * COLOUR POLICY
 * -------------
 * No colour is written down in this file. Everything comes out of the CSS
 * custom properties in `styles/tokens.css` via `readTheme()`, so the token file
 * stays the single source of truth and a re-theme needs no TypeScript change.
 */

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

export interface GaugeTheme {
  /** Dial face — near black. */
  face: string;
  /** Raised bezel ring around the face. */
  bezel: string;
  /** Radium-lume cream: numerals, major ticks, needles. */
  marking: string;
  /** Dimmer cream: minor ticks and secondary lettering. */
  markingDim: string;
  /** Needle fill. */
  needle: string;
  /** Annunciator green — safe / on. */
  green: string;
  /** Annunciator amber — caution. */
  amber: string;
  /** Annunciator red — warning / limit. */
  red: string;
  /** Sectional-chart magenta — HUD digital data and bug markers only. */
  magenta: string;
  cyan: string;
  /** Barlow Semi Condensed stack, for dial numerals. */
  fontDisplay: string;
  /** IBM Plex Mono stack, for every digital readout. */
  fontData: string;
}

let themeCache: GaugeTheme | null = null;

/**
 * Read the live values of the design tokens off `document.documentElement`.
 *
 * The result is cached — `getComputedStyle` is a layout-flushing call and this
 * runs inside a 60 Hz draw loop. Call `invalidateTheme()` if the stylesheet is
 * swapped at runtime.
 *
 * The fallbacks are deliberately CSS *named* colours, not hex literals: they
 * only ever apply if tokens.css failed to load at all, in which case the panel
 * should still be legible rather than invisible.
 */
export function readTheme(): GaugeTheme {
  if (themeCache) return themeCache;

  const cs = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string): string => {
    const v = cs.getPropertyValue(name).trim();
    return v.length > 0 ? v : fallback;
  };

  themeCache = {
    face: read('--os-ink', 'black'),
    bezel: read('--os-bezel', 'dimgray'),
    marking: read('--os-radium', 'white'),
    markingDim: read('--os-radium-dim', 'silver'),
    needle: read('--os-radium', 'white'),
    green: read('--os-green', 'lime'),
    amber: read('--os-amber', 'orange'),
    red: read('--os-red', 'red'),
    magenta: read('--os-magenta', 'magenta'),
    cyan: read('--os-cyan', 'cyan'),
    fontDisplay: read('--os-font-display', 'sans-serif'),
    fontData: read('--os-font-data', 'monospace'),
  };
  return themeCache;
}

/** Drop the cached theme so the next `readTheme()` re-reads the tokens. */
export function invalidateTheme(): void {
  themeCache = null;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

export const TAU = Math.PI * 2;

/** X of a point `r` from the dial centre at dial angle `a`. */
export function polarX(r: number, a: number): number {
  return r * Math.sin(a);
}

/** Y of a point `r` from the dial centre at dial angle `a` (canvas Y is down). */
export function polarY(r: number, a: number): number {
  return -r * Math.cos(a);
}

/** Convert a dial angle to the angle `ctx.arc()` wants (0 = +X, clockwise). */
export function arcAngle(a: number): number {
  return a - Math.PI / 2;
}

// ---------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------

/**
 * Blend two token colours. Used where the design needs a shade the token file
 * does not name — the attitude indicator's sky and ground, for instance, are
 * the cyan and amber tokens pulled most of the way down toward the dial face so
 * they read as instrument blue and instrument brown rather than as annunciator
 * colours. Both inputs must be `#rgb` or `#rrggbb`; anything else returns `b`.
 *
 * Cold path only: this allocates a string. Call it once per theme, not per
 * frame.
 */
export function mixHex(a: string, b: string, t: number): string {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (ca < 0 || cb < 0) return b;
  const ar = (ca >> 16) & 255;
  const ag = (ca >> 8) & 255;
  const ab = ca & 255;
  const br = (cb >> 16) & 255;
  const bg = (cb >> 8) & 255;
  const bb = cb & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return `rgb(${r},${g},${bl})`;
}

/** `#rgb` / `#rrggbb` -> 0xRRGGBB, or -1 if it is not a hex colour. */
function parseHex(c: string): number {
  if (c.charCodeAt(0) !== 35) return -1; // '#'
  if (c.length === 4) {
    const r = parseInt(c[1] + c[1], 16);
    const g = parseInt(c[2] + c[2], 16);
    const b = parseInt(c[3] + c[3], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return -1;
    return (r << 16) | (g << 8) | b;
  }
  if (c.length === 7) {
    const v = parseInt(c.slice(1), 16);
    return Number.isNaN(v) ? -1 : v;
  }
  return -1;
}

/**
 * The same colour at reduced opacity, without a per-frame string allocation at
 * the call site. Cold path — cache the result.
 */
export function withAlpha(hex: string, alpha: number): string {
  const c = parseHex(hex);
  if (c < 0) return hex;
  return `rgba(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255},${alpha})`;
}

// ---------------------------------------------------------------------------
// Number -> string cache
// ---------------------------------------------------------------------------

const numCache = new Map<number, string>();

/**
 * `String(n)` with memoisation. Tape scales and dial numerals ask for the same
 * few hundred integers over and over; without this the HUD would allocate a
 * dozen strings a frame purely to label its tick marks.
 */
export function numStr(n: number): string {
  let s = numCache.get(n);
  if (s === undefined) {
    if (numCache.size > 1024) numCache.clear();
    s = String(n);
    numCache.set(n, s);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/**
 * The instrument case: a raised bezel ring with the near-black face recessed
 * inside it. The only highlight is a single hairline stroke just inside the
 * bezel — real bezels catch one line of light, they do not glow.
 *
 * Returns the radius of the usable face so the caller can lay its scale out
 * relative to it.
 */
export function drawBezel(ctx: CanvasRenderingContext2D, r: number): number {
  const t = readTheme();
  const faceR = r * 0.9;

  ctx.beginPath();
  ctx.arc(0, 0, r, 0, TAU);
  ctx.fillStyle = t.bezel;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, faceR, 0, TAU);
  ctx.fillStyle = t.face;
  ctx.fill();

  // Single inner stroke: the lip of the bezel where it meets the glass.
  ctx.beginPath();
  ctx.arc(0, 0, faceR + r * 0.02, 0, TAU);
  ctx.lineWidth = Math.max(1, r * 0.012);
  ctx.strokeStyle = t.markingDim;
  ctx.globalAlpha = 0.28;
  ctx.stroke();
  ctx.globalAlpha = 1;

  return faceR;
}

/**
 * `steps + 1` radial tick marks evenly spaced from `a0` to `a1` inclusive,
 * drawn inward from radius `rOuter`.
 */
export function drawTickArc(
  ctx: CanvasRenderingContext2D,
  rOuter: number,
  tickLength: number,
  a0: number,
  a1: number,
  steps: number,
  lineWidth: number,
  color: string,
): void {
  if (steps < 0) return;
  const rInner = rOuter - tickLength;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const a = steps === 0 ? a0 : a0 + ((a1 - a0) * i) / steps;
    const s = Math.sin(a);
    const c = Math.cos(a);
    ctx.moveTo(rInner * s, -rInner * c);
    ctx.lineTo(rOuter * s, -rOuter * c);
  }
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = color;
  ctx.lineCap = 'butt';
  ctx.stroke();
}

/** A single radial line — the red Vne line, the VSI zero index, and so on. */
export function drawRadial(
  ctx: CanvasRenderingContext2D,
  a: number,
  r0: number,
  r1: number,
  lineWidth: number,
  color: string,
): void {
  const s = Math.sin(a);
  const c = Math.cos(a);
  ctx.beginPath();
  ctx.moveTo(r0 * s, -r0 * c);
  ctx.lineTo(r1 * s, -r1 * c);
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = color;
  ctx.lineCap = 'butt';
  ctx.stroke();
}

/** A range arc — the airspeed indicator's white/green/yellow bands. */
export function drawColouredArc(
  ctx: CanvasRenderingContext2D,
  r: number,
  a0: number,
  a1: number,
  width: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.arc(0, 0, r, arcAngle(a0), arcAngle(a1));
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.lineCap = 'butt';
  ctx.stroke();
}

export type NeedleStyle =
  /** Slim tapered blade — the altimeter hundreds hand, the ASI pointer. */
  | 'long'
  /** Short and broad — the altimeter thousands hand. */
  | 'short'
  /** Constant-width wire. */
  | 'thin'
  /** Wire shaft with a small solid triangle at the tip — ten-thousands hand. */
  | 'pointer'
  /** Double-ended bar through the hub. */
  | 'bar';

/**
 * Draw a needle pointing at dial angle `a`.
 *
 * The needle carries a soft dark drop shadow. That is not decoration: a cream
 * needle crossing a cream tick mark on a black face would otherwise vanish at
 * the crossing, and on the real instrument the needle sits several millimetres
 * above the dial and casts exactly this shadow.
 */
export function drawNeedle(
  ctx: CanvasRenderingContext2D,
  a: number,
  length: number,
  width: number,
  style: NeedleStyle,
  color: string,
  shadowColor: string,
): void {
  ctx.save();
  ctx.rotate(a);

  ctx.shadowColor = shadowColor;
  ctx.shadowBlur = Math.max(1, width * 1.2);
  ctx.shadowOffsetX = width * 0.35;
  ctx.shadowOffsetY = width * 0.5;
  ctx.fillStyle = color;

  const tail = length * 0.16;
  ctx.beginPath();
  switch (style) {
    case 'long':
      ctx.moveTo(-width * 0.5, tail);
      ctx.lineTo(-width * 0.5, -length * 0.55);
      ctx.lineTo(-width * 0.22, -length * 0.92);
      ctx.lineTo(0, -length);
      ctx.lineTo(width * 0.22, -length * 0.92);
      ctx.lineTo(width * 0.5, -length * 0.55);
      ctx.lineTo(width * 0.5, tail);
      break;
    case 'short':
      ctx.moveTo(-width * 0.5, tail);
      ctx.lineTo(-width * 0.85, -length * 0.42);
      ctx.lineTo(-width * 0.3, -length * 0.9);
      ctx.lineTo(0, -length);
      ctx.lineTo(width * 0.3, -length * 0.9);
      ctx.lineTo(width * 0.85, -length * 0.42);
      ctx.lineTo(width * 0.5, tail);
      break;
    case 'thin':
      ctx.moveTo(-width * 0.5, tail);
      ctx.lineTo(-width * 0.5, -length);
      ctx.lineTo(width * 0.5, -length);
      ctx.lineTo(width * 0.5, tail);
      break;
    case 'pointer':
      ctx.moveTo(-width * 0.4, tail);
      ctx.lineTo(-width * 0.4, -length * 0.74);
      ctx.lineTo(-width * 1.6, -length * 0.74);
      ctx.lineTo(0, -length);
      ctx.lineTo(width * 1.6, -length * 0.74);
      ctx.lineTo(width * 0.4, -length * 0.74);
      ctx.lineTo(width * 0.4, tail);
      break;
    case 'bar':
      ctx.moveTo(-width * 0.5, length * 0.55);
      ctx.lineTo(-width * 0.5, -length);
      ctx.lineTo(width * 0.5, -length);
      ctx.lineTo(width * 0.5, length * 0.55);
      break;
  }
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

/** The hub the needles turn on. */
export function drawHub(ctx: CanvasRenderingContext2D, r: number, color: string, rim: string): void {
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, TAU);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = Math.max(1, r * 0.22);
  ctx.strokeStyle = rim;
  ctx.stroke();
}

/**
 * A dial numeral at radius `r`, dial angle `a`.
 *
 * `rotate` = true prints the numeral the way it is silk-screened on a rotating
 * card (its feet toward the centre, so it turns with the dial); false keeps it
 * upright, which is what a fixed dial face wants.
 */
export function drawLabel(
  ctx: CanvasRenderingContext2D,
  text: string,
  r: number,
  a: number,
  font: string,
  color: string,
  rotate: boolean,
): void {
  ctx.save();
  ctx.translate(polarX(r, a), polarY(r, a));
  if (rotate) ctx.rotate(a);
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

/** Plain centred text at an arbitrary point in the current transform. */
export function drawCenteredText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  color: string,
): void {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y);
}

/**
 * A counter-drum window — the recessed, framed aperture the altimeter shows its
 * Kollsman setting through, reused here to show the altitude digitally. `x`,`y`
 * is the top-left corner of the aperture in the current transform.
 */
export function drawDrum(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  text: string,
  font: string,
  faceColor: string,
  textColor: string,
  frameColor: string,
): void {
  ctx.fillStyle = faceColor;
  ctx.fillRect(x, y, w, h);

  ctx.lineWidth = Math.max(1, h * 0.07);
  ctx.strokeStyle = frameColor;
  ctx.strokeRect(x, y, w, h);

  ctx.font = font;
  ctx.fillStyle = textColor;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + w - h * 0.24, y + h * 0.54);
}
