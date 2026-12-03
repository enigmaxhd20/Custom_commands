import {
  EntityComponentTypes,
  GameMode,
  Player,
  system,
  world,
} from "@minecraft/server";

const COMPONENT_ID = "bs:no_eat_full";

system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {
  itemComponentRegistry.registerCustomComponent(COMPONENT_ID, {});
});
