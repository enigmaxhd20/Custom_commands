import {
    BlockPermutation,
    EquipmentSlot,
    system,
    world,
    type Block,
    type Dimension,
    type Player,
    type Vector3,
} from "@minecraft/server";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Held item -> light level (1-15). Add more items here. */
const LIGHT_ITEMS: ReadonlyMap<string, number> = new Map([
    ["minecraft:torch", 14],
    ["minecraft:soul_torch", 10],
    ["minecraft:redstone_torch", 7],
    ["minecraft:lantern", 15],
    ["minecraft:soul_lantern", 10],
]);

/** Light blocks are named `minecraft:light_block_<level>`. */
const LIGHT_BLOCK_PREFIX = "minecraft:light_block";

const UPDATE_INTERVAL_TICKS = 2;
const MAINTENANCE_INTERVAL_TICKS = 20; // persist + orphan sweep
const STORAGE_KEY = "dynamic_light:active_lights";

// ---------------------------------------------------------------------------
// Types & state
// ---------------------------------------------------------------------------

type BlockStates = Record<string, boolean | number | string>;

/** Snapshot of the block a light block replaced (air, or water with its exact depth). */
interface SavedBlock {
    typeId: string;
    states: BlockStates;
}

interface LightEntry {
    dimensionId: string;
    x: number;
    y: number;
    z: number;
    level: number;
    original: SavedBlock;
}

/** playerId -> light block currently placed for that player. */
const activeLights = new Map<string, LightEntry>();

/** Light blocks that could not be removed yet (unloaded chunk, crash, /reload...). */
let orphans: LightEntry[] = [];

/** True when the persisted copy is out of date. */
let dirty = false;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function samePos(a: Vector3, b: Vector3): boolean {
    return a.x === b.x && a.y === b.y && a.z === b.z;
}

function isLightBlock(block: Block): boolean {
    return block.typeId.startsWith(LIGHT_BLOCK_PREFIX);
}

function getBlockSafe(dimension: Dimension, pos: Vector3): Block | undefined {
    try {
        return dimension.getBlock(pos);
    } catch {
        return undefined; // unloaded chunk / out of bounds
    }
}

function capture(block: Block): SavedBlock {
    return { typeId: block.typeId, states: block.permutation.getAllStates() };
}

function isLightEntry(value: unknown): value is LightEntry {
    if (typeof value !== "object" || value === null) return false;
    const e = value as Partial<LightEntry>;
    const original = e.original;
    return (
        typeof e.dimensionId === "string" &&
        typeof e.x === "number" &&
        typeof e.y === "number" &&
        typeof e.z === "number" &&
        typeof e.level === "number" &&
        original !== undefined &&
        typeof original.typeId === "string" &&
        typeof original.states === "object"
    );
}

/** Restores the original block. Returns false only if the position is not reachable right now. */
function restore(entry: LightEntry): boolean {
    try {
        const block = getBlockSafe(world.getDimension(entry.dimensionId), entry);
        if (!block) return false;

        // Only touch the block if it is still a light block (never erase player builds).
        if (isLightBlock(block)) {
            block.setPermutation(
                BlockPermutation.resolve(entry.original.typeId, entry.original.states),
            );
        }
        return true;
    } catch {
        return false;
    }
}

function release(playerId: string): void {
    const entry = activeLights.get(playerId);
    if (!entry) return;

    activeLights.delete(playerId);
    if (!restore(entry)) orphans.push(entry);
    dirty = true;
}

/** Highest light level between main hand and off hand (0 = none). */
function getHeldLightLevel(player: Player): number {
    const equippable = player.getComponent("minecraft:equippable");
    if (!equippable) return 0;

    let level = 0;
    for (const slot of [EquipmentSlot.Mainhand, EquipmentSlot.Offhand]) {
        const item = equippable.getEquipment(slot);
        if (item) level = Math.max(level, LIGHT_ITEMS.get(item.typeId) ?? 0);
    }
    return level;
}

/**
 * Picks the block that will hold the light: head position first, feet as a fallback.
 * Accepts air, liquid (underwater support) or the light block we already own.
 */
function findPlacement(
    player: Player,
    prev: LightEntry | undefined,
): { block: Block; same: boolean } | undefined {
    const dimension = player.dimension;
    const candidates = [player.getHeadLocation(), player.location].map(
        (p): Vector3 => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }),
    );

    for (const pos of candidates) {
        const block = getBlockSafe(dimension, pos);
        if (!block) continue;

        const same = prev !== undefined && prev.dimensionId === dimension.id && samePos(prev, pos);
        if (block.isAir || block.isLiquid || (same && isLightBlock(block))) {
            return { block, same };
        }
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

function updatePlayerLight(player: Player): void {
    if (!player.isValid) return;

    const level = getHeldLightLevel(player);
    if (level === 0) {
        release(player.id);
        return;
    }

    const prev = activeLights.get(player.id);
    const placement = findPlacement(player, prev);
    if (!placement) {
        release(player.id);
        return;
    }

    const { block, same } = placement;
    const lightId = `${LIGHT_BLOCK_PREFIX}_${level}`;

    // Already correct: nothing to do.
    if (same && prev && prev.level === level && block.typeId === lightId) return;

    // If our light block is still there keep the original snapshot,
    // otherwise (e.g. water flowed back in) capture what is there now.
    const original = same && prev && isLightBlock(block) ? prev.original : capture(block);

    try {
        block.setType(lightId);
    } catch {
        return;
    }

    // Remove the old light only after the new one exists (avoids flicker).
    if (prev && !same && !restore(prev)) orphans.push(prev);

    activeLights.set(player.id, {
        dimensionId: player.dimension.id,
        x: block.x,
        y: block.y,
        z: block.z,
        level,
        original,
    });
    dirty = true;
}

// ---------------------------------------------------------------------------
// Persistence (cleans up light blocks left behind by /reload, crashes, etc.)
// ---------------------------------------------------------------------------

function loadPersisted(): void {
    const raw = world.getDynamicProperty(STORAGE_KEY);
    if (typeof raw !== "string") return;

    try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) orphans.push(...parsed.filter(isLightEntry));
    } catch {
        // corrupted data: ignore
    }
    dirty = true;
}

function persist(): void {
    if (!dirty) return;
    dirty = false;

    const all = [...activeLights.values(), ...orphans];
    world.setDynamicProperty(STORAGE_KEY, all.length > 0 ? JSON.stringify(all) : undefined);
}

function sweepOrphans(): void {
    if (orphans.length === 0) return;

    const remaining = orphans.filter((entry) => !restore(entry));
    if (remaining.length !== orphans.length) dirty = true;
    orphans = remaining;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

world.afterEvents.worldLoad.subscribe(() => {
    loadPersisted();

    // Main loop: the light follows the player.
    system.runInterval(() => {
        for (const player of world.getAllPlayers()) updatePlayerLight(player);
    }, UPDATE_INTERVAL_TICKS);

    system.runInterval(() => {
        sweepOrphans();
        persist();
    }, MAINTENANCE_INTERVAL_TICKS);

    // Instant reaction when switching slots.
    world.afterEvents.playerHotbarSelectedSlotChange.subscribe(({ player }) => {
        updatePlayerLight(player);
    });

    // Joining the world and respawning.
    world.afterEvents.playerSpawn.subscribe(({ player }) => {
        updatePlayerLight(player);
    });

    // Leaving the world.
    world.afterEvents.playerLeave.subscribe(({ playerId }) => {
        release(playerId);
        persist();
    });
});
