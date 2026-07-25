/**
 * The title screen: pick a mode, pick a start point, start the engine.
 *
 * Everything on this screen is reachable with the keyboard alone, because the
 * acceptance test for the sim is flown keyboard-only. The mode list and each
 * airport's runway ends are real radiogroups with roving tabindex; the arrow
 * keys walk the whole spawn column, including the collapsed airport headers,
 * so a pilot never has to guess where focus went.
 */

import type { Airport, GameMode, SpawnRequest } from '../core/types';
import { M_TO_FT, RAD } from '../core/units';
import { button, card, chevron, clear, el, on, uid } from './dom';
import { loadBestScore, type BestScore } from './storage';

export interface MainMenuOptions {
  airports: Airport[];
  onStart: (mode: GameMode, spawn: SpawnRequest) => void;
  onOpenSettings: () => void;
  onOpenControls: () => void;
}

interface ModeEntry {
  mode: GameMode;
  label: string;
  meta: string;
  /** Empty-state copy: what to do to put a number on the board. */
  empty: string;
}

const MODES: ModeEntry[] = [
  {
    mode: 'free',
    label: 'Free flight',
    meta: 'No clock, no score. Fly the terrain and land where you like.',
    empty: 'Free flight is not scored. Pick a challenge to record a best.',
  },
  {
    mode: 'landing-challenge',
    label: 'Landing challenge',
    meta: 'Start on a three-mile final. Scored on touchdown rate, centreline offset and touchdown point.',
    empty: 'Fly a landing challenge to set a best score.',
  },
  {
    mode: 'ring-race',
    label: 'Ring race',
    meta: 'Ten rings, one clock. Fastest run wins.',
    empty: 'Fly the ring race to set a best time.',
  },
];

const AIRBORNE_ALT_FT = 3000;
const AIRBORNE_SPEED_KT = 100;

interface SpawnRow {
  node: HTMLElement;
  kind: 'header' | 'option';
  /** Which airport this row belongs to — the airborne row follows the last airport touched. */
  airportId: string;
  /** null for headers and for the airborne row (which is built on demand). */
  runway: string | null;
  airborne?: boolean;
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtHeading(rad: number): string {
  const deg = Math.round(((rad * RAD) % 360 + 360) % 360);
  return String(deg === 0 ? 360 : deg).padStart(3, '0');
}

function fmtScore(mode: GameMode, score: BestScore): string {
  if (mode === 'ring-race') {
    const total = Math.max(0, score.value);
    const mins = Math.floor(total / 60);
    const secs = total - mins * 60;
    return `${mins}:${secs.toFixed(1).padStart(4, '0')}`;
  }
  return `${fmtInt(score.value)} pts`;
}

export class MainMenu {
  readonly root: HTMLElement;

  private container: HTMLElement;
  private opts: MainMenuOptions;
  private airports: Airport[];

  private modeBody: HTMLElement;
  private spawnBody: HTMLElement;
  private bestValue: HTMLElement;
  private bestDetail: HTMLElement;
  private startButton: HTMLButtonElement;

  private mode: GameMode = 'free';
  private modeRadios: HTMLButtonElement[] = [];

  private rows: SpawnRow[] = [];
  private expanded = new Set<string>();
  private selectedKey = '';
  private activeAirportId = '';
  private airborneMeta: HTMLElement | null = null;

  private teardown: Array<() => void> = [];
  private visible = false;

