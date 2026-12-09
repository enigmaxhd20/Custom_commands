import { system, world, type Player } from "@minecraft/server";
import { dropView } from "../containers/merged";
import { store } from "../core/store";
import { State } from "../core/types";
import { sync } from "../core/visual";
import { isConverting, isLarge, toSingle } from "./multiblock";
import { tryConnect } from "./pairing";

/** Items that toggle a chest's connection when used while sneaking. */
const TOOLS = new Set<string>(["minecraft:stick"]);
const suppressedInteractions = new Set<string>();
const interactionKey = (id: string, playerId: string): string => `${id}:${playerId}`;

const notify = (player: Player, text: string): void => player.onScreenDisplay.setActionBar(text);

/** Prevents the custom block callback from treating the unlink click as a chest open. */
export function consumeUnlinkInteraction(id: string, playerId: string): boolean {
  const key = interactionKey(id, playerId);
  if (!suppressedInteractions.delete(key)) return false;
  return true;
}

/** Splits a pair into two solo singles (items kept). */
export function unlink(id: string): boolean {
  const r = store.get(id);
  const otherId = r?.link?.other;
  const other = otherId ? store.get(otherId) : undefined;
  if (
    !r ||
    !otherId ||
    !other ||
    r.state !== State.Closed ||
    other.state !== State.Closed ||
    isConverting(id) ||
    isConverting(otherId)
  )
    return false;
  delete r.link;
  delete other.link;
  r.solo = true; // stays apart until a player connects it again
  other.solo = true;
  store.save(id, r);
  store.save(otherId, other);
  dropView(id);
  dropView(otherId);
  if (isLarge(r.type) || isLarge(other.type)) toSingle([id, otherId]);
  else {
    sync(id, r);
    sync(otherId, other);
  }
  return true;
}

/** Lets a solo chest connect again, and tries right away (solo neighbours included). */
export function relink(id: string): boolean {
  const r = store.get(id);
  if (!r || r.link) return false;
  delete r.solo;
  store.save(id, r);
  return tryConnect(id, true);
}

export function startUnlink(): void {
  world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
    if ((ev as any).isFirstEvent === false) return; // held click
    const { player, block, itemStack } = ev;
    if (!itemStack || !TOOLS.has(itemStack.typeId) || !player.isSneaking) return;
    const dimId = block.dimension.id;
    const id = store.idAt(dimId, block.location);
    if (!id || !store.get(id)?.cfg.connect) return;
    ev.cancel = true;
    const key = interactionKey(id, player.id);
    suppressedInteractions.add(key);
    system.runTimeout(() => suppressedInteractions.delete(key), 2);
    system.run(() => {
      const r = store.get(id);
      if (!r) return;
      const partner = r.link ? store.get(r.link.other) : undefined;
      if (r.state !== State.Closed || (partner && partner.state !== State.Closed)) {
        return notify(player, "§cClose the chest first");
      }
      if (r.link) notify(player, unlink(id) ? "§eChest disconnected" : "§cCan't disconnect right now");
      else notify(player, relink(id) ? "§aChest connected" : "§7No chest to connect");
    });
  });
}
