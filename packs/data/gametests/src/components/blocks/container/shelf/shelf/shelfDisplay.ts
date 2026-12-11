import {
  Block,
  Dimension,
  Entity,
  EquipmentSlot,
  ItemStack,
  Vector3,
  world,
} from '@minecraft/server';
import { DISPLAY_ID, FACING_PROPERTY, SLOT_COUNT, slotKey } from './constants';
import {
  Facing,
  displayTag,
  facingIndex,
  getFacing,
  slotWorldPosition,
} from './shelfGeometry';
import { debugLog, describeDisplay } from './shelfDebug';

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

function getEntityContainer(entity: Entity) {
  return entity.getComponent('minecraft:inventory')?.container;
}

export function getSlotItem(block: Block, slot: number): ItemStack | undefined {
  const display = findDisplay(block.dimension, block.location, slot, block);
  if (!display) return undefined;
  return getEntityContainer(display)?.getItem(0);
}

function spawnDisplay(block: Block, facing: Facing, slot: number): Entity {
  const pos = slotWorldPosition(block.location, facing, slot);
  // the entity body always stays at yaw 0; the model rotates through the bs:facing property
  const entity = block.dimension.spawnEntity<typeof DISPLAY_ID>(
    DISPLAY_ID,
    pos,
    { initialRotation: 0 },
  );
  entity.setProperty(FACING_PROPERTY, facingIndex(facing));
  entity.addTag(displayTag(block.location, slot));

  setSlotProp(getBlockProps(block), slot, entity.id);
  return entity;
}

/**
 * Copies the item into the entity's main hand so the client model can render it.
 * Requires "minecraft:equippable" (slot 0) in the entity behavior JSON.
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

/** Places (or removes, if item = undefined) the item of a slot. */
export function setSlotItem(
  block: Block,
  slot: number,
  item: ItemStack | undefined,
): void {
  let display = findDisplay(block.dimension, block.location, slot, block);

  if (!item) {
    display?.remove();
    setSlotProp(getBlockProps(block), slot, undefined);
    debugLog(`slot ${slot} cleared`);
    return;
  }

  display ??= spawnDisplay(block, getFacing(block.permutation), slot);

  // the real item (name, enchantments, durability...) lives in the entity inventory
  getEntityContainer(display)?.setItem(0, item);

  // single-item copy, only used to render in the entity's "hand"
  renderHeldItem(display, item);
}

/** Removes the entity of a slot and drops its item into the world. */
export function dropDisplay(entity: Entity, dropAt: Vector3): void {
  const item = getEntityContainer(entity)?.getItem(0);
  const dimension = entity.dimension;
  entity.remove();
  if (item) dimension.spawnItem(item, dropAt);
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
  }
}
