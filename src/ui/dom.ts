/**
 * The whole UI is built from these six functions. There is no framework and no
 * template string that ever touches dynamic data — every piece of text goes in
 * through `textContent`, so an airport name containing a "<" can never become
 * markup.
 *
 * The builders (`panel`, `field`, `button`) exist so that the placard look —
 * hairline border, mono eyebrow, tabular readout — is defined once instead of
 * being re-typed in five screens with five slightly different class lists.
 */

export type Child = Node | string | number | false | null | undefined;

export interface ElProps {
  class?: string;
  /** Set via textContent. There is deliberately no `html` escape hatch. */
  text?: string;
  id?: string;
  title?: string;
  type?: string;
  name?: string;
  tabIndex?: number;
  disabled?: boolean;
  /** Anything else, including every aria-* and role. `false`/`null` skips it. */
  attrs?: Record<string, string | number | boolean | null | undefined>;
  data?: Record<string, string>;
}

let uidCounter = 0;

/** Stable-per-session unique id, for label/for and aria-controls wiring. */
export function uid(prefix = 'os'): string {
  uidCounter += 1;
  return `${prefix}-${uidCounter.toString(36)}`;
}

function setAttr(node: Element, key: string, value: string | number | boolean | null | undefined): void {
  // ARIA states are literal strings: aria-expanded="false" is a state, while a
  // missing aria-expanded means "not expandable at all". Everything else keeps
  // the HTML boolean-attribute convention.
  if (typeof value === 'boolean' && key.startsWith('aria-')) {
    node.setAttribute(key, value ? 'true' : 'false');
    return;
  }
  if (value === null || value === undefined || value === false) {
    node.removeAttribute(key);
    return;
  }
  node.setAttribute(key, value === true ? '' : String(value));
}

export function append(parent: Node, children: Child[] | Child): void {
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps,
  children?: Child[] | Child,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) {
    if (props.class !== undefined) node.className = props.class;
    if (props.text !== undefined) node.textContent = props.text;
    if (props.id !== undefined) node.id = props.id;
    if (props.title !== undefined) node.title = props.title;
    if (props.type !== undefined) setAttr(node, 'type', props.type);
    if (props.name !== undefined) setAttr(node, 'name', props.name);
    if (props.tabIndex !== undefined) node.tabIndex = props.tabIndex;
    if (props.disabled) setAttr(node, 'disabled', true);
    if (props.attrs) for (const key of Object.keys(props.attrs)) setAttr(node, key, props.attrs[key]);
    if (props.data) for (const key of Object.keys(props.data)) node.dataset[key] = props.data[key];
  }
  if (children !== undefined) append(node, children);
  return node;
}

type EventMapOf<T> = T extends Window ? WindowEventMap : T extends Document ? DocumentEventMap : HTMLElementEventMap;

/** addEventListener that returns its own remover, so dispose() stays honest. */
export function on<T extends EventTarget, K extends keyof EventMapOf<T> & string>(
  target: T,
  type: K,
  fn: (ev: EventMapOf<T>[K]) => void,
  opts?: AddEventListenerOptions,
): () => void {
  const handler = fn as unknown as EventListener;
  target.addEventListener(type, handler, opts);
  return () => target.removeEventListener(type, handler, opts);
}

// ---------------------------------------------------------------------------
// Placard builders
// ---------------------------------------------------------------------------

export interface CardParts {
  root: HTMLElement;
  head: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
}

/**
 * A bordered placard with a heading. `titleStyle: 'data'` renders the heading as
 * the small mono eyebrow used above a group of fields; 'display' is the larger
 * condensed heading used for a screen section.
 *
 * Named "card", not "panel": in a flight sim `.os-panel` belongs to the
 * instrument panel, and the cockpit has the stronger claim on the word. Sharing
 * it cost the main menu its layout once already.
 */
