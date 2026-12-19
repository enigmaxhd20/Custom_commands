import { world, ItemStack, ItemLockMode } from "@minecraft/server";

const KEY = "bs:received_item";

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  if (player.getDynamicProperty(KEY)) return;

  const item = new ItemStack("bw:profile", 1);
  item.keepOnDeath = true;
  item.lockMode = ItemLockMode.inventory;

  const container = player.getComponent("inventory")!.container!;
  if (container.addItem(item)) return;

  player.setDynamicProperty(KEY, true);
});
