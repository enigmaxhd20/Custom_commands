import { BlockTypes, Entity, ItemStack, world } from '@minecraft/server';
import { FACING_PROPERTY, isShelfId } from './constants';
import {
  DEFAULT_PLACEMENT,
  ItemPlacement,
  facingIndex,
  getFacing,
  parseDisplayTag,
} from './shelfGeometry';
import { matchesFlatPattern, resolveRule } from './shelfItemRules';

/**
 * Pose adjustment. Rotation = coarse (rx, ry, rz) + fine (rxf, ryf, rzf); scale multiplies;
 * position in model pixels. All adjustments ADD (scale multiplies) on top of the block base.
 */
export interface Adjust {
  rx: number;
  ry: number;
  rz: number;
  rxf: number;
  ryf: number;
  rzf: number;
  scale: number;
  px: number;
  py: number;
  pz: number;
}

/** Correction for a direction the block may be facing (south, west, north, east). */
export interface Direction {
  /** Degrees added to the model turn. */
  rot: number;
  /** Offset in pixels (in model space, before turning). */
  x: number;
  z: number;
}

export type ItemKind = 'block' | 'flat';

/** Adjustment of ONE specific item (by typeId), added to the kind and JSON rule adjustments. */
export interface ItemOverride {
  kind?: ItemKind;
  adj: Adjust;
}
export type ItemOverrides = Record<string, ItemOverride>;

/**
 * Extra adjustment saved in the world. block = 3D items; flat = flat items; slots = per-slot adjustment;
 * dirs = correction per block direction (indices 0 south, 1 west, 2 north, 3 east).
 */
export interface ItemPose {
  block: Adjust;
  flat: Adjust;
  slots: Adjust[];
  dirs: Direction[];
  spacing: number;
  flipSlots: boolean;
  flipDepth: boolean;
  flipFacing: boolean;
  /** Shows in chat what was modified while adjusting (on by default). */
  logChanges: boolean;
}

export const NEUTRAL_ADJUST: Adjust = {
  rx: 0, ry: 0, rz: 0, rxf: 0, ryf: 0, rzf: 0, scale: 1, px: 0, py: 0, pz: 0,
};
const neutral = (): Adjust => ({ ...NEUTRAL_ADJUST });

export const DEFAULT_POSE: ItemPose = {
  block: { rx: 1, ry: 2, rz: 0, rxf: 1.05, ryf: 0.9, rzf: -0.95, scale: 1, px: 0, py: 0, pz: 0 },
  flat: { rx: -66, ry: 84, rz: 16, rxf: -0.25, ryf: -0.15, rzf: 0.5, scale: 0.82, px: 0.6, py: -3, pz: 2 },
  slots: [neutral(), neutral(), neutral()],
  dirs: [
    { rot: 0, x: 0, z: 0 },
    { rot: 0, x: 0, z: 0 },
    { rot: 0, x: 0, z: 0 },
    { rot: 0, x: 0, z: 0 },
  ],
  spacing: 0,
  flipSlots: false,
  flipDepth: false,
  flipFacing: false,
  logChanges: true,
};

const POSE_KEY = 'bs:shelf_pose_v6';
const OVERRIDES_KEY = 'bs:shelf_item_overrides_v2';
const PLACEMENT_KEY = 'bs:placement';
const KIND_KEY = 'bs:kind';
const ITEM_ID_KEY = 'bs:item_id';
const RULE_KEY = 'bs:rule';

const clamp = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));

const warned = new Set<string>();

/**
 * setProperty that never breaks the flow: if the property does not exist on the entity
 * (behavior pack not reloaded or shelf.json has an error), warns once in the log and carries on.
 */
export function safeSetProperty(
  entity: Entity,
  name: string,
  value: number | boolean | string,
): boolean {
  try {
    entity.setProperty(name, value);
    return true;
  } catch (e) {
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(
        `[shelf] property ${name} missing on ${entity.typeId}; reload the world and check the content log for errors in the entity JSON (${e})`,
      );
    }
    return false;
  }
}

export function clonePose(p: ItemPose): ItemPose {
  return {
    ...p,
    block: { ...p.block },
    flat: { ...p.flat },
    slots: p.slots.map((s) => ({ ...s })),
    dirs: p.dirs.map((d) => ({ ...d })),
  };
}

