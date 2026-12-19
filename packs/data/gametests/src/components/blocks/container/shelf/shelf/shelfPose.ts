import { Entity, ItemStack, world } from '@minecraft/server';
import { FACING_PROPERTY, isShelfId } from './constants';
import {
  DEFAULT_PLACEMENT,
  ItemPlacement,
  facingIndex,
  getFacing,
  parseDisplayTag,
} from './shelfGeometry';
import {
  ITEM_VISUALS,
  ItemVisual,
  Trim,
  autoVisual,
  groupBase,
  groupOf,
  visualBase,
} from './shelfItemRules';

/**
 * Pose adjustment: rotation in degrees, scale (multiplies), position in model pixels.
 * Everything ADDS (scale multiplies) on top of the block parameters.
 */
export interface Adjust {
  rx: number;
  ry: number;
  rz: number;
  scale: number;
  px: number;
  py: number;
  pz: number;
}

export const NEUTRAL_ADJUST: Adjust = {
  rx: 0,
  ry: 0,
  rz: 0,
  scale: 1,
  px: 0,
  py: 0,
  pz: 0,
};
const neutral = (): Adjust => ({ ...NEUTRAL_ADJUST });

/** Adjustment of ONE specific item (by typeId), saved by the menu. */
export interface ItemOverride {
  adj: Adjust;
  /** Forced visual for this item (otherwise group/automatic). */
  visual?: ItemVisual;
}
export type ItemOverrides = Record<string, ItemOverride>;

/**
 * What the menu changed ON TOP of shelfItems.json (starts neutral):
 * per visual, per group and the extra spacing between slots.
 */
export interface ItemPose {
  visuals: Record<ItemVisual, Adjust>;
  groups: Record<string, Adjust>;
  spacing: number;
  /** Swaps the left and right slots. */
  flipSlots: boolean;
  /** Mirrors the turn of the shelves (use if only some directions look swapped). */
  flipFacing: boolean;
  /** Shows in chat what was modified while adjusting (on by default). */
  logChanges: boolean;
}

export const DEFAULT_POSE: ItemPose = {
  visuals: { item: neutral(), block: neutral(), hand_equipped: neutral() },
  groups: {},
  spacing: 0,
  flipSlots: false,
  flipFacing: false,
  logChanges: true,
};

const POSE_KEY = 'bs:shelf_pose_v11';
const OLD_POSE_KEY = 'bs:shelf_pose_v10';
const OVERRIDES_KEY = 'bs:shelf_item_overrides_v3';
const OLD_OVERRIDES_KEY = 'bs:shelf_item_overrides_v2';
const PLACEMENT_KEY = 'bs:placement';
const ITEM_ID_KEY = 'bs:item_id';
const VISUAL_KEY = 'bs:visual';
const GROUP_KEY = 'bs:group';

const clamp = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));

const warned = new Set<string>();

/** setProperty that never breaks the flow: warns once if the property does not exist. */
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

// ---------------------------------------------------------------------------------------------
// Saved pose and per-item adjustments (cached: they are read on every pose application)
// ---------------------------------------------------------------------------------------------

/** Accepts old saved adjustments (with fine rotation fields) and fills missing fields. */
function normalize(raw: unknown): Adjust {
  const a = (raw ?? {}) as Record<string, number | undefined>;
  return {
    rx: (a.rx ?? 0) + (a.rxf ?? 0),
    ry: (a.ry ?? 0) + (a.ryf ?? 0),
    rz: (a.rz ?? 0) + (a.rzf ?? 0),
    scale: a.scale ?? 1,
    px: a.px ?? 0,
    py: a.py ?? 0,
    pz: a.pz ?? 0,
  };
}

export function clonePose(p: ItemPose): ItemPose {
  return {
    visuals: Object.fromEntries(
      ITEM_VISUALS.map((v) => [v, { ...p.visuals[v] }]),
    ) as Record<ItemVisual, Adjust>,
    groups: Object.fromEntries(
      Object.entries(p.groups).map(([k, a]) => [k, { ...a }]),
    ),
    spacing: p.spacing,
    flipSlots: p.flipSlots,
    flipFacing: p.flipFacing,
    logChanges: p.logChanges,
  };
}

let poseCache: ItemPose | undefined;

