// bs:revert — optional: the block goes back to what it was before
// Use "block" (swap the block) OR "state" (boolean state goes back to false)
import { ItemStack, type Block, type BlockPermutation } from "@minecraft/server";
import { getHeldItem, getParams, getState, matchesEvent, register } from "../shared/utils";

const REVERT = "bs:revert";

interface RevertParams {
    block?: string; // e.g. "bs:stake"
    state?: string; // e.g. "bs:has_cane"
    on_break?: boolean; // player broke it: the previous one reappears (default true)
    requires_below?: string[]; // without one of these below, it reverts (requires minecraft:tick)
    tool?: string; // clicking with this item undoes it
    drop?: string; // item dropped when undone by the tool or by lack of support
    events?: string[]; // entity events (default ["bs:revert"])
}

// With "state", there is only something to undo when it is true
const isChanged = (block: Block, params: RevertParams): boolean =>
    !params.state || getState(block, params.state) === true;

function restore(block: Block, params: RevertParams, permutation: BlockPermutation): void {
    if (params.state) block.setPermutation(permutation.withState(params.state as any, false));
    else if (params.block) block.setType(params.block);
}

function revert(block: Block): void {
    const params = getParams<RevertParams>(block, REVERT);
    if (!params || !isChanged(block, params)) return;

    if (params.drop) block.dimension.spawnItem(new ItemStack(params.drop, 1), block.center());
    restore(block, params, block.permutation);
}

register(REVERT, {
    // The block has already turned into air here; what it drops comes from its loot table
    onPlayerBreak({ block, brokenBlockPermutation }, { params: raw }) {
        const params = raw as RevertParams;
        if (!(params.on_break ?? true)) return;
        if (params.state && brokenBlockPermutation.getState(params.state as any) !== true) return;
        restore(block, params, brokenBlockPermutation);
    },

    onPlayerInteract({ block, player }) {
        const params = getParams<RevertParams>(block, REVERT);
        if (player && params?.tool && getHeldItem(player)?.typeId === params.tool) revert(block);
    },

    onEntity({ block, name }) {
        const params = getParams<RevertParams>(block, REVERT);
        if (params && matchesEvent(params.events, name, "bs:revert")) revert(block);
    },

    onTick({ block }) {
        const params = getParams<RevertParams>(block, REVERT);
        if (!params?.requires_below) return;
        if (!params.requires_below.includes(block.below()?.typeId ?? "")) revert(block);
    },
});