export function loadPose(): ItemPose {
  const base = clonePose(DEFAULT_POSE);
  try {
    const raw = world.getDynamicProperty(POSE_KEY);
    if (typeof raw === 'string') {
      const saved = JSON.parse(raw) as Partial<ItemPose>;
      const merged = { ...base, ...saved } as ItemPose;
      merged.block = { ...base.block, ...(saved.block ?? {}) };
      merged.flat = { ...base.flat, ...(saved.flat ?? {}) };
      merged.slots = base.slots.map((d, i) => ({ ...d, ...(saved.slots?.[i] ?? {}) }));
      merged.dirs = base.dirs.map((d, i) => ({ ...d, ...(saved.dirs?.[i] ?? {}) }));
      return merged;
    }
  } catch {
    // invalid value: use the default
  }
  return base;
}

export function savePose(pose: ItemPose): void {
  world.setDynamicProperty(POSE_KEY, JSON.stringify(pose));
}

// ---------------------------------------------------------------------------------------------
// Per-item adjustments (menu) and rules (shelfItems.json)
// ---------------------------------------------------------------------------------------------

let overridesCache: ItemOverrides | undefined;

export function loadOverrides(): ItemOverrides {
  if (overridesCache) return overridesCache;
  let out: ItemOverrides = {};
  try {
    const raw = world.getDynamicProperty(OVERRIDES_KEY);
    if (typeof raw === 'string') out = JSON.parse(raw) as ItemOverrides;
  } catch {
    out = {};
  }
  overridesCache = out;
  return out;
}

export function saveOverrides(overrides: ItemOverrides): void {
  overridesCache = overrides;
  world.setDynamicProperty(OVERRIDES_KEY, JSON.stringify(overrides));
}

/** Cycles how the item is treated: auto → 3D (block) → flat → auto. Returns the new mode. */
export function cycleItemKind(typeId: string): ItemKind | undefined {
  const all = loadOverrides();
  const cur = all[typeId] ?? { adj: neutral() };
  const next: ItemKind | undefined =
    cur.kind === undefined ? 'block' : cur.kind === 'block' ? 'flat' : undefined;
  cur.kind = next;
  all[typeId] = cur;
  saveOverrides(all);
  return next;
}

export const isNeutralAdjust = (a: Adjust): boolean =>
  a.rx === 0 && a.ry === 0 && a.rz === 0 && a.rxf === 0 && a.ryf === 0 && a.rzf === 0 &&
  a.scale === 1 && a.px === 0 && a.py === 0 && a.pz === 0;

/** Adds rotations and offsets and multiplies the scales of several adjustments. */
export function sumAdjust(...list: (Adjust | undefined)[]): Adjust {
  const out = neutral();
  for (const a of list) {
    if (!a) continue;
    out.rx += a.rx;
    out.ry += a.ry;
    out.rz += a.rz;
    out.rxf += a.rxf;
    out.ryf += a.ryf;
    out.rzf += a.rzf;
    out.scale *= a.scale;
    out.px += a.px;
    out.py += a.py;
    out.pz += a.pz;
  }
  return out;
}

/** Item kind: menu override > JSON rule > default (3D block or flat). */
export function kindOf(item: ItemStack): ItemKind {
  const override = loadOverrides()[item.typeId];
  if (override?.kind) return override.kind;
  const rule = resolveRule(item);
  if (rule?.kind) return rule.kind;
  try {
    if (!BlockTypes.get(item.typeId)) return 'flat';
    return matchesFlatPattern(item.typeId) ? 'flat' : 'block';
  } catch {
    return 'block';
  }
}