export function loadPose(): ItemPose {
  if (!poseCache) {
    poseCache = clonePose(DEFAULT_POSE);
    try {
      // v11 holds the left/right and turn corrections (their meaning changed: see applyPose), so the
      // old v10 pose only supplies the calibration adjustments, never the corrections
      const current = world.getDynamicProperty(POSE_KEY);
      const raw =
        typeof current === 'string'
          ? current
          : world.getDynamicProperty(OLD_POSE_KEY);
      if (typeof raw === 'string') {
        const saved = JSON.parse(raw) as Partial<ItemPose>;
        for (const v of ITEM_VISUALS)
          poseCache.visuals[v] = normalize(saved.visuals?.[v]);
        for (const [name, a] of Object.entries(saved.groups ?? {}))
          poseCache.groups[name] = normalize(a);
        poseCache.spacing = saved.spacing ?? 0;
        if (typeof current === 'string') {
          poseCache.flipSlots = saved.flipSlots === true;
          poseCache.flipFacing = saved.flipFacing === true;
        }
        poseCache.logChanges = saved.logChanges ?? true;
      }
    } catch {
      // invalid value: use the default
    }
  }
  return clonePose(poseCache);
}

export function savePose(pose: ItemPose): void {
  poseCache = clonePose(pose);
  world.setDynamicProperty(POSE_KEY, JSON.stringify(pose));
}

let overridesCache: ItemOverrides | undefined;

export function loadOverrides(): ItemOverrides {
  if (overridesCache) return overridesCache;
  const out: ItemOverrides = {};
  try {
    const raw =
      world.getDynamicProperty(OVERRIDES_KEY) ??
      world.getDynamicProperty(OLD_OVERRIDES_KEY);
    if (typeof raw === 'string') {
      for (const [id, o] of Object.entries(
        JSON.parse(raw) as Record<string, ItemOverride>,
      )) {
        out[id] = {
          adj: normalize(o.adj),
          visual: ITEM_VISUALS.includes(o.visual as ItemVisual)
            ? o.visual
            : undefined,
        };
      }
    }
  } catch {
    // invalid value: start empty
  }
  overridesCache = out;
  return out;
}

export function saveOverrides(overrides: ItemOverrides): void {
  overridesCache = overrides;
  world.setDynamicProperty(OVERRIDES_KEY, JSON.stringify(overrides));
}

export const isNeutralAdjust = (a: Adjust): boolean =>
  a.rx === 0 &&
  a.ry === 0 &&
  a.rz === 0 &&
  a.scale === 1 &&
  a.px === 0 &&
  a.py === 0 &&
  a.pz === 0;

/** Adds rotations and offsets and multiplies the scales of several adjustments. */
export function sumAdjust(...list: (Adjust | undefined)[]): Adjust {
  const out = neutral();
  for (const a of list) {
    if (!a) continue;
    out.rx += a.rx;
    out.ry += a.ry;
    out.rz += a.rz;
    out.scale *= a.scale;
    out.px += a.px;
    out.py += a.py;
    out.pz += a.pz;
  }
  return out;
}

/** JSON values (rotation / scale / offset) as an adjustment. */
export const trimAdjust = (t: Trim): Adjust => ({
  rx: t.rotation[0],
  ry: t.rotation[1],
  rz: t.rotation[2],
  scale: t.scale,
  px: t.offset[0],
  py: t.offset[1],
  pz: t.offset[2],
});

// ---------------------------------------------------------------------------------------------
// Item -> entity
// ---------------------------------------------------------------------------------------------