  constructor(container: HTMLElement, opts: MainMenuOptions) {
    this.container = container;
    this.opts = opts;
    this.airports = opts.airports.slice();

    const title = el('h1', { class: 'os-title', text: 'OPENSKIES' });
    const tagline = el('p', {
      class: 'os-tagline',
      text: 'A single-engine trainer over procedural terrain. Three airports, live weather settings, no install.',
    });

    // Mode first and full width: it decides what the whole session is.
    const modeCard = card('Mode', { titleStyle: 'data', class: 'os-menu__modes' });
    this.modeBody = modeCard.body;
    // One class per box — a second class here would fight os-card__body over
    // display and gap depending on which rule happened to be written last.
    this.modeBody.className = 'os-modes';
    this.modeBody.setAttribute('role', 'radiogroup');
    this.modeBody.setAttribute('aria-label', 'Flight mode');

    const spawnCard = card('Start point', { titleStyle: 'data', class: 'os-menu__spawn' });
    this.spawnBody = spawnCard.body;
    this.spawnBody.className = 'os-spawn';

    this.bestValue = el('p', { class: 'os-best__value os-num', text: '' });
    this.bestDetail = el('p', { class: 'os-best__detail', text: '' });
    const best = el('div', { class: 'os-best', attrs: { 'aria-live': 'polite' } }, [
      el('span', { class: 'os-eyebrow', text: 'Best' }),
      this.bestValue,
      this.bestDetail,
    ]);

    this.startButton = button('Start engine', { variant: 'primary', onClick: () => this.start() });
    const actions = el('div', { class: 'os-actions' }, [
      this.startButton,
      button('Settings', { onClick: () => this.opts.onOpenSettings() }),
      button('Controls', { onClick: () => this.opts.onOpenControls() }),
    ]);

    // Single column, four bands: hero, mode, start point, action bar. The mode
    // and start-point cards are siblings rather than two columns of one row —
    // a two-column row leaves whichever card is shorter sitting in a pool of
    // dead space, and the mode card is always the shorter one.
    this.root = el('div', { class: 'os-screen os-screen--menu', attrs: { 'aria-label': 'OpenSkies main menu' } }, [
      el('div', { class: 'os-menu' }, [
        el('header', { class: 'os-menu__head' }, [title, tagline]),
        modeCard.root,
        spawnCard.root,
        el('footer', { class: 'os-menu__foot' }, [best, actions]),
      ]),
    ]);
    this.root.hidden = true;
    container.appendChild(this.root);

    this.buildModes();
    this.buildSpawn();
    this.refreshBest();

    this.teardown.push(on(this.spawnBody, 'keydown', (ev: KeyboardEvent) => this.onSpawnKey(ev)));
    this.teardown.push(on(this.modeBody, 'keydown', (ev: KeyboardEvent) => this.onModeKey(ev)));
  }

  // -------------------------------------------------------------------------
  // Mode
  // -------------------------------------------------------------------------

  private buildModes(): void {
    clear(this.modeBody);
    this.modeRadios = [];
    for (const entry of MODES) {
      const radio = el('button', {
        class: 'os-radio',
        type: 'button',
        attrs: { role: 'radio', 'aria-checked': entry.mode === this.mode },
        tabIndex: entry.mode === this.mode ? 0 : -1,
      }, [
        el('span', { class: 'os-radio__mark', attrs: { 'aria-hidden': 'true' } }),
        el('span', { class: 'os-radio__body' }, [
          el('span', { class: 'os-radio__label', text: entry.label }),
          el('span', { class: 'os-radio__meta', text: entry.meta }),
        ]),
      ]);
      on(radio, 'click', () => this.selectMode(entry.mode, false));
      this.modeRadios.push(radio);
      this.modeBody.appendChild(radio);
    }
  }

  private selectMode(mode: GameMode, focus: boolean): void {
    this.mode = mode;
    for (let i = 0; i < MODES.length; i++) {
      const isOn = MODES[i].mode === mode;
      const radio = this.modeRadios[i];
      radio.setAttribute('aria-checked', isOn ? 'true' : 'false');
      radio.tabIndex = isOn ? 0 : -1;
      if (isOn && focus) radio.focus();
    }
    this.refreshBest();
  }

  private onModeKey(ev: KeyboardEvent): void {
    const index = MODES.findIndex((m) => m.mode === this.mode);
    let next = -1;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') next = (index + 1) % MODES.length;
    else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') next = (index - 1 + MODES.length) % MODES.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = MODES.length - 1;
    if (next < 0) return;
    ev.preventDefault();
    this.selectMode(MODES[next].mode, true);
  }

  // -------------------------------------------------------------------------
  // Spawn
  // -------------------------------------------------------------------------

