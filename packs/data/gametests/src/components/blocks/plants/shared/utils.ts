import {
    system, world, EquipmentSlot,
    type Block, type BlockCustomComponent, type Entity, type ItemStack, type Player, type Vector3,
} from "@minecraft/server";

export type Hand = EquipmentSlot.Mainhand | EquipmentSlot.Offhand;

// Registers a custom block component as soon as the registry opens
export function register(id: string, component: BlockCustomComponent): void {
    system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
        blockComponentRegistry.registerCustomComponent(id, component);
    });
}

// Calls the callback when a chunk unloads, with an "is it inside?" test.
// The chunkUnload event only exists in beta/preview API versions for now. Where it
// doesn't exist, this returns false and the components fall back to the old method.
export function onChunkUnload(
    callback: (isInside: (dimensionId: string, location: { x: number; z: number }) => boolean) => void
): boolean {
    const signal = (world.afterEvents as any).chunkUnload;
    if (!signal) return false;

    signal.subscribe(({ dimension, chunkX, chunkZ }: any) => {
        callback(
            (dimensionId, { x, z }) =>
                dimensionId === dimension.id && Math.floor(x / 16) === chunkX && Math.floor(z / 16) === chunkZ
        );
    });
    return true;
}

// Parameters from the block JSON. undefined if the block doesn't have (or no longer has) the component
export function getParams<T>(block: Block, componentId: string): T | undefined {
    const component = block.getComponent(componentId) as any;
    if (!component) return undefined;
    return (component.customComponentParameters.params ?? {}) as T;
}

export const getState = (block: Block, name: string): any => block.permutation.getState(name as any);

// Changes several states at once
export function setStates(block: Block, states: Record<string, number | boolean>): void {
    let permutation: any = block.permutation;
    for (const [name, value] of Object.entries(states)) permutation = permutation.withState(name, value);
    block.setPermutation(permutation);
}

export const randomInt = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min + 1));

// Breaks the block, dropping its loot
export function destroyBlock(block: Block): void {
    const { x, y, z } = block.location;
    block.dimension.runCommand(`setblock ${x} ${y} ${z} air destroy`);
}

export function getLight(block: Block): number | undefined {
    try {
        return block.getLightLevel();
    } catch {
        return undefined;
    }
}

// Item in one hand (main hand by default)
export function getHeldItem(entity: Entity, slot: Hand = EquipmentSlot.Mainhand): ItemStack | undefined {
    return entity.getComponent("minecraft:equippable")?.getEquipment(slot);
}

// Entity events can target any entity type with "*" (the default)
export function acceptsEntity(types: string[] | undefined, source: Entity | undefined): boolean {
    const list = types ?? ["*"];
    return list.includes("*") || (!!source && list.includes(source.typeId));
}

export const matchesEvent = (events: string[] | undefined, name: string, fallback: string): boolean =>
    (events ?? [fallback]).includes(name);

export const isWater = (block: Block | undefined): boolean =>
    block?.typeId === "minecraft:water" || block?.typeId === "minecraft:flowing_water";

export const isMovingHorizontally = ({ x, z }: Vector3): boolean => Math.abs(x) >= 0.003 || Math.abs(z) >= 0.003;

export const locationKey = (block: Block): string => `${block.dimension.id}:${block.x},${block.y},${block.z}`;

// Stack minus one. undefined when the stack was a single item (the slot becomes empty)
export function takeOne(item: ItemStack): ItemStack | undefined {
    if (item.amount <= 1) return undefined;
    item.amount--;
    return item;
}

// One item use per player per tick. A single click can fire the interaction event for both
// hands, and only one of them may act.
const lastUse = new Map<string, number>();

export const usedThisTick = (player: Player): boolean => lastUse.get(player.id) === system.currentTick;
export const markUsed = (player: Player): void => void lastUse.set(player.id, system.currentTick);

world.beforeEvents.playerLeave.subscribe(({ player }) => {
    lastUse.delete(player.id);
});

export function playFertilizeEffects(block: Block): void {
    const location = block.center();
    block.dimension.spawnParticle("minecraft:crop_growth_emitter", location);
    block.dimension.playSound("item.bone_meal.use", location);
}
