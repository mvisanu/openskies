/** Minimal typed event bus. No allocation in the hot loop: handlers are plain arrays. */

export type EventMap = {
  'sim:reset': { reason: string };
  'sim:crash': { reason: string };
  'sim:pause': { paused: boolean };
  'aircraft:touchdown': { verticalSpeed: number; centrelineOffset: number; distanceFromThreshold: number };
  'aircraft:liftoff': Record<string, never>;
  'aircraft:gear': { down: boolean };
  'aircraft:flaps': { detent: number };
  'aircraft:stall': { stalled: boolean };
  'settings:changed': { key: string };
  'camera:changed': { mode: string };
  'ui:screen': { screen: string };
  'challenge:ring': { index: number; total: number };
  'challenge:complete': { mode: string; score: number; detail: string };
};

type Handler<K extends keyof EventMap> = (payload: EventMap[K]) => void;

const handlers = new Map<string, Array<(p: unknown) => void>>();

export function on<K extends keyof EventMap>(event: K, fn: Handler<K>): () => void {
  let list = handlers.get(event);
  if (!list) {
    list = [];
    handlers.set(event, list);
  }
  list.push(fn as (p: unknown) => void);
  return () => off(event, fn);
}

export function off<K extends keyof EventMap>(event: K, fn: Handler<K>): void {
  const list = handlers.get(event);
  if (!list) return;
  const i = list.indexOf(fn as (p: unknown) => void);
  if (i >= 0) list.splice(i, 1);
}

export function emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
  const list = handlers.get(event);
  if (!list) return;
  for (let i = 0; i < list.length; i++) list[i](payload);
}
