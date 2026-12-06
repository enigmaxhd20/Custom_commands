import { system, world, type Block } from "@minecraft/server";
import { chunkReady } from "../mechanics/chunks";
import { emit } from "./events";
import { blockState, keyOf, offset, resolveParts, VECTOR } from "./geometry";
import { adoptOrphan, inTransit } from "../mechanics/piston";
import { store } from "./store";
import { State, type BlockRecord, type Cause, type Config } from "./types";
import { despawn, newUid, sync } from "./visual";

/** Blocks above a chest that do not obstruct it (heuristic on top of Block.isSolid). */
const SEE_THROUGH = /glass|slab|stairs|leaves|_bars|fence|_wall|door|carpet|chest/;

/** State machine: Closed > Opening > Open > Closing > Closed */
class Controller {
  private deadlines = new Map<string, number>(); // end of the transition
  private openSince = new Map<string, number>(); // tick when it finished opening
  private power = new Map<string, Set<string>>();
  private nearby = new Set<string>();
  private frozen = new Map<string, number>(); // ids being moved by a piston
  private missing = new Map<string, number>(); // tick when the block was first seen missing

  register(block: Block, cfg: Config, owner?: string): string | undefined {
    const existing = store.idAt(block.dimension.id, block.location);
    if (existing && store.get(existing)?.type === block.typeId) return existing;
    if (existing) this.destroy(existing);

    const parts = resolveParts(block, cfg);
    if (!parts) return undefined;
    const id = keyOf(block.dimension.id, parts[0]!);
    const r: BlockRecord = {
      uid: newUid(),
      type: block.typeId, dim: block.dimension.id, parts, cfg, owner,
      locked: false, variant: cfg.skin, state: State.Closed,
    };
    store.save(id, r);
    this.setSolid(r, true);
    sync(id, r);
    return id;
  }

  /** Toggles collision on every part through the bs:open state. */
  private setSolid(r: BlockRecord, solid: boolean): void {
    const dim = world.getDimension(r.dim);
    for (const p of r.parts) {
      const b = dim.getBlock(p);
      if (!b || b.typeId !== r.type) continue;
      const perm = b.permutation as unknown as { withState(n: string, v: boolean): Block["permutation"] };
      b.setPermutation(perm.withState("bs:open", !solid));
    }
  }

  private isLoaded(r: BlockRecord): boolean {
    const dim = world.getDimension(r.dim);
    // an unloaded or just-loaded chunk can read blocks as missing: nothing is touched then
    return r.parts.every((p) => chunkReady(r.dim, p) && dim.getBlock(p) !== undefined);
  }

  private effects(r: BlockRecord, sound: string): void {
    if (r.link?.role === "secondary") return; // the primary plays the effects
    const p = r.parts[0]!;
    const center = { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 };
    const dim = world.getDimension(r.dim);
    if (sound) dim.playSound(sound, center);
    if (r.cfg.particle) dim.spawnParticle(r.cfg.particle, center);
  }

  /**
   * Vanilla chest rule (cfg.chest_obstruction, on by default): a solid block or a cat
   * directly above blocks opening. On a connected pair, either half being obstructed
   * blocks the whole chest (no screen, no animation).
   */
  obstructed(id: string): boolean {
    const r = store.get(id);
    if (!r || r.cfg.chest_obstruction === false) return false;
    const dim = world.getDimension(r.dim);
    for (const i of r.link ? [id, r.link.other] : [id]) {
      const rec = store.get(i);
      if (!rec) continue;
      const top = rec.parts.reduce((a, p) => (p.y > a.y ? p : a));
      const pos = offset(top, VECTOR.up, 1);
      const above = dim.getBlock(pos);
      if (!above) continue;
      if (above.isSolid && !SEE_THROUGH.test(above.typeId)) return true;
      if (dim.getEntitiesAtBlockLocation(pos).some((e) => e.typeId === "minecraft:cat")) return true;
    }
    return false;
  }

  /** Sets (or clears) the container title; a connected pair shares it. */
  setTitle(id: string, title: string | undefined): void {
    const r = store.get(id);
    if (!r) return;
    for (const i of r.link ? [id, r.link.other] : [id]) {
      const g = store.get(i);
      if (!g) continue;
      g.title = title;
      store.save(i, g);
    }
  }

