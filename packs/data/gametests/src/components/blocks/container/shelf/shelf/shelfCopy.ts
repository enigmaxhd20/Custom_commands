import { Entity, ItemStack, Vector3, system, world } from '@minecraft/server';
import { DISPLAY_ID } from './constants';
import { loadPlacement } from './shelfPose';

/**
 * Only active when the block sets "store_in_entity": true (off by default: the shelf then keeps items
 * only in the world dynamic properties and the entity is purely visual).
 *
 * Full-fidelity COPY of the stored item, kept in the inventory of the display entity (like the
 * vault storage anchors). The world dynamic property (shelfStorage.ts) stays the source of truth:
 *
 *   - the copy never decides whether an item exists, it only replaces the serialized item when
 *     both agree (same type and amount), so shulker contents, potions, book text... are kept;
 *   - the copy must NEVER drop: every script removal clears it first, and if the entity dies by
 *     itself (/kill, void) the items it drops are removed again (see handleDisplayDeath).
 */

const COPY_SLOT = 0;

/** entity id -> what its copy held, so a death can be cleaned even when the entity is unreadable. */
const known = new Map<string, { typeId: string; location: Vector3 }>();

function containerOf(entity: Entity) {
  try {
    return entity.getComponent('minecraft:inventory')?.container;
  } catch {
    return undefined;
  }
}

/** True when the block parameter store_in_entity is on (read from the placement saved on the entity). */
function enabled(entity: Entity): boolean {
  try {
    return loadPlacement(entity).store === true;
  } catch {
    return false;
  }
}

/** The copy held by a display entity, if any. */
export function readCopy(entity: Entity | undefined): ItemStack | undefined {
  if (!entity || !enabled(entity)) return undefined;
  try {
    return containerOf(entity)?.getItem(COPY_SLOT);
  } catch {
    return undefined;
  }
}

/** Stores (or, with undefined, clears) the copy. Returns false if the entity has no inventory. */
export function writeCopy(entity: Entity, item: ItemStack | undefined): boolean {
  const container = containerOf(entity);
  if (!container) return false;
  try {
    // storing disabled: make sure no stale copy stays behind (setItem undefined never drops)
    if (item && !enabled(entity)) item = undefined;
    if (!item) {
      if (container.getItem(COPY_SLOT)) container.setItem(COPY_SLOT, undefined);
      known.delete(entity.id);
      return true;
    }
    const current = container.getItem(COPY_SLOT);
    if (!current || current.typeId !== item.typeId || current.amount !== item.amount || !current.isStackableWith(item)) {
      container.setItem(COPY_SLOT, item.clone());
    }
    known.set(entity.id, { typeId: item.typeId, location: { ...entity.location } });
    return true;
  } catch {
    return false;
  }
}

/** Empties the copy. Call this before ANY script removal of a display entity. */
export function clearCopy(entity: Entity): void {
  writeCopy(entity, undefined);
}

/** Returns the copy when it matches the stored item (so it can replace it), otherwise the stored item. */
export function preferCopy(entity: Entity | undefined, stored: ItemStack): ItemStack {
  const copy = readCopy(entity);
  if (copy && copy.typeId === stored.typeId && copy.amount === stored.amount) return copy;
  return stored;
}

/**
 * The display died on its own (/kill, void...): its inventory spilled the copy on the ground.
 * Removes those just-spawned dropped items right away (same tick, tiny radius, same item type).
 */
export function handleDisplayDeath(deadId: string, typeIdFallback?: string, locationFallback?: Vector3): void {
  const info = known.get(deadId);
  known.delete(deadId);
  const typeId = info?.typeId ?? typeIdFallback;
  const location = info?.location ?? locationFallback;
  if (!typeId || !location) return;
  system.run(() => {
    for (const id of ['overworld', 'nether', 'the_end']) {
      const dimension = world.getDimension(id);
      try {
        for (const drop of dimension.getEntities({ type: 'minecraft:item', location, maxDistance: 1.5 })) {
          if (drop.getComponent('minecraft:item')?.itemStack?.typeId === typeId) drop.remove();
        }
      } catch {
        // chunk not loaded in that dimension
      }
    }
  });
}

export { DISPLAY_ID };
