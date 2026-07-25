/**
 * Toasts: the sim telling you what it just did. "Gear down", "Flaps 20",
 * "New best time".
 *
 * They are announcements, never questions — nothing here is dismissible and
 * nothing takes focus, because every one of these fires while the pilot has
 * both hands on the controls. Three at a time is the ceiling; a fourth pushes
 * the oldest out.
 */

import { el, on } from './dom';

export type ToastKind = 'info' | 'good' | 'caution';

const LIFETIME_MS = 3500;
const MAX_VISIBLE = 3;

interface Entry {
  node: HTMLElement;
  timer: number;
}

export class Toast {
  readonly root: HTMLElement;

  private entries: Entry[] = [];

  constructor(container: HTMLElement) {
    this.root = el('div', {
      class: 'os-toasts',
      attrs: { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'false' },
    });
    container.appendChild(this.root);
  }

  show(message: string, kind: ToastKind = 'info'): void {
    const node = el('div', { class: `os-toast os-toast--${kind}`, text: message });
    this.root.appendChild(node);

    const timer = window.setTimeout(() => this.dismiss(node), LIFETIME_MS);
    this.entries.push({ node, timer });

    // Remove the node once its exit animation has run; if animation is switched
    // off by prefers-reduced-motion, the dismiss path removes it directly.
    on(node, 'animationend', () => {
      if (node.classList.contains('is-leaving')) this.remove(node);
    });

    while (this.entries.length > MAX_VISIBLE) {
      const oldest = this.entries[0];
      this.remove(oldest.node);
    }
  }

  private dismiss(node: HTMLElement): void {
    if (!node.isConnected) return;
    node.classList.add('is-leaving');
    // Belt and braces: if no animation runs, drop it on the next tick.
    window.setTimeout(() => this.remove(node), 400);
  }

  private remove(node: HTMLElement): void {
    const index = this.entries.findIndex((e) => e.node === node);
    if (index >= 0) {
      window.clearTimeout(this.entries[index].timer);
      this.entries.splice(index, 1);
    }
    if (node.parentNode) node.parentNode.removeChild(node);
  }

  clear(): void {
    for (const entry of this.entries.slice()) this.remove(entry.node);
  }

  dispose(): void {
    this.clear();
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}
