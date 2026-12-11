import {
  BlockComponentRegistry,
  CustomCommandRegistry,
  system,
  world,
} from '@minecraft/server';
import {
  DISPLAY_ID,
  FACING_PROPERTY,
  SHELF_COMPONENT_ID,
  isShelfId,
} from './constants';
import { dropAllDisplays, dropDisplay } from './shelfDisplay';
import { facingIndex, getFacing, parseDisplayTag } from './shelfGeometry';
import { shelfComponent } from './shelfComponent';
import { registerShelfCommands } from './shelfDebug';

export { registerShelfCommands };

/**
 * Registers bs:shelf_logic. Call INSIDE your system.beforeEvents.startup
 * (the same one where you register your other components):
 *
 *   system.beforeEvents.startup.subscribe(
 *     ({ blockComponentRegistry, customCommandRegistry }) => {
 *       registerShelfComponents(blockComponentRegistry);
 *       registerShelfCommands(customCommandRegistry);
 *     },
 *   );
 */
export function registerShelfComponents(
  registry: BlockComponentRegistry,
): void {
  registry.registerCustomComponent(SHELF_COMPONENT_ID, shelfComponent);
  // diagnostic: if this line is missing from the log, the function is not being called
  console.log(`[shelf] ${SHELF_COMPONENT_ID} registered`);
}

/** World events for the shelf. Call once at script load (outside startup). */
export function startShelfEvents(): void {
  // explosion: drop the stored items
  world.afterEvents.blockExplode.subscribe(
    ({ block, dimension, explodedBlockPermutation }) => {
      if (!isShelfId(explodedBlockPermutation.type.id)) return;
      dropAllDisplays(dimension, block.location);
    },
  );

  world.afterEvents.entityLoad.subscribe(({ entity }) => {
    if (!entity.isValid || entity.typeId !== DISPLAY_ID) return;

    const info = entity
      .getTags()
      .map(parseDisplayTag)
      .find((t) => t !== undefined);
    if (!info) {
      entity.remove();
      return;
    }

    const block = entity.dimension.getBlock(info.location);
    if (block && isShelfId(block.typeId)) {
      // fix the rotation of old entities (created before the bs:facing property)
      const index = facingIndex(getFacing(block.permutation));
      if (entity.getProperty(FACING_PROPERTY) !== index)
        entity.setProperty(FACING_PROPERTY, index);
      return;
    }

    // the shelf is gone (/setblock, /fill, fire...): drop the item and remove the entity
    const { x, y, z } = info.location;
    dropDisplay(entity, { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
  });
}

/** Shortcut for projects without another startup: registers everything. */
export function registerShelf(): void {
  system.beforeEvents.startup.subscribe(
    ({ blockComponentRegistry, customCommandRegistry }) => {
      registerShelfComponents(blockComponentRegistry);
      registerShelfCommands(customCommandRegistry as CustomCommandRegistry);
    },
  );
  startShelfEvents();
}