function readString(entity: Entity, key: string): string | undefined {
  try {
    const v = entity.getDynamicProperty(key);
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

function writeString(entity: Entity, key: string, value: string | undefined): boolean {
  const previous = readString(entity, key);
  try {
    entity.setDynamicProperty(key, value);
  } catch {
    // entity removed
  }
  return previous !== value;
}

/**
 * Stores on the entity the item, kind and JSON rule that apply to it.
 * Returns true if something changed (the pose must be applied again).
 */
export function syncDisplayItem(entity: Entity, item: ItemStack): boolean {
  const rule = resolveRule(item);
  const changedId = writeString(entity, ITEM_ID_KEY, item.typeId);
  const changedKind = writeString(entity, KIND_KEY, kindOf(item));
  const changedRule = writeString(entity, RULE_KEY, rule ? JSON.stringify(rule) : undefined);
  return changedId || changedKind || changedRule;
}

function ruleAdjust(entity: Entity): Adjust | undefined {
  const raw = readString(entity, RULE_KEY);
  if (!raw) return undefined;
  try {
    const r = JSON.parse(raw) as { rotation: number[]; scale: number; offset: number[] };
    return {
      ...neutral(),
      rx: r.rotation[0] ?? 0,
      ry: r.rotation[1] ?? 0,
      rz: r.rotation[2] ?? 0,
      scale: r.scale ?? 1,
      px: r.offset[0] ?? 0,
      py: r.offset[1] ?? 0,
      pz: r.offset[2] ?? 0,
    };
  } catch {
    return undefined;
  }
}

export function placementChanged(entity: Entity, placement: ItemPlacement): boolean {
  return readString(entity, PLACEMENT_KEY) !== JSON.stringify(placement);
}

/** Base placement stored on a display entity (block parameters). */
export function loadPlacement(entity: Entity): ItemPlacement {
  try {
    const raw = readString(entity, PLACEMENT_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<ItemPlacement>;
      return {
        ...DEFAULT_PLACEMENT,
        ...saved,
        flat: { ...DEFAULT_PLACEMENT.flat, ...(saved.flat ?? {}) },
      };
    }
  } catch {
    // use the default
  }
  return { ...DEFAULT_PLACEMENT, flat: { ...DEFAULT_PLACEMENT.flat } };
}

/**
 * Copies the pose (and the slot position) into the entity properties.
 * The client animation uses these properties to position the item:
 *   x = (slot - 1) * spacing + pos_x,  y = base_y + pos_y,  z = base_z + pos_z
 *   model turn = bs:yaw (block direction + direction correction)
 * Adjustments added, in order: kind (block/flat) + JSON rule + item (menu) + slot.
 * If `placement` is given (block parameters), it is stored on the entity.
 */
export function applyPose(
  entity: Entity,
  pose: ItemPose = loadPose(),
  placement?: ItemPlacement,
): void {
  const info = entity
    .getTags()
    .map(parseDisplayTag)
    .find((t) => t !== undefined);
  const slot = clamp(info?.slot ?? 0, 0, 2);

  if (placement) {
    try {
      entity.setDynamicProperty(PLACEMENT_KEY, JSON.stringify(placement));
    } catch {
      // entity removed
    }
  }
  const place = placement ?? loadPlacement(entity);

  const itemId = readString(entity, ITEM_ID_KEY);
  const override = itemId ? loadOverrides()[itemId] : undefined;
  const storedKind = readString(entity, KIND_KEY) === 'flat' ? 'flat' : 'block';
  const kind = override?.kind ?? storedKind;
  const eff =
    kind === 'flat'
      ? place.flat
      : { depth: place.depth, scale: place.scale, rotation: place.rotation, offset: place.offset };

  const adj = sumAdjust(
    kind === 'flat' ? pose.flat : pose.block,
    ruleAdjust(entity),
    override?.adj,
    pose.slots[slot],
  );

  // direction the block is facing
  let facing = 0;
  if (info) {
    const block = entity.dimension.getBlock(info.location);
    if (block && isShelfId(block.typeId)) {
      facing = facingIndex(getFacing(block.permutation));
    }
  }
  const dir = pose.dirs[facing] ?? { rot: 0, x: 0, z: 0 };
  const yaw = (pose.flipFacing ? -facing : facing) * 90 + dir.rot;
  safeSetProperty(entity, FACING_PROPERTY, facing);

  const flipSlots = pose.flipSlots !== place.mirror;
  const set = (name: string, v: number, min = -32, max = 32) =>
    safeSetProperty(entity, name, clamp(v, min, max));

  set('bs:yaw', yaw, -720, 720);
  set('bs:slot', slot, 0, 2);
  const spacing = place.spacing + pose.spacing;
  set('bs:spacing', flipSlots ? -spacing : spacing);
  set('bs:base_y', place.height * 16);
  // in the block model +z is the back: negative depth (back) becomes positive z
  set('bs:base_z', -eff.depth * 16 * (pose.flipDepth ? -1 : 1));
  set('bs:rot_x', eff.rotation[0] + adj.rx + adj.rxf, -360, 360);
  set('bs:rot_y', eff.rotation[1] + adj.ry + adj.ryf, -360, 360);
  set('bs:rot_z', eff.rotation[2] + adj.rz + adj.rzf, -360, 360);
  set('bs:item_scale', eff.scale * adj.scale, 0.05, 4);
  set('bs:pos_x', eff.offset[0] + adj.px + dir.x);
  set('bs:pos_y', eff.offset[1] + adj.py);
  set('bs:pos_z', eff.offset[2] + adj.pz + dir.z);
}
