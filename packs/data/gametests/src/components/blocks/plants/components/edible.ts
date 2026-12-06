
import { world } from "@minecraft/server";
import { ID } from "../shared/ids";
import { getStage, type GrowthParams } from "../shared/plant";
import { acceptsEntity, destroyBlock, getParams, matchesEvent, register, setStates } from "../shared/utils";

interface EdibleParams {
    events?: string[];
    eater_types?: string[];
    amount?: number;
    destroy_at_zero?: boolean;
}

register(ID.edible, {
    onEntity({ block, name, entitySource }) {
        const params = getParams<EdibleParams>(block, ID.edible);
        const growth = getParams<GrowthParams>(block, ID.growth);
        const stage = getStage(block);
        if (!params || !growth || stage === undefined || !world.gameRules.mobGriefing) return;
        if (!matchesEvent(params.events, name, "bs:eat") || !acceptsEntity(params.eater_types, entitySource)) return;

        if (stage <= 0) {
            if (params.destroy_at_zero ?? true) destroyBlock(block);
            return;
        }
        setStates(block, { [growth.state]: Math.max(stage - (params.amount ?? 1), 0) });
        block.dimension.playSound("dig.grass", block.center());
    },
});
