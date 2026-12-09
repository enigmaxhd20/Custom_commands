import { system, world, HandSlot, type Block, type Dimension, type Player, type Vector3 } from "@minecraft/server";
import { tryReadConfig } from "./core/config";
import { track } from "./containers/container";
import { controller } from "./core/controller";
import { on } from "./core/events";
import { keyOf } from "./core/geometry";
import { dropView, hasVirtual, openMerged, primaryOf } from "./containers/merged";
import { adoptAt, adoptOrphan, inTransit, isPushing } from "./mechanics/piston";
import { tryConnect } from "./mechanics/pairing";
import { consumeUnlinkInteraction } from "./mechanics/ulink";
import { store } from "./core/store";
import { State, type BlockRecord, type Config } from "./core/types";
import { sync } from "./core/visual";

export const COMPONENT_ID = "bs:entity_block";
export const REDSTONE_COMPONENT_ID = "bs:entity_block_redstone";
const NAME_TAG = "minecraft:name_tag";
const pendingOwners = new Map<string, string>();
/** Name of the item being placed (anvil rename), by block position. */
const pendingTitles = new Map<string, string>();
const clicks = new Map<string, number>();
/** Structure id > player who opened it (toggle mode, used by keep_open). */
const openedBy = new Map<string, string>();

on("closed", ({ id }) => { openedBy.delete(id); });
on("removed", ({ id }) => { openedBy.delete(id); });
on("moved", ({ oldId }) => { openedBy.delete(oldId); });

/** Applies component params that may change after placement (model, hoppers, sounds...). */
function refresh(id: string, cfg: Config): void {
  const r = store.get(id);
  if (!r || JSON.stringify(r.cfg) === JSON.stringify(cfg)) return;
  r.cfg = { ...cfg };
  store.save(id, r);
  sync(id, r);
}

function idOrRegister(block: Block, cfg: Config): string | undefined {
  const adopted = adoptAt(block);
  if (adopted) {
    refresh(adopted, cfg);
    return adopted;
  }
  const existing = store.idAt(block.dimension.id, block.location);
  if (existing) {
    refresh(existing, cfg);
    return existing;
  }
  return controller.register(block, cfg);
}

const canUse = (r: BlockRecord, player: Player, item?: string): boolean =>
  r.cfg.access === "public" ||
  (r.cfg.access === "owner" && player.id === r.owner) ||
  (r.cfg.access === "key" && item === r.cfg.key_item);

/**
 * The block drops its item through the loot table, which cannot carry a name: the
 * dropped stack is replaced by a named copy so the title survives mining.
 */
function nameDrops(dim: Dimension, loc: Vector3, type: string, title: string): void {
  const center = { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 };
  system.runTimeout(() => {
    for (const e of dim.getEntities({ type: "minecraft:item", location: center, maxDistance: 2 })) {
      const stack = e.getComponent("minecraft:item")?.itemStack;
      if (!stack || stack.typeId !== type || stack.nameTag) continue;
      const named = stack.clone();
      named.nameTag = title;
      const at = e.location;
      e.remove();
      dim.spawnItem(named, at);
      return;
    }
  }, 1);
}

function interact(block: Block, player: Player, cfg: Config, hand: HandSlot): void {
  const id = idOrRegister(block, cfg);
  const r = id ? store.get(id) : undefined;
  if (!id || !r) return;
  if (consumeUnlinkInteraction(id, player.id)) return;
  if (clicks.get(id + player.id) === system.currentTick) return;
  clicks.set(id + player.id, system.currentTick);

  const held = player.getItemInHandSlot(hand);
  const item = held?.typeId;
  const tell = (m: string) => player.onScreenDisplay.setActionBar(m);

  // The sneaking stick is reserved for connecting/disconnecting chests.
  if (player.isSneaking && r.cfg.connect && item === "minecraft:stick") return;

  // sneaking: key item locks, tool changes the variant
  if (player.isSneaking && item === r.cfg.key_item) {
    if (r.owner && player.id !== r.owner) return tell("Only the owner can lock this");
    controller.setLocked(id, !r.locked);
    return tell(r.locked ? "Locked" : "Unlocked");
  }
  if (player.isSneaking && item === r.cfg.variant_tool && r.cfg.variants > 1) {
    return tell(`Variant ${controller.nextVariant(id) + 1}/${r.cfg.variants}`);
  }
  if (r.locked || !canUse(r, player, item)) {
    if (r.cfg.sound_locked) block.dimension.playSound(r.cfg.sound_locked, block.location);
    return tell(r.locked ? "It is locked" : "No permission");
  }

  // name tag: sets the container title
  if (r.cfg.rename && item === NAME_TAG && held?.nameTag && !player.isSneaking) {
    if (r.owner && player.id !== r.owner) return tell("Only the owner can rename this");
    controller.setTitle(id, held.nameTag);
    dropView(primaryOf(id)); // the screen is recreated with the new title
    if (String(player.getGameMode()).toLowerCase() !== "creative") {
      if (held.amount > 1) {
        held.amount--;
        player.setItemInHandSlot(hand, held);
      } else {
        player.setItemInHandSlot(hand, undefined);
      }
    }
    return tell(`Renamed: ${held.nameTag}`);
  }

  if (r.cfg.container) {
    if (player.isSneaking && item) return; // sneaking with an item places blocks
    if (controller.obstructed(id)) return; // this half has a block above it: silently ignored
    if (r.link || (r.title && hasVirtual())) {
      openMerged(id, player); // pair or titled: virtual screen with the right title
      return;
    }
    controller.setOpen(id, true, "player");
    track(id, player);
    return;
  }
  const opening = r.state === State.Closed || r.state === State.Closing;
  const owner = openedBy.get(id);
  if (!opening && r.cfg.keep_open && owner && owner !== player.id) return; // opened by another player
  if (controller.toggle(id, "player") && opening) openedBy.set(id, player.id);
}