  setOpen(id: string, open: boolean, cause: Cause, propagate = true): boolean {
    const r = store.get(id);
    if (!r || !this.isLoaded(r)) return false;
    const headingOpen = r.state === State.Opening || r.state === State.Open;
    if (open === headingOpen) return false;
    if (open && r.locked && cause !== "command") return false;
    // checked only on the structure that was asked to open: a pair's other half and
    // already-validated screens (cause "container") never get blocked by it
    if (open && propagate && cause !== "command" && cause !== "container" && this.obstructed(id)) return false;
    if (open && !emit("beforeOpen", { id, record: r, cause })) return false;

    r.state = open ? State.Opening : State.Closing;
    this.deadlines.set(id, system.currentTick + (open ? r.cfg.open_ticks : r.cfg.close_ticks));
    this.openSince.delete(id);
    if (open) this.setSolid(r, false);
    store.save(id, r);
    sync(id, r);
    this.effects(r, open ? r.cfg.sound_open : r.cfg.sound_close);

    if (propagate && r.cfg.pair) {
      for (const other of this.pairs(id, r)) this.setOpen(other, open, "pair", false);
    }
    if (propagate && r.link) this.setOpen(r.link.other, open, cause, false);
    return true;
  }

  toggle(id: string, cause: Cause): boolean {
    const r = store.get(id);
    if (!r) return false;
    return this.setOpen(id, r.state === State.Closed || r.state === State.Closing, cause);
  }

  /** Same structures, side by side and facing the same way (double door). */
  private pairs(id: string, r: BlockRecord): string[] {
    const dim = world.getDimension(r.dim);
    const base = r.parts[0]!;
    const origin = dim.getBlock(base);
    if (!origin) return [];
    const facing = blockState(origin, "minecraft:cardinal_direction");
    const sides = facing === "east" || facing === "west" ? ["north", "south"] as const : ["east", "west"] as const;
    const found: string[] = [];
    for (const side of sides) {
      const otherId = store.idAt(r.dim, offset(base, VECTOR[side], 1));
      const other = otherId ? store.get(otherId) : undefined;
      if (!otherId || otherId === id || other?.type !== r.type) continue;
      const block = dim.getBlock(other.parts[0]!);
      if (block && blockState(block, "minecraft:cardinal_direction") === facing) found.push(otherId);
    }
    return found;
  }

  setLocked(id: string, locked: boolean): void {
    const r = store.get(id);
    if (!r) return;
    r.locked = locked;
    store.save(id, r);
    const partner = r.link ? store.get(r.link.other) : undefined;
    if (partner && partner.locked !== locked) {
      partner.locked = locked;
      store.save(r.link!.other, partner);
    }
    emit("lockChanged", { id, record: r, locked });
    if (locked) this.setOpen(id, false, "command");
  }

  nextVariant(id: string): number {
    const first = store.get(id);
    if (!first) return 0;
    // the primary owns the visual of a connected pair
    const target = first.link?.role === "secondary" ? first.link.other : id;
    const r = store.get(target) ?? first;
    r.variant = (r.variant + 1) % r.cfg.variants;
    store.save(target, r);
    sync(target, r);
    return r.variant;
  }

  redstone(id: string, part: string, level: number): void {
    const r = store.get(id);
    if (!r || r.cfg.redstone === "off") return;
    const sources = this.power.get(id) ?? new Set<string>();
    const before = sources.size > 0;
    if (level > 0) sources.add(part);
    else sources.delete(part);
    this.power.set(id, sources);
    const now = sources.size > 0;
    if (before === now) return;

    if (r.cfg.redstone === "follow") this.setOpen(id, now, "redstone");
    else if (now && r.cfg.redstone === "toggle") this.toggle(id, "redstone");
    else if (now && r.cfg.redstone === "pulse") this.setOpen(id, true, "redstone");
  }

