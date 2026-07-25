/**
 * Pilot input: keyboard, gamepad and mouse free-look, folded into one
 * `ControlInputs` object that physics reads every step.
 *
 * The `controls` object is allocated once and mutated in place. Nothing in
 * `update()` allocates, so the input layer never contributes to GC pressure in
 * the flight loop.
 *
 * ---------------------------------------------------------------------------
 * KEYBOARD
 * ---------------------------------------------------------------------------
 *   Arrow Up / Down    pitch  (Up = nose down, yoke convention; `invertPitch`
 *                             swaps it)
 *   Arrow Left / Right roll
 *   A / D              rudder left / right
 *   W / S              throttle up / down
 *   + / -              throttle up / down (also Numpad + / -)
 *   G                  gear toggle
 *   F                  flaps one detent DOWN
 *   Shift + F          flaps one detent UP
 *   B                  wheel brakes (held)
 *   Shift + B          parking brake latch (toggle)
 *   Ctrl + B           parking brake latch (toggle, alternate binding)
 *   C                  next camera
 *   P                  pause toggle
 *   R                  reset
 *   `                  debug overlay (delegated to the `onDebugToggle` option)
 *
 * ---------------------------------------------------------------------------
 * GAMEPAD (standard mapping)
 * ---------------------------------------------------------------------------
 *   Left stick  X/Y     roll / pitch
 *   Right stick X/Y     camera free-look (accumulates into `lookDelta`)
 *   LT (button 6)       rudder left      RT (button 7)  rudder right
 *   D-pad Up / Down     throttle up / down
 *   A / cross    (0)    gear toggle
 *   B / circle   (1)    wheel brakes (held)
 *   X / square   (2)    flaps one detent DOWN
 *   Y / triangle (3)    flaps one detent UP
 *   LB (button 4)       parking brake latch (toggle)
 *   RB (button 5)       next camera
 *   Back  (button 8)    reset
 *   Start (button 9)    pause toggle
 */

import { emit, on } from '../core/events';
import { createControlInputs, type ControlInputs, type Settings } from '../core/types';
import { clamp } from '../core/units';
import { CESSNA_172 } from './c172';

/** Seconds for a held key to drive an axis from centre to full deflection. */
const AXIS_ATTACK = 0.35;
/** Seconds for a released axis to spring back to centre. */
const AXIS_RELEASE = 0.25;
/** Throttle lever travel per second while a throttle key is held. */
const THROTTLE_RATE = 0.6;
/** Brake pedal ramp — quicker than the flight axes, but still not binary. */
const BRAKE_ATTACK = 0.18;
const BRAKE_RELEASE = 0.12;

const GAMEPAD_DEADZONE = 0.12;
/** Right-stick free-look rate at full deflection, radians/second. */
const PAD_LOOK_RATE = 2.2;

/** Keys we act on. Anything outside this set keeps its browser default. */
const HANDLED_CODES: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'KeyA',
  'KeyD',
  'KeyW',
  'KeyS',
  'Equal',
  'Minus',
  'NumpadAdd',
  'NumpadSubtract',
  'KeyG',
  'KeyF',
  'KeyB',
  'KeyC',
  'KeyP',
  'KeyR',
  'Backquote',
]);

export interface InputManagerOptions {
  /** Backtick handler. main.ts owns the debug overlay, so we only forward it. */
  onDebugToggle?: () => void;
  /** Radians of free-look per pixel of mouse drag. */
  mouseLookSensitivity?: number;
}

/**
 * Linear ramp toward `target`. Keyboard axes MUST ramp rather than snap: a
 * binary +/-1 elevator drives the short period at full amplitude every time a
 * key is tapped, which leaves the aircraft undamped and effectively unflyable
 * on the keyboard. Ramping in over ~0.35 s and springing back over ~0.25 s
 * gives the pilot a usable, proportional stick.
 */
function ramp(current: number, target: number, dt: number, attack: number, release: number): number {
  const rate = target === 0 ? 1 / release : 1 / attack;
  const step = rate * dt;
  if (current < target) return current + step > target ? target : current + step;
  if (current > target) return current - step < target ? target : current - step;
  return target;
}

/**
 * Deadzone plus a quadratic response curve. Squaring the normalised magnitude
 * keeps small stick movements gentle around centre where precision matters and
 * leaves full authority at the stops.
 */
function padCurve(raw: number): number {
  const mag = Math.abs(raw);
  if (mag <= GAMEPAD_DEADZONE) return 0;
  const n = (mag - GAMEPAD_DEADZONE) / (1 - GAMEPAD_DEADZONE);
  return raw < 0 ? -(n * n) : n * n;
}

