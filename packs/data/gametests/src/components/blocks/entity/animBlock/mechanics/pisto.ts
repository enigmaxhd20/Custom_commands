import { system, world, type Block, type Dimension, type Vector3 } from "@minecraft/server";
import { controller } from "../core/controller";
import { emit } from "../core/events";
import { blockState, keyOf, offset, VECTOR } from "../core/geometry";
import { tryConnect } from "./pairing";
import { store } from "../core/store";
import type { BlockRecord, Direction } from "../core/types";
import { blockUid, discard, sync, uidOf } from "../core/visual";

/**
 * Pistons move the blocks (and their block entity, with the uid dynamic property) but
 * not the script's data: the record, the link and the entity are moved along here.
 */
const FACING: Record<number, Direction> = { 0: "down", 1: "up", 2: "north", 3: "south", 4: "west", 5: "east" };
const OPPOSITE: Record<Direction, Direction> = {
  up: "down", down: "up", north: "south", south: "north", east: "west", west: "east",
};

const DIRS = Object.keys(VECTOR) as Direction[];

/** Ids (old and new) involved in a recent push; component.onBreak must ignore them. */
const recent = new Set<string>();
export const isPushing = (id: string): boolean => recent.has(id);

/**
 * id > tick when a record was moved to it. The after event of a push can still report the
 * blocks, so a record that was just moved is not moved again by the same push. The window
 * is short on purpose: a piston clock pushing the chest again right away must be followed.
 */
const movedAt = new Map<string, number>();
const SAME_PUSH_TICKS = 1;

interface PistonEvent { block: Block; dimension?: Dimension; isExpanding: boolean; piston: any }
interface Move { id: string; parts: Vector3[] }

const shifted = (id: string, d: Direction): Move | undefined => {
  const r = store.get(id);
  return r ? { id, parts: r.parts.map((p) => offset(p, VECTOR[d], 1)) } : undefined;
};

const MOVING = "minecraft:moving_block";

/**
 * True while the record's block is still travelling in a piston: either the part itself
 * is already a moving block (the record was relocated ahead of the push), or a moving
 * block sits next to it (the record is still at the old position).
 */
export function inTransit(r: BlockRecord): boolean {
  const dim = world.getDimension(r.dim);
  return r.parts.some((part) =>
    dim.getBlock(part)?.typeId === MOVING
    || DIRS.some((d) => dim.getBlock(offset(part, VECTOR[d], 1))?.typeId === MOVING));
}

/** Ticks to wait for a pushed block to land before the checks take over again. */
const LAND_TICKS = 30;
const SETTLE_TICKS = 4;

/** Recreates the visual as soon as every part of the record is a real block again. */
function respawn(id: string, tries: number): void {
  const r = store.get(id);
  if (!r) return;
  const dim = world.getDimension(r.dim);
  const lastMoved = movedAt.get(id);
  const settled = lastMoved === undefined || system.currentTick - lastMoved >= SETTLE_TICKS;
  if (settled && !inTransit(r) && r.parts.every((p) => dim.getBlock(p)?.typeId === r.type)) {
    controller.release(id);
    sync(id, r);
    return;
  }
  if (tries > 0) system.runTimeout(() => respawn(id, tries - 1), 1);
}

/**
 * Moves the records to their new positions. The entity is never moved with the block:
 * it is deleted and a new one is created at the center of the block once it has landed
 * (right away when it already has).
 */
function relocate(input: Move[]): void {
  const moves = input.flatMap(({ id, parts }) => {
    const r = store.get(id);
    if (!r) return [];
    return [{ id, r, parts, newId: keyOf(r.dim, parts[0]!), link: r.link ? { ...r.link } : undefined }];
  });
  if (moves.length === 0) return;
  const map = new Map(moves.map((m) => [m.id, m.newId]));
  const touched = [...map.keys(), ...map.values()];
  touched.forEach((i) => recent.add(i));
  system.runTimeout(() => touched.forEach((i) => recent.delete(i)), 20);
  const now = system.currentTick;
  for (const [k, t] of movedAt) if (now - t > 100) movedAt.delete(k);
  for (const m of moves) movedAt.set(m.newId, now);

  // phase 1: free every old position (a pushed block may land on another one's old spot).
  // The uid is fixed here before the id changes: the entity is never rewritten or
  // replaced, only moved.
  for (const m of moves) {
    uidOf(m.id, m.r);
    controller.rekey(m.id, m.newId);
    store.delete(m.id);
  }
  // phase 2: save at the new positions
  for (const m of moves) {
    m.r.parts = m.parts;
    store.save(m.newId, m.r);
    emit("moved", { oldId: m.id, id: m.newId, record: m.r, link: m.link });
  }
  // phase 3: both halves of a connected pair pushed together stay connected (the link is
  // pointed at the partner's new id). A chest pushed on its own becomes a normal chest that
  // is not connected again by itself (solo), until a player places a chest next to it. A
  // partner left behind is freed: it becomes a normal chest too, and may connect with
  // another neighbour (not a solo one).
  const freed: string[] = [];
  for (const m of moves) {
    const partnerNewId = m.link ? map.get(m.link.other) : undefined;
    if (m.link && partnerNewId) {
      m.r.link = { role: m.link.role, other: partnerNewId };
      store.save(m.newId, m.r);
      continue;
    }
    m.r.solo = true;
    delete m.r.link;
    store.save(m.newId, m.r);
    if (!m.link) continue;
    const partner = store.get(m.link.other);
    if (partner?.link) {
      delete partner.link;
      store.save(m.link.other, partner);
      sync(m.link.other, partner);
      freed.push(m.link.other);
    }
  }
  // delete the old entity now (a piston would shove it to the wrong side) and bring a new
  // one back when the block lands
  for (const m of moves) {
    discard(m.newId, m.r);
    controller.hold(m.newId, LAND_TICKS);
    respawn(m.newId, LAND_TICKS);
  }
  freed.forEach((id) => tryConnect(id));
}

