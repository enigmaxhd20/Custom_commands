
import { BlockPermutation } from "@minecraft/server";
import { ID } from "../shared/ids";
import { getStage, isExhausted, type GrowthParams } from "../shared/plant";
import { getParams, randomInt, register } from "../shared/utils";

interface SpreadingParams {
    soil: string[];
    chance?: number;
    radius?: number;
    max_nearby?: number;
}

register(ID.spreading, {
    onRandomTick({ block }) {
        const params = getParams<SpreadingParams>(block, ID.spreading);
        const growth = getParams<GrowthParams>(block, ID.growth);
        if (!params || !growth || getStage(block) !== growth.max_stage || isExhausted(block)) return;
        if (Math.random() >= (params.chance ?? 0.05)) return;

        let nearby = 0;
        for (let x = -2; x <= 2; x++) {
            for (let z = -2; z <= 2; z++) {
                if (block.offset({ x, y: 0, z })?.typeId === block.typeId) nearby++;
            }
        }
        if (nearby > (params.max_nearby ?? 4)) return;

        const radius = params.radius ?? 1;
        const target = block.offset({ x: randomInt(-radius, radius), y: 0, z: randomInt(-radius, radius) });
        if (!target?.isAir || !params.soil.includes(target.below()?.typeId ?? "")) return;

        target.setPermutation(BlockPermutation.resolve(block.typeId));
    },
});
