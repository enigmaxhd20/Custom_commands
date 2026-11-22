import {
  world,
  Player,
  GameMode,
  Block,
  ItemStack,
  ItemCustomComponent,
  ItemComponentMineBlockEvent,
  ItemComponentUseEvent,
  ItemComponentHitEntityEvent,
  CustomComponentParameters,
  EquipmentSlot,
  EntityComponentTypes,
  ItemComponentTypes,
  system
} from '@minecraft/server';
import rawConfig from './data/durability_config.json';

// ---------- Config (durability_config.json) ----------

interface InteractionRule {
  sound: string;                    // key in `sounds`, or a raw sound id
  blocks?: string[];                // exact block ids
  block_tags?: string[];            // block tags
  name_suffixes?: string[];         // block name (no namespace) ends with
  name_contains?: string[];         // block name contains
  name_prefixes?: string[];         // extra AND filter: block name starts with
  exclude_blocks?: string[];        // never match these ids
  exclude_name_prefixes?: string[]; // never match names starting with these
  require_air_above?: boolean;
}

interface DurabilityConfig {
  use_damage: number;                          // durability lost per valid block interaction
  sounds: Record<string, string>;
  tools: Record<string, InteractionRule[]>;    // key = item tag
}

const CONFIG = rawConfig as unknown as DurabilityConfig;

let DEBUG = false;

function debug(msg: string): void {
  if (DEBUG) world.sendMessage(`§e[dur]§r ${msg}`);
}

// In-game toggle: /scriptevent bs:debug true  |  /scriptevent bs:debug false
system.afterEvents.scriptEventReceive.subscribe((event) => {
  if (event.id !== "bs:debug") return;

  DEBUG = event.message.trim().toLowerCase() === "true";
  world.sendMessage(`§e[dur]§r debug ${DEBUG ? "on" : "off"}`);
});

interface DurabilityParams {
  amount?: number;      // durability lost per mined block (and per hit when tag is "spear")
  use_amount?: number;  // durability lost per item use (onUse)
  tag?: string;         // "spear" => also lose `amount` per hit (onHitEntity)
}

// ---------- Rule matching ----------

function airAbove(block: Block): boolean {
  return block.above()?.isAir === true;
}

function matchesRule(block: Block, rule: InteractionRule): boolean {
  const id = block.typeId;
  const name = id.split(":")[1] ?? "";

  if (rule.exclude_blocks?.includes(id)) return false;
  if (rule.exclude_name_prefixes?.some((p) => name.startsWith(p))) return false;

  const matched =
    rule.blocks?.includes(id) ||
    rule.block_tags?.some((t) => block.hasTag(t)) ||
    rule.name_suffixes?.some((s) => name.endsWith(s)) ||
    rule.name_contains?.some((s) => name.includes(s));
  if (!matched) return false;

  if (rule.name_prefixes && !rule.name_prefixes.some((p) => name.startsWith(p))) return false;
  if (rule.require_air_above && !airAbove(block)) return false;

  return true;
}

// Item tags (keys of config.tools) decide which rules run
function getSoundForItem(item: ItemStack | undefined, block: Block): string | undefined {
  if (!item) return undefined;

  for (const [tag, rules] of Object.entries(CONFIG.tools)) {
    if (!item.hasTag(tag)) continue;

    for (const rule of rules) {
      if (matchesRule(block, rule)) return CONFIG.sounds[rule.sound] ?? rule.sound;
    }
  }
  return undefined;
}

// Tools whose durability is handled by the block interaction (valid block only)
function isBlockTool(item: ItemStack): boolean {
  return Object.keys(CONFIG.tools).some((tag) => item.hasTag(tag));
}

// ---------- Hand resolution + durability ----------

/**
 * Finds which hand holds the item and returns the CURRENT stack from that slot
 * (the event's ItemStack is a stale copy). Main hand has priority: in vanilla the
 * offhand only acts when the main hand doesn't handle the use.
 */
function resolveHandSlot(
  player: Player,
  typeId: string,
  mainOnly = false
): { slot: EquipmentSlot; item: ItemStack } | undefined {
  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  if (!equippable) return undefined;

  const main = equippable.getEquipment(EquipmentSlot.Mainhand);
  if (main?.typeId === typeId) return { slot: EquipmentSlot.Mainhand, item: main };
  if (mainOnly) return undefined;

  const off = equippable.getEquipment(EquipmentSlot.Offhand);
  if (off?.typeId === typeId) return { slot: EquipmentSlot.Offhand, item: off };

  return undefined;
}

