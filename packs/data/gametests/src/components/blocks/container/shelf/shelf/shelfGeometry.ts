import { BlockPermutation, Vector3 } from '@minecraft/server';

import {
  FACING_STATE,
  ITEM_FRONT_OFFSET,
  ITEM_HEIGHT,
  POWERED_STATE,
  SLOT_COUNT,
} from './constants';

export type Facing = 'north' | 'south' | 'east' | 'west';

interface Vec2 {
  x: number;
  z: number;
}

/** Where the item sits inside the block (comes from the component parameters). */
export interface ItemPlacement {
  /** Item height (0 = block floor, 1 = top). */
  height: number;
  /** Distance from the block center, toward the front (negative = back). */
  depth: number;
  /** Swaps left/right in the item positions (mirror_slots parameter). */
  mirror: boolean;
  /** Distance between the center of a slot and its neighbor, in model pixels (16 = 1 block). */
  spacing: number;
  /** Item size (1 = hand size). */
  scale: number;
  /** Item rotation in degrees [x, y, z]. */
  rotation: [number, number, number];
  /** Fine item offset [x, y, z] in model pixels. */
  offset: [number, number, number];
  /** Flat items (sprites: sword, door, stick...) behave differently from 3D blocks. */
  flat: FlatPlacement;
}

/** Own placement of flat items (they are not blocks). */
export interface FlatPlacement {
  depth: number;
  scale: number;
  rotation: [number, number, number];
  offset: [number, number, number];
}

export const DEFAULT_PLACEMENT: ItemPlacement = {
  height: ITEM_HEIGHT,
  depth: ITEM_FRONT_OFFSET,
  mirror: false,
  spacing: 5,
  scale: 0.62,
  rotation: [-14, -136, -5],
  offset: [-2.8, 0.4, -1.6],
  flat: {
    depth: -0.1,
    scale: 0.6,
    rotation: [0, 89, 0],
    offset: [0, 0, -0.4],
  },
};

/** Direction the front of the shelf points to. */
const FRONT: Record<Facing, Vec2> = {
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
  east: { x: 1, z: 0 },
  west: { x: -1, z: 0 },
};

/** "Left" for someone looking at the front of the shelf. */
export const LEFT: Record<Facing, Vec2> = {
  north: { x: 1, z: 0 },
  south: { x: -1, z: 0 },
  east: { x: 0, z: 1 },
  west: { x: 0, z: -1 },
};

/**
 * Value of the bs:facing property of the display entity.
 * The animation turns the model by (value * 90) degrees: south 0°, west 90°, north 180°, east 270°.
 */
const FACING_INDEX: Record<Facing, number> = {
  south: 0,
  west: 1,
  north: 2,
  east: 3,
};

// custom states do not exist in the vanilla-data types, hence the "as never"
export function getState(perm: BlockPermutation, name: string) {
  return perm.getState(name as never) as boolean | number | string | undefined;
}

export function withState(
  perm: BlockPermutation,
  name: string,
  value: boolean | number | string,
) {
  return perm.withState(name as never, value as never);
}

export function getFacing(perm: BlockPermutation): Facing {
  return (getState(perm, FACING_STATE) as Facing | undefined) ?? 'north';
}

export function isPowered(perm: BlockPermutation): boolean {
  return getState(perm, POWERED_STATE) === true;
}

export function facingIndex(facing: Facing): number {
  return FACING_INDEX[facing];
}

/**
 * Converts the clicked point (relative to the block corner) into the slot index.
 * 0 = left, 2 = right, from the player's point of view.
 */
export function slotFromFace(facing: Facing, faceLocation: Vector3): number {
  const left = LEFT[facing];
  const coord = left.x !== 0 ? faceLocation.x : faceLocation.z;
  const sign = left.x !== 0 ? left.x : left.z;
  const u = sign > 0 ? 1 - coord : coord;
  return Math.min(SLOT_COUNT - 1, Math.max(0, Math.floor(u * SLOT_COUNT)));
}

/** World position where the slot's display entity sits (centered on the slot). */
export function slotWorldPosition(
  blockLoc: Vector3,
  facing: Facing,
  slot: number,
  placement: ItemPlacement = DEFAULT_PLACEMENT,
): Vector3 {
  const left = LEFT[facing];
  const front = FRONT[facing];
  // distance from the block center to the slot center, along the lateral axis
  const side = placement.mirror ? -1 : 1;
  const lateral = side * (0.5 - (slot + 0.5) / SLOT_COUNT); // +1/3, 0, -1/3

  return {
    x: blockLoc.x + 0.5 + left.x * lateral + front.x * placement.depth,
    y: blockLoc.y + placement.height,
    z: blockLoc.z + 0.5 + left.z * lateral + front.z * placement.depth,
  };
}

/** Tag that links the entity to a block + slot (works even after the block is gone). */
export function displayTag(blockLoc: Vector3, slot: number): string {
  return `bs_shelf:${blockLoc.x}_${blockLoc.y}_${blockLoc.z}_${slot}`;
}

const TAG_REGEX = /^bs_shelf:(-?\d+)_(-?\d+)_(-?\d+)_(\d+)$/;

export function parseDisplayTag(
  tag: string,
): { location: Vector3; slot: number } | undefined {
  const m = TAG_REGEX.exec(tag);
  if (!m) return undefined;
  return {
    location: { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) },
    slot: Number(m[4]),
  };
}

/**
 * Where the display entity sits: at the block center, on the floor, with rotation 0.
 * The item position inside the block (slot, height, depth) is done by the
 * client ANIMATION, from the entity properties.
 */
export function displayOrigin(blockLoc: Vector3): Vector3 {
  return { x: blockLoc.x + 0.5, y: blockLoc.y, z: blockLoc.z + 0.5 };
}
