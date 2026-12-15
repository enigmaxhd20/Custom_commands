import {
  Block,
  Dimension,
  Entity,
  EquipmentSlot,
  ItemStack,
  Vector3,
  world,
} from '@minecraft/server';
import { DISPLAY_ID, SLOT_COUNT, slotKey } from './constants';
import {
  DEFAULT_PLACEMENT,
  Facing,
  ItemPlacement,
  displayTag,
  displayOrigin,
} from './shelfGeometry';
import { debugLog, describeDisplay } from './shelfDebug';
import { ItemKind, applyPose, cycleItemKind, placementChanged, syncDisplayItem } from './shelfPose';
import { loadItem, saveItem } from './shelfStorage';

/**
 * Items are stored by script (shelfStorage.ts).
 * The bs:shelf_item entity is visual only: it shows a copy of 1 item in its "hand".
 */

/**
 * Runs a step and, if it fails, logs WHICH step failed (the minified bundle log
 * only says "not a function"). The error is still rethrown.
 */
function step<T>(label: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    console.warn(`[shelf] step "${label}" failed: ${e}`);
    throw e;
  }
}

/** Dynamic properties of the block entity (may not exist, e.g. block already broken). */
function getBlockProps(block: Block | undefined) {
  try {
    return block?.getComponent('minecraft:dynamic_properties');
  } catch {
    return undefined;
  }
}

type BlockProps = ReturnType<typeof getBlockProps>;

/** Only writes when the value changed; removing a missing property throws. */
function setSlotProp(
  props: BlockProps,
  slot: number,
  value: string | undefined,
): void {
  if (!props) return;
  const key = slotKey(slot);
  try {
    if (props.get(key) === value) return;
    props.set(key, value);
  } catch {
    // block entity unavailable (block broken / chunk unloading)
  }
}

/**
 * Finds the display entity of a slot.
 * First tries the id saved in the block entity; if that fails, searches by tag near the block.
 */
export function findDisplay(
  dimension: Dimension,
  blockLoc: Vector3,
  slot: number,
  block?: Block,
): Entity | undefined {
  const props = getBlockProps(block);
  let savedId: unknown;
  try {
    savedId = props?.get(slotKey(slot));
  } catch {
    savedId = undefined;
  }

  if (typeof savedId === 'string') {
    const entity = world.getEntity(savedId);
    if (entity?.isValid && entity.typeId === DISPLAY_ID) return entity;
  }

  const found = dimension.getEntities({
    type: DISPLAY_ID,
    tags: [displayTag(blockLoc, slot)],
    location: { x: blockLoc.x + 0.5, y: blockLoc.y + 0.5, z: blockLoc.z + 0.5 },
    maxDistance: 2,
  })[0];

  // repair the id saved in the block entity
  setSlotProp(props, slot, found?.id);
  return found;
}

export function getSlotItem(block: Block, slot: number): ItemStack | undefined {
  return loadItem(block.dimension, block.location, slot);
}

function spawnDisplay(
  block: Block,
  slot: number,
  placement: ItemPlacement,
  item: ItemStack,
): Entity {
  // the entity stays at the block center with rotation 0; slot, height, depth and turn
  // are done by the client animation from the properties
  const entity = block.dimension.spawnEntity<typeof DISPLAY_ID>(
    DISPLAY_ID,
    displayOrigin(block.location),
    { initialRotation: 0 },
  );
  // tag first: a missing property must never leave an untracked entity behind
  entity.addTag(displayTag(block.location, slot));
  setSlotProp(getBlockProps(block), slot, entity.id);

  step('spawn:syncDisplayItem', () => syncDisplayItem(entity, item));
  step('spawn:applyPose', () => applyPose(entity, undefined, placement));
  return entity;
}

/** Keeps an existing display at the block center and refreshes its pose/placement. */
function syncPosition(
  display: Entity,
  block: Block,
  placement: ItemPlacement,
): void {
  const target = displayOrigin(block.location);
  const cur = display.location;
  const moved =
    Math.abs(cur.x - target.x) > 0.001 ||
    Math.abs(cur.y - target.y) > 0.001 ||
    Math.abs(cur.z - target.z) > 0.001;
  if (moved) step('syncPosition:teleport', () => display.teleport(target));
  step('syncPosition:applyPose', () => applyPose(display, undefined, placement));
}

/**
 * Copies the item into the entity's main hand so the client model can render it.
 * Reports every step through debugLog (enabled with /bs:shelfdebug).
 */
function renderHeldItem(display: Entity, item: ItemStack): void {
  const report: string[] = [];
  let applied = false;

  // 1) Script API (needs minecraft:equippable on the entity)
  try {
    const equip = display.getComponent('minecraft:equippable');
    if (equip) {
      const one = item.clone();
      one.amount = 1;
      equip.setEquipment(EquipmentSlot.Mainhand, one);
      applied = true;
      report.push('equippable: ok');
    } else {
      report.push('equippable: component missing on entity');
    }
  } catch (e) {
    report.push(`equippable threw: ${e}`);
  }

  // 2) fallback: /replaceitem (Bedrock syntax; /item is Java-only)
  if (!applied) {
    try {
      const result = display.runCommand(
        `replaceitem entity @s slot.weapon.mainhand 0 ${item.typeId} 1`,
      );
      report.push(`/replaceitem successCount=${result.successCount}`);
    } catch (e) {
      report.push(`/replaceitem threw: ${e}`);
    }
  }

  debugLog(
    `slot item=${item.typeId} | ${report.join(' | ')} | after: ${describeDisplay(display)}`,
  );
}

