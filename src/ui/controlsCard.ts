/**
 * The controls reference card — the laminated sheet in the seat pocket.
 *
 * Grouped the way the cockpit is: what flies the aeroplane, what configures it,
 * what moves the eye, what runs the simulation. Keyboard, gamepad and mouse
 * bindings sit in the same group as the action they perform rather than in a
 * separate device list, so a pilot looking up "flaps" finds every way to get
 * flaps in one place.
 */

import { button, closeButton, el, on, trapFocus, uid } from './dom';

export interface ControlsCardOptions {
  onClose: () => void;
}

interface Binding {
  action: string;
  /** Key caps, drawn as placards. */
  keys: string[];
  /** Text between the caps: " / " for alternatives, " then " for sequences. */
  join?: string;
  /** Plain-language binding for pointer and gamepad. */
  device?: string;
  note?: string;
}

interface BindingGroup {
  title: string;
  rows: Binding[];
}

const GROUPS: BindingGroup[] = [
  {
    title: 'Flight',
    rows: [
      { action: 'Pitch', keys: ['Arrow Up', 'Arrow Down'], note: 'Arrow Up pushes the nose down; invert pitch swaps it' },
      { action: 'Roll', keys: ['Arrow Left', 'Arrow Right'] },
      { action: 'Rudder', keys: ['A', 'D'] },
      { action: 'Throttle', keys: ['W', 'S'], note: 'Plus and minus do the same' },
      { action: 'Pitch and roll', keys: [], device: 'Gamepad left stick' },
      { action: 'Rudder', keys: [], device: 'Gamepad left and right trigger' },
    ],
  },
  {
    title: 'Aircraft',
    rows: [
      { action: 'Landing gear', keys: ['G'], note: 'Down and locked below 100 kt' },
      { action: 'Flaps', keys: ['F'], note: 'Cycles the three detents, then back to clean' },
      { action: 'Wheel brakes', keys: ['B'], note: 'Hold on the rollout' },
    ],
  },
  {
    title: 'View',
    rows: [
      { action: 'Next camera', keys: ['C'], note: 'Chase, cockpit, free orbit, tower' },
      { action: 'Look around', keys: [], device: 'Mouse drag in cockpit view' },
      { action: 'Look around', keys: [], device: 'Gamepad right stick' },
    ],
  },
  {
    title: 'System',
    rows: [
      { action: 'Pause', keys: ['P'] },
      { action: 'Reset to the last spawn', keys: ['R'] },
      { action: 'Debug overlay', keys: ['`'], note: 'Backtick, left of the 1 key' },
      { action: 'Back, close, resume', keys: ['Esc'] },
      { action: 'Move through menus', keys: ['Arrow keys', 'Enter'], join: ' then ' },
    ],
  },
];

export class ControlsCard {
  readonly root: HTMLElement;

  private opts: ControlsCardOptions;
  private sheet: HTMLElement;
  private releaseFocus: (() => void) | null = null;
  private visible = false;

  constructor(container: HTMLElement, opts: ControlsCardOptions) {
    this.opts = opts;
    const titleId = uid('controls');

    const body = el('div', { class: 'os-sheet__body' });
    for (const group of GROUPS) {
      const list = el('dl', { class: 'os-dl' });
      for (const row of group.rows) {
        const def = el('dd', { class: 'os-dl__def' });
        if (row.keys.length > 0) {
          row.keys.forEach((cap, i) => {
            if (i > 0) def.appendChild(el('span', { class: 'os-dl__join', text: row.join ?? ' / ' }));
            def.appendChild(el('kbd', { class: 'os-key', text: cap }));
          });
        }
        if (row.device) {
          if (row.keys.length > 0) def.appendChild(el('span', { class: 'os-dl__join', text: ' / ' }));
          def.appendChild(el('span', { class: 'os-dl__device', text: row.device }));
        }
        list.appendChild(
          el('div', { class: 'os-dl__row' }, [
            el('dt', { class: 'os-dl__term' }, [
              el('span', { class: 'os-dl__action', text: row.action }),
              row.note ? el('span', { class: 'os-dl__note', text: row.note }) : null,
            ]),
            def,
          ]),
        );
      }
      body.appendChild(
        el('section', { class: 'os-card' }, [
          el('div', { class: 'os-card__head' }, el('h3', { class: 'os-card__title os-card__title--data', text: group.title })),
          el('div', { class: 'os-card__body' }, list),
        ]),
      );
    }

    this.sheet = el('div', {
      class: 'os-sheet os-sheet--wide',
      tabIndex: -1,
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    }, [
      el('header', { class: 'os-sheet__head' }, [
        el('div', {}, [
          el('span', { class: 'os-eyebrow', text: 'Reference card' }),
          el('h2', { class: 'os-sheet__title', id: titleId, text: 'Controls' }),
        ]),
        closeButton(() => this.opts.onClose()),
      ]),
      body,
      el('footer', { class: 'os-sheet__foot' }, [
        el('div', { class: 'os-sheet__foot-minor' }, el('p', { class: 'os-hint' }, [
          el('span', { class: 'os-key', text: 'Esc' }),
          el('span', { text: ' closes this card.' }),
        ])),
        el('div', { class: 'os-sheet__foot-main' }, button('Close', { variant: 'primary', onClick: () => this.opts.onClose() })),
      ]),
    ]);

    this.root = el('div', { class: 'os-screen os-screen--sheet' }, this.sheet);
    this.root.hidden = true;
    container.appendChild(this.root);

    on(this.root, 'keydown', (ev: KeyboardEvent) => {
      if (!this.visible || ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      this.opts.onClose();
    });
  }

  show(): void {
    this.root.hidden = false;
    this.visible = true;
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
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}