export function card(
  titleText: string,
  opts: { titleStyle?: 'display' | 'data'; note?: string; class?: string } = {},
): CardParts {
  const titleId = uid('title');
  const title = el(
    'h2',
    {
      class: opts.titleStyle === 'data' ? 'os-card__title os-card__title--data' : 'os-card__title',
      id: titleId,
      text: titleText,
    },
  );
  const head = el('div', { class: 'os-card__head' }, [title, opts.note ? el('p', { class: 'os-card__note', text: opts.note }) : null]);
  const body = el('div', { class: 'os-card__body' });
  const root = el('section', { class: opts.class ? `os-card ${opts.class}` : 'os-card', attrs: { 'aria-labelledby': titleId } }, [
    head,
    body,
  ]);
  return { root, head, title, body };
}

export interface FieldParts {
  root: HTMLElement;
  label: HTMLLabelElement;
  /** Live value readout, tabular figures. */
  value: HTMLElement;
  /** Put the control itself in here. */
  body: HTMLElement;
}

/** Visible label + live readout + control + optional helper line. */
export function field(labelText: string, controlId: string, opts: { help?: string; value?: string } = {}): FieldParts {
  const label = el('label', { class: 'os-field__label', text: labelText, attrs: { for: controlId } });
  const value = el('span', { class: 'os-field__value os-num', text: opts.value ?? '' });
  const head = el('div', { class: 'os-field__head' }, [label, value]);
  const body = el('div', { class: 'os-field__body' });
  const root = el('div', { class: 'os-field' }, [
    head,
    body,
    opts.help ? el('p', { class: 'os-field__help', text: opts.help, id: `${controlId}-help` }) : null,
  ]);
  return { root, label, value, body };
}

export type ButtonVariant = 'primary' | 'secondary' | 'quiet';

export function button(
  label: string,
  opts: { variant?: ButtonVariant; onClick?: () => void; class?: string; attrs?: ElProps['attrs'] } = {},
): HTMLButtonElement {
  const variant = opts.variant ?? 'secondary';
  const classes = ['os-btn', `os-btn--${variant}`];
  if (opts.class) classes.push(opts.class);
  const node = el('button', { class: classes.join(' '), type: 'button', text: label, attrs: opts.attrs });
  if (opts.onClick) on(node, 'click', opts.onClick);
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Inline stroked icon. Every icon here is drawn at 1.5px, never typed. */
function icon(className: string, size: number, d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

export function chevron(): SVGSVGElement {
  return icon('os-chevron', 12, 'M4 2.5 L8 6 L4 9.5');
}

/** Icon-only close, so a sheet does not say CLOSE twice. */
export function closeButton(onClick: () => void): HTMLButtonElement {
  const node = el('button', {
    class: 'os-iconbtn',
    type: 'button',
    attrs: { 'aria-label': 'Close' },
  });
  node.appendChild(icon('os-icon', 16, 'M4 4 L12 12 M12 4 L4 12'));
  on(node, 'click', onClick);
  return node;
}

// ---------------------------------------------------------------------------
// Focus
// ---------------------------------------------------------------------------

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (node) => node.offsetWidth > 0 || node.offsetHeight > 0 || node === document.activeElement,
  );
}

/**
 * Keeps Tab inside `root` and gives focus back to whatever had it when the
 * screen opened. Returns the release function; call it after the previous
 * screen is visible again, or focus lands on a hidden element.
 */
export function trapFocus(root: HTMLElement, initial?: HTMLElement | null): () => void {
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const release = on(root, 'keydown', (ev: KeyboardEvent) => {
    if (ev.key !== 'Tab') return;
    const items = focusables(root);
    if (items.length === 0) {
      ev.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (ev.shiftKey && (active === first || !root.contains(active))) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && active === last) {
      ev.preventDefault();
      first.focus();
    }
  });
  const target = initial ?? focusables(root)[0] ?? null;
  if (target) target.focus();
  return () => {
    release();
    if (previous && previous.isConnected) previous.focus();
  };
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

const tokenCache = new Map<string, string>();

/** Reads a custom property off :root so canvas drawing uses the same palette as CSS. */
export function token(name: string, fallback: string): string {
  const cached = tokenCache.get(name);
  if (cached !== undefined) return cached;
  let value = '';
  try {
    value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    value = '';
  }
  const resolved = value || fallback;
  tokenCache.set(name, resolved);
  return resolved;
}
