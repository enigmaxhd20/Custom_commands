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
import { cycleShelfKind, dropAllDisplays, dropOrphan } from './shelfDisplay';
import { getFacing, parseDisplayTag, slotFromFace } from './shelfGeometry';
import { shelfComponent } from './shelfComponent';
import { registerShelfCommands } from './shelfDebug';
import { applyPose } from './shelfPose';
import * as PoseModule from './shelfPose';
import * as RulesModule from './shelfItemRules';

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
    shelfPose: ['cycleItemKind', 'applyPose', 'syncDisplayItem', 'placementChanged', 'kindOf', 'loadPose', 'savePose', 'loadOverrides'],
    shelfItemRules: ['resolveRule', 'resolveGroup', 'matchesFlatPattern'],
  };
  const modules: Record<string, Record<string, unknown>> = {
    shelfPose: PoseModule as unknown as Record<string, unknown>,
    shelfItemRules: RulesModule as unknown as Record<string, unknown>,
  };
  for (const [file, names] of Object.entries(expected)) {
    const missing = names.filter((n) => typeof modules[file][n] !== 'function');
    if (missing.length > 0) {
      console.warn(`[shelf] OLD OR WRONG FILE: ${file}.ts is missing exports: ${missing.join(', ')}`);
    }
  }

  // stick + sneak on the front of a shelf: cycles how the item in that slot is treated
  // (auto → 3D → flat). Done here because sneaking with an item in hand skips the block's
  // onPlayerInteract, but still fires this event.
  world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    const { player, block, itemStack, blockFace, faceLocation, isFirstEvent } = event;
    // only the stick matters here; every other interaction stays with the block's onPlayerInteract
    if (itemStack?.typeId !== 'minecraft:stick') return;
    if (!isFirstEvent || !player.isSneaking) return;
    if (!isShelfId(block.typeId)) return;
    const facing = getFacing(block.permutation);
    if (blockFace.toLowerCase() !== facing) return;
    const slot = slotFromFace(facing, faceLocation);
    const dimension = block.dimension;
    const location = block.location;
    event.cancel = true;
    system.run(() => {
      try {
        const target = dimension.getBlock(location);
        if (!target) return;
        const result = cycleShelfKind(target, slot);
        if (!result) return;
        const mode =
          result.kind === 'block' ? 'bs.shelf.kind.block' : result.kind === 'flat' ? 'bs.shelf.kind.flat' : 'bs.shelf.kind.auto';
        player.onScreenDisplay.setActionBar({
          rawtext: [{ translate: 'bs.shelf.kind.changed', with: [result.typeId] }, { text: ' → ' }, { translate: mode }],
        });
      } catch (e) {
        console.warn(`[shelf] stick mode change failed: ${e}`);
      }
    });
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
