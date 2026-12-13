import {
  BlockComponentRegistry,
  CustomCommandRegistry,
  system,
  world,
} from '@minecraft/server';
import { DISPLAY_ID, SHELF_COMPONENT_ID, isShelfId } from './constants';
import { dropAllDisplays, dropOrphan } from './shelfDisplay';
import { parseDisplayTag } from './shelfGeometry';
import { shelfComponent } from './shelfComponent';
import { registerShelfCommands } from './shelfDebug';
import { applyPose } from './shelfPose';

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

  // varredura: remove entidades de exibição cuja prateleira sumiu por qualquer motivo
  // (quebrada, pistão, /setblock, /fill, fogo...) e dropa o item que estava guardado
  system.runInterval(() => {
    for (const id of ['overworld', 'nether', 'the_end']) {
      for (const entity of world
        .getDimension(id)
        .getEntities({ type: DISPLAY_ID })) {
        if (!entity.isValid) continue;
        const info = entity
          .getTags()
          .map(parseDisplayTag)
          .find((t) => t !== undefined);
        if (!info) {
          entity.remove();
          continue;
        }
        const block = entity.dimension.getBlock(info.location);
        if (block && !isShelfId(block.typeId)) {
          dropOrphan(entity, info.location, info.slot);
        }
      }
    }
  }, 20);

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
    if (!block) return; // chunk not loaded yet: decide later

    if (isShelfId(block.typeId)) {
      // slot, direção e pose da entidade (propriedades lidas pela animação)
      applyPose(entity);
      return;
    }

    // the shelf is gone (/setblock, /fill, fire...): drop the stored item and remove the entity
    dropOrphan(entity, info.location, info.slot);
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
