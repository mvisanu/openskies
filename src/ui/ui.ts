/**
 * UiManager — the one object main.ts talks to.
 *
 * It owns every screen, decides which single screen is open, routes Escape,
 * and draws the sectional-chart backdrop that sits behind the title screen.
 *
 * The backdrop is the one loud idea in this interface. A flight simulator menu
 * has no business looking like an analytics dashboard, so instead of a blurred
 * photograph or a gradient it is a procedurally drawn VFR sectional: topographic
 * contours pulled from the same simplex noise that builds the terrain, a magenta
 * airspace ring with the solid-plus-dashed pairing a pilot reads as a controlled
 * surface area, VFR waypoint triangles and a faint lat/long graticule. It is
 * drawn once per resize at around 7% opacity behind a scrim — it is paper
 * texture, not an illustration, and no text ever sits on it unprotected.
 */

import '../styles/ui.css';

import { emit } from '../core/events';
import type { Airport, GameMode, Settings, SpawnRequest } from '../core/types';
import { SimplexNoise } from '../world/noise';
import { ControlsCard } from './controlsCard';
import { DebugOverlay } from './debugOverlay';
import { el, on, token } from './dom';
import { MainMenu } from './mainMenu';
import { PauseMenu } from './pauseMenu';
import { SettingsPanel } from './settingsPanel';
import { loadSettings, saveSettings } from './storage';
import { Toast, type ToastKind } from './toast';

export interface UiManagerOptions {
  airports?: Airport[];
  /** Starting settings. Omit to use whatever is in localStorage. */
  settings?: Settings;
  onStart: (mode: GameMode, spawn: SpawnRequest) => void;
  onResume: () => void;
  onRestart: () => void;
  /** Called before the main menu comes back up. */
  onChangeAirport: () => void;
  onSettingsChange: (s: Settings) => void;
}

type ScreenName = 'main' | 'pause' | 'settings' | 'controls';

const CHART_SEED = 20260725;

export class UiManager {
  readonly debug: DebugOverlay;
  readonly root: HTMLElement;

  private opts: UiManagerOptions;
  private layer: HTMLElement;
  private backdrop: HTMLElement;
  private chart: HTMLCanvasElement;
  private noise = new SimplexNoise(CHART_SEED);

  private mainMenu: MainMenu;
  private pauseMenu: PauseMenu;
  private settingsPanel: SettingsPanel;
  private controlsCard: ControlsCard;
  private toasts: Toast;

  private stack: ScreenName[] = [];
  private currentSettings: Settings;
  private chartDirty = true;
  private resizeTimer = 0;
  private teardown: Array<() => void> = [];

  constructor(root: HTMLElement, opts: UiManagerOptions) {
    this.root = root;
    this.opts = opts;
    this.currentSettings = opts.settings ? { ...opts.settings } : loadSettings();

    this.chart = el('canvas', { class: 'os-chart', attrs: { 'aria-hidden': 'true' } });
    this.backdrop = el('div', { class: 'os-backdrop', attrs: { 'aria-hidden': 'true' } }, [
      this.chart,
      el('div', { class: 'os-backdrop__scrim' }),
    ]);
    this.backdrop.hidden = true;

    this.layer = el('div', { class: 'os-ui' }, this.backdrop);
    root.appendChild(this.layer);

    this.mainMenu = new MainMenu(this.layer, {
      airports: opts.airports ?? [],
      onStart: (mode, spawn) => {
        this.setStack([]);
        this.opts.onStart(mode, spawn);
      },
      onOpenSettings: () => this.push('settings'),
      onOpenControls: () => this.push('controls'),
    });

    this.pauseMenu = new PauseMenu(this.layer, {
      onResume: () => this.resume(),
      onRestart: () => {
        this.setStack([]);
        this.opts.onRestart();
      },
      onChangeAirport: () => {
        this.opts.onChangeAirport();
        this.showMainMenu();
      },
      onOpenSettings: () => this.push('settings'),
      onOpenControls: () => this.push('controls'),
    });

    this.settingsPanel = new SettingsPanel(this.layer, {
      onChange: (s) => this.applySettings(s),
      onClose: () => this.back(),
    });
    this.settingsPanel.setSettings(this.currentSettings);

    this.controlsCard = new ControlsCard(this.layer, { onClose: () => this.back() });

    this.debug = new DebugOverlay(this.layer);
    this.toasts = new Toast(this.layer);

    this.teardown.push(on(window, 'keydown', (ev: KeyboardEvent) => this.onKey(ev), { capture: true }));
    this.teardown.push(on(window, 'resize', () => this.onResize()));
  }

