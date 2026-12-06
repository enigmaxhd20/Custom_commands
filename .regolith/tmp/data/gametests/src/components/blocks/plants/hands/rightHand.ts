// Right hand (main hand): uses its own item, otherwise picks the fruit. Never reads the left hand.
import { HandSlot, type Block, type Player } from "@minecraft/server";
import { ID } from "../shared/ids";
import { harvestWith, useHandItem } from "./common";

// Returns false when the right hand did nothing
export function rightHand(block: Block, player: Player): boolean {
    if (useHandItem(block, player, HandSlot.Mainhand)) return true;
    return !!block.getComponent(ID.fruiting) && harvestWith(block, player, HandSlot.Mainhand);
}
