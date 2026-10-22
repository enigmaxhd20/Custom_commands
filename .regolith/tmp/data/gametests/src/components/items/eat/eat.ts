import { EntityComponentTypes, Player, world } from "@minecraft/server";

const TAG = "bs:no_eat_full";

function isFull(player: Player): boolean {
  const hunger = player.getComponent(EntityComponentTypes.Hunger);
  return !!hunger && hunger.currentValue >= hunger.effectiveMax;
}

world.beforeEvents.itemUse.subscribe((event) => {
  if (!event.itemStack.hasTag(TAG)) return;
  if (isFull(event.source)) event.cancel = true;
});

