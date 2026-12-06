import type { BlockRecord, Cause, Link } from "./types";

export interface Events {
  /** Return false to cancel the opening. */
  beforeOpen: { id: string; record: BlockRecord; cause: Cause };
  opened: { id: string; record: BlockRecord };
  closed: { id: string; record: BlockRecord };
  lockChanged: { id: string; record: BlockRecord; locked: boolean };
  removed: { id: string; record: BlockRecord };
  /** Moved by a piston; `link` is the connection it had before the move. */
  moved: { oldId: string; id: string; record: BlockRecord; link?: Link };
}
type Listener<K extends keyof Events> = (data: Events[K]) => boolean | void;

const listeners: { [K in keyof Events]?: Listener<K>[] } = {};

export function on<K extends keyof Events>(name: K, fn: Listener<K>): void {
  ((listeners[name] ??= []) as Listener<K>[]).push(fn);
}

export function emit<K extends keyof Events>(name: K, data: Events[K]): boolean {
  let allowed = true;
  for (const fn of (listeners[name] ?? []) as Listener<K>[]) {
    try {
      if (fn(data) === false) allowed = false;
    } catch (error) {
      console.warn(`[animBlock] error in event ${name}: ${error}`);
    }
  }
  return allowed;
}
