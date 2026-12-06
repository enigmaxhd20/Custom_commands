// Left hand (off hand): only uses its own item
import { HandSlot, type Block, type Player } from "@minecraft/server";
import { useHandItem } from "./common";

export function leftHand(block: Block, player: Player): void {
    useHandItem(block, player, HandSlot.Offhand);
}
