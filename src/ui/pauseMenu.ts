/**
 * Pause. Deliberately short: five buttons, one column, the first one focused.
 * Escape and P both resume, because both of them paused it.
 */

import { button, el, on, trapFocus, uid } from './dom';

export interface PauseMenuOptions {
  onResume: () => void;
  onRestart: () => void;
  onChangeAirport: () => void;
  onOpenSettings: () => void;
  onOpenControls: () => void;
}

export class PauseMenu {
  readonly root: HTMLElement;

  private opts: PauseMenuOptions;
  private resumeButton: HTMLButtonElement;
  private releaseFocus: (() => void) | null = null;
  private visible = false;

  constructor(container: HTMLElement, opts: PauseMenuOptions) {
    this.opts = opts;
    const titleId = uid('pause');

    this.resumeButton = button('Resume flight', { variant: 'primary', onClick: () => this.opts.onResume() });

    const sheet = el('div', {
      class: 'os-sheet os-sheet--narrow',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    }, [
      el('header', { class: 'os-sheet__head' }, [
        el('div', {}, [
          el('span', { class: 'os-eyebrow', text: 'Simulation held' }),
          el('h2', { class: 'os-sheet__title', id: titleId, text: 'Paused' }),
        ]),
      ]),
      el('div', { class: 'os-sheet__body os-sheet__body--stack' }, [
        this.resumeButton,
        button('Restart flight', { onClick: () => this.opts.onRestart() }),
        button('Change airport', { onClick: () => this.opts.onChangeAirport() }),
        button('Settings', { onClick: () => this.opts.onOpenSettings() }),
        button('Controls', { onClick: () => this.opts.onOpenControls() }),
      ]),
      el('footer', { class: 'os-sheet__foot' }, [
        el('p', { class: 'os-hint' }, [
          el('span', { class: 'os-key', text: 'Esc' }),
          el('span', { text: ' or ' }),
          el('span', { class: 'os-key', text: 'P' }),
          el('span', { text: ' resumes.' }),
        ]),
      ]),
    ]);

    this.root = el('div', { class: 'os-screen os-screen--sheet' }, sheet);
    this.root.hidden = true;
    container.appendChild(this.root);

    // Escape and P are also handled by the UiManager, which owns screen
    // routing; this local handler is what makes the dialog work on its own.
    on(this.root, 'keydown', (ev: KeyboardEvent) => {
      if (!this.visible) return;
      if (ev.key === 'Escape' || ev.key === 'p' || ev.key === 'P') {
        ev.preventDefault();
        ev.stopPropagation();
        this.opts.onResume();
      }
    });
  }

  show(): void {
    this.root.hidden = false;
    this.visible = true;
    this.releaseFocus = trapFocus(this.root, this.resumeButton);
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
