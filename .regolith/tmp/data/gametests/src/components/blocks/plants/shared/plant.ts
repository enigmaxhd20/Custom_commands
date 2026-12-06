import type { Block } from "@minecraft/server";
import { ID } from "./ids";
import { getParams, getState } from "./utils";

export interface GrowthParams {
    state: string;
    max_stage: number;
    chance?: number;
    min_light?: number;

    farmland_range?: number;
    farmland_speed?: number;
    moisture_speed?: number;
    neighbor_multiplier?: number;
    crowding_multiplier?: number;

    water_range?: number;
    water_multiplier?: number;
}

// Current growth stage. undefined if the block has no bs:growth or the state is missing
export function getStage(block: Block): number | undefined {
    const growth = getParams<GrowthParams>(block, ID.growth);
    if (!growth) return undefined;
    const value = getState(block, growth.state);
    return typeof value === "number" ? value : undefined;
}

export function isExhausted(block: Block): boolean {
    const state = getParams<{ exhausted_state?: string }>(block, ID.fruiting)?.exhausted_state;
    return !!state && getState(block, state) === true;
}

export function hasSupport(block: Block): boolean {
    const required = getParams<{ block_above?: string }>(block, ID.support)?.block_above;
    return !required || block.above()?.typeId === required;
}

export const canDevelop = (block: Block): boolean => !isExhausted(block) && hasSupport(block);

// True while the plant can still advance a stage (not fully grown, not exhausted, supported)
export function canGrow(block: Block): boolean {
    const growth = getParams<GrowthParams>(block, ID.growth);
    const stage = getStage(block);
    return !!growth && stage !== undefined && stage < growth.max_stage && canDevelop(block);
}
