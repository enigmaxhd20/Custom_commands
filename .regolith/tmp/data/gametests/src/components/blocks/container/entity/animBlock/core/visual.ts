import { system, world, type Block, type Entity } from "@minecraft/server";
import { blockState } from "./geometry";
import { store } from "./store";
import type { BlockRecord } from "./types";

export const FAMILY = "anim_visual";
/** Dynamic property of the entity that holds the uid of the structure it belongs to. */
const PROP = "bs:key";
/** Dynamic property of the block (block_entity.dynamic_properties) with the same uid. */
const BLOCK_UID = "bs:uid";
const YAW: Record<string, number> = { north: 0, east: 90, south: 180, west: -90 };
/** 180: bs:chest uses y_rotation_offset 180, so cardinal_direction is the front side. */
const FRONT_OFFSET = 180;

/** Entity cache by structure uid, avoids a getEntities query on every sync. */
const cache = new Map<string, Entity>();
/** uids of secondary parts of a connected pair whose entity was already removed. */
const hidden = new Set<string>();

/**
 * The uid is written on the record, on the entity and on the block (dynamic
 * properties) and never changes. The block entity travels with the block in a piston,
 * so the new block still names its record and entity. It is unique, unlike the position id.
 */
export const newUid = (): string =>
  `${Math.random().toString(36).slice(2, 10)}${system.currentTick.toString(36)}`;

/** Records saved before the uid existed adopt the id their entity already carries. */
export const uidOf = (id: string, r: BlockRecord): string => (r.uid ??= id);

/** uid carried by the block, if any. */
export function blockUid(block: Block): string | undefined {
  try {
    return (block as any).getDynamicProperty(BLOCK_UID) as string | undefined;
  } catch {
    return undefined;
  }
}

function bindBlock(block: Block, uid: string): void {
  try {
    if ((block as any).getDynamicProperty(BLOCK_UID) !== uid) (block as any).setDynamicProperty(BLOCK_UID, uid);
  } catch { /* block without dynamic_properties */ }
}

/** Center of the block that holds the entity (x/z centered, y at the base). */
export const centerOf = (r: BlockRecord) => {
  const base = r.parts[0]!;
  return { x: base.x + 0.5, y: base.y, z: base.z + 0.5 };
};

function find(uid: string, r: BlockRecord): Entity[] {
  return world.getDimension(r.dim)
    .getEntities({ type: r.cfg.entity })
    .filter((e) => e.getDynamicProperty(PROP) === uid);
}

function setIfChanged(entity: Entity, name: string, value: number): void {
  if (entity.getProperty(name) !== value) entity.setProperty(name, value);
}

/** Yaw of the model, normalized to -180..179. */
function yawOf(block: Block): number {
  const facing = (blockState(block, "bs:facing")
    ?? blockState(block, "minecraft:cardinal_direction")
    ?? blockState(block, "minecraft:facing_direction")) as string | undefined;
  const yaw = (YAW[facing ?? "north"] ?? 0) + FRONT_OFFSET;
  return ((yaw + 540) % 360) - 180;
}

/**
 * Model and sideways offset. The entity never leaves the center of its own block: the
 * large model is shifted on the client (bs:offset), so the model keeps its position and
 * nothing moves or interpolates.
 * offset: 1 = partner on the model's left, -1 = on its right, 0 = single.
 */
function layout(r: BlockRecord, yaw: number): { model: number; offset: number } {
  const other = r.link?.role === "primary" ? store.get(r.link.other) : undefined;
  if (!other) return { model: r.cfg.model, offset: 0 };
  const dx = other.parts[0]!.x - r.parts[0]!.x;
  const dz = other.parts[0]!.z - r.parts[0]!.z;
  const rad = (yaw * Math.PI) / 180;
  return { model: r.cfg.pair_model, offset: Math.round(dx * Math.cos(rad) + dz * Math.sin(rad)) };
}

function removeEntities(uid: string, r: BlockRecord): void {
  const cached = cache.get(uid);
  if (cached?.isValid) cached.remove();
  cache.delete(uid);
  find(uid, r).forEach((e) => e.remove());
}

