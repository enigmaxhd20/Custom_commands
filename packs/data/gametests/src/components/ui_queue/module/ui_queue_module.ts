import { EntityTypes, Player, system, world } from '@minecraft/server';
import { registerUIHandlers } from '../UI';

/**
 * Embeddable UI Queue module.
 *
 * Copy this file together with UI.ts into any addon. If the world already has
 * the UI Queue addon (checker entity) or another module already took over, it
 * registers nothing. If several modules compete, none takes over and the players
 * are told to install UI Queue.
 */
const CHECKER_ENTITY = 'uq:ui_queue_checker';
const SETUP_EVENT_ID = 'ui_queue_module:setup';
const SETUP_NAMESPACE = 'ui_queue_module';
const WAIT_TICKS = 2;
const INSTALL_MESSAGE = 'Please install UI Queue in this world to use custom UI!';

system.run(() => {
  // The EntityTypes.get typing only accepts vanilla IDs; the checker is a custom entity.
  const lookupEntityType = EntityTypes.get as (id: string) => unknown;
  if (lookupEntityType.call(EntityTypes, CHECKER_ENTITY) !== undefined) {
    console.info('[UI Queue Module] This world has UI Queue installed.');
    return;
  }

  console.info('[UI Queue Module] Cannot find UI Queue, checking for other modules.');

  // Every module announces itself and counts the announcements it heard (its own included).
  let moduleCount = 0;
  system.afterEvents.scriptEventReceive.subscribe(
    (s) => {
      if (s.id === SETUP_EVENT_ID) moduleCount++;
    },
    { namespaces: [SETUP_NAMESPACE] },
  );

  try {
    world.getDimension('minecraft:overworld').runCommand(`scriptevent ${SETUP_EVENT_ID} ping`);
  } catch (e) {
    console.warn(`[UI Queue Module] Could not announce module: ${String(e)}`);
  }

  system.runTimeout(() => {
    if (moduleCount > 1) {
      console.error(
        '§c[UI Queue Module] Found multiple UI Queue Modules, please install UI Queue to this world to enable custom UI.',
      );
      for (const player of world.getPlayers()) player.sendMessage(INSTALL_MESSAGE);
      world.afterEvents.playerSpawn.subscribe((s) => {
        if (s.initialSpawn && s.player instanceof Player && s.player.isValid) {
          s.player.sendMessage(INSTALL_MESSAGE);
        }
      });
      return;
    }

    console.info('[UI Queue Module] Attaching UI Queue module to this world.');
    registerUIHandlers();
  }, WAIT_TICKS);
});
