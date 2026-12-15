import {
  Dimension,
  ItemLockMode,
  ItemStack,
  Vector3,
  world,
} from '@minecraft/server';

/**
 * Shelf item storage, done by script only (the display entity is purely visual).
 *
 * Each slot becomes a WORLD dynamic property, keyed by dimension + position + slot.
 * The block entity dynamic_properties do not fit here: their limit is ~1 KB per block
 * and a single enchanted item already exceeds that.
 *
 * What is stored: type, amount, name, lore, durability damage, enchantments,
 * lock mode and keep_on_death.
 * What is NOT stored (the script API cannot copy it): shulker box and bundle contents,
 * potion effect, dyed armor color, book text, trim, banner pattern,
 * map data and item dynamic properties.
 */
interface StoredItem {
  id: string;
  n: number;
  name?: string;
  lore?: string[];
  dmg?: number;
  ench?: { id: string; lv: number }[];
  lock?: string;
  keep?: boolean;
}

export function serializeItem(item: ItemStack): string {
  const data: StoredItem = { id: item.typeId, n: item.amount };

  if (item.nameTag) data.name = item.nameTag;

  const lore = item.getLore();
  if (lore.length > 0) data.lore = lore;

  const durability = item.getComponent('minecraft:durability');
  if (durability && durability.damage > 0) data.dmg = durability.damage;

  const enchantable = item.getComponent('minecraft:enchantable');
  if (enchantable) {
    const list = enchantable.getEnchantments();
    if (list.length > 0) {
      data.ench = list.map((e) => ({ id: e.type.id, lv: e.level }));
    }
  }

  if (item.lockMode !== ItemLockMode.none) data.lock = String(item.lockMode);
  if (item.keepOnDeath) data.keep = true;

  return JSON.stringify(data);
}

export function deserializeItem(raw: string): ItemStack | undefined {
  try {
    const data = JSON.parse(raw) as StoredItem;
    const item = new ItemStack(data.id, Math.max(1, Math.floor(data.n)));

    if (data.name) item.nameTag = data.name;
    if (data.lore) item.setLore(data.lore);
    if (data.keep) item.keepOnDeath = true;
    if (data.lock) item.lockMode = data.lock as ItemLockMode;

    if (data.dmg) {
      const durability = item.getComponent('minecraft:durability');
      if (durability) durability.damage = data.dmg;
    }

    if (data.ench) {
      const enchantable = item.getComponent('minecraft:enchantable');
      if (enchantable) {
        for (const e of data.ench) {
          try {
            enchantable.addEnchantment({ type: e.id, level: e.lv } as never);
          } catch {
            // enchantment removed or incompatible: ignore
          }
        }
      }
    }
    return item;
  } catch {
    return undefined; // item removed from the game or corrupted data
  }
}

function storeKey(dimension: Dimension, loc: Vector3, slot: number): string {
  return `bs:shelf|${dimension.id}|${loc.x}|${loc.y}|${loc.z}|${slot}`;
}

export function loadItem(
  dimension: Dimension,
  loc: Vector3,
  slot: number,
): ItemStack | undefined {
  const raw = world.getDynamicProperty(storeKey(dimension, loc, slot));
  return typeof raw === 'string' ? deserializeItem(raw) : undefined;
}

/** Saves (or deletes, if item = undefined). Returns false if it could not write. */
export function saveItem(
  dimension: Dimension,
  loc: Vector3,
  slot: number,
  item: ItemStack | undefined,
): boolean {
  try {
    world.setDynamicProperty(
      storeKey(dimension, loc, slot),
      item ? serializeItem(item) : undefined,
    );
    return true;
  } catch (e) {
    console.warn(`[shelf] could not save slot ${slot}: ${e}`);
    return false;
  }
}
