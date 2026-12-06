// bs:fruiting — harvesting, harvest limit and exhausted plant
import { world, ItemStack, type Block, type HandSlot, type Player } from "@minecraft/server";
import { ID } from "../shared/ids";
import { getStage, isExhausted, type GrowthParams } from "../shared/plant";
import { acceptsEntity, getParams, getState, matchesEvent, randomInt, register, setStates } from "../shared/utils";
import { onPlantInteract } from "../hands/router";

interface FruitingParams {
    item: string; // item dropped on harvest

    min: number | number[]; // drop range; a number only counts at the last stage, an array is per stage
    max: number | number[];
    harvested_stage: number; // stage the plant goes back to after a harvest
    pick_sound?: string;

    max_harvests?: number; // harvests before the plant is exhausted (needs harvest_state)
    harvest_state?: string; // int state that counts the harvests (default "harvest_state")
    exhausted_state?: string; // bool state set when the plant is exhausted
    dead_block?: string; // block it turns into when exhausted and there is no exhausted_state
    die_sound?: string;

    extra_item?: string;
    extra_chance?: number;
    xp_chance?: number;
    required_tool?: string; // item that must be in either hand to harvest by hand
    fortune_bonus?: boolean;

    events?: string[];
    entity_types?: string[];
    projectile_harvest?: boolean;
    touch_types?: string[];
    touch_chance?: number;
}

const atStage = (value: number | number[], stage: number, maxStage: number): number =>
    Array.isArray(value) ? (value[stage] ?? 0) : stage === maxStage ? value : 0;

// True when a harvest would do something now
export function canHarvest(block: Block): boolean {
    const params = getParams<FruitingParams>(block, ID.fruiting);
    const growth = getParams<GrowthParams>(block, ID.growth);
    const stage = getStage(block);
    if (!params || !growth || stage === undefined || isExhausted(block)) return false;
    return !params.required_tool && atStage(params.max, stage, growth.max_stage) > 0;
}

function harvest(block: Block, bonus = 0): boolean {
    const params = getParams<FruitingParams>(block, ID.fruiting);
    const growth = getParams<GrowthParams>(block, ID.growth);
    const stage = getStage(block);
    if (!params || !growth || stage === undefined || isExhausted(block)) return false;

    const max = atStage(params.max, stage, growth.max_stage);
    if (max <= 0) return false;

    // Every state the harvest writes must exist on the block
    const missing = [params.max_harvests ? (params.harvest_state ?? "harvest_state") : undefined, params.exhausted_state]
        .filter((name) => name !== undefined && getState(block, name) === undefined);
    if (missing.length > 0) {
        console.warn(`[${ID.fruiting}] ${block.typeId}: undeclared state: ${missing.join(", ")}`);
        return false;
    }

    const { dimension } = block;
    const location = block.center();
    const amount = randomInt(atStage(params.min, stage, growth.max_stage), max) + bonus;
    if (amount > 0) dimension.spawnItem(new ItemStack(params.item, amount), location);
    if (params.extra_item && Math.random() < (params.extra_chance ?? 0.25)) {
        dimension.spawnItem(new ItemStack(params.extra_item, 1), location);
    }
    if (params.xp_chance && Math.random() < params.xp_chance) dimension.spawnEntity("minecraft:xp_orb" as any, location);
    dimension.playSound(params.pick_sound ?? "block.sweet_berry_bush.pick", location);

    const states: Record<string, number | boolean> = { [growth.state]: params.harvested_stage };
    if (params.max_harvests) {
        const count = getState(block, params.harvest_state ?? "harvest_state") + 1;
        if (count < params.max_harvests) {
            states[params.harvest_state ?? "harvest_state"] = count;
        } else {
            if (params.die_sound) dimension.playSound(params.die_sound, location);
            if (!params.exhausted_state) {
                block.setType(params.dead_block ?? "minecraft:air");
                return true;
            }
            states[params.exhausted_state] = true;
        }
    }

    setStates(block, states);
    return true;
}

// Harvest with one hand. The required_tool and the fortune bonus come from that hand's item.
export function harvestByPlayer(block: Block, player: Player, hand: HandSlot): boolean {
    const params = getParams<FruitingParams>(block, ID.fruiting);
    if (!params) return false;

    const tool = player.getItemInHandSlot(hand);
    if (params.required_tool && tool?.typeId !== params.required_tool) return false;

    const fortune = params.fortune_bonus
        ? (tool?.getComponent("minecraft:enchantable")?.getEnchantment("fortune" as any)?.level ?? 0)
        : 0;
    return harvest(block, randomInt(0, fortune));
}

world.afterEvents.projectileHitBlock.subscribe((event) => {
    const { block } = event.getBlockHit();
    if (getParams<FruitingParams>(block, ID.fruiting)?.projectile_harvest) harvest(block);
});

register(ID.fruiting, {
    onPlayerInteract: (event) => onPlantInteract(event),

    onEntity({ block, name, entitySource }) {
        const params = getParams<FruitingParams>(block, ID.fruiting);
        if (!params || !matchesEvent(params.events, name, "bs:harvest")) return;
        if (acceptsEntity(params.entity_types, entitySource)) harvest(block);
    },

    onTick({ block, dimension }) {
        const params = getParams<FruitingParams>(block, ID.fruiting);
        const types = params?.touch_types;
        if (!params || !types || Math.random() >= (params.touch_chance ?? 0.1)) return;

        const touched = dimension
            .getEntitiesAtBlockLocation(block.location)
            .some((e) => e.isValid && types.includes(e.typeId));
        if (touched) harvest(block);
    },
});