export class InputManager {
  readonly controls: ControlInputs = createControlInputs();
  readonly lookDelta: { yaw: number; pitch: number } = { yaw: 0, pitch: 0 };

  private readonly target: HTMLElement;
  private readonly opts: InputManagerOptions;
  private readonly mouseSens: number;

  /** Currently held key codes. Kept accurate even while input is disabled. */
  private readonly down = new Set<string>();
  private shift = false;
  private ctrl = false;

  // Ramped axis state, before sensitivity and invert are applied.
  private pitchAxis = 0;
  private rollAxis = 0;
  private yawAxis = 0;
  private brakeAxis = 0;

  private paused = false;
  /** Last value passed to update(). Key handlers fire between frames and need it. */
  private enabled = true;

  // --- mouse free-look ---
  private looking = false;
  private lastX = 0;
  private lastY = 0;
  private activePointer = -1;

  // --- gamepad ---
  private padIndex = -1;
  /** Per-frame gamepad axis results, filled by pollGamepad(). */
  private padPitch = 0;
  private padRoll = 0;
  private padYaw = 0;
  private padThrottleDir = 0;
  private padBrake = false;
  /** Edge detection for gamepad buttons (bitfield over buttons 0..15). */
  private padButtonsPrev = 0;

  private readonly unsubscribe: Array<() => void> = [];