  private buildSpawn(): void {
    clear(this.spawnBody);
    this.rows = [];
    this.airborneMeta = null;

    if (this.airports.length === 0) {
      this.spawnBody.appendChild(
        el('p', { class: 'os-empty', text: 'Airports are still being generated. The list fills in as the world loads.' }),
      );
      this.selectedKey = '';
      return;
    }

    if (this.expanded.size === 0) this.expanded.add(this.airports[0].id);
    if (!this.activeAirportId) this.activeAirportId = this.airports[0].id;

    for (const airport of this.airports) {
      const endsId = uid('ends');
      const isOpen = this.expanded.has(airport.id);

      const head = el('button', {
        class: 'os-ap__head',
        type: 'button',
        attrs: { 'aria-expanded': isOpen, 'aria-controls': endsId },
      }, [
        chevron(),
        el('span', { class: 'os-ap__id os-num', text: airport.id }),
        el('span', { class: 'os-ap__name', text: airport.name }),
        el('span', {
          class: 'os-ap__meta os-num',
          text: `${fmtInt(airport.elevation * M_TO_FT)} ft · ${airport.runways.length} rwy`,
        }),
      ]);
      on(head, 'click', () => this.toggleAirport(airport.id, true));

      const ends = el('div', {
        class: 'os-ap__ends',
        id: endsId,
        attrs: { role: 'radiogroup', 'aria-label': `Runway ends at ${airport.name}` },
      });
      ends.hidden = !isOpen;

      // One row per Runway: the world already models each landing direction as
      // its own Runway with its own threshold and heading, so expanding the
      // reciprocal here as well would list every end twice.
      for (const runway of airport.runways) {
        ends.appendChild(this.buildEnd(airport, runway.designator, runway.heading, runway.length, runway.hasPapi));
      }

      this.spawnBody.appendChild(el('div', { class: 'os-ap' }, [el('h3', { class: 'os-ap__heading' }, head), ends]));
      this.rows.push({ node: head, kind: 'header', airportId: airport.id, runway: null });
      if (isOpen) {
        for (const node of Array.from(ends.children)) {
          const option = node as HTMLElement;
          this.rows.push({
            node: option,
            kind: 'option',
            airportId: airport.id,
            runway: option.dataset.runway ?? null,
          });
        }
      }
    }

    // One airborne option, over whichever airport was last touched.
    const airborneGroup = el('div', {
      class: 'os-ap__ends os-ap__ends--flat',
      attrs: { role: 'radiogroup', 'aria-label': 'Airborne start' },
    });
    this.airborneMeta = el('span', { class: 'os-radio__meta os-num', text: '' });
    const airborne = el('button', {
      class: 'os-radio',
      type: 'button',
      attrs: { role: 'radio', 'aria-checked': 'false' },
      tabIndex: -1,
      data: { key: 'airborne' },
    }, [
      el('span', { class: 'os-radio__mark', attrs: { 'aria-hidden': 'true' } }),
      el('span', { class: 'os-radio__body' }, [
        el('span', {
          class: 'os-radio__label',
          text: `Airborne start — ${fmtInt(AIRBORNE_ALT_FT)} ft, ${AIRBORNE_SPEED_KT} kt, trimmed`,
        }),
        this.airborneMeta,
      ]),
    ]);
    on(airborne, 'click', () => this.selectKey('airborne', false));
    airborneGroup.appendChild(airborne);
    this.spawnBody.appendChild(airborneGroup);
    this.rows.push({ node: airborne, kind: 'option', airportId: this.activeAirportId, runway: null, airborne: true });

    if (!this.selectedKey || !this.rowForKey(this.selectedKey)) {
      const first = this.airports[0];
      this.selectedKey = first.runways.length > 0 ? `${first.id}/${first.runways[0].designator}` : 'airborne';
    }
    this.applySelection();
  }

  private buildEnd(
    airport: Airport,
    designator: string,
    heading: number,
    length: number,
    papi: boolean,
  ): HTMLButtonElement {
    const key = `${airport.id}/${designator}`;
    const meta = `${fmtHeading(heading)}° · ${fmtInt(length * M_TO_FT)} ft${papi ? ' · PAPI' : ''}`;
    const node = el('button', {
      class: 'os-radio',
      type: 'button',
      attrs: { role: 'radio', 'aria-checked': 'false' },
      tabIndex: -1,
      data: { key, runway: designator },
    }, [
      el('span', { class: 'os-radio__mark', attrs: { 'aria-hidden': 'true' } }),
      el('span', { class: 'os-radio__body' }, [
        el('span', { class: 'os-radio__label', text: `Runway ${designator}` }),
        el('span', { class: 'os-radio__meta os-num', text: meta }),
      ]),
    ]);
    on(node, 'click', () => this.selectKey(key, false));
    return node;
  }

  private rowForKey(key: string): SpawnRow | null {
    for (const row of this.rows) {
      if (row.kind === 'option' && row.node.dataset.key === key) return row;
    }
    return null;
  }

  private selectKey(key: string, focus: boolean): void {
    this.selectedKey = key;
    const row = this.rowForKey(key);
    if (row && !row.airborne) this.activeAirportId = row.airportId;
    this.applySelection();
    if (focus && row) row.node.focus();
  }

