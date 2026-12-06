// Turns the block's own click on or off according to what the player looking at it holds.
// On (state true): the block has bs:vanilla_hand, so the game uses and swings the main hand.
// Off: the click is left free, so the off hand can act.
import { system, world, HandSlot, type Block, type Player } from "@minecraft/server";
import { FERTILIZERS, ID } from "../shared/ids";
import { canGrow } from "../shared/plant";
import { getState, setStates } from "../shared/utils";
import { canHarvest } from "../components/fruiting";
import { STACKING } from "../components/stacking";

const STATE = "bs:vanilla_click";
const INTERVAL = 2;

function usable(block: Block, item: string | undefined): boolean {
    if (!item) return false;
    if (block.getComponent(ID.fertilizable) && FERTILIZERS.includes(item)) return canGrow(block) || canHarvest(block);
    return !!block.getComponent(STACKING) && item === "minecraft:bone_meal";
}

function wantsVanilla(block: Block, player: Player): boolean {
    const main = player.getItemInHandSlot(HandSlot.Mainhand)?.typeId;
    if (player.isSneaking && main) return false;
    if (usable(block, main)) return true;
    // The main hand has nothing to use: it keeps the click only to pick fruit, and gives it
    // up while the off hand item can still make the plant grow
    const off = player.getItemInHandSlot(HandSlot.Offhand)?.typeId;
    if (usable(block, off) && (canGrow(block) || !!block.getComponent(STACKING))) return false;
    return canHarvest(block);
}

system.runInterval(() => {
    const wanted = new Map<string, { block: Block; value: boolean }>();
    for (const player of world.getAllPlayers()) {
        try {
            const block = player.getBlockFromViewDirection({ maxDistance: 7 })?.block;
            if (!block || typeof getState(block, STATE) !== "boolean") continue;
            const key = `${block.dimension.id}:${block.x},${block.y},${block.z}`;
            // With several players on one plant, a free click wins
            const value = wantsVanilla(block, player) && (wanted.get(key)?.value ?? true);
            wanted.set(key, { block, value });
        } catch (error) {
            console.warn(`[hand] ${error}`);
        }
    }
    for (const { block, value } of wanted.values()) {
        if (getState(block, STATE) !== value) setStates(block, { [STATE]: value });
    }
}, INTERVAL);
