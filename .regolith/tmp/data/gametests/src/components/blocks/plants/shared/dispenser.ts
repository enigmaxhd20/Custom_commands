import { system, world, type Block, type Dimension, type Vector3 } from "@minecraft/server";
import { FERTILIZERS } from "./ids";
import { locationKey, onChunkUnload, takeOne } from "./utils";

// Returns true if the item was used (and should be consumed)
type DispenseAction = (target: Block, itemId: string) => boolean;

const DISPENSER = "minecraft:dispenser";

// Direction the dispenser faces, indexed by its "facing_direction" state
const FACING: Vector3[] = [
    { x: 0, y: -1, z: 0 },
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0, z: 1 },
    { x: -1, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
];

const targets = new Map<string, DispenseAction>();
const dispensers = new Map<string, { dimension: Dimension; location: Vector3; wasTriggered: boolean }>();

// A block with this component can be fed by a dispenser pointing at it
export function addDispenserTarget(componentId: string, action: DispenseAction): void {
    targets.set(componentId, action);
}

const actionFor = (block: Block): DispenseAction | undefined =>
    [...targets].find(([id]) => block.getComponent(id))?.[1];

// Starts watching any dispenser that points at the target block
export function watchDispensers(target: Block): void {
    FACING.forEach((dir, facing) => {
        const neighbor = target.offset({ x: -dir.x, y: -dir.y, z: -dir.z });
        if (neighbor?.typeId !== DISPENSER) return;
        if (neighbor.permutation.getState("facing_direction") !== facing) return;

        const key = locationKey(neighbor);
        if (dispensers.has(key)) return;

        dispensers.set(key, {
            dimension: neighbor.dimension,
            location: neighbor.location,
            wasTriggered: neighbor.permutation.getState("triggered_bit") === true,
        });
    });
}

// Only acts when every item in the dispenser is a fertilizer, so it never fires
// (or eats) anything else. The first fertilizer found is the one used.
function dispense(dispenser: Block, target: Block, action: DispenseAction): void {
    const container = dispenser.getComponent("minecraft:inventory")?.container;
    if (!container) return;

    let slotFound: number | undefined;
    for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        if (!item) continue;
        if (!FERTILIZERS.includes(item.typeId)) return;
        slotFound ??= slot;
    }
    if (slotFound === undefined) return;

    const item = container.getItem(slotFound)!;
    if (action(target, item.typeId)) container.setItem(slotFound, takeOne(item));
}

onChunkUnload((isInside) => {
    for (const [key, entry] of dispensers) {
        if (isInside(entry.dimension.id, entry.location)) dispensers.delete(key);
    }
});

// Fires on the rising edge of the dispenser's "triggered_bit"
system.runInterval(() => {
    for (const [key, entry] of dispensers) {
        try {
            const block = entry.dimension.getBlock(entry.location);
            const facing = block?.typeId === DISPENSER ? (block.permutation.getState("facing_direction") as number) : undefined;
            const target = facing === undefined ? undefined : block!.offset(FACING[facing]);
            const action = target && actionFor(target);
            if (!block || !target || !action) {
                dispensers.delete(key);
                continue;
            }

            const triggered = block.permutation.getState("triggered_bit") === true;
            if (triggered && !entry.wasTriggered) dispense(block, target, action);
            entry.wasTriggered = triggered;
        } catch {
            dispensers.delete(key);
        }
    }
});

// A dispenser placed after the plant also gets watched
world.afterEvents.playerPlaceBlock.subscribe(({ block }) => {
    if (block.typeId !== DISPENSER) return;
    const target = block.offset(FACING[block.permutation.getState("facing_direction") as number]);
    if (target && actionFor(target)) watchDispensers(target);
});