  private applySelection(): void {
    // Roving tabindex: the checked option in each group is that group's tab stop.
    const groups = new Map<Element, HTMLElement | null>();
    for (const row of this.rows) {
      if (row.kind !== 'option') continue;
      const node = row.node;
      const checked = node.dataset.key === this.selectedKey;
      node.setAttribute('aria-checked', checked ? 'true' : 'false');
      node.tabIndex = -1;
      const group = node.parentElement;
      if (!group) continue;
      if (!groups.has(group)) groups.set(group, null);
      if (checked) groups.set(group, node);
      else if (groups.get(group) === null) groups.set(group, node);
    }
    for (const [, node] of groups) {
      if (node) node.tabIndex = 0;
    }

    const airport = this.airports.find((a) => a.id === this.activeAirportId) ?? this.airports[0];
    if (this.airborneMeta && airport) {
      this.airborneMeta.textContent = `Over ${airport.id} ${airport.name}`;
    }
  }

  private toggleAirport(id: string, focusHead: boolean): void {
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    this.activeAirportId = id;
    this.buildSpawn();
    if (focusHead) {
      const row = this.rows.find((r) => r.kind === 'header' && r.airportId === id);
      if (row) row.node.focus();
    }
  }

  private onSpawnKey(ev: KeyboardEvent): void {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const index = this.rows.findIndex((r) => r.node === target || r.node.contains(target));
    if (index < 0) return;
    const row = this.rows[index];

    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      let next = index;
      if (ev.key === 'ArrowDown') next = Math.min(this.rows.length - 1, index + 1);
      else if (ev.key === 'ArrowUp') next = Math.max(0, index - 1);
      else if (ev.key === 'Home') next = 0;
      else next = this.rows.length - 1;
      const target2 = this.rows[next];
      if (target2.kind === 'option') {
        const key = target2.node.dataset.key ?? '';
        this.selectKey(key, true);
      } else {
        target2.node.focus();
      }
      return;
    }

    if (row.kind === 'header') {
      if (ev.key === 'ArrowRight' && !this.expanded.has(row.airportId)) {
        ev.preventDefault();
        this.toggleAirport(row.airportId, true);
      } else if (ev.key === 'ArrowLeft' && this.expanded.has(row.airportId)) {
        ev.preventDefault();
        this.toggleAirport(row.airportId, true);
      }
      return;
    }

    if (ev.key === 'Escape' || ev.key === 'ArrowLeft') {
      // Back out of the open airport rather than leaving the screen.
      if (this.expanded.has(row.airportId) && !row.airborne) {
        ev.preventDefault();
        ev.stopPropagation();
        this.toggleAirport(row.airportId, true);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Best score
  // -------------------------------------------------------------------------

  private refreshBest(): void {
    const entry = MODES.find((m) => m.mode === this.mode) ?? MODES[0];
    const score = this.mode === 'free' ? null : loadBestScore(this.mode);
    if (!score) {
      // No stand-in dash: the empty state is a sentence saying how to fill it.
      this.bestValue.textContent = '';
      this.bestDetail.textContent = entry.empty;
      return;
    }
    this.bestValue.textContent = fmtScore(this.mode, score);
    const when = score.date ? ` · ${score.date.slice(0, 10)}` : '';
    this.bestDetail.textContent = `${score.detail}${when}`;
  }

  private currentSpawn(): SpawnRequest {
    const airport = this.airports.find((a) => a.id === this.activeAirportId) ?? this.airports[0];
    const airportId = airport ? airport.id : '';
    if (this.selectedKey === 'airborne' || !this.selectedKey) {
      return { kind: 'airborne', airportId, altitudeFt: AIRBORNE_ALT_FT, speedKt: AIRBORNE_SPEED_KT };
    }
    const slash = this.selectedKey.indexOf('/');
    return {
      kind: 'runway',
      airportId: this.selectedKey.slice(0, slash),
      runwayDesignator: this.selectedKey.slice(slash + 1),
    };
  }

  private start(): void {
    this.opts.onStart(this.mode, this.currentSpawn());
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  setAirports(airports: Airport[]): void {
    this.airports = airports.slice();
    if (this.airports.length > 0 && !this.airports.some((a) => a.id === this.activeAirportId)) {
      this.activeAirportId = this.airports[0].id;
      this.expanded.clear();
    }
    this.buildSpawn();
  }

  show(): void {
    this.refreshBest();
    this.root.hidden = false;
    this.visible = true;
    this.startButton.focus();
  }

  hide(): void {
    this.root.hidden = true;
    this.visible = false;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  dispose(): void {
    for (const fn of this.teardown) fn();
    this.teardown = [];
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}