  constructor(target: HTMLElement, options: InputManagerOptions = {}) {
    this.target = target;
    this.opts = options;
    this.mouseSens = options.mouseLookSensitivity ?? 0.0032;

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    target.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    window.addEventListener('gamepadconnected', this.onGamepadConnected);
    window.addEventListener('gamepaddisconnected', this.onGamepadDisconnected);
    window.addEventListener('contextmenu', this.onContextMenu);

    // Stay in sync if something else (a menu button) pauses the sim.
    this.unsubscribe.push(
      on('sim:pause', (p) => {
        this.paused = p.paused;
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /** Zeroes the accumulated free-look. The camera calls this once it has read it. */
  consumeLook(): void {
    this.lookDelta.yaw = 0;
    this.lookDelta.pitch = 0;
  }

  update(dt: number, settings: Settings, enabled: boolean): void {
    this.enabled = enabled;
    // A long frame (tab restored, GC pause) must not teleport an axis.
    const step = dt > 0.1 ? 0.1 : dt;

    this.pollGamepad(step, enabled);

    let pitchTarget = 0;
    let rollTarget = 0;
    let yawTarget = 0;
    let brakeTarget = 0;
    let throttleDir = 0;

    if (enabled) {
      // Arrow Up pushes the yoke forward: nose down. `invertPitch` flips it below.
      if (this.down.has('ArrowUp')) pitchTarget -= 1;
      if (this.down.has('ArrowDown')) pitchTarget += 1;
      if (this.down.has('ArrowLeft')) rollTarget -= 1;
      if (this.down.has('ArrowRight')) rollTarget += 1;
      if (this.down.has('KeyA')) yawTarget -= 1;
      if (this.down.has('KeyD')) yawTarget += 1;

      if (this.down.has('KeyW') || this.down.has('Equal') || this.down.has('NumpadAdd')) throttleDir += 1;
      if (this.down.has('KeyS') || this.down.has('Minus') || this.down.has('NumpadSubtract')) throttleDir -= 1;

      // Shift+B is the parking brake latch, so it must not also stand on the pedals.
      if (this.down.has('KeyB') && !this.shift && !this.ctrl) brakeTarget = 1;
      if (this.padBrake) brakeTarget = 1;

      throttleDir += this.padThrottleDir;
    }

    this.pitchAxis = ramp(this.pitchAxis, pitchTarget, step, AXIS_ATTACK, AXIS_RELEASE);
    this.rollAxis = ramp(this.rollAxis, rollTarget, step, AXIS_ATTACK, AXIS_RELEASE);
    this.yawAxis = ramp(this.yawAxis, yawTarget, step, AXIS_ATTACK, AXIS_RELEASE);
    this.brakeAxis = ramp(this.brakeAxis, brakeTarget, step, BRAKE_ATTACK, BRAKE_RELEASE);

    // The gamepad is already analogue, so it bypasses the ramp entirely. Writing
    // the pad value back into the ramp state means the two never fight: when the
    // stick returns to centre the keyboard axis picks up exactly where the stick
    // left off instead of snapping.
    if (this.padPitch !== 0) this.pitchAxis = this.padPitch;
    if (this.padRoll !== 0) this.rollAxis = this.padRoll;
    if (this.padYaw !== 0) this.yawAxis = this.padYaw;

    const invert = settings.invertPitch ? -1 : 1;
    const c = this.controls;
    c.elevator = clamp(this.pitchAxis * settings.pitchSensitivity * invert, -1, 1);
    c.aileron = clamp(this.rollAxis * settings.rollSensitivity, -1, 1);
    c.rudder = clamp(this.yawAxis * settings.yawSensitivity, -1, 1);
    c.brake = clamp(this.brakeAxis, 0, 1);

    if (throttleDir !== 0) {
      c.throttle = clamp(c.throttle + throttleDir * THROTTLE_RATE * step, 0, 1);
    }
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    this.target.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    window.removeEventListener('gamepadconnected', this.onGamepadConnected);
    window.removeEventListener('gamepaddisconnected', this.onGamepadDisconnected);
    window.removeEventListener('contextmenu', this.onContextMenu);
    for (let i = 0; i < this.unsubscribe.length; i++) this.unsubscribe[i]();
    this.unsubscribe.length = 0;
    this.down.clear();
  }

  // -------------------------------------------------------------------------
  // Discrete actions
  // -------------------------------------------------------------------------

  private toggleGear(): void {
    this.controls.gearDown = !this.controls.gearDown;
    emit('aircraft:gear', { down: this.controls.gearDown });
  }

  private stepFlaps(delta: number): void {
    const last = CESSNA_172.flapDetents.length - 1;
    const next = clamp(this.controls.flapDetent + delta, 0, last) | 0;
    if (next === this.controls.flapDetent) return;
    this.controls.flapDetent = next;
    emit('aircraft:flaps', { detent: next });
  }

  private toggleParkingBrake(): void {
    this.controls.parkingBrake = !this.controls.parkingBrake;
  }

  // -------------------------------------------------------------------------
  // Keyboard
  // -------------------------------------------------------------------------

  /** True when a form control has focus — the settings sliders must keep working. */
  private static formFocused(): boolean {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA' ||
      tag === 'BUTTON' ||
      (el as HTMLElement).isContentEditable === true
    );
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    this.shift = e.shiftKey;
    this.ctrl = e.ctrlKey || e.metaKey;

    if (InputManager.formFocused()) return;

    // Record the key even when disabled, so the matching keyup cannot leave an
    // axis latched once input is re-enabled.
    const wasDown = this.down.has(e.code);
    this.down.add(e.code);

    if (!HANDLED_CODES.has(e.code)) return;
    // Disabled means "a menu owns the keyboard": consume nothing, but the key is
    // still recorded above so its keyup cannot strand an axis at full deflection.
    if (!this.enabled) return;
    if (!e.repeat && !wasDown) this.fireDiscrete(e.code);
    e.preventDefault();
  };

  /** Edge-triggered keyboard actions. No-ops entirely while input is disabled. */
  private fireDiscrete(code: string): void {
    switch (code) {
      case 'KeyG':
        this.toggleGear();
        break;
      case 'KeyF':
        this.stepFlaps(this.shift ? -1 : 1);
        break;
      case 'KeyB':
        if (this.shift || this.ctrl) this.toggleParkingBrake();
        break;
      case 'KeyC':
        // The rig owns the mode list; 'next' asks it to cycle. See cameraRig.ts.
        emit('camera:changed', { mode: 'next' });
        break;
      case 'KeyP':
        this.paused = !this.paused;
        emit('sim:pause', { paused: this.paused });
        break;
      case 'KeyR':
        emit('sim:reset', { reason: 'pilot' });
        break;
      case 'Backquote':
        this.opts.onDebugToggle?.();
        break;
      default:
        break;
    }
  }

  private onKeyUp = (e: KeyboardEvent): void => {
    this.shift = e.shiftKey;
    this.ctrl = e.ctrlKey || e.metaKey;
    this.down.delete(e.code);
    if (this.enabled && !InputManager.formFocused() && HANDLED_CODES.has(e.code)) e.preventDefault();
  };

  private onBlur = (): void => {
    this.down.clear();
    this.shift = false;
    this.ctrl = false;
    this.releaseLook();
  };

  // -------------------------------------------------------------------------
  // Mouse free-look
  // -------------------------------------------------------------------------

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    this.looking = true;
    this.activePointer = e.pointerId;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    if (this.target.setPointerCapture) {
      try {
        this.target.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort; the window-level listeners still cover us */
      }
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.looking || e.pointerId !== this.activePointer) return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    // Drag right -> look right (yaw is CCW-positive about +Y, so it decreases).
    this.lookDelta.yaw -= dx * this.mouseSens;
    this.lookDelta.pitch -= dy * this.mouseSens;
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointer) return;
    this.releaseLook();
  };

  private releaseLook(): void {
    if (this.activePointer >= 0 && this.target.releasePointerCapture) {
      try {
        this.target.releasePointerCapture(this.activePointer);
      } catch {
        /* already released */
      }
    }
    this.looking = false;
    this.activePointer = -1;
  }

  private onContextMenu = (e: MouseEvent): void => {
    if (e.target === this.target) e.preventDefault();
  };

  // -------------------------------------------------------------------------
  // Gamepad
  // -------------------------------------------------------------------------

  private onGamepadConnected = (e: GamepadEvent): void => {
    this.padIndex = e.gamepad.index;
    this.padButtonsPrev = 0;
  };

  private onGamepadDisconnected = (e: GamepadEvent): void => {
    if (e.gamepad.index !== this.padIndex) return;
    this.padIndex = -1;
    this.padPitch = 0;
    this.padRoll = 0;
    this.padYaw = 0;
    this.padThrottleDir = 0;
    this.padBrake = false;
  };

  private pollGamepad(dt: number, enabled: boolean): void {
    this.padPitch = 0;
    this.padRoll = 0;
    this.padYaw = 0;
    this.padThrottleDir = 0;
    this.padBrake = false;

    // navigator.getGamepads() allocates its snapshot array, so it is only called
    // when a pad has actually announced itself. Keyboard-only play stays alloc-free.
    if (this.padIndex < 0 || !navigator.getGamepads) return;
    const pad = navigator.getGamepads()[this.padIndex];
    if (!pad || !pad.connected) return;

    const axes = pad.axes;
    const buttons = pad.buttons;

    let bits = 0;
    const nButtons = buttons.length < 16 ? buttons.length : 16;
    for (let i = 0; i < nButtons; i++) {
      if (buttons[i].pressed) bits |= 1 << i;
    }
    const pressedEdge = bits & ~this.padButtonsPrev;
    this.padButtonsPrev = bits;

    if (!enabled) return;

    if (axes.length >= 2) {
      this.padRoll = padCurve(axes[0]);
      // Stick forward reads negative, which is nose down — the same sign as the
      // elevator command, so this maps straight through.
      this.padPitch = padCurve(axes[1]);
    }

    // Rudder: analogue triggers if the pad reports them, digital as a fallback.
    let left = 0;
    let right = 0;
    if (buttons.length > 7) {
      left = buttons[6].value > 0 ? buttons[6].value : buttons[6].pressed ? 1 : 0;
      right = buttons[7].value > 0 ? buttons[7].value : buttons[7].pressed ? 1 : 0;
    } else if (axes.length >= 6) {
      // Non-standard mapping: triggers land on axes 4/5, resting at -1.
      left = (axes[4] + 1) * 0.5;
      right = (axes[5] + 1) * 0.5;
    }
    const rudder = right - left;
    this.padYaw = Math.abs(rudder) > GAMEPAD_DEADZONE ? padCurve(rudder) : 0;

    // Right stick drives free-look directly into the accumulator the camera reads.
    if (axes.length >= 4) {
      const lx = padCurve(axes[2]);
      const ly = padCurve(axes[3]);
      this.lookDelta.yaw -= lx * PAD_LOOK_RATE * dt;
      this.lookDelta.pitch -= ly * PAD_LOOK_RATE * dt;
    }

    if (buttons.length > 13) {
      if (buttons[12].pressed) this.padThrottleDir += 1;
      if (buttons[13].pressed) this.padThrottleDir -= 1;
    }
    if (buttons.length > 1 && buttons[1].pressed) this.padBrake = true;

    if (pressedEdge & (1 << 0)) this.toggleGear();
    if (pressedEdge & (1 << 2)) this.stepFlaps(1);
    if (pressedEdge & (1 << 3)) this.stepFlaps(-1);
    if (pressedEdge & (1 << 4)) this.toggleParkingBrake();
    if (pressedEdge & (1 << 5)) emit('camera:changed', { mode: 'next' });
    if (pressedEdge & (1 << 8)) emit('sim:reset', { reason: 'pilot' });
    if (pressedEdge & (1 << 9)) {
      this.paused = !this.paused;
      emit('sim:pause', { paused: this.paused });
    }
  }
}