  // -------------------------------------------------------------------------
  // Screen routing — exactly one screen is open at a time
  // -------------------------------------------------------------------------

  private setStack(next: ScreenName[]): void {
    const previous = this.stack;
    this.stack = next;
    const top = next.length > 0 ? next[next.length - 1] : null;

    // Show the incoming screen before hiding the outgoing one: the outgoing
    // screen restores focus to its trigger on hide, and that trigger has to be
    // visible when it happens.
    if (top === 'main' && !this.mainMenu.isVisible) this.mainMenu.show();
    if (top === 'pause' && !this.pauseMenu.isVisible) this.pauseMenu.show();
    if (top === 'settings' && !this.settingsPanel.isVisible) this.settingsPanel.show();
    if (top === 'controls' && !this.controlsCard.isVisible) this.controlsCard.show();

    if (top !== 'main' && this.mainMenu.isVisible) this.mainMenu.hide();
    if (top !== 'pause' && this.pauseMenu.isVisible) this.pauseMenu.hide();
    if (top !== 'settings' && this.settingsPanel.isVisible) this.settingsPanel.hide();
    if (top !== 'controls' && this.controlsCard.isVisible) this.controlsCard.hide();

    const wantsChart = next.length > 0 && next[0] === 'main';
    this.backdrop.hidden = !wantsChart;
    if (wantsChart && this.chartDirty) this.drawChart();

    const previousTop = previous.length > 0 ? previous[previous.length - 1] : null;
    if (previousTop !== top) emit('ui:screen', { screen: top ?? 'none' });
  }

  private push(screen: ScreenName): void {
    this.setStack(this.stack.concat(screen));
  }

  /** Escape / Close: unwind one level, or leave the menus entirely. */
  private back(): void {
    if (this.stack.length > 1) {
      this.setStack(this.stack.slice(0, -1));
      return;
    }
    const only = this.stack.length === 1 ? this.stack[0] : null;
    if (only === 'pause') {
      this.resume();
      return;
    }
    // The main menu is the floor. Nothing to back out to.
  }

  private resume(): void {
    this.setStack([]);
    this.opts.onResume();
  }

  private onKey(ev: KeyboardEvent): void {
    if (this.stack.length === 0) return;
    const top = this.stack[this.stack.length - 1];
    if (ev.key === 'Escape') {
      // On the main menu, Escape belongs to the spawn list (it collapses an
      // open airport), so let it through.
      if (top === 'main') return;
      ev.preventDefault();
      ev.stopPropagation();
      this.back();
      return;
    }
    if ((ev.key === 'p' || ev.key === 'P') && top === 'pause') {
      ev.preventDefault();
      ev.stopPropagation();
      this.resume();
    }
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  showMainMenu(): void {
    this.setStack(['main']);
  }

  showPause(): void {
    this.setStack(['pause']);
  }

  showSettings(): void {
    if (this.stack.length === 0) this.setStack(['main', 'settings']);
    else this.push('settings');
  }

  showControls(): void {
    if (this.stack.length === 0) this.setStack(['main', 'controls']);
    else this.push('controls');
  }

  hideAll(): void {
    this.setStack([]);
  }

  toast(message: string, kind: ToastKind = 'info'): void {
    this.toasts.show(message, kind);
  }

  setAirports(airports: Airport[]): void {
    this.mainMenu.setAirports(airports);
  }

  get isMenuOpen(): boolean {
    return this.stack.length > 0;
  }

  get screen(): string {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1] : 'none';
  }

