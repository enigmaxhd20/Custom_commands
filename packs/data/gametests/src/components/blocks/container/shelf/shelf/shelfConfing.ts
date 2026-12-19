import type { CustomComponentParameters } from '@minecraft/server';
import { ITEM_FRONT_OFFSET, ITEM_HEIGHT } from './constants';
import { DEFAULT_PLACEMENT, ItemPlacement } from './shelfGeometry';

/**
 * Component parameters in the block JSON (the item position is defined HERE):
 *
 * "bs:shelf_logic": {
 *     "hoppers": true,        // hoppers insert and take items from the shelf
 *     "hopper_amount": 1,     // items moved per hopper each cycle
 *     "comparator": true,     // emits a signal for comparators
 *     "item_height": 0.5,     // item height in the block (0 = floor, 1 = top)
 *     "item_depth": -0.18,    // distance from the block center to the item (negative = toward the back)
 *     "item_spacing": 5,      // pixels between the center of a slot and its neighbor (16 = 1 block)
 *     "item_scale": 0.62,     // item size
 *     "item_rotation": [-14, -136, -5], // item rotation in degrees [x, y, z]
 *     "item_offset": [-2.8, 0.4, -1.6], // fine offset [x, y, z] in pixels
 *     "mirror_slots": false,  // swaps left/right
 *     "store_in_entity": false, // also keep a full copy of each item in the display entity inventory
 * }
 *
 * The hopper cycle interval is the block's "minecraft:tick" (vanilla: 8 ticks).
 * Changes to these values also apply to items already placed.
 */
export interface ShelfConfig {
  hoppers: boolean;
  hopper_amount: number;
  comparator: boolean;
  item_height: number;
  item_depth: number;
  item_spacing: number;
  item_scale: number;
  item_rotation: [number, number, number];
  item_offset: [number, number, number];
  mirror_slots: boolean;
  store_in_entity: boolean;
}

function readNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function readVec3(
  value: unknown,
  d: [number, number, number],
  min: number,
  max: number,
): [number, number, number] {
  if (!Array.isArray(value)) return [d[0], d[1], d[2]];
  return [
    readNumber(value[0], d[0], min, max),
    readNumber(value[1], d[1], min, max),
    readNumber(value[2], d[2], min, max),
  ];
}

export function readConfig(
  args: CustomComponentParameters | undefined,
): ShelfConfig {
  const p = (args?.params ?? {}) as Partial<Record<keyof ShelfConfig, unknown>>;
  const amount =
    typeof p.hopper_amount === 'number' ? Math.floor(p.hopper_amount) : 1;

  return {
    hoppers: p.hoppers === true,
    hopper_amount: Math.min(64, Math.max(1, amount)),
    comparator: p.comparator === true,
    item_height: readNumber(p.item_height, ITEM_HEIGHT, 0, 1),
    item_depth: readNumber(p.item_depth, ITEM_FRONT_OFFSET, -0.5, 0.5),
    item_spacing: readNumber(p.item_spacing, DEFAULT_PLACEMENT.spacing, 0, 16),
    item_scale: readNumber(p.item_scale, DEFAULT_PLACEMENT.scale, 0.05, 4),
    item_rotation: readVec3(
      p.item_rotation,
      DEFAULT_PLACEMENT.rotation,
      -360,
      360,
    ),
    item_offset: readVec3(p.item_offset, DEFAULT_PLACEMENT.offset, -16, 16),
    mirror_slots: p.mirror_slots === true,
    store_in_entity: p.store_in_entity === true,
  };
}

/** Item placement coming from the block configuration. */
export function placementOf(cfg: ShelfConfig): ItemPlacement {
  return {
    height: cfg.item_height,
    depth: cfg.item_depth,
    mirror: cfg.mirror_slots,
    spacing: cfg.item_spacing,
    scale: cfg.item_scale,
    rotation: cfg.item_rotation,
    offset: cfg.item_offset,
    store: cfg.store_in_entity,
  };
}