/**
 * Moves record `id` one block towards `d` if its block is really there (and its
 * partner's too, when it moved along). Returns false when it is not a clean move.
 */
function tryMove(id: string, d: Direction): boolean {
  const r = store.get(id);
  if (!r || r.parts.length !== 1) return false;
  const dim = world.getDimension(r.dim);
  const to = offset(r.parts[0]!, VECTOR[d], 1);
  if (dim.getBlock(to)?.typeId !== r.type) return false;
  const ids = [id];
  const partner = r.link ? store.get(r.link.other) : undefined;
  if (r.link && partner && partner.parts.length === 1
    && dim.getBlock(offset(partner.parts[0]!, VECTOR[d], 1))?.typeId === partner.type) ids.push(r.link.other);
  const there = store.idAt(r.dim, to);
  if (there && !ids.includes(there)) return false; // another structure lives there
  relocate(ids.flatMap((i) => shifted(i, d) ?? []));
  return true;
}

/**
 * A block just appeared whose record may still be elsewhere. First the uid carried by
 * the block entity (works for any displacement), then one block behind (blocks saved
 * before the uid existed). The record and the entity are brought over instead of
 * creating a new entity.
 */
export function adoptAt(block: Block): string | undefined {
  const dim = block.dimension;
  const here = block.location;

  const uid = blockUid(block);
  const byUid = uid ? store.idByUid(uid) : undefined;
  const rec = byUid ? store.get(byUid) : undefined;
  if (uid && byUid && rec && rec.type === block.typeId && rec.dim === dim.id) {
    const at = rec.parts[0]!;
    if (at.x === here.x && at.y === here.y && at.z === here.z) return byUid;
    const old = dim.getBlock(at);
    // still there with the same uid: this one is a copy (clone/structure), not a move
    const stillThere = old?.typeId === rec.type && blockUid(old) === uid;
    if (!stillThere && rec.parts.length === 1 && !store.idAt(dim.id, here)) {
      relocate([{ id: byUid, parts: [here] }]);
      return store.idAt(dim.id, here);
    }
  }

  for (const d of DIRS) {
    const from = offset(here, VECTOR[d], -1);
    const id = store.idAt(dim.id, from);
    const r = id ? store.get(id) : undefined;
    if (!id || !r || r.type !== block.typeId) continue;
    if (dim.getBlock(from)?.typeId === r.type) continue; // still there: not a move
    if (tryMove(id, d)) return store.idAt(dim.id, here);
  }
  return undefined;
}

/** A record lost its block: if the block is next door it was pushed, so follow it. */
export function adoptOrphan(id: string): boolean {
  return DIRS.some((d) => tryMove(id, d));
}

/**
 * `deferred`: before event (read-only), so the work runs on the next tick.
 * The after event runs it at once; whichever comes first wins: the other finds the
 * record already moved (different uid at that id, or `movedAt`) and skips it.
 */
function handle(ev: PistonEvent, deferred: boolean): void {
  try {
    const facing = FACING[Number(blockState(ev.block, "facing_direction"))];
    if (!facing) return;
    const dir = ev.isExpanding ? facing : OPPOSITE[facing]; // sticky pistons pull
    const dim = ev.dimension ?? ev.block.dimension;
    const piston = ev.piston;
    const locations: Vector3[] = piston.getAttachedBlocksLocations
      ? piston.getAttachedBlocksLocations()
      : piston.getAttachedBlocks().map((b: Block) => b.location);
    const attached = new Set(locations.map((p) => keyOf(dim.id, p)));
    const now = system.currentTick;
    const ids = new Map<string, string>(); // record id > its uid when the push was seen
    for (const p of locations) {
      const id = store.idAt(dim.id, p);
      const r = id ? store.get(id) : undefined;
      if (!id || !r || ids.has(id)) continue;
      if (now - (movedAt.get(id) ?? -SAME_PUSH_TICKS - 1) <= SAME_PUSH_TICKS) continue; // already followed
      // every part must move
      if (r.parts.every((q) => attached.has(keyOf(dim.id, q)))) ids.set(id, uidOf(id, r));
    }
    if (ids.size === 0) return;
    const go = () => {
      const moves = [...ids]
        .filter(([i, uid]) => store.get(i)?.uid === uid) // not moved yet by the other event
        .flatMap(([i]) => shifted(i, dir) ?? []);
      relocate(moves);
    };
    if (deferred) system.run(go);
    else go();
  } catch (error) {
    console.warn(`[animBlock] piston: ${error}`);
  }
}

export function startPiston(): void {
  const before = (world.beforeEvents as any).pistonActivate;
  const after = (world.afterEvents as any).pistonActivate;
  before?.subscribe?.((ev: PistonEvent) => handle(ev, true));
  after?.subscribe?.((ev: PistonEvent) => handle(ev, false));
}
