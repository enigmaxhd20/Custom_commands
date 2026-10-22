import {
  world,
  Player,
  GameMode,
  Block,
  ItemStack,
  ItemCustomComponent,
  ItemComponentMineBlockEvent,
  ItemComponentUseEvent,
  CustomComponentParameters,
  EquipmentSlot,
  EntityComponentTypes,
  ItemComponentTypes,
  system
} from '@minecraft/server';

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

// Sound IDs in one place. Not all verified: swap here if one is silent or different from vanilla.
const SOUNDS = {
  till: "use.gravel",
  path: "use.grass",
  strip: "use.wood",
  scrape: "scrape",
  waxOff: "copper.wax.off"
} as const;

// Durability lost per hoe/axe/shovel block interaction. Set to 0 if the native action already damages the item.
const USE_DAMAGE = 1;

interface DurabilityParams {
  amount?: number;      // durability lost per mined block (onMineBlock)
  use_amount?: number;  // durability lost per item use (onUse)
}

// ---------- Input block checks: name OR block tag (covers custom blocks) ----------

const TILLABLE_NAMES = new Set([
  "minecraft:dirt",
  "minecraft:grass_block",
  "minecraft:grass_path",
  "minecraft:dirt_path",
  "minecraft:coarse_dirt",
  "minecraft:rooted_dirt"
]);

const FLATTENABLE_NAMES = new Set([
  "minecraft:dirt",
  "minecraft:grass_block",
  "minecraft:podzol",
  "minecraft:mycelium",
  "minecraft:coarse_dirt",
  "minecraft:rooted_dirt"
]);

const PATH_NAMES = new Set(["minecraft:grass_path", "minecraft:dirt_path"]);

function airAbove(block: Block): boolean {
  return block.above()?.isAir === true;
}

function getHoeSound(block: Block): string | undefined {
  const id = block.typeId;
  if (id === "minecraft:farmland" || id === "minecraft:podzol" || id === "minecraft:mycelium") return undefined;

  const valid = TILLABLE_NAMES.has(id) || block.hasTag("dirt");
  return valid && airAbove(block) ? SOUNDS.till : undefined;
}

function getShovelSound(block: Block): string | undefined {
  if (PATH_NAMES.has(block.typeId)) return undefined;

  const valid = FLATTENABLE_NAMES.has(block.typeId) || block.hasTag("dirt");
  return valid && airAbove(block) ? SOUNDS.path : undefined;
}

function getAxeSound(block: Block): string | undefined {
  const name = block.typeId.split(":")[1] ?? "";

  // Logs: vanilla names or block tag "log" (custom logs)
  const isLog =
    block.hasTag("log") ||
    name.endsWith("_log") ||
    name.endsWith("_wood") ||
    name.endsWith("_stem") ||
    name.endsWith("_hyphae") ||
    name === "bamboo_block";

  if (isLog) return name.startsWith("stripped_") ? undefined : SOUNDS.strip;

  // Copper: block tag "copper" or name
  if (block.hasTag("copper") || name.includes("copper")) {
    if (name.startsWith("waxed_")) return SOUNDS.waxOff;
    if (name.startsWith("oxidized_") || name.startsWith("weathered_") || name.startsWith("exposed_")) {
      return SOUNDS.scrape;
    }
  }
  return undefined;
}

// Item tags decide which check runs
function getSoundForItem(item: ItemStack | undefined, block: Block): string | undefined {
  if (!item) return undefined;
  if (item.hasTag("minecraft:is_hoe")) return getHoeSound(block);
  if (item.hasTag("minecraft:is_axe")) return getAxeSound(block);
  if (item.hasTag("minecraft:is_shovel")) return getShovelSound(block);
  return undefined;
}

/**
 * Applies durability damage to the item in the player's main hand.
 * Skips creative mode, removes the item when it breaks.
 */
function damageMainhandItem(player: Player, itemStack: ItemStack, amount: number): void {
  if (amount <= 0) return;
  if (player.getGameMode() === GameMode.Creative) return;

  const durability = itemStack.getComponent(ItemComponentTypes.Durability);
  if (!durability) return;

  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  if (!equippable) return;

  const newDamage = durability.damage + amount;

  if (newDamage >= durability.maxDurability) {
    equippable.setEquipment(EquipmentSlot.Mainhand, undefined);
    player.playSound("random.break");
    return;
  }

  // ItemStack is a copy: write it back to the slot
  durability.damage = newDamage;
  equippable.setEquipment(EquipmentSlot.Mainhand, itemStack);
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
  const { player, block } = event;

  const use = pending.get(player.id);
  if (!use) return;
  pending.delete(player.id);

  debug(`interact: '${use.blockId}' sound=${use.sound}`);

  block.dimension.playSound(use.sound, block.center());

  // Read the held item again: the event copy may be stale
  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  const held = equippable?.getEquipment(EquipmentSlot.Mainhand);
  if (held && held.typeId === event.itemStack?.typeId) {
    damageMainhandItem(player, held, USE_DAMAGE);
  }
});

world.afterEvents.playerLeave.subscribe((event) => {
  pending.delete(event.playerId);
});

// ---------- Item component: mining + use durability ----------

const DurabilityComponent: ItemCustomComponent = {
  onMineBlock(event: ItemComponentMineBlockEvent, params: CustomComponentParameters) {
    const { itemStack, source } = event;
    if (!itemStack || !(source instanceof Player)) return;

    const amount = (params.params as DurabilityParams | undefined)?.amount ?? 1;
    damageMainhandItem(source, itemStack, amount);
  },

  onUse(event: ItemComponentUseEvent, params: CustomComponentParameters) {
    const { itemStack, source } = event;
    if (!itemStack || !(source instanceof Player)) return;

    const useAmount = (params.params as DurabilityParams | undefined)?.use_amount ?? 1;
    if (useAmount <= 0) return;

    debug(`onUse item=${itemStack.typeId} use_amount=${useAmount}`);
    damageMainhandItem(source, itemStack, useAmount);
  }
};

system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {
  itemComponentRegistry.registerCustomComponent("bs:durability", DurabilityComponent);
});