/** Creates / updates / removes the visual entity of a slot so it matches the stored item. */
function syncDisplay(
  block: Block,
  slot: number,
  item: ItemStack | undefined,
  placement: ItemPlacement,
): void {
  let display = findDisplay(block.dimension, block.location, slot, block);

  if (!item) {
    display?.remove();
    setSlotProp(getBlockProps(block), slot, undefined);
    return;
  }

  // 3D block or flat item: each has its own placement (depth, size...)
  if (display) {
    step('sync:syncDisplayItem', () => syncDisplayItem(display as Entity, item));
    step('sync:syncPosition', () => syncPosition(display as Entity, block, placement));
  } else {
    display = spawnDisplay(block, slot, placement, item);
  }
  step('sync:renderHeldItem', () => renderHeldItem(display as Entity, item));
}

/**
 * Places (or removes, if item = undefined) the item of a slot.
 * placement comes from the component params (item_height / item_depth).
 * Returns false when the item could NOT be stored: callers must then keep the
 * item with the player instead of deleting it.
 */
export function setSlotItem(
  block: Block,
  slot: number,
  item: ItemStack | undefined,
  placement: ItemPlacement = DEFAULT_PLACEMENT,
): boolean {
  if (!saveItem(block.dimension, block.location, slot, item)) return false;
  debugLog(item ? `slot ${slot} stored: ${item.typeId} x${item.amount}` : `slot ${slot} cleared`);

  // the item is already safe in storage; a visual failure must not lose it
  try {
    syncDisplay(block, slot, item, placement);
  } catch (e) {
    console.warn(`[shelf] visual update failed for slot ${slot}: ${e}`);
  }
  return true;
}

/** Recreates visual entities that went missing (unloaded chunk, killed entity...). */
export function restoreDisplays(block: Block, placement: ItemPlacement): void {
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const item = getSlotItem(block, slot);
    if (!item) continue;
    try {
      const existing = step('restore:findDisplay', () =>
        findDisplay(block.dimension, block.location, slot, block),
      );
      if (existing) {
        // block parameters changed (height, depth, spacing...): update the entity
        const itemChanged = step('restore:syncDisplayItem', () => syncDisplayItem(existing, item));
        const placementDiffers = step('restore:placementChanged', () => placementChanged(existing, placement));
        if (itemChanged || placementDiffers) {
          step('restore:applyPose', () => applyPose(existing, undefined, placement));
        }
        continue;
      }
    } catch (e) {
      console.warn(`[shelf] could not refresh display for slot ${slot}: ${e}`);
      continue;
    }
    try {
      syncDisplay(block, slot, item, placement);
    } catch (e) {
      console.warn(`[shelf] could not restore display for slot ${slot}: ${e}`);
    }
  }
}

/**
 * Cycles how the item stored in a slot is treated (auto → 3D → flat → auto) and refreshes the
 * display right away. The mode is saved per item id; other shelves update on their next tick.
 * Returns the stored item id and the new mode, or undefined if the slot is empty.
 */
export function cycleShelfKind(
  block: Block,
  slot: number,
): { typeId: string; kind: ItemKind | undefined } | undefined {
  const stored = getSlotItem(block, slot);
  if (!stored) return undefined;
  const kind = cycleItemKind(stored.typeId);
  const display = findDisplay(block.dimension, block.location, slot, block);
  if (display) {
    step('cycle:syncDisplayItem', () => syncDisplayItem(display, stored));
    step('cycle:applyPose', () => applyPose(display)); // keeps the placement already stored on the entity
  }
  return { typeId: stored.typeId, kind };
}

/** Removes a display entity; drops an item only if an old-version entity still holds one. */
export function dropDisplay(entity: Entity, dropAt: Vector3): void {
  let legacy: ItemStack | undefined;
  try {
    legacy = entity.getComponent('minecraft:inventory')?.container?.getItem(0);
  } catch {
    legacy = undefined;
  }
  const dimension = entity.dimension;
  entity.remove();
  if (legacy) dimension.spawnItem(legacy, dropAt);
}

/** Drops everything from a shelf (used when it is broken/exploded). */
export function dropAllDisplays(dimension: Dimension, blockLoc: Vector3): void {
  const center = {
    x: blockLoc.x + 0.5,
    y: blockLoc.y + 0.5,
    z: blockLoc.z + 0.5,
  };
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const display = findDisplay(dimension, blockLoc, slot);
    if (display) dropDisplay(display, center);

    const item = loadItem(dimension, blockLoc, slot);
    if (item) {
      dimension.spawnItem(item, center);
      saveItem(dimension, blockLoc, slot, undefined);
    }
  }

  // final cleanup: any display entity left at this block (no tag, wrong tag...)
  for (const leftover of dimension.getEntities({
    type: DISPLAY_ID,
    location: { x: center.x, y: blockLoc.y, z: center.z },
    maxDistance: 0.6,
  })) {
    leftover.remove();
  }
}

/** A display whose shelf is gone (/setblock, /fill, fire...): drops what was stored for its slot. */
export function dropOrphan(entity: Entity, blockLoc: Vector3, slot: number): void {
  const dimension = entity.dimension;
  const center = {
    x: blockLoc.x + 0.5,
    y: blockLoc.y + 0.5,
    z: blockLoc.z + 0.5,
  };
  dropDisplay(entity, center);

  const item = loadItem(dimension, blockLoc, slot);
  if (item) {
    dimension.spawnItem(item, center);
    saveItem(dimension, blockLoc, slot, undefined);
  }
}