/**
 * Damages the item in the hand that actually holds it and writes it back to that
 * same slot (writing an offhand item into Mainhand was the duplication bug).
 * Skips creative mode, removes the item when it breaks.
 */
function damageHeldItem(player: Player, typeId: string, amount: number, mainOnly = false): void {
  if (amount <= 0) return;
  if (player.getGameMode() === GameMode.Creative) return;

  const found = resolveHandSlot(player, typeId, mainOnly);
  if (!found) {
    debug(`damage skipped: '${typeId}' not found in hands`);
    return;
  }

  const durability = found.item.getComponent(ItemComponentTypes.Durability);
  if (!durability) return;

  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  if (!equippable) return;

  const newDamage = durability.damage + amount;
  debug(`damage ${typeId} (${found.slot}) ${durability.damage} -> ${newDamage}/${durability.maxDurability}`);

  if (newDamage >= durability.maxDurability) {
    equippable.setEquipment(found.slot, undefined);
    player.playSound("random.break");
    return;
  }

  // ItemStack is a copy: write it back to the same slot
  durability.damage = newDamage;
  equippable.setEquipment(found.slot, found.item);
}

// ---------- Interaction: input block only, vanilla does the conversion ----------

interface PendingUse {
  sound: string;
  blockId: string;
}

// Result of the input-block check, made BEFORE the native action (key: player id)
const pending = new Map<string, PendingUse>();

world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
  const sound = getSoundForItem(event.itemStack, event.block);

  if (!sound) {
    pending.delete(event.player.id);
    return;
  }
  pending.set(event.player.id, { sound, blockId: event.block.typeId });
});

world.afterEvents.playerInteractWithBlock.subscribe((event) => {
  const { player, block, itemStack } = event;

  const use = pending.get(player.id);
  if (!use) return;
  pending.delete(player.id);

  debug(`interact: '${use.blockId}' sound=${use.sound}`);
  block.dimension.playSound(use.sound, block.center());

  if (itemStack) damageHeldItem(player, itemStack.typeId, CONFIG.use_damage);
});

world.afterEvents.playerLeave.subscribe((event) => {
  pending.delete(event.playerId);
});

// ---------- Item component: mining + use + spear hit durability ----------

const DurabilityComponent: ItemCustomComponent = {
  onMineBlock(event: ItemComponentMineBlockEvent, params: CustomComponentParameters) {
    const { itemStack, source } = event;
    if (!itemStack || !(source instanceof Player)) return;

    const amount = (params.params as DurabilityParams | undefined)?.amount ?? 1;
    debug(`onMineBlock item=${itemStack.typeId} amount=${amount}`);
    damageHeldItem(source, itemStack.typeId, amount, true); // mining is always main hand
  },

  onUse(event: ItemComponentUseEvent, params: CustomComponentParameters) {
    const { itemStack, source } = event;
    if (!itemStack || !(source instanceof Player)) return;

    // Axe/hoe/shovel: damage comes from playerInteractWithBlock (only valid blocks)
    if (isBlockTool(itemStack)) return;

    const useAmount = (params.params as DurabilityParams | undefined)?.use_amount ?? 1;
    debug(`onUse item=${itemStack.typeId} use_amount=${useAmount}`);
    if (useAmount <= 0) return;

    damageHeldItem(source, itemStack.typeId, useAmount);
  },

  onHitEntity(event: ItemComponentHitEntityEvent, params: CustomComponentParameters) {
    const { itemStack, attackingEntity } = event;
    if (!itemStack || !(attackingEntity instanceof Player)) return;

    const p = params.params as DurabilityParams | undefined;
    debug(`onHitEntity item=${itemStack.typeId} tag=${p?.tag}`);
    if (p?.tag !== "spear") return; // only in spear mode

    damageHeldItem(attackingEntity, itemStack.typeId, p.amount ?? 1, true); // attack = main hand
  }
};

system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {
  itemComponentRegistry.registerCustomComponent("bs:durability", DurabilityComponent);
});
