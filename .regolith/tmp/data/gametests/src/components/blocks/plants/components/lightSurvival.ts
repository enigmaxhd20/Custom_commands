
import type { Block } from "@minecraft/server";
import { ID } from "../shared/ids";
import { destroyBlock, getLight, getParams, register } from "../shared/utils";

function check(block: Block): void {
    const params = getParams<{ break_at_light?: number }>(block, ID.lightSurvival);
    if (!params) return;
    const light = getLight(block);
    if (light !== undefined && light <= (params.break_at_light ?? 0)) destroyBlock(block);
}

register(ID.lightSurvival, {
    onTick({ block }) {
        check(block);
    },
    onRandomTick({ block }) {
        check(block);
    },
});
