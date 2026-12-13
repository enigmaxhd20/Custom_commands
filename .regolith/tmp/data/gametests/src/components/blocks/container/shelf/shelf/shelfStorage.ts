import {
  Dimension,
  ItemLockMode,
  ItemStack,
  Vector3,
  world,
} from '@minecraft/server';

/**
 * Armazenamento dos itens da prateleira, feito só por script (a entidade de exibição é apenas visual).
 *
 * Cada slot vira uma dynamic property do MUNDO, com a chave dimensão + posição + slot.
 * O dynamic_properties do block entity não serve aqui: o limite dele é de ~1 KB por bloco
 * e um único item encantado já passa disso.
 *
 * O que é guardado: tipo, quantidade, nome, lore, dano de durabilidade, encantamentos,
 * lock mode e keep_on_death.
 * O que NÃO é guardado (a API de script não permite copiar): conteúdo de shulker box e bundle,
 * efeito de poção, cor de armadura tingida, texto de livro, trim, padrão de bandeira,
 * dados de mapa e dynamic properties do item.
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
            // encantamento removido ou incompatível: ignora
          }
        }
      }
    }
    return item;
  } catch {
    return undefined; // item removido do jogo ou dado corrompido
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

/** Salva (ou apaga, se item = undefined). Devolve false se não conseguiu gravar. */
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