/** Removes the record only when the block is really gone (not travelling in a piston). */
function settle(id: string, dim: Dimension, tries: number): void {
  const r = store.get(id);
  if (!r || r.parts.every((p) => dim.getBlock(p)?.typeId === r.type)) return;
  if (adoptOrphan(id)) return;
  if (tries > 0 && inTransit(r)) {
    system.runTimeout(() => settle(id, dim, tries - 1), 4);
    return;
  }
  controller.destroy(id);
}

export function registerComponent(): void {
  // cancels the native screen when the script must replace it: connected pairs and
  // titled chests (virtual screen), name tags (rename) and obstructed chests (no screen)
  world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
    const { block, player } = ev;
    const id = store.idAt(block.dimension.id, block.location);
    const r = id ? store.get(id) : undefined;
    const item = ev.itemStack?.typeId;
    if (!id || !r) return;
    const pairTool = r.cfg.connect && item === "minecraft:stick";
    const stateItem = item === r.cfg.key_item
      || (r.cfg.variants > 1 && item === r.cfg.variant_tool && !pairTool);
    if (player.isSneaking && stateItem) {
      ev.cancel = true;
      system.run(() => {
        if (block.isValid && player.isValid) interact(block, player, r.cfg, ev.handSlot);
      });
      return;
    }
    if (!r.cfg.container) return;
    if (player.isSneaking && ev.itemStack) return;
    const tag = r.cfg.rename && ev.itemStack?.typeId === NAME_TAG && !!ev.itemStack.nameTag;
    const custom = !!r.link || (!!r.title && hasVirtual());
    if (!tag && !custom && !controller.obstructed(id)) return;
    ev.cancel = true;
    system.run(() => {
      if (block.isValid && player.isValid) interact(block, player, r.cfg, ev.handSlot);
    });
  });

  // mined by a player: remove at once, nothing to wait for
  world.afterEvents.playerBreakBlock.subscribe(({ block, brokenBlockPermutation }) => {
    const dim = block.dimension;
    const loc = block.location;
    const id = store.idAt(dim.id, loc);
    const rec = id ? store.get(id) : undefined;
    if (!id || !rec || rec.type !== brokenBlockPermutation.type.id) return;
    const { title, type } = rec;
    controller.destroy(id);
    if (title) nameDrops(dim, loc, type, title);
  });

  system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
    blockComponentRegistry.registerCustomComponent(COMPONENT_ID, {
      beforeOnPlayerPlace({ block, player }) {
        if (!player) return;
        const k = keyOf(block.dimension.id, block.location);
        pendingOwners.set(k, player.id);
        const name = player.getComponent("minecraft:inventory")?.container
          ?.getItem(player.selectedSlotIndex)?.nameTag;
        if (name) pendingTitles.set(k, name);
        else pendingTitles.delete(k);
      },
      onPlace({ block }, { params }) {
        const cfg = tryReadConfig(params);
        if (!cfg) return;
        // 1 tick later, once every part exists
        system.run(() => {
          if (!block.isValid) return;
          const k = keyOf(block.dimension.id, block.location);
          const owner = pendingOwners.get(k);
          const title = pendingTitles.get(k);
          pendingOwners.delete(k);
          pendingTitles.delete(k);
          const id = adoptAt(block) ?? controller.register(block, cfg, owner);
          const r = id ? store.get(id) : undefined;
          if (id && r) {
            let dirty = false;
            if (owner && !r.owner) { r.owner = owner; dirty = true; }
            if (title && r.cfg.rename && r.title !== title) { r.title = title; dirty = true; }
            if (dirty) store.save(id, r);
          }
          if (id) tryConnect(id);
        });
      },
      onPlayerInteract({ block, player, handSlot }, { params }) {
        const cfg = tryReadConfig(params);
        if (player && cfg) interact(block, player, cfg, handSlot);
      },
      onBreak({ block }) {
        const id = store.idAt(block.dimension.id, block.location);
        if (!id || isPushing(id)) return;
        // pistons also "break" the block at its old spot: wait for it to land next door
        system.runTimeout(() => settle(id, block.dimension, 10), 6);
      },
    });
    blockComponentRegistry.registerCustomComponent(REDSTONE_COMPONENT_ID, {
      onRedstoneUpdate({ block, powerLevel }) {
        const params = block.getComponent(COMPONENT_ID)?.customComponentParameters.params;
        const cfg = tryReadConfig(params);
        if (!cfg) return;
        const id = idOrRegister(block, cfg);
        if (id) controller.redstone(id, keyOf(block.dimension.id, block.location), powerLevel);
      },
    });
  });
}