function readString(entity: Entity, key: string): string | undefined {
  try {
    const v = entity.getDynamicProperty(key);
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

function writeString(
  entity: Entity,
  key: string,
  value: string | undefined,
): boolean {
  const previous = readString(entity, key);
  if (previous === value) return false;
  try {
    entity.setDynamicProperty(key, value);
  } catch {
    // entity removed
  }
  return true;
}

/** Visual of an item: forced in the menu > group of the JSON > automatic. */
export function visualOf(item: ItemStack): ItemVisual {
  const forced = loadOverrides()[item.typeId]?.visual;
  if (forced && ITEM_VISUALS.includes(forced)) return forced;
  return groupOf(item)?.visual ?? autoVisual(item);
}

/**
 * Stores on the entity the item, its visual and its group.
 * Returns true if something changed (the pose must be applied again).
 */
export function syncDisplayItem(entity: Entity, item: ItemStack): boolean {
  const a = writeString(entity, ITEM_ID_KEY, item.typeId);
  const b = writeString(entity, VISUAL_KEY, visualOf(item));
  const c = writeString(entity, GROUP_KEY, groupOf(item)?.name);
  return a || b || c;
}

/** Recomputes visual/group of an entity from the item id it already stores (used by the menu). */
export function refreshDisplayItem(entity: Entity): boolean {
  const id = readString(entity, ITEM_ID_KEY);
  if (!id) return false;
  try {
    return syncDisplayItem(entity, new ItemStack(id, 1));
  } catch {
    return false;
  }
}

export function placementChanged(
  entity: Entity,
  placement: ItemPlacement,
): boolean {
  return readString(entity, PLACEMENT_KEY) !== JSON.stringify(placement);
}

/** Base placement stored on a display entity (block parameters). */
export function loadPlacement(entity: Entity): ItemPlacement {
  try {
    const raw = readString(entity, PLACEMENT_KEY);
    if (raw)
      return {
        ...DEFAULT_PLACEMENT,
        ...(JSON.parse(raw) as Partial<ItemPlacement>),
      };
  } catch {
    // use the default
  }
  return { ...DEFAULT_PLACEMENT };
}

/**
 * Copies the pose (and the slot position) into the entity properties.
 * The client animation uses these properties to position the item:
 *   x = (slot - 1) * spacing + pos_x,  y = base_y + pos_y,  z = base_z + pos_z,  turn = bs:yaw
 * Adjustments added, in order: block parameters + visual (JSON + menu) + group (JSON + menu) + item (menu).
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

  const visualRaw = readString(entity, VISUAL_KEY);
  const visual: ItemVisual =
    ITEM_VISUALS.find((v) => v === visualRaw) ?? 'item';
  safeSetProperty(entity, 'bs:item_visual', visual);

  const itemId = readString(entity, ITEM_ID_KEY);
  const group = readString(entity, GROUP_KEY);
  const adj = sumAdjust(
    trimAdjust(visualBase(visual)),
    pose.visuals[visual],
    group ? trimAdjust(groupBase(group)) : undefined,
    group ? pose.groups[group] : undefined,
    itemId ? loadOverrides()[itemId]?.adj : undefined,
  );

  // direction the block is facing
  let facing = 0;
  if (info) {
    const block = entity.dimension.getBlock(info.location);
    if (block && isShelfId(block.typeId))
      facing = facingIndex(getFacing(block.permutation));
  }
  safeSetProperty(entity, FACING_PROPERTY, facing);

  const set = (name: string, v: number, min = -32, max = 32) =>
    safeSetProperty(entity, name, clamp(v, min, max));
  const spacing = place.spacing + pose.spacing;

  // The animation rotates the bone by +yaw counterclockwise (seen from above), while facing grows
  // clockwise (south, west, north, east): the turn is negated so the slots follow every direction.
  set('bs:yaw', (pose.flipFacing ? facing : -facing) * 90, -720, 720);
  set('bs:slot', slot, 0, 2);
  // In the model +x is the entity's right, which is the LEFT side of whoever looks at the front of the
  // shelf: slot 0 (left) must therefore sit at positive x. Both corrections invert this on purpose.
  set('bs:spacing', pose.flipSlots !== place.mirror ? spacing : -spacing);
  set('bs:base_y', place.height * 16);
  // in the block model +z is the back: negative depth (back) becomes positive z
  set('bs:base_z', -place.depth * 16);
  set('bs:rot_x', place.rotation[0] + adj.rx, -360, 360);
  set('bs:rot_y', place.rotation[1] + adj.ry, -360, 360);
  set('bs:rot_z', place.rotation[2] + adj.rz, -360, 360);
  set('bs:item_scale', place.scale * adj.scale, 0.05, 4);
  set('bs:pos_x', place.offset[0] + adj.px);
  set('bs:pos_y', place.offset[1] + adj.py);
  set('bs:pos_z', place.offset[2] + adj.pz);
}
