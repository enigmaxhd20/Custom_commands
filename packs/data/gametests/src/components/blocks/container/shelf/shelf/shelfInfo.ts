import { Player, RawMessage, system, world } from '@minecraft/server';
import { INFO_PANEL_INTERVAL, INFO_PANEL_PREFIX, INFO_PANEL_RANGE, SLOT_COUNT, isShelfId } from './constants';
import { getSlotItem } from './shelfDisplay';
import { getFacing, slotFromFace } from './shelfGeometry';
import { visualOf } from './shelfPose';

/**
 * Info panel shown while looking at a shelf, in the same style as the engineer's goggles:
 * the action bar starts with INFO_PANEL_PREFIX so the UI draws it as a panel.
 *
 *   Shelf
 *   ▶ Left:   Iron Pickaxe x1
 *     Middle: Stone x32
 *     Right:  -
 */

const SLOT_KEYS = ['bs.shelf.slot.left', 'bs.shelf.slot.middle', 'bs.shelf.slot.right'];

/** Players that currently have OUR panel on screen (so we never clear another system's action bar). */
const visible = new Set<string>();

export function clearShelfPanel(player: Player): void {
  if (!visible.delete(player.id)) return;
  try {
    player.onScreenDisplay.setActionBar({ rawtext: [] });
  } catch {
    // player left
  }
}

/** Builds and shows the panel for the shelf the player is looking at; clears it otherwise. */
export function updateShelfPanel(player: Player): void {
  let hit;
  try {
    hit = player.dimension.getBlockFromRay(
      { ...player.getHeadLocation() },
      player.getViewDirection(),
      { maxDistance: INFO_PANEL_RANGE },
    );
  } catch {
    hit = undefined;
  }
  const block = hit?.block;
  if (!hit || !block || !isShelfId(block.typeId)) {
    clearShelfPanel(player);
    return;
  }

  // the slot being looked at (only when aiming at the front face)
  const facing = getFacing(block.permutation);
  const aimed = hit.face.toLowerCase() === facing ? slotFromFace(facing, hit.faceLocation) : -1;

  const parts: RawMessage[] = [
    { text: INFO_PANEL_PREFIX },
    { text: '§f' },
    { translate: 'bs.shelf.hud.title' },
  ];

  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const marker = slot === aimed ? '§e▶ ' : '§8  ';
    parts.push({ text: `\n${marker}§7` }, { translate: SLOT_KEYS[slot] }, { text: ': ' });

    const item = getSlotItem(block, slot);
    if (!item) {
      parts.push({ translate: 'bs.shelf.hud.empty' });
      continue;
    }
    parts.push({ text: '§f' }, { translate: item.localizationKey }, { text: ` §8x${item.amount} §7[` }, { translate: `bs.shelf.visual.${visualOf(item)}` }, { text: '§7]' });
  }

  visible.add(player.id);
  try {
    player.onScreenDisplay.setActionBar({ rawtext: parts });
  } catch {
    // player left
  }
}

/** Starts the refresh loop. Call once at script load. */
export function startShelfInfoPanel(): void {
  system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
      try {
        updateShelfPanel(player);
      } catch (e) {
        console.warn(`[shelf] info panel failed: ${e}`);
      }
    }
  }, INFO_PANEL_INTERVAL);
  world.afterEvents.playerLeave.subscribe(({ playerId }) => visible.delete(playerId));
}