/**
 * The one entity of a structure: the cached one, else the one that carries its uid
 * (extra copies are removed), else a new one at the center of the block. Every path
 * that needs the entity goes through here, so there is never a second one.
 */
function ensureEntity(uid: string, r: BlockRecord): Entity {
  let entity = cache.get(uid);
  if (entity?.isValid) return entity;
  cache.delete(uid);
  const [first, ...extras] = find(uid, r);
  extras.forEach((e) => e.remove());
  entity = first;
  if (!entity) {
    // custom ids are not part of the vanilla identifier type
    entity = world.getDimension(r.dim).spawnEntity(r.cfg.entity as any, centerOf(r));
    entity.setDynamicProperty(PROP, uid);
  }
  cache.set(uid, entity);
  return entity;
}

/** Writes the client-synced properties (rotation is applied on the client, animation.bs.chest.face). */
function applyProps(entity: Entity, r: BlockRecord, yaw: number): void {
  const { model, offset } = layout(r, yaw);
  setIfChanged(entity, "bs:yaw", yaw);
  setIfChanged(entity, "bs:offset", offset);
  setIfChanged(entity, "bs:state", r.state);
  setIfChanged(entity, "bs:variant", r.variant);
  setIfChanged(entity, "bs:model", model);
}

/**
 * Deletes the entity of a structure whose block is being moved by a piston. Pistons shove
 * entities, so it is never moved along: sync() creates a fresh one at the center of the
 * block once the block has landed.
 */
export function discard(id: string, r: BlockRecord): void {
  const uid = uidOf(id, r);
  hidden.delete(uid);
  try {
    removeEntities(uid, r);
  } catch (error) {
    console.warn(`[animBlock] discard ${id}: ${error}`);
  }
}

/** Writes bs:pair (side of the connected partner) on blocks that declare it. */
function syncPairState(block: Block, r: BlockRecord): void {
  const current = blockState(block, "bs:pair");
  if (current === undefined) return;
  const other = r.link ? store.get(r.link.other) : undefined;
  let side = "none";
  if (other) {
    const dx = other.parts[0]!.x - r.parts[0]!.x;
    const dz = other.parts[0]!.z - r.parts[0]!.z;
    side = dx > 0 ? "east" : dx < 0 ? "west" : dz > 0 ? "south" : "north";
  }
  if (current === side) return;
  const perm = block.permutation as unknown as { withState(n: string, v: string): Block["permutation"] };
  block.setPermutation(perm.withState("bs:pair", side));
}

/** Creates (if needed) and updates the entity that represents the block. */
export function sync(id: string, r: BlockRecord): void {
  const dim = world.getDimension(r.dim);
  const base = r.parts[0]!;
  const block = dim.getBlock(base);
  if (!block) return; // chunk not loaded
  if (block.typeId !== r.type) return; // moving_block or replaced: keep the entity as it is
  syncPairState(block, r);

  const uid = uidOf(id, r);
  bindBlock(block, uid);
  const yaw = yawOf(block);
  r.yaw = yaw; // remembered while the block is moving and cannot be read
  if (r.link?.role === "secondary") {
    if (!hidden.has(uid)) {
      removeEntities(uid, r);
      hidden.add(uid);
    }
    return;
  }
  hidden.delete(uid);

  const pos = centerOf(r);
  const entity = ensureEntity(uid, r);
  const loc = entity.location;
  if (Math.abs(loc.x - pos.x) > 0.01 || Math.abs(loc.y - pos.y) > 0.01 || Math.abs(loc.z - pos.z) > 0.01) {
    entity.teleport(pos);
  }
  applyProps(entity, r, yaw);
}

export function despawn(id: string, r: BlockRecord): void {
  const uid = uidOf(id, r);
  hidden.delete(uid);
  removeEntities(uid, r);
}

/** uid stored on the entity, to tell which structure it belongs to. */
export const entityKey = (e: Entity): string | undefined =>
  e.getDynamicProperty(PROP) as string | undefined;
