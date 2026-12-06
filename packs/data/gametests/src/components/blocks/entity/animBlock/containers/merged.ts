import { system, world, type Container, type ItemStack, type Player } from "@minecraft/server";
import { controller } from "../core/controller";
import { on } from "../core/events";
import { store } from "../core/store";
import { State } from "../core/types";

/**
 * Virtual-container screen of a structure: used by a connected pair (both halves as a
 * single screen) and by a single container with a custom title. The items stay in the
 * block containers (so hoppers and scripts keep working) and a virtual container
 * (beta API) shows them, kept in sync in both directions.
 */
export interface SlotRef { c: Container; i: number }

interface View { vc: any; slots: SlotRef[]; seen: string[]; opened: number; empty: number }

const views = new Map<string, View>(); // by primary id

const sig = (item?: ItemStack): string =>
  item ? `${item.typeId}:${item.amount}:${item.nameTag ?? ""}` : "";

/** True when the beta virtual container API is available. */
export const hasVirtual = (): boolean => !!(world as any).virtualContainerManager;

export const primaryOf = (id: string): string => {
  const r = store.get(id);
  return r?.link?.role === "secondary" ? r.link.other : id;
};

/** True while a virtual screen exists for the logical container of `id`. */
export const hasView = (id: string): boolean => views.has(primaryOf(id));

/** Slots of the logical container of `id` (single block, or both halves). */
export function slotsOf(id: string): SlotRef[] {
  const pid = primaryOf(id);
  const pr = store.get(pid);
  if (!pr) return [];
  const ids = pr.link ? [pid, pr.link.other] : [pid];
  const refs: SlotRef[] = [];
  for (const rid of ids) {
    const rec = store.get(rid);
    const block = rec ? world.getDimension(rec.dim).getBlock(rec.parts[0]!) : undefined;
    const c = block?.getComponent("minecraft:inventory")?.container;
    if (!c) return [];
    for (let i = 0; i < c.size; i++) refs.push({ c, i });
  }
  return pr.link ? refs.slice(0, pr.cfg.pair_slots) : refs;
}

export function openMerged(id: string, player: Player): void {
  const pid = primaryOf(id);
  const r = store.get(pid);
  const manager = (world as any).virtualContainerManager;
  if (!r) return;
  if (!manager) {
    player.onScreenDisplay.setActionBar("Merged containers need the beta Script API");
    return;
  }
  let view = views.get(pid);
  if (!view) {
    const slots = slotsOf(pid);
    if (slots.length === 0) {
      player.onScreenDisplay.setActionBar("Container unavailable");
      return;
    }
    const title = r.title ?? (r.link ? store.get(r.link.other)?.title : undefined) ?? r.cfg.pair_title;
    const vc = manager.create({ size: slots.length, title });
    slots.forEach((s, i) => vc.setItem(i, s.c.getItem(s.i)));
    view = { vc, slots, seen: slots.map((s) => sig(s.c.getItem(s.i))), opened: system.currentTick, empty: 0 };
    views.set(pid, view);
  }
  try {
    view.vc.open(player);
    view.opened = system.currentTick;
    view.empty = 0;
  } catch {
    if (view.vc.getViewers().length === 0) views.delete(pid);
    player.onScreenDisplay.setActionBar("Cannot open right now, try again");
    return;
  }
  controller.setOpen(pid, true, "container");
}

/** Copies the block containers to the screen (only the slots that changed). */
function pushToView(view: View): void {
  view.slots.forEach((s, i) => {
    const item = s.c.getItem(s.i);
    const now = sig(item);
    if (now === view.seen[i]) return;
    view.vc.setItem(i, item);
    view.seen[i] = now;
  });
}

/** Refreshes the open screen of `id` right away (after a hopper moved items). */
export function syncView(id: string): void {
  const view = views.get(primaryOf(id));
  if (view) pushToView(view);
}

const viewerCount = (view: View): number => {
  try { return view.vc.getViewers().length; } catch { return 0; }
};

/** Closes and forgets the screen of a primary id (title or link changed, block moved...). */
export function dropView(pid: string): void {
  const view = views.get(pid);
  if (!view) return;
  views.delete(pid);
  try { view.vc.close(); } catch { /* already closed */ }
}

export function startMerged(): void {
  const after = world.afterEvents as unknown as Record<string, any>;

  // player edits on the screen > block containers
  after.virtualContainerItemChange?.subscribe((ev: { container: unknown; slot: number; itemStack?: ItemStack }) => {
    for (const view of views.values()) {
      if (view.vc !== ev.container) continue;
      const s = view.slots[ev.slot];
      if (!s) return;
      // the screen's current content, not the event's: an event queued before a hopper
      // changed the slot would otherwise write a stale stack back (duplicated items)
      const current: ItemStack | undefined = typeof view.vc.getItem === "function"
        ? view.vc.getItem(ev.slot)
        : ev.itemStack;
      view.seen[ev.slot] = sig(current);
      if (sig(current) !== sig(s.c.getItem(s.i))) s.c.setItem(s.i, current);
      return;
    }
  });

  // last viewer left > close the animation
  after.virtualContainerClose?.subscribe((ev: { container: unknown }) => {
    for (const [pid, view] of views) {
      if (view.vc !== ev.container) continue;
      if (view.vc.getViewers().length === 0) {
        views.delete(pid);
        controller.setOpen(pid, false, "container");
      }
      return;
    }
  });

  // block containers (hoppers, scripts) > screen
  system.runInterval(() => {
    const now = system.currentTick;
    for (const [pid, view] of views) {
      pushToView(view);
      // a screen nobody has open any more (close event missed): forget it and close the animation
      view.empty = viewerCount(view) === 0 && now - view.opened > 10 ? view.empty + 1 : 0;
      if (view.empty >= 5) {
        views.delete(pid);
        controller.setOpen(pid, false, "container");
      }
    }
  }, 2);

  // structures left open without a screen (e.g. world reloaded)
  system.runInterval(() => {
    for (const [id, r] of store.all()) {
      const viewed = r.link ? r.link.role === "primary" : !!r.title && hasVirtual();
      if (viewed && r.state === State.Open && !views.has(id)) {
        controller.setOpen(id, false, "container");
      }
    }
  }, 20);

  // a pushed block leaves the screen: close it, the pair may have been separated
  on("moved", ({ oldId, link }) => dropView(link?.role === "secondary" ? link.other : oldId));
  on("removed", ({ id, record }) => dropView(record.link?.role === "secondary" ? record.link.other : id));
}
