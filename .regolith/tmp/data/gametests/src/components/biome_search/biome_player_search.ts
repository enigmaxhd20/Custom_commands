import { world, system, Player } from '@minecraft/server';
import { hud } from '../../class/title/hud_screen/hud_title.js';
import biomeTranslations from './data/biome_translations.json';

const LOADING = '__loading__';
const FIELD = 'biome'; // precisa existir no hud como { key: 'biome', kind: 'text', width: 15 } (nomes maiores são cortados em 15)

// Mapa "id do bioma com ':' trocado por '_'" -> chave de tradução (no .lang).
// As chaves usam o prefixo "bm." e abreviações para não passar de 14 caracteres,
// já que o campo do HUD corta nomes maiores. Ex.: "minecraft_ocean": "bm.ocean"
const translations: Record<string, string> = biomeTranslations;

// O bioma fica no título o tempo todo, junto com thirst/heat/time/waila.
// O HudTitle só reenvia quando um campo muda, então não há timer para esvaziar o campo.
const show = (player: Player, text: string): void => {
  hud.set(player, FIELD, text);
};

const hide = (player: Player): void => {
  hud.set(player, FIELD, undefined);
};

// Formato antigo: "minecraft:deep_ocean" -> "Deep Ocean"
const formatBiome = (rawId: string): string =>
  rawId
    .replace('minecraft:', '')
    .replace('bs:', '')
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

// Se o bioma existe no JSON, envia a chave de tradução crua (texto simples, com o prefixo
// abreviado, até 14 caracteres). O HudTitle monta o título ("_hud" + campo de 15 com "~")
// e o UI remove o prefixo e o preenchimento. Senão, cai no formato antigo.
const resolveBiome = (rawId: string): string => {
  const key = translations[rawId.replace(':', '_')];
  if (typeof key === 'string' && key.length > 0) return key;
  return formatBiome(rawId);
};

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
    const learningActive =
      player.getDynamicProperty('biome_hud_learning') ?? true;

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

      if (
        player.getDynamicProperty('biome_find_last_dimension') !== dimension.id
      ) {
        player.setDynamicProperty('biome_find_last_dimension', dimension.id);
        player.setDynamicProperty('old_biome_find', '');
      }

      const rawId = dimension.getBiome(player.location).id;
      if (rawId === player.getDynamicProperty('old_biome_find')) continue;

      player.setDynamicProperty('old_biome_find', rawId);
      // continua salvando o nome legível (formato antigo) para quem lê essa property
      player.setDynamicProperty('saved_biome_find', formatBiome(rawId));
      player.setDynamicProperty('biome_find_on', true);
      show(player, resolveBiome(rawId));
    } catch {
      // chunk not loaded: show "loading.." once, retry next cycle
      if (player.getDynamicProperty('old_biome_find') !== LOADING) {
        show(player, 'loading..');
        player.setDynamicProperty('old_biome_find', LOADING);
      }
    }
  }
}, 10);
