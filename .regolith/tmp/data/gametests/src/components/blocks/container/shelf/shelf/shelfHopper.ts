import { Block, Container, ItemStack } from '@minecraft/server';
import { SLOT_COUNT } from './constants';
import { DEFAULT_PLACEMENT, ItemPlacement, getState } from './shelfGeometry';
import { getSlotItem, setSlotItem } from './shelfDisplay';

/**
 * Hoppers with the shelf, like in vanilla:
 *   - hopper pointing at the shelf (above or at the sides) -> inserts items into it
 *   - hopper below the shelf                                    -> takes items out of it
 * A hopper locked by redstone (toggle_bit) is ignored.
 * The destination receives before the source loses the item, in the same tick: nothing duplicates.
 */
const HOPPER_ID = 'minecraft:hopper';

/** Hopper facing_direction -> offset to where it points. */
const HOPPER_FACING: Record<number, { x: number; y: number; z: number }> = {
  0: { x: 0, y: -1, z: 0 },
  2: { x: 0, y: 0, z: -1 },
  3: { x: 0, y: 0, z: 1 },
  4: { x: -1, y: 0, z: 0 },
  5: { x: 1, y: 0, z: 0 },
};

/** Neighbors that can push items in (above and sides). */
const INPUT_SIDES = [
  { x: 0, y: 1, z: 0 },
  { x: 0, y: 0, z: -1 },
  { x: 0, y: 0, z: 1 },
  { x: -1, y: 0, z: 0 },
  { x: 1, y: 0, z: 0 },
];

function neighbor(
  block: Block,
  x: number,
  y: number,
  z: number,
): Block | undefined {
  try {
    return block.offset({ x, y, z });
  } catch {
    return undefined;
  }
}

/** Hopper container, if it is an unlocked hopper. */
function hopperContainer(block: Block | undefined): Container | undefined {
  if (block?.typeId !== HOPPER_ID) return undefined;
  if (getState(block.permutation, 'toggle_bit') === true) return undefined;
  return block.getComponent('minecraft:inventory')?.container;
}

/** Inserts up to `want` items equal to `stack` into the shelf (fills stacks first, then empty slots). */
function insertIntoShelf(
  shelf: Block,
  stack: ItemStack,
  want: number,
  placement: ItemPlacement,
): number {
  let left = want;

  for (let slot = 0; slot < SLOT_COUNT && left > 0; slot++) {
    const cur = getSlotItem(shelf, slot);
    if (!cur || cur.amount >= cur.maxAmount || !cur.isStackableWith(stack))
      continue;
    const n = Math.min(cur.maxAmount - cur.amount, left);
    cur.amount += n;
    if (!setSlotItem(shelf, slot, cur, placement)) return want - left;
    left -= n;
  }

  for (let slot = 0; slot < SLOT_COUNT && left > 0; slot++) {
    if (getSlotItem(shelf, slot)) continue;
    const put = stack.clone();
    put.amount = Math.min(left, stack.maxAmount);
    if (!setSlotItem(shelf, slot, put, placement)) return want - left;
    left -= put.amount;
  }

  return want - left;
}

function insertIntoContainer(
  container: Container,
  stack: ItemStack,
  want: number,
): number {
  let left = want;

  for (let i = 0; i < container.size && left > 0; i++) {
    const cur = container.getItem(i);
    if (!cur || cur.amount >= cur.maxAmount || !cur.isStackableWith(stack))
      continue;
    const n = Math.min(cur.maxAmount - cur.amount, left);
    cur.amount += n;
    container.setItem(i, cur);
    left -= n;
  }

  for (let i = 0; i < container.size && left > 0; i++) {
    if (container.getItem(i)) continue;
    const put = stack.clone();
    put.amount = Math.min(left, stack.maxAmount);
    container.setItem(i, put);
    left -= put.amount;
  }

  return want - left;
}

function pushFromHopper(
  hopper: Container,
  shelf: Block,
  max: number,
  placement: ItemPlacement,
): boolean {
  for (let i = 0; i < hopper.size; i++) {
    const stack = hopper.getItem(i);
    if (!stack) continue;
    const moved = insertIntoShelf(
      shelf,
      stack,
      Math.min(max, stack.amount),
      placement,
    );
    if (moved === 0) continue;

    if (moved >= stack.amount) {
      hopper.setItem(i, undefined);
    } else {
      stack.amount -= moved;
      hopper.setItem(i, stack);
    }
    return true;
  }
  return false;
}

function pullIntoHopper(
  shelf: Block,
  hopper: Container,
  max: number,
  placement: ItemPlacement,
): boolean {
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const stack = getSlotItem(shelf, slot);
    if (!stack) continue;
    const moved = insertIntoContainer(
      hopper,
      stack,
      Math.min(max, stack.amount),
    );
    if (moved === 0) continue;

    if (moved >= stack.amount) {
      setSlotItem(shelf, slot, undefined, placement);
    } else {
      stack.amount -= moved;
      setSlotItem(shelf, slot, stack, placement);
    }
    return true;
  }
  return false;
}

export function runHoppers(
  shelf: Block,
  amount: number,
  placement: ItemPlacement = DEFAULT_PLACEMENT,
): boolean {
  let changed = false;

  for (const side of INPUT_SIDES) {
    const block = neighbor(shelf, side.x, side.y, side.z);
    const container = hopperContainer(block);
    if (!block || !container) continue;

    const facing =
      HOPPER_FACING[Number(getState(block.permutation, 'facing_direction'))];

    if (
      !facing ||
      facing.x !== -side.x ||
      facing.y !== -side.y ||
      facing.z !== -side.z
    )
      continue;

    if (pushFromHopper(container, shelf, amount, placement)) changed = true;
  }

  const below = hopperContainer(neighbor(shelf, 0, -1, 0));
  if (below && pullIntoHopper(shelf, below, amount, placement)) changed = true;

  return changed;
}