  get settings(): Settings {
    return { ...this.currentSettings };
  }

  /** Sets settings without echoing back through onSettingsChange. */
  set settings(s: Settings) {
    this.currentSettings = { ...s };
    this.settingsPanel.setSettings(this.currentSettings);
    saveSettings(this.currentSettings);
  }

  private applySettings(s: Settings): void {
    this.currentSettings = { ...s };
    saveSettings(this.currentSettings);
    this.opts.onSettingsChange({ ...this.currentSettings });
    emit('settings:changed', { key: '*' });
  }

  dispose(): void {
    for (const fn of this.teardown) fn();
    this.teardown = [];
    window.clearTimeout(this.resizeTimer);
    this.mainMenu.dispose();
    this.pauseMenu.dispose();
    this.settingsPanel.dispose();
    this.controlsCard.dispose();
    this.debug.dispose();
    this.toasts.dispose();
    if (this.layer.parentNode) this.layer.parentNode.removeChild(this.layer);
  }

  // -------------------------------------------------------------------------
  // Sectional-chart backdrop
  // -------------------------------------------------------------------------

  private onResize(): void {
    this.chartDirty = true;
    window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      if (!this.backdrop.hidden) this.drawChart();
    }, 150);
  }

  private drawChart(): void {
    const ctx = this.chart.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(320, window.innerWidth);
    const h = Math.max(320, window.innerHeight);
    this.chart.width = Math.round(w * dpr);
    this.chart.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const faint = token('--os-radium-faint', '#6b6a61');
    const magenta = token('--os-magenta-dim', '#8e3565');

    this.drawGraticule(ctx, w, h, faint);
    this.drawContours(ctx, w, h, faint);
    this.drawAirspace(ctx, w, h, magenta);
    this.drawWaypoints(ctx, w, h, magenta);

    ctx.globalAlpha = 1;
    this.chartDirty = false;
  }

  /** Lat/long graticule: the faintest thing on the page. */
  private drawGraticule(ctx: CanvasRenderingContext2D, w: number, h: number, colour: string): void {
    const step = 132;
    ctx.globalAlpha = 0.3;
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = step * 0.5; x < w; x += step) {
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, h);
    }
    for (let y = step * 0.5; y < h; y += step) {
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(w, Math.round(y) + 0.5);
    }
    ctx.stroke();

    // Tick marks along the graticule, the way minute ticks run on a sectional.
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    for (let x = step * 0.5; x < w; x += step) {
      for (let y = step * 0.5; y < h; y += step / 5) {
        ctx.moveTo(Math.round(x) - 2.5, Math.round(y) + 0.5);
        ctx.lineTo(Math.round(x) + 2.5, Math.round(y) + 0.5);
      }
    }
    ctx.stroke();
  }

  /**
   * Topographic contour lines via marching squares over a simplex height field.
   * Using the terrain generator's own noise is what stops this reading as
   * decorative concentric rings — the lines braid, pinch and close the way real
   * ridgelines do.
   */
  private drawContours(ctx: CanvasRenderingContext2D, w: number, h: number, colour: string): void {
    const cell = 18;
    const cols = Math.ceil(w / cell) + 1;
    const rows = Math.ceil(h / cell) + 1;
    const values = new Float32Array(cols * rows);
    const scale = 0.0016;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const x = i * cell;
        const y = j * cell;
        // fBm for the broad landform, a touch of ridged noise for the spines.
        const base = this.noise.fbm(x * scale, y * scale, 4);
        const spine = this.noise.ridged(x * scale * 0.6 + 100, y * scale * 0.6 - 40, 3) - 0.5;
        values[j * cols + i] = base * 0.75 + spine * 0.5;
      }
    }

    ctx.strokeStyle = colour;
    const levels = [-0.42, -0.28, -0.14, 0, 0.14, 0.28, 0.42];
    for (let k = 0; k < levels.length; k++) {
      const level = levels[k];
      // Index contours (every third line) are heavier, as on a real chart.
      const heavy = k % 3 === 0;
      ctx.lineWidth = heavy ? 1.6 : 1;
      ctx.globalAlpha = heavy ? 0.62 : 0.4;
      this.contourPath(ctx, values, cols, rows, cell, level);
      ctx.stroke();
    }
  }

  private contourPath(
    ctx: CanvasRenderingContext2D,
    values: Float32Array,
    cols: number,
    rows: number,
    cell: number,
    level: number,
  ): void {
    const t = (a: number, b: number): number => {
      const d = b - a;
      if (Math.abs(d) < 1e-6) return 0.5;
      const v = (level - a) / d;
      return v < 0 ? 0 : v > 1 ? 1 : v;
    };
    ctx.beginPath();
    for (let j = 0; j < rows - 1; j++) {
      for (let i = 0; i < cols - 1; i++) {
        const v0 = values[j * cols + i];
        const v1 = values[j * cols + i + 1];
        const v2 = values[(j + 1) * cols + i + 1];
        const v3 = values[(j + 1) * cols + i];
        let code = 0;
        if (v0 > level) code |= 1;
        if (v1 > level) code |= 2;
        if (v2 > level) code |= 4;
        if (v3 > level) code |= 8;
        if (code === 0 || code === 15) continue;

        const x = i * cell;
        const y = j * cell;
        const topX = x + cell * t(v0, v1);
        const rightY = y + cell * t(v1, v2);
        const bottomX = x + cell * t(v3, v2);
        const leftY = y + cell * t(v0, v3);
        const top: [number, number] = [topX, y];
        const right: [number, number] = [x + cell, rightY];
        const bottom: [number, number] = [bottomX, y + cell];
        const left: [number, number] = [x, leftY];

        const seg = (a: [number, number], b: [number, number]): void => {
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
        };

        switch (code) {
          case 1:
          case 14:
            seg(left, top);
            break;
          case 2:
          case 13:
            seg(top, right);
            break;
          case 3:
          case 12:
            seg(left, right);
            break;
          case 4:
          case 11:
            seg(right, bottom);
            break;
          case 6:
          case 9:
            seg(top, bottom);
            break;
          case 7:
          case 8:
            seg(left, bottom);
            break;
          case 5:
            seg(left, top);
            seg(right, bottom);
            break;
          case 10:
            seg(top, right);
            seg(left, bottom);
            break;
          default:
            break;
        }
      }
    }
  }

  /**
   * The magenta airspace boundary: a solid outer ring paired with a dashed inner
   * ring, the pairing that marks a controlled surface area on a sectional.
   */
  private drawAirspace(ctx: CanvasRenderingContext2D, w: number, h: number, colour: string): void {
    const cx = w * 0.74;
    const cy = h * 0.34;
    const r = Math.max(160, Math.min(w, h) * 0.34);
    ctx.strokeStyle = colour;

    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 2;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.globalAlpha = 0.72;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([9, 7]);
    ctx.beginPath();
    ctx.arc(cx, cy, r - 11, 0, Math.PI * 2);
    ctx.stroke();

    // A second, smaller surface area low and left, cropped by the viewport.
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(w * 0.12, h * 0.86, Math.max(90, Math.min(w, h) * 0.2), 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** VFR waypoint triangles — outlined, point up, exactly as charted. */
  private drawWaypoints(ctx: CanvasRenderingContext2D, w: number, h: number, colour: string): void {
    const spots: Array<[number, number, number]> = [
      [w * 0.28, h * 0.22, 11],
      [w * 0.62, h * 0.68, 9],
      [w * 0.88, h * 0.78, 8],
    ];
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.85;
    for (const [x, y, size] of spots) {
      ctx.beginPath();
      ctx.moveTo(x, y - size);
      ctx.lineTo(x + size * 0.92, y + size * 0.72);
      ctx.lineTo(x - size * 0.92, y + size * 0.72);
      ctx.closePath();
      ctx.stroke();
    }
  }
}
