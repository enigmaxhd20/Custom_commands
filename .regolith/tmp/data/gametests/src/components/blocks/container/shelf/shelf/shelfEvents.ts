import {
  BlockComponentRegistry,
  CustomCommandRegistry,
  system,
  world,
} from '@minecraft/server';
import {
  DISPLAY_ID,
  SHELF_COMPONENT_ID,
  isShelfId,
} from './constants';
import { dropAllDisplays, dropOrphan } from './shelfDisplay';
import { parseDisplayTag } from './shelfGeometry';
import { shelfComponent } from './shelfComponent';
import { registerShelfCommands } from './shelfDebug';
import { startShelfInfoPanel } from './shelfInfo';
import { handleDisplayDeath } from './shelfCopy';
import { applyPose } from './shelfPose';
import * as PoseModule from './shelfPose';
import * as RulesModule from './shelfItemRules';
import * as CopyModule from './shelfCopy';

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
  // self-test: if an addon file is an old version, the bundler (esbuild) leaves the
  // function "undefined" and the error only shows up as "not a function". Here the log says which one is missing.
  const expected: Record<string, readonly string[]> = {
    shelfPose: ['applyPose', 'syncDisplayItem', 'placementChanged', 'loadPose', 'savePose', 'loadOverrides'],
    shelfItemRules: ['resolveRule', 'resolveGroup'],
    shelfCopy: ['readCopy', 'writeCopy', 'clearCopy', 'preferCopy', 'handleDisplayDeath'],
  };
  const modules: Record<string, Record<string, unknown>> = {
    shelfPose: PoseModule as unknown as Record<string, unknown>,
    shelfItemRules: RulesModule as unknown as Record<string, unknown>,
    shelfCopy: CopyModule as unknown as Record<string, unknown>,
  };
  for (const [file, names] of Object.entries(expected)) {
    const missing = names.filter((n) => typeof modules[file][n] !== 'function');
    if (missing.length > 0) {
      console.warn(`[shelf] OLD OR WRONG FILE: ${file}.ts is missing exports: ${missing.join(', ')}`);
    }
  }

  startShelfInfoPanel();

  // a display that dies on its own (/kill, void...) spills its inventory copy: remove those drops
  world.afterEvents.entityDie.subscribe(({ deadEntity }) => {
    try {
      if (deadEntity.typeId !== DISPLAY_ID) return;
      const itemId = deadEntity.getDynamicProperty('bs:item_id');
      handleDisplayDeath(
        deadEntity.id,
        typeof itemId === 'string' ? itemId : undefined,
        { ...deadEntity.location },
      );
    } catch (err) {
      console.warn(`[shelf] display death cleanup failed: ${err}`);
    }
  });

  // explosion: drop the stored items
  world.afterEvents.blockExplode.subscribe(
    ({ block, dimension, explodedBlockPermutation }) => {
      if (!isShelfId(explodedBlockPermutation.type.id)) return;
      dropAllDisplays(dimension, block.location);
    },
  );

  // sweep: removes display entities whose shelf disappeared for any reason
  // (broken, piston, /setblock, /fill, fire...) and drops the item that was stored
  system.runInterval(() => {
    for (const id of ['overworld', 'nether', 'the_end']) {
      for (const entity of world.getDimension(id).getEntities({ type: DISPLAY_ID })) {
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
      // slot, direction and pose of the entity (properties read by the animation)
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
