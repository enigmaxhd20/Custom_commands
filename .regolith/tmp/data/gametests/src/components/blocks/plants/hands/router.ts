// onPlayerInteract of the plant components. The main hand has preference and only uses its own
// item (or picks fruit). When it has nothing to do, the off hand system runs with its own item.
// No arm animation here: what the client shows is up to the game.
import { system, world, HandSlot, type Block, type Player } from "@minecraft/server";
import { usedThisTick } from "../shared/utils";
import { leftHand } from "./leftHand";
import { rightHand } from "./rightHand";

const pending = new Set<string>(); // "player:hand", several components report the same click

const keyOf = (player: Player, hand: HandSlot): string => `${player.id}:${hand}`;

export function onPlantInteract(event: { block: Block; player?: Player }): void {
    const { block, player } = event;
    if (!player) return;
    const hand: HandSlot = (event as any).handSlot ?? HandSlot.Mainhand;
    const key = keyOf(player, hand);
    if (pending.has(key)) return;
    pending.add(key);

    system.run(() => {
        pending.delete(key);
        if (!player.isValid || !block.isValid || usedThisTick(player)) return;
        // The game has been reporting only Mainhand on custom blocks, so the off hand is
        // reached from here when the main hand does nothing
        if (hand === HandSlot.Offhand || !rightHand(block, player)) leftHand(block, player);
    });
}

world.beforeEvents.playerLeave.subscribe(({ player }) => {
    pending.delete(keyOf(player, HandSlot.Mainhand));
    pending.delete(keyOf(player, HandSlot.Offhand));
});