  /** Moves the timers of a structure to its new id (piston push). */
  rekey(oldId: string, newId: string): void {
    for (const m of [this.deadlines, this.openSince]) {
      const v = m.get(oldId);
      if (v === undefined) continue;
      m.delete(oldId);
      m.set(newId, v);
    }
    this.power.delete(oldId); // the redstone sources moved too, they report again
    if (this.nearby.delete(oldId)) this.nearby.add(newId);
  }

  /** Skips the checks while the moved block is still in the piston animation. */
  hold(id: string, ticks = 15): void {
    this.frozen.set(id, system.currentTick + ticks);
  }

  /** Ends the piston hold of a structure whose block has landed. */
  release(id: string): void {
    this.frozen.delete(id);
  }

  destroy(id: string): void {
    const r = store.get(id);
    if (!r) return;
    despawn(id, r);
    store.delete(id);
    this.deadlines.delete(id);
    this.openSince.delete(id);
    this.power.delete(id);
    this.nearby.delete(id);
    this.frozen.delete(id);
    this.missing.delete(id);
    emit("removed", { id, record: r });
  }

  /**
   * Called every tick. A record is only touched when its animation ends or on
   * its turn (once every 10 ticks, spread so they don't all run together).
   */
  update(): void {
    const now = system.currentTick;
    let n = 0;
    for (const [id, r] of store.entries()) {
      const due = n++ % 10 === now % 10;
      const ending = (r.state === State.Opening || r.state === State.Closing)
        && now >= (this.deadlines.get(id) ?? 0);
      if (!due && !ending) continue;
      try {
        const until = this.frozen.get(id);
        if (until !== undefined) {
          if (now < until) continue; // the block is still travelling
          this.frozen.delete(id);
          sync(id, r);
        }
        if (!this.isLoaded(r)) continue;
        if (ending) this.transition(id, r, now);
        if (due) this.check(id, r, now);
      } catch (error) {
        console.warn(`[animBlock] ${id}: ${error}`);
      }
    }
  }

  private transition(id: string, r: BlockRecord, now: number): void {
    if (r.state !== State.Opening && r.state !== State.Closing) return;
    // no deadline = world reloaded mid-animation: finish right away
    if (now < (this.deadlines.get(id) ?? 0)) return;
    this.deadlines.delete(id);
    const opened = r.state === State.Opening;
    r.state = opened ? State.Open : State.Closed;
    if (opened) this.openSince.set(id, now);
    else this.setSolid(r, true);
    store.save(id, r);
    sync(id, r);
    emit(opened ? "opened" : "closed", { id, record: r });
  }

  private check(id: string, r: BlockRecord, now: number): void {
    const dim = world.getDimension(r.dim);
    if (r.parts.some((p) => dim.getBlock(p)?.typeId !== r.type)) {
      if (adoptOrphan(id) || inTransit(r)) {
        this.missing.delete(id); // pushed by a piston: wait for it, then follow
        return;
      }
      // grace period: a block can be briefly absent while a piston settles it
      const since = this.missing.get(id);
      if (since === undefined) {
        this.missing.set(id, now);
        return;
      }
      if (now - since < 20) return;
      this.destroy(id); // removed by /setblock, /fill etc.
      return;
    }
    this.missing.delete(id);
    sync(id, r);

    if (r.cfg.proximity_enter > 0) {
      const radius = this.nearby.has(id) ? r.cfg.proximity_exit : r.cfg.proximity_enter;
      const p = r.parts[0]!;
      const present = dim.getPlayers({ location: { x: p.x + 0.5, y: p.y, z: p.z + 0.5 }, maxDistance: radius })
        .some((player) => r.cfg.access !== "owner" || player.id === r.owner);
      if (present !== this.nearby.has(id)) {
        if (present) this.nearby.add(id);
        else this.nearby.delete(id);
        this.setOpen(id, present, "proximity");
      }
    }

    if (r.state !== State.Open || r.cfg.auto_close_ticks === 0) return;
    if (this.nearby.has(id)) return;
    if (r.cfg.redstone === "follow" && (this.power.get(id)?.size ?? 0) > 0) return;
    if (!this.openSince.has(id)) this.openSince.set(id, now);
    if (now - this.openSince.get(id)! >= r.cfg.auto_close_ticks) this.setOpen(id, false, "timer");
  }
}

export const controller = new Controller();
