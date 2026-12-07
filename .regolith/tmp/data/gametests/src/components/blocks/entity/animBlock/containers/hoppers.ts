import { system, world, type Container, type ItemStack, type Vector3 } from "@minecraft/server";
import { chunkReady } from "../mechanics/chunks";
import { on } from "../core/events";
import { blockState, keyOf, offset, VECTOR } from "../core/geometry";
import { slotsOf, syncView, type SlotRef } from "./merged";
import { store } from "../core/store";
import type { BlockRecord, Direction } from "../core/types";

/**
 * Hopper emulation, modelled on the vanilla hopper: native block containers do not
 * interact with hoppers, so every hopper next to a container block runs its own cycle.
 *
 * One cycle (when the hopper's cooldown is over):
 *   1. push: one item from the hopper's first filled slot into the container it faces
 *   2. pull: one item from the container above it into the hopper
 * Push comes first, so an item pulled in a cycle sits in the hopper for a whole
 * cooldown before it can leave: it really passes through the hopper (filters and item
 * sorters work). After moving something the hopper waits `hopper_ticks` (vanilla: 8);
 * with nothing to move it retries every IDLE_TICKS. Powered (locked) hoppers are ignored.
 * A connected pair is one container. Hoppers whose chunk is not loaded (or has only just
 * loaded) are paused, and so are their containers.
 *
 * Items are written to the destination before they are taken from the source, in the
 * same tick, so nothing is duplicated; open virtual screens are refreshed right after.
 */
const FACING: Record<number, Direction> = { 0: "down", 2: "north", 3: "south", 4: "west", 5: "east" };
const SIDES = Object.keys(VECTOR) as Direction[];

/** Retry delay while a hopper has nothing to move. */
const IDLE_TICKS = 2;
/** How often the hoppers around a container are looked up again. */
const SCAN_TICKS = 8;

/** hopper position key > tick when it may act again (the vanilla transfer cooldown). */
const cooldown = new Map<string, number>();
/** container id > hoppers found around it, and the tick of that scan. */
const scans = new Map<string, { at: number; hoppers: Vector3[] }>();

const refsOf = (c: Container): SlotRef[] => Array.from({ length: c.size }, (_, i) => ({ c, i }));

/** Puts up to `want` items like `stack` into the slots (stacks first, then empty slots). Returns how many fit. */
function place(slots: SlotRef[], stack: ItemStack, want: number): number {
  let left = want;
  for (const s of slots) {
    if (left === 0) break;
    const cur = s.c.getItem(s.i);
    if (!cur || cur.amount >= cur.maxAmount || !cur.isStackableWith(stack)) continue;
    const n = Math.min(cur.maxAmount - cur.amount, left);
    cur.amount += n;
    s.c.setItem(s.i, cur);
    left -= n;
  }
  for (const s of slots) {
    if (left === 0) break;
    if (s.c.getItem(s.i)) continue;
    const put = stack.clone();
    put.amount = Math.min(left, stack.maxAmount);
    s.c.setItem(s.i, put);
    left -= put.amount;
  }
  return want - left;
}

/** Moves up to `max` items from the first stack that the destination accepts. Returns how many moved. */
function transfer(from: SlotRef[], to: SlotRef[], max: number): number {
  for (const src of from) {
    const stack = src.c.getItem(src.i);
    if (!stack) continue;
    const moved = place(to, stack, Math.min(max, stack.amount));
    if (moved === 0) continue;
    if (moved >= stack.amount) {
      src.c.setItem(src.i, undefined);
    } else {
      stack.amount -= moved;
      src.c.setItem(src.i, stack);
    }
    return moved;
  }
  return 0;
}

interface Target { id: string; r: BlockRecord; slots: SlotRef[] }

/** The hopper-enabled container block at `pos`, if its chunk is ready and its slots readable. */
function containerAt(dim: string, pos: Vector3): Target | undefined {
  if (!chunkReady(dim, pos)) return undefined;
  const id = store.idAt(dim, pos);
  const r = id ? store.get(id) : undefined;
  if (!id || !r?.cfg.hoppers) return undefined;
  const slots = slotsOf(id);
  return slots.length > 0 ? { id, r, slots } : undefined;
}

/** Positions of the hoppers next to a container block. */
function findHoppers(r: BlockRecord): Vector3[] {
  const dim = world.getDimension(r.dim);
  const base = r.parts[0]!;
  const found: Vector3[] = [];
  for (const side of SIDES) {
    const pos = offset(base, VECTOR[side], 1);
    if (dim.getBlock(pos)?.typeId === "minecraft:hopper") found.push(pos);
  }
  return found;
}

/** One hopper cycle. */
function cycle(dimId: string, pos: Vector3, key: string, now: number): void {
  const hopper = world.getDimension(dimId).getBlock(pos);
  if (!hopper || !chunkReady(dimId, pos)) return; // unloaded: paused
  if (hopper.typeId !== "minecraft:hopper") {
    cooldown.set(key, now + SCAN_TICKS);
    return;
  }
  const inventory = hopper.getComponent("minecraft:inventory")?.container;
  if (!inventory || blockState(hopper, "toggle_bit") === true) {
    cooldown.set(key, now + IDLE_TICKS);
    return;
  }
  const mine = refsOf(inventory);
  const touched: Target[] = [];
  let moved = 0;

  // 1. push into the container the hopper faces
  const facing = FACING[Number(blockState(hopper, "facing_direction"))];
  const target = facing ? containerAt(dimId, offset(pos, VECTOR[facing], 1)) : undefined;
  if (target) {
    const n = transfer(mine, target.slots, target.r.cfg.hopper_amount);
    if (n > 0) touched.push(target);
    moved += n;
  }
  // 2. pull from the container above
  const source = containerAt(dimId, offset(pos, VECTOR.up, 1));
  if (source) {
    const n = transfer(source.slots, mine, source.r.cfg.hopper_amount);
    if (n > 0) touched.push(source);
    moved += n;
  }

  touched.forEach((t) => syncView(t.id));
  const ticks = (source ?? target)?.r.cfg.hopper_ticks ?? IDLE_TICKS;
  cooldown.set(key, now + (moved > 0 ? ticks : IDLE_TICKS));
}

export function startHoppers(): void {
  on("removed", ({ id }) => scans.delete(id));
  on("moved", ({ oldId }) => scans.delete(oldId));

  system.runInterval(() => {
    const now = system.currentTick;
    const done = new Set<string>(); // a hopper between two containers runs once per tick
    for (const [id, r] of store.entries()) {
      if (!r.cfg.hoppers || !chunkReady(r.dim, r.parts[0]!)) continue;
      let scan = scans.get(id);
      if (!scan || now - scan.at >= SCAN_TICKS) {
        scan = { at: now, hoppers: findHoppers(r) };
        scans.set(id, scan);
      }
      for (const pos of scan.hoppers) {
        const key = keyOf(r.dim, pos);
        if (done.has(key) || now < (cooldown.get(key) ?? 0)) continue;
        done.add(key);
        try {
          cycle(r.dim, pos, key, now);
        } catch (error) {
          console.warn(`[animBlock] hopper ${key}: ${error}`);
        }
      }
    }
  }, 1);

  system.runInterval(() => {
    const now = system.currentTick;
    for (const [key, until] of cooldown) if (until <= now) cooldown.delete(key);
  }, 200);
}
