// bs:growth — natural growth on random ticks
import type { Block } from "@minecraft/server";
import { ID } from "../shared/ids";
import { canDevelop, getStage, type GrowthParams } from "../shared/plant";
import { getLight, getParams, getState, isWater, randomInt, register, setStates } from "../shared/utils";

// Growth speed like vanilla crops: farmland, moisture and crowding
function farmlandSpeed(crop: Block, params: GrowthParams): number {
    const range = params.farmland_range!;
    let speed = 1;

    for (let x = -range; x <= range; x++) {
        for (let z = -range; z <= range; z++) {
            const soil = crop.offset({ x, y: -1, z });
            if (soil?.typeId !== "minecraft:farmland") continue;

            let value = params.farmland_speed ?? 1;
            if ((getState(soil, "moisturized_amount") ?? 0) > 0) value += params.moisture_speed ?? 2;
            if (x !== 0 || z !== 0) value *= params.neighbor_multiplier ?? 0.25;
            speed += value;
        }
    }

    const same = (b: Block | undefined) => b?.typeId === crop.typeId;
    const north = crop.north();
    const south = crop.south();
    const crowded =
        ((same(crop.west()) || same(crop.east())) && (same(north) || same(south))) ||
        [north?.west(), north?.east(), south?.west(), south?.east()].some(same);

    return crowded ? speed * (params.crowding_multiplier ?? 0.5) : speed;
}

function hasWaterNearby(block: Block, range: number): boolean {
    for (let x = -range; x <= range; x++) {
        for (let z = -range; z <= range; z++) {
            if (isWater(block.offset({ x, y: -1, z }))) return true;
        }
    }
    return false;
}

function shouldGrow(block: Block, params: GrowthParams): boolean {
    const bonus =
        params.water_range && hasWaterNearby(block, params.water_range) ? (params.water_multiplier ?? 1.5) : 1;

    if (params.farmland_range === undefined) return Math.random() < (params.chance ?? 0.2) * bonus;

    return randomInt(0, Math.floor(25 / (farmlandSpeed(block, params) * bonus))) === 0;
}

register(ID.growth, {
    onRandomTick({ block }) {
        const params = getParams<GrowthParams>(block, ID.growth);
        const stage = getStage(block);
        if (!params || stage === undefined || stage >= params.max_stage || !canDevelop(block)) return;

        const light = getLight(block);
        if (light !== undefined && light < (params.min_light ?? 0)) return;

        if (shouldGrow(block, params)) setStates(block, { [params.state]: stage + 1 });
    },
});
