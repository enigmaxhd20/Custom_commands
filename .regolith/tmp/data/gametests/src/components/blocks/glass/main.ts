import { world, system, ItemStack, type Block, type Player } from "@minecraft/server";
import { ITEM_MAP, VANILLA_MAP, isGlass, loadGlassMap } from "./glass_registry";
import glassMap from "./data/glass_map.json";
import customGlasses from "./data/custom_glasses.json";
import { registerGlassLink, refreshGlassAround, refreshGlassAfterRemoval } from "./link";
import { isDoubleSlab } from "./pane";
import { registerGlassRefreshCommand } from "./refresh_region";

const RECIPE_BLOCKS: ReadonlySet<string> = new Set([
  "minecraft:crafting_table",
  "minecraft:crafter",
  "minecraft:furnace",
  "minecraft:lit_furnace",
  "minecraft:blast_furnace",
  "minecraft:lit_blast_furnace",
  "minecraft:smoker",
  "minecraft:lit_smoker",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:brewing_stand",
  "minecraft:anvil",
  "minecraft:chipped_anvil",
  "minecraft:damaged_anvil",
  "minecraft:smithing_table",
  "minecraft:cartography_table",
  "minecraft:loom",
  "minecraft:grindstone",
  "minecraft:stonecutter_block",
  "minecraft:enchanting_table",
]);

const MOVE_EPSILON = 0.05;
const TURN_EPSILON = 1;
const RANGE_SQUARED = 64;

interface RecipeScreenState {
  x: number; y: number; z: number;
  rx: number; ry: number;
  bx: number; by: number; bz: number;
  dimension: string;
}

const atRecipeScreen = new Map<string, RecipeScreenState>();

function swapInventory(player: Player, map: Record<string, string>): void {
  const inv = player.getComponent("minecraft:inventory")?.container;
  if (!inv) return;
  for (let slot = 0; slot < inv.size; slot++) {
    const item = inv.getItem(slot);
    if (!item) continue;
    const target = map[item.typeId];
    if (!target) continue;
    const swapped = new ItemStack(target, item.amount);
    try {
      if (item.nameTag) swapped.nameTag = item.nameTag;
      const lore = item.getLore();
      if (lore.length) swapped.setLore(lore);
    } catch {}
    inv.setItem(slot, swapped);
  }
}

function openRecipeScreen(player: Player, block: Block): void {
  const loc = player.location;
  const rot = player.getRotation();
  atRecipeScreen.set(player.id, {
    x: loc.x,
    y: loc.y,
    z: loc.z,
    rx: rot.x,
    ry: rot.y,
    bx: block.location.x + 0.5,
    by: block.location.y + 0.5,
    bz: block.location.z + 0.5,
    dimension: player.dimension.id,
  });
  swapInventory(player, VANILLA_MAP);
}

function closeRecipeScreen(player: Player): void {
  if (!atRecipeScreen.delete(player.id)) return;
  swapInventory(player, ITEM_MAP);
}

function hasClosedScreen(player: Player, state: RecipeScreenState): boolean {
  if (player.dimension.id !== state.dimension) return true;

  const loc = player.location;
  if (Math.abs(loc.x - state.x) > MOVE_EPSILON) return true;
  if (Math.abs(loc.y - state.y) > MOVE_EPSILON) return true;
  if (Math.abs(loc.z - state.z) > MOVE_EPSILON) return true;

  const rot = player.getRotation();
  if (Math.abs(rot.x - state.rx) > TURN_EPSILON) return true;
  if (Math.abs(rot.y - state.ry) > TURN_EPSILON) return true;

  const dx = loc.x - state.bx;
  const dy = loc.y - state.by;
  const dz = loc.z - state.bz;
  return dx * dx + dy * dy + dz * dz > RANGE_SQUARED;
}

loadGlassMap(glassMap);
loadGlassMap(customGlasses);

registerGlassLink();
registerGlassRefreshCommand();

world.afterEvents.playerPlaceBlock.subscribe(({ player, block }) => {
  const connected = ITEM_MAP[block.typeId];
  if (connected) {
    // Vanilla glass placed: swap it for the connected custom glass, then link it.
    system.run(() => {
      try {
        block.setType(connected);
        refreshGlassAround(block);
      } catch {}
    });
  } else if (!isGlass(block.typeId)) {
    // Any other block may change what nearby panes connect to. (Custom glass links itself
    // through the bs:cglass_link component, so it is skipped here to avoid solving twice.)
    refreshGlassAround(block);
  }

  closeRecipeScreen(player);
});

world.afterEvents.playerBreakBlock.subscribe(({ player, block, brokenBlockPermutation }) => {
  refreshGlassAfterRemoval(block, brokenBlockPermutation.type.id);
  closeRecipeScreen(player);
});

world.afterEvents.playerInteractWithBlock.subscribe(({ player, block }) => {
  if (!block) return;
  if (RECIPE_BLOCKS.has(block.typeId)) openRecipeScreen(player, block);
  else closeRecipeScreen(player);
});

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  atRecipeScreen.delete(playerId);
});

world.afterEvents.itemStopUseOn.subscribe((e) => {
  try {
    const hit = e.source.getBlockFromViewDirection()?.block;
    if (!hit) return;
    if (isDoubleSlab(hit.typeId)) refreshGlassAround(hit);
  } catch {}
});

system.runInterval(() => {
  if (atRecipeScreen.size === 0) return;

  const online = new Set<string>();
  for (const player of world.getAllPlayers()) {
    online.add(player.id);
    const state = atRecipeScreen.get(player.id);
    if (state && hasClosedScreen(player, state)) closeRecipeScreen(player);
  }

  for (const id of [...atRecipeScreen.keys()]) {
    if (!online.has(id)) atRecipeScreen.delete(id);
  }
}, 1);

system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    swapInventory(player, atRecipeScreen.has(player.id) ? VANILLA_MAP : ITEM_MAP);
  }
}, 5);
