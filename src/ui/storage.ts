/**
 * localStorage, defensively.
 *
 * Private browsing, a full quota and a locked-down iframe all throw from
 * different places — reading, writing, and even touching `window.localStorage`.
 * Every entry point here is wrapped and fails silently: losing a best score is
 * never a reason to stop a flight.
 */

import { DEFAULT_SETTINGS, type Settings } from '../core/types';

const PREFIX = 'openskies.';
const SETTINGS_KEY = `${PREFIX}settings`;
const SCORES_KEY = `${PREFIX}bestScores`;

export interface BestScore {
  /** Points for the landing challenge, seconds for the ring race. */
  value: number;
  /** Human-readable breakdown, e.g. "-142 fpm, 3 m off centreline". */
  detail: string;
  /** ISO date, so the card can say when it was set. */
  date: string;
}

/**
 * Scoring direction per challenge. The landing challenge awards points, so
 * higher wins; the ring race records a time, so lower wins.
 */
export function isLowerBetter(key: string): boolean {
  return key.indexOf('ring-race') >= 0 || key.indexOf('time') >= 0;
}

function store(): Storage | null {
  try {
    const s = window.localStorage;
    // Touching a property is what actually throws in some privacy modes.
    const probe = `${PREFIX}probe`;
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

function readJson(key: string): unknown {
  try {
    const s = store();
    if (!s) return null;
    const raw = s.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): boolean {
  try {
    const s = store();
    if (!s) return false;
    s.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Merged over DEFAULT_SETTINGS field by field, so a stored blob written by an
 * older build (or hand-edited into nonsense) can never produce a NaN draw
 * distance.
 */
export function loadSettings(): Settings {
  const raw = readJson(SETTINGS_KEY);
  const d = DEFAULT_SETTINGS;
  if (!isRecord(raw)) return { ...d };
  const quality = raw.quality;
  return {
    quality: quality === 'low' || quality === 'medium' || quality === 'high' ? quality : d.quality,
    drawDistance: num(raw.drawDistance, d.drawDistance),
    treeDensity: num(raw.treeDensity, d.treeDensity),
    shadows: bool(raw.shadows, d.shadows),
    pitchSensitivity: num(raw.pitchSensitivity, d.pitchSensitivity),
    rollSensitivity: num(raw.rollSensitivity, d.rollSensitivity),
    yawSensitivity: num(raw.yawSensitivity, d.yawSensitivity),
    invertPitch: bool(raw.invertPitch, d.invertPitch),
    windDirectionDeg: num(raw.windDirectionDeg, d.windDirectionDeg),
    windSpeedKt: num(raw.windSpeedKt, d.windSpeedKt),
    turbulence: num(raw.turbulence, d.turbulence),
    timeOfDay: num(raw.timeOfDay, d.timeOfDay),
    masterVolume: num(raw.masterVolume, d.masterVolume),
    hudEnabled: bool(raw.hudEnabled, d.hudEnabled),
  };
}

export function saveSettings(s: Settings): void {
  writeJson(SETTINGS_KEY, s);
}

// ---------------------------------------------------------------------------
// Best scores
// ---------------------------------------------------------------------------

export function loadBestScores(): Record<string, BestScore> {
  const raw = readJson(SCORES_KEY);
  const out: Record<string, BestScore> = {};
  if (!isRecord(raw)) return out;
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (!isRecord(entry)) continue;
    const value = entry.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    out[key] = {
      value,
      detail: typeof entry.detail === 'string' ? entry.detail : '',
      date: typeof entry.date === 'string' ? entry.date : '',
    };
  }
  return out;
}

export function loadBestScore(key: string): BestScore | null {
  const all = loadBestScores();
  return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
}

/**
 * Stores `score` if it beats what is already there.
 * Returns true when it was a new best — the caller uses that to decide whether
 * to say "New best time".
 */
export function saveBestScore(key: string, score: BestScore): boolean {
  const all = loadBestScores();
  const previous = Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
  if (previous) {
    const better = isLowerBetter(key) ? score.value < previous.value : score.value > previous.value;
    if (!better) return false;
  }
  all[key] = score;
  writeJson(SCORES_KEY, all);
  // Report the new best even if the write failed: it was still the best flight
  // of this session, and the pilot deserves to be told.
  return true;
}

export function clearBestScores(): void {
  try {
    const s = store();
    if (s) s.removeItem(SCORES_KEY);
  } catch {
    /* no-op */
  }
}
