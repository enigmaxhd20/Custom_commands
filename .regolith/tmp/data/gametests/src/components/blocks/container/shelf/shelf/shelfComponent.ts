import {
  Block,
  BlockComponentPlayerBreakEvent,
  BlockComponentPlayerInteractEvent,
  BlockComponentTickEvent,
  BlockCustomComponent,
  CustomComponentParameters,
  Container,
  Player,
  system,
  Vector3,
} from '@minecraft/server';
import {
  HOTBAR_SIZE,
  MAX_CONNECTED,
  POWERED_STATE,
  SLOT_COUNT,
  SOUND_ADD,
  SOUND_REMOVE,
  isShelfId,
} from './constants';
import { placementOf, readConfig } from './shelfConfing';
import { updateComparator } from './shelfComparator';
import { runHoppers } from './shelfHopper';
import {
  Facing,
  ItemPlacement,
  LEFT,
  getFacing,
  isPowered,
  slotFromFace,
  withState,
} from './shelfGeometry';
import {
  dropAllDisplays,
  getSlotItem,
  restoreDisplays,
  setSlotItem,
} from './shelfDisplay';

function getPlayerContainer(player: Player): Container | undefined {
  return player.getComponent('minecraft:inventory')?.container;
}

/** Normal click: swaps the held item with the item in the clicked slot. */
function swapSingle(
  block: Block,
  player: Player,
  slot: number,
  placement: ItemPlacement,
): boolean {
  const container = getPlayerContainer(player);
  if (!container) return false;

  const handSlot = player.selectedSlotIndex;
  const held = container.getItem(handSlot);
  const stored = getSlotItem(block, slot);
  if (!held && !stored) return false;

  // if the shelf could not store the item, the player keeps it (nothing vanishes or duplicates)
  if (!setSlotItem(block, slot, held, placement)) return false;
  container.setItem(handSlot, stored);

  block.dimension.playSound(held ? SOUND_ADD : SOUND_REMOVE, block.center());
  return true;
}

/** Connectable neighbor: same shelf, same direction and also powered. */
function isConnectable(
  block: Block | undefined,
  facing: Facing,
): block is Block {
  return (
    !!block &&
    isShelfId(block.typeId) &&
    getFacing(block.permutation) === facing &&
    isPowered(block.permutation)
  );
}

function safeOffset(block: Block, dx: number, dz: number): Block | undefined {
  try {
    return block.offset({ x: dx, y: 0, z: dz });
  } catch {
    return undefined; // chunk not loaded
  }
}

const REDSTONE_NEIGHBORS: readonly Vector3[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

function measurePower(block: Block): number {
  let max = 0;
  for (const direction of REDSTONE_NEIGHBORS) {
    let neighbor: Block | undefined;
    try {
      neighbor = block.offset(direction);
    } catch {
      continue;
    }
    const power = neighbor?.getRedstonePower();
    if (typeof power === 'number' && power > max) max = power;
  }
  return max;
}

/** Builds the row of powered shelves (max 3), left to right. */
function collectRow(block: Block, facing: Facing): Block[] {
  const left = LEFT[facing];
  const lefts: Block[] = [];
  const rights: Block[] = [];

  let cur: Block | undefined = block;
  while (lefts.length < MAX_CONNECTED - 1) {
    cur = safeOffset(cur, left.x, left.z);
    if (!isConnectable(cur, facing)) break;
    lefts.push(cur);
  }

  cur = block;
  while (rights.length < MAX_CONNECTED - 1) {
    cur = safeOffset(cur, -left.x, -left.z);
    if (!isConnectable(cur, facing)) break;
    rights.push(cur);
  }

  const row = [...lefts.reverse(), block, ...rights];
  if (row.length <= MAX_CONNECTED) return row;

  // row longer than 3: take the window of 3 that contains the clicked shelf
  const index = lefts.length;
  const start = Math.min(Math.max(index - 1, 0), row.length - MAX_CONNECTED);
  return row.slice(start, start + MAX_CONNECTED);
}

/**
 * Click on a powered shelf: swaps every item of the row with the hotbar.
 * Shelf k (from the left), slot j  <->  hotbar 3k + j.
 */
function swapRow(
  block: Block,
  player: Player,
  facing: Facing,
  placement: ItemPlacement,
): Block[] {
  const container = getPlayerContainer(player);
  if (!container) return [];

  const row = collectRow(block, facing);
  let changed = false;

  row.forEach((shelf, k) => {
    for (let j = 0; j < SLOT_COUNT; j++) {
      const hotbarSlot = k * SLOT_COUNT + j;
      if (hotbarSlot >= HOTBAR_SIZE) return;

      const fromPlayer = container.getItem(hotbarSlot);
      const fromShelf = getSlotItem(shelf, j);
      if (!fromPlayer && !fromShelf) continue;

      if (!setSlotItem(shelf, j, fromPlayer, placement)) continue;
      container.setItem(hotbarSlot, fromShelf);
      changed = true;
    }
  });

  if (changed) block.dimension.playSound(SOUND_ADD, block.center());
  return changed ? row : [];
}

export const shelfComponent: BlockCustomComponent = {
  onPlayerInteract(
    { block, player, face, faceLocation }: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ) {
    if (!player || !faceLocation) return;

    const facing = getFacing(block.permutation);
    if (face.toLowerCase() !== facing) return; // front of the shelf only

    const cfg = readConfig(args);
    const placement = placementOf(cfg);

    if (isPowered(block.permutation)) {
      // the neighbors in the row changed too: update the comparator of all of them
      for (const shelf of swapRow(block, player, facing, placement))
        updateComparator(shelf, cfg.comparator);
    } else if (
      swapSingle(block, player, slotFromFace(facing, faceLocation), placement)
    ) {
      updateComparator(block, cfg.comparator);
    }
  },

  /** Hopper cycle + comparator check (interval = the block's "minecraft:tick"). */
  onTick({ block }: BlockComponentTickEvent, args: CustomComponentParameters) {
    // the tick can still arrive after the block was replaced (broken, /setblock, piston...):
    // never touch a block that is no longer a shelf
    try {
      if (!block.isValid || !isShelfId(block.typeId)) return;
    } catch {
      return;
    }
    const powered = measurePower(block) > 0;
    if (isPowered(block.permutation) !== powered) {
      block.setPermutation(
        withState(block.permutation, POWERED_STATE, powered),
      );
    }
    const cfg = readConfig(args);
    const placement = placementOf(cfg);
    // recreate the visual entity if it disappeared (items are stored by script).
    // Entity queries are the expensive part, so this runs on 1 of every 4 ticks of the block.
    if (Math.floor(system.currentTick / 8) % 4 === 0)
      restoreDisplays(block, placement);
    if (cfg.hoppers) runHoppers(block, cfg.hopper_amount, placement);
    // also runs without item changes: detects a comparator placed/removed next to it
    try {
      updateComparator(block, cfg.comparator);
    } catch (e) {
      console.warn(`[shelf] comparator update skipped: ${e}`);
    }
  },

  onPlayerBreak({ block, dimension }: BlockComponentPlayerBreakEvent) {
    // items are stored by script (key = dimension + position), so they can still be dropped
    dropAllDisplays(dimension, block.location);
  },
};
