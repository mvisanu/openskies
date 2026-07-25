/**
 * Debug overlay — backtick to toggle (main.ts owns the key, this owns the DOM).
 *
 * It reads like a maintenance readout, not a game HUD: fixed-width rows, right
 * aligned figures, no colour except when a number crosses a line that matters
 * (frame budget, stall, over-g). It writes at 5 Hz. Painting eighteen text
 * nodes at 144 Hz to measure the cost of painting is a good way to measure
 * yourself instead of the sim.
 */

import type { AircraftState } from '../core/types';
import { M_TO_FT, MS_TO_KT, RAD } from '../core/units';
import { el } from './dom';

export interface DebugStats {
  /** Rolling average frames per second. */
  fps: number;
  /** 1% low — the number that actually describes whether it feels smooth. */
  fps1Low: number;
  frameMs: number;
  physicsMs: number;
  /** Fixed steps consumed by the last frame. */
  physicsSteps: number;
  drawCalls: number;
  triangles: number;
  /** Terrain chunks currently resident. */
  chunks: number;
}

const UPDATE_INTERVAL_MS = 200; // 5 Hz

interface Row {
  value: HTMLElement;
  /** Applies an annunciator colour class, or '' for the normal cream. */
  state?: (raw: number) => string;
}

export class DebugOverlay {
  readonly root: HTMLElement;

  private rows = new Map<string, Row>();
  private lastUpdate = 0;
  private visible = false;

  constructor(container: HTMLElement) {
    this.root = el('div', {
      class: 'os-debug',
      attrs: { role: 'status', 'aria-live': 'off', 'aria-label': 'Performance and flight data overlay' },
    });
    this.root.hidden = true;

    this.section('Frame');
    this.row('fps', 'FPS avg', (v) => (v < 30 ? 'is-red' : v < 50 ? 'is-amber' : 'is-green'));
    this.row('fps1', 'FPS 1% low', (v) => (v < 24 ? 'is-red' : v < 40 ? 'is-amber' : ''));
    this.row('frame', 'Frame', (v) => (v > 20 ? 'is-amber' : ''));
    this.row('phys', 'Physics');
    this.row('steps', 'Steps', (v) => (v > 8 ? 'is-amber' : ''));

    this.section('Scene');
    this.row('draws', 'Draw calls');
    this.row('tris', 'Triangles');
    this.row('chunks', 'Chunks');

    this.section('Aircraft');
    this.row('posx', 'Pos X');
    this.row('posz', 'Pos Z');
    this.row('msl', 'Alt MSL');
    this.row('agl', 'Alt AGL', (v) => (v < 50 ? 'is-amber' : ''));
    this.row('ias', 'IAS');
    this.row('tas', 'TAS');
    this.row('aoa', 'AoA', (v) => (v > 15 ? 'is-red' : v > 12 ? 'is-amber' : ''));
    this.row('g', 'Load', (v) => (v > 3.8 || v < -1.5 ? 'is-red' : ''));

    container.appendChild(this.root);
  }

  private section(label: string): void {
    this.root.appendChild(el('div', { class: 'os-debug__section', text: label }));
  }

  private row(key: string, label: string, state?: (raw: number) => string): void {
    const value = el('span', { class: 'os-debug__v os-num', text: '—' });
    this.root.appendChild(
      el('div', { class: 'os-debug__row' }, [el('span', { class: 'os-debug__k', text: label }), value]),
    );
    this.rows.set(key, { value, state });
  }

  private set(key: string, text: string, raw?: number): void {
    const row = this.rows.get(key);
    if (!row) return;
    if (row.value.textContent !== text) row.value.textContent = text;
    if (row.state && raw !== undefined) {
      const cls = row.state(raw);
      const next = cls ? `os-debug__v os-num ${cls}` : 'os-debug__v os-num';
      if (row.value.className !== next) row.value.className = next;
    }
  }

  /** Call every frame; the overlay decides when it is worth repainting. */
  update(stats: DebugStats, state: AircraftState): void {
    if (!this.visible) return;
    const now = performance.now();
    if (now - this.lastUpdate < UPDATE_INTERVAL_MS) return;
    this.lastUpdate = now;

    this.set('fps', stats.fps.toFixed(0), stats.fps);
    this.set('fps1', stats.fps1Low.toFixed(0), stats.fps1Low);
    this.set('frame', `${stats.frameMs.toFixed(1)} ms`, stats.frameMs);
    this.set('phys', `${stats.physicsMs.toFixed(2)} ms`, stats.physicsMs);
    this.set('steps', String(stats.physicsSteps), stats.physicsSteps);

    this.set('draws', String(stats.drawCalls));
    this.set('tris', stats.triangles >= 1000 ? `${(stats.triangles / 1000).toFixed(0)}k` : String(stats.triangles));
    this.set('chunks', String(stats.chunks));

    this.set('posx', `${state.position.x.toFixed(0)} m`);
    this.set('posz', `${state.position.z.toFixed(0)} m`);
    const mslFt = state.position.y * M_TO_FT;
    const aglFt = state.altitudeAGL * M_TO_FT;
    this.set('msl', `${mslFt.toFixed(0)} ft`);
    this.set('agl', `${aglFt.toFixed(0)} ft`, aglFt);
    this.set('ias', `${(state.ias * MS_TO_KT).toFixed(1)} kt`);
    this.set('tas', `${(state.tas * MS_TO_KT).toFixed(1)} kt`);
    const aoaDeg = state.aoa * RAD;
    this.set('aoa', `${aoaDeg.toFixed(1)}°`, aoaDeg);
    this.set('g', `${state.loadFactor.toFixed(2)} g`, state.loadFactor);
  }

  toggle(): void {
    this.setVisible(!this.visible);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.root.hidden = !visible;
    this.lastUpdate = 0;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  dispose(): void {
    this.rows.clear();
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}
