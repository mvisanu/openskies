/**
 * Settings. Every field of `Settings`, grouped the way a pilot would look for
 * them, and every change applied to the live sim the instant it is made — there
 * is no Apply button because there is nothing to apply.
 *
 * The wind group carries a small compass rose drawn on canvas. It is the one
 * place in the panel where a number alone is genuinely worse: "270 degrees" and
 * an arrow blowing across the runway are not the same thought.
 */

import { DEFAULT_SETTINGS, QUALITY_PRESETS, type QualityPreset, type Settings } from '../core/types';
import { clamp } from '../core/units';
import { button, closeButton, el, field, on, card, token, trapFocus, uid } from './dom';

export interface SettingsPanelOptions {
  onChange: (s: Settings) => void;
  onClose: () => void;
}

interface SliderSpec {
  label: string;
  min: number;
  max: number;
  step: number;
  help?: string;
  /** Value shown in the readout. */
  format: (v: number) => string;
  /** What a screen reader says. */
  valueText: (v: number) => string;
  get: (s: Settings) => number;
  set: (s: Settings, v: number) => void;
}

const QUALITY_ENTRIES: Array<{ value: QualityPreset; label: string; meta: string }> = [
  { value: 'low', label: 'Low', meta: '14 km of terrain, few trees, no shadows. For laptops and integrated graphics.' },
  { value: 'medium', label: 'Medium', meta: '30 km of terrain with shadows. The default balance.' },
  { value: 'high', label: 'High', meta: '45 km of terrain, full tree density, shadows. Needs a discrete GPU to hold 60 FPS.' },
];

const COMPASS_POINTS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

function compassName(deg: number): string {
  const index = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return COMPASS_POINTS[index];
}

