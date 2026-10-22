import { world, system, Player } from '@minecraft/server';
import { UI } from '../ui_queue/UI.js';

/** Channel marker. Text sent = MARKER + name (same string as before). Keep it unique per system. */
const MARKER = 'bs:biome_find:';
/** Ticks the biome name stays on screen (20 = 1 s). The pipeline clears it afterwards. */
const HOLD_TICKS = 100;
const LOADING = '__loading__';

const show = (player: Player, name: string): void =>
  UI.getUI(player).addUIFast(MARKER, name, { hold: HOLD_TICKS });

const hide = (player: Player): void => UI.getUI(player).clearChannel(MARKER);

const formatBiome = (rawId: string): string =>
  rawId
    .replace('minecraft:', '')
    .replace('bs:', '')
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

export class biomeFind {
  static reload(player: Player): void {
    player.setDynamicProperty('biome_find_on', false);
  }
}

// Dynamic properties survive relogs, the client does not: forget what was sent so the
// current biome is shown again on join and on respawn.
world.afterEvents.playerSpawn.subscribe(({ player }) => {
  player.setDynamicProperty('old_biome_find', undefined);
});

system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    const learningActive = player.getDynamicProperty('biome_hud_learning') ?? true;

    if (!learningActive) {
      // flag true = HUD may be visible: clear it once
      if (player.getDynamicProperty('off_biome_find_p') ?? true) {
        hide(player);
        player.setDynamicProperty('off_biome_find_p', false);
        player.setDynamicProperty('old_biome_find', undefined);
      }
      continue;
    }
    if (!(player.getDynamicProperty('off_biome_find_p') ?? false)) {
      player.setDynamicProperty('off_biome_find_p', true);
    }

    try {
      const dimension = player.dimension;

      if (player.getDynamicProperty('biome_find_last_dimension') !== dimension.id) {
        player.setDynamicProperty('biome_find_last_dimension', dimension.id);
        player.setDynamicProperty('old_biome_find', '');
      }

      const rawId = dimension.getBiome(player.location).id;
      if (rawId === player.getDynamicProperty('old_biome_find')) continue;

      const name = formatBiome(rawId);
      player.setDynamicProperty('old_biome_find', rawId);
      player.setDynamicProperty('saved_biome_find', name);
      player.setDynamicProperty('biome_find_on', true);
      show(player, name);
    } catch {
      // chunk not loaded: show "loading.." once, retry next cycle
      if (player.getDynamicProperty('old_biome_find') !== LOADING) {
        show(player, 'loading..');
        player.setDynamicProperty('old_biome_find', LOADING);
      }
    }
  }
}, 10);