function fmtClock(hours: number): string {
  const clamped = clamp(hours, 0, 24);
  let h = Math.floor(clamped);
  let m = Math.round((clamped - h) * 60);
  if (m === 60) {
    m = 0;
    h += 1;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

export class SettingsPanel {
  readonly root: HTMLElement;

  private opts: SettingsPanelOptions;
  private settings: Settings = { ...DEFAULT_SETTINGS };
  private refreshers: Array<() => void> = [];
  private qualityRadios: HTMLButtonElement[] = [];
  private compass: HTMLCanvasElement;
  private sheet: HTMLElement;
  private releaseFocus: (() => void) | null = null;
  private teardown: Array<() => void> = [];
  private visible = false;

  constructor(container: HTMLElement, opts: SettingsPanelOptions) {
    this.opts = opts;

    const titleId = uid('settings');
    const head = el('header', { class: 'os-sheet__head' }, [
      el('div', {}, [
        el('span', { class: 'os-eyebrow', text: 'Applies immediately' }),
        el('h2', { class: 'os-sheet__title', id: titleId, text: 'Settings' }),
      ]),
      closeButton(() => this.opts.onClose()),
    ]);

    const body = el('div', { class: 'os-sheet__body' });

    // --- GRAPHICS ---------------------------------------------------------
    const graphics = card('Graphics', { titleStyle: 'data' });
    graphics.body.appendChild(this.buildQuality());
    this.addSlider(graphics.body, {
      label: 'Draw distance',
      min: 14000,
      max: 45000,
      step: 1000,
      help: 'How far the terrain is built before fog takes over. The largest single cost on frame rate.',
      format: (v) => `${(v / 1000).toFixed(0)} km`,
      valueText: (v) => `${(v / 1000).toFixed(0)} kilometres`,
      get: (s) => s.drawDistance,
      set: (s, v) => {
        s.drawDistance = v;
      },
    });
    this.addSlider(graphics.body, {
      label: 'Tree density',
      min: 0,
      max: 1,
      step: 0.05,
      help: 'Scattered trees on forest terrain. Cosmetic — drop it first if the frame rate sags.',
      format: pct,
      valueText: (v) => `${Math.round(v * 100)} percent`,
      get: (s) => s.treeDensity,
      set: (s, v) => {
        s.treeDensity = v;
      },
    });
    this.addSwitch(graphics.body, {
      label: 'Shadows',
      help: 'Sun shadows on terrain and the aircraft. Costs roughly ten percent of the frame budget.',
      get: (s) => s.shadows,
      set: (s, v) => {
        s.shadows = v;
      },
    });
    this.addSwitch(graphics.body, {
      label: 'Head-up display',
      help: 'Airspeed, altitude, heading tape and wind arrow in the outside views.',
      get: (s) => s.hudEnabled,
      set: (s, v) => {
        s.hudEnabled = v;
      },
    });
    body.appendChild(graphics.root);

    // --- CONTROLS ---------------------------------------------------------
    const controls = card('Controls', { titleStyle: 'data' });
    const sensitivityHelp = 'Scales control deflection per key press. Below 1.00 the aircraft feels heavier.';
    this.addSlider(controls.body, {
      label: 'Pitch sensitivity',
      min: 0.2,
      max: 2,
      step: 0.05,
      help: sensitivityHelp,
      format: (v) => v.toFixed(2),
      valueText: (v) => `${v.toFixed(2)} times`,
      get: (s) => s.pitchSensitivity,
      set: (s, v) => {
        s.pitchSensitivity = v;
      },
    });
    this.addSlider(controls.body, {
      label: 'Roll sensitivity',
      min: 0.2,
      max: 2,
      step: 0.05,
      format: (v) => v.toFixed(2),
      valueText: (v) => `${v.toFixed(2)} times`,
      get: (s) => s.rollSensitivity,
      set: (s, v) => {
        s.rollSensitivity = v;
      },
    });
    this.addSlider(controls.body, {
      label: 'Yaw sensitivity',
      min: 0.2,
      max: 2,
      step: 0.05,
      format: (v) => v.toFixed(2),
      valueText: (v) => `${v.toFixed(2)} times`,
      get: (s) => s.yawSensitivity,
      set: (s, v) => {
        s.yawSensitivity = v;
      },
    });
    this.addSwitch(controls.body, {
      label: 'Invert pitch',
      help: 'Pull back to climb becomes push forward to climb.',
      get: (s) => s.invertPitch,
      set: (s, v) => {
        s.invertPitch = v;
      },
    });
    body.appendChild(controls.root);

    // --- WEATHER ----------------------------------------------------------
    const weather = card('Weather', { titleStyle: 'data' });
    this.compass = el('canvas', { class: 'os-compass', attrs: { 'aria-hidden': 'true' } });
    this.compass.width = 96;
    this.compass.height = 96;
    const windRow = el('div', { class: 'os-windrow' });
    const windFields = el('div', { class: 'os-windrow__fields' });
    windRow.appendChild(windFields);
    windRow.appendChild(this.compass);

    this.addSlider(windFields, {
      label: 'Wind direction',
      min: 0,
      max: 359,
      step: 1,
      help: 'The direction the wind blows from, the way a tower reports it.',
      format: (v) => `${String(Math.round(v)).padStart(3, '0')}°`,
      valueText: (v) => `${Math.round(v)} degrees, ${compassName(v)}`,
      get: (s) => s.windDirectionDeg,
      set: (s, v) => {
        s.windDirectionDeg = v;
      },
    });
    this.addSlider(windFields, {
      label: 'Wind speed',
      min: 0,
      max: 40,
      step: 1,
      help: 'Steady wind. Above about 15 kt across the runway, expect to land on one wheel.',
      format: (v) => `${Math.round(v)} kt`,
      valueText: (v) => `${Math.round(v)} knots`,
      get: (s) => s.windSpeedKt,
      set: (s, v) => {
        s.windSpeedKt = v;
      },
    });
    weather.body.appendChild(windRow);
    this.addSlider(weather.body, {
      label: 'Turbulence',
      min: 0,
      max: 1,
      step: 0.05,
      help: 'Low-frequency gusts added to the forces on the airframe.',
      format: pct,
      valueText: (v) => `${Math.round(v * 100)} percent`,
      get: (s) => s.turbulence,
      set: (s, v) => {
        s.turbulence = v;
      },
    });
    this.addSlider(weather.body, {
      label: 'Time of day',
      min: 0,
      max: 24,
      step: 0.25,
      help: 'Moves the sun. Night flying is lit by runway lights only.',
      format: fmtClock,
      valueText: (v) => fmtClock(v),
      get: (s) => s.timeOfDay,
      set: (s, v) => {
        s.timeOfDay = v;
      },
    });
    body.appendChild(weather.root);

    // --- AUDIO ------------------------------------------------------------
    const audio = card('Audio', { titleStyle: 'data' });
    this.addSlider(audio.body, {
      label: 'Master volume',
      min: 0,
      max: 1,
      step: 0.05,
      help: 'Engine, wind rush, stall horn and gear.',
      format: pct,
      valueText: (v) => `${Math.round(v * 100)} percent`,
      get: (s) => s.masterVolume,
      set: (s, v) => {
        s.masterVolume = v;
      },
    });
    body.appendChild(audio.root);

    const reset = button('Reset to defaults', { variant: 'quiet', onClick: () => this.resetDefaults() });
    const foot = el('footer', { class: 'os-sheet__foot' }, [
      el('div', { class: 'os-sheet__foot-minor' }, reset),
      el('div', { class: 'os-sheet__foot-main' }, button('Close', { variant: 'primary', onClick: () => this.opts.onClose() })),
    ]);

    // tabindex -1 so opening the panel lands focus on the dialog itself: a
    // screen reader reads the title before the controls, and the first Tab
    // still goes to the first real control.
    this.sheet = el('div', {
      class: 'os-sheet os-sheet--wide',
      tabIndex: -1,
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    }, [head, body, foot]);

    this.root = el('div', { class: 'os-screen os-screen--sheet' }, this.sheet);
    this.root.hidden = true;
    container.appendChild(this.root);
  }

  // -------------------------------------------------------------------------
  // Builders
  // -------------------------------------------------------------------------

  private buildQuality(): HTMLElement {
    const group = el('div', {
      class: 'os-radiogroup os-radiogroup--tight',
      attrs: { role: 'radiogroup', 'aria-label': 'Quality preset' },
    });
    this.qualityRadios = [];
    for (const entry of QUALITY_ENTRIES) {
      const radio = el('button', {
        class: 'os-radio',
        type: 'button',
        attrs: { role: 'radio', 'aria-checked': 'false' },
        tabIndex: -1,
        data: { quality: entry.value },
      }, [
        el('span', { class: 'os-radio__mark', attrs: { 'aria-hidden': 'true' } }),
        el('span', { class: 'os-radio__body' }, [
          el('span', { class: 'os-radio__label', text: entry.label }),
          el('span', { class: 'os-radio__meta', text: entry.meta }),
        ]),
      ]);
      on(radio, 'click', () => this.applyPreset(entry.value, false));
      this.qualityRadios.push(radio);
      group.appendChild(radio);
    }

    this.teardown.push(
      on(group, 'keydown', (ev: KeyboardEvent) => {
        const index = QUALITY_ENTRIES.findIndex((q) => q.value === this.settings.quality);
        let next = -1;
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') next = (index + 1) % QUALITY_ENTRIES.length;
        else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft')
          next = (index - 1 + QUALITY_ENTRIES.length) % QUALITY_ENTRIES.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = QUALITY_ENTRIES.length - 1;
        if (next < 0) return;
        ev.preventDefault();
        this.applyPreset(QUALITY_ENTRIES[next].value, true);
      }),
    );

    this.refreshers.push(() => {
      for (let i = 0; i < QUALITY_ENTRIES.length; i++) {
        const isOn = QUALITY_ENTRIES[i].value === this.settings.quality;
        this.qualityRadios[i].setAttribute('aria-checked', isOn ? 'true' : 'false');
        this.qualityRadios[i].tabIndex = isOn ? 0 : -1;
      }
    });

    const help = el('p', {
      class: 'os-field__help',
      text: 'A preset sets the three graphics controls below. Change any of them afterwards and your value wins.',
    });
    return el('div', { class: 'os-field' }, [
      el('span', { class: 'os-eyebrow', text: 'Quality preset' }),
      group,
      help,
    ]);
  }

  private addSlider(parent: HTMLElement, spec: SliderSpec): void {
    const id = uid('range');
    const input = el('input', { class: 'os-range', id, type: 'range' });
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    const parts = field(spec.label, id, { help: spec.help });
    if (spec.help) input.setAttribute('aria-describedby', `${id}-help`);
    parts.body.appendChild(input);
    parent.appendChild(parts.root);

    const refresh = (): void => {
      const value = spec.get(this.settings);
      input.value = String(value);
      input.setAttribute('aria-valuetext', spec.valueText(value));
      parts.value.textContent = spec.format(value);
    };
    this.refreshers.push(refresh);

    this.teardown.push(
      on(input, 'input', () => {
        const value = clamp(parseFloat(input.value), spec.min, spec.max);
        spec.set(this.settings, value);
        input.setAttribute('aria-valuetext', spec.valueText(value));
        parts.value.textContent = spec.format(value);
        this.drawCompass();
        this.emit();
      }),
    );
  }

  private addSwitch(
    parent: HTMLElement,
    spec: { label: string; help?: string; get: (s: Settings) => boolean; set: (s: Settings, v: boolean) => void },
  ): void {
    const id = uid('switch');
    const track = el('span', { class: 'os-switch__track', attrs: { 'aria-hidden': 'true' } }, el('span', { class: 'os-switch__knob' }));
    const state = el('span', { class: 'os-switch__state os-num', text: 'OFF' });
    const control = el('button', {
      class: 'os-switch',
      id,
      type: 'button',
      attrs: { role: 'switch', 'aria-checked': 'false' },
    }, [track, state]);

    const row = el('div', { class: 'os-field os-field--switch' }, [
      el('div', { class: 'os-field__head' }, [
        el('label', { class: 'os-field__label', text: spec.label, attrs: { for: id } }),
        control,
      ]),
      spec.help ? el('p', { class: 'os-field__help', text: spec.help, id: `${id}-help` }) : null,
    ]);
    if (spec.help) control.setAttribute('aria-describedby', `${id}-help`);
    parent.appendChild(row);

    this.refreshers.push(() => {
      const value = spec.get(this.settings);
      control.setAttribute('aria-checked', value ? 'true' : 'false');
      state.textContent = value ? 'ON' : 'OFF';
    });

    this.teardown.push(
      on(control, 'click', () => {
        const value = !spec.get(this.settings);
        spec.set(this.settings, value);
        control.setAttribute('aria-checked', value ? 'true' : 'false');
        state.textContent = value ? 'ON' : 'OFF';
        this.emit();
      }),
    );
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private applyPreset(preset: QualityPreset, focus: boolean): void {
    this.settings = { ...this.settings, ...QUALITY_PRESETS[preset], quality: preset };
    this.refresh();
    this.emit();
    if (focus) {
      const index = QUALITY_ENTRIES.findIndex((q) => q.value === preset);
      if (index >= 0) this.qualityRadios[index].focus();
    }
  }

  private resetDefaults(): void {
    this.settings = { ...DEFAULT_SETTINGS };
    this.refresh();
    this.emit();
  }

  private emit(): void {
    this.opts.onChange({ ...this.settings });
  }

  private refresh(): void {
    for (const fn of this.refreshers) fn();
    this.drawCompass();
  }

  setSettings(s: Settings): void {
    this.settings = { ...s };
    this.refresh();
  }

  getSettings(): Settings {
    return { ...this.settings };
  }

  // -------------------------------------------------------------------------
  // Compass rose
  // -------------------------------------------------------------------------

  private drawCompass(): void {
    const ctx = this.compass.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = 96;
    if (this.compass.width !== size * dpr) {
      this.compass.width = size * dpr;
      this.compass.height = size * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - 10;
    const line = token('--os-line', '#384650');
    const dim = token('--os-radium-dim', '#a29d8d');
    const magenta = token('--os-magenta', '#e255a0');

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    // Ticks every 30 degrees; the cardinals run longer.
    for (let deg = 0; deg < 360; deg += 30) {
      const a = (deg - 90) * (Math.PI / 180);
      const inner = deg % 90 === 0 ? r - 6 : r - 3;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
      ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      ctx.stroke();
    }

    ctx.fillStyle = dim;
    ctx.font = '600 9px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labels: Array<[string, number]> = [['N', 0], ['E', 90], ['S', 180], ['W', 270]];
    for (const [text, deg] of labels) {
      const a = (deg - 90) * (Math.PI / 180);
      ctx.fillText(text, cx + Math.cos(a) * (r + 6), cy + Math.sin(a) * (r + 6));
    }

    // The barb points the way the air is moving: from the reported bearing,
    // inward across the rose.
    const from = (this.settings.windDirectionDeg - 90) * (Math.PI / 180);
    const fx = cx + Math.cos(from) * (r - 4);
    const fy = cy + Math.sin(from) * (r - 4);
    const tx = cx - Math.cos(from) * (r - 16);
    const ty = cy - Math.sin(from) * (r - 16);
    const calm = this.settings.windSpeedKt < 1;
    ctx.strokeStyle = calm ? dim : magenta;
    ctx.fillStyle = calm ? dim : magenta;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(fx, fy);
    ctx.lineTo(tx, ty);
    ctx.stroke();

    const head = Math.atan2(ty - fy, tx - fx);
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(tx - Math.cos(head - 0.4) * 7, ty - Math.sin(head - 0.4) * 7);
    ctx.lineTo(tx - Math.cos(head + 0.4) * 7, ty - Math.sin(head + 0.4) * 7);
    ctx.closePath();
    ctx.fill();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  show(): void {
    this.root.hidden = false;
    this.visible = true;
    this.refresh();
    this.releaseFocus = trapFocus(this.root, this.sheet);
  }

  hide(): void {
    this.root.hidden = true;
    this.visible = false;
    if (this.releaseFocus) {
      this.releaseFocus();
      this.releaseFocus = null;
    }
  }

  get isVisible(): boolean {
    return this.visible;
  }

  dispose(): void {
    for (const fn of this.teardown) fn();
    this.teardown = [];
    this.refreshers = [];
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}
