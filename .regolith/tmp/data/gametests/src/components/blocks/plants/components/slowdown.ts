// bs:slowdown — slowness, jump and fall damping inside the plant (no game effects)
// Mobs are only affected in dimensions where this block has already run a "minecraft:tick"
import {
    system, world, EntityDamageCause, InputPermissionCategory,
    type Dimension, type Entity, type Player,
} from "@minecraft/server";
import { DEFAULT_IMMUNE, ID } from "../shared/ids";
import { getStage } from "../shared/plant";
import { getParams, isMovingHorizontally, register } from "../shared/utils";

interface SlowdownParams {
    min_stage?: number;
    factor?: number; // horizontal speed kept each tick (default 0.5)
    jump_factor?: number; // 0 = cannot jump (default), 1 = normal
    fall_factor?: number; // sets the fall speed cap like factor does (default: same as factor)
    max_fall_speed?: number; // fall speed cap in blocks per tick; takes priority over fall_factor
    fall_damage_factor?: number; // default 1 (normal damage)
    sprint_subtract_enabled?: boolean;
    sprint_subtract?: number; // default 0.02
    immune_types?: string[];
}

interface Settings {
    factor: number;
    jump: number;
    fallSpeed?: number; // fall speed cap in blocks per tick; undefined = falling is not slowed
    fallDamage: number;
    sprint: number;
}

const JUMP_SPEED = 0.2;
const GRAVITY = 0.08; // vertical speed lost each tick
const DRAG = 0.98; // vertical speed kept each tick
const MIN_FALL_SPEED = 0.02; // lower caps would make the entity hover
const STEP_GRACE = 4; // ticks without touching the speed after stepping up a block
const MOB_SCAN_INTERVAL = 2;

const contacts = new Map<string, { entity: Entity; rising?: boolean }>();
const dimensions = new Map<string, Dimension>();
const lastHeights = new Map<string, number>();
const stepUntil = new Map<string, number>();

// Fall speed cap in blocks per tick. The cap is enforced every tick while falling.
// The old rule (multiply the vertical speed each tick) only ran above a threshold, so with
// small factors it slowed one tick and let gravity speed up the next one: the fall stuttered.
// When only fall_factor is given, the cap is the speed the old rule settled at, so existing
// values keep roughly the same feel.
function getFallSpeed(params: SlowdownParams, factor: number): number | undefined {
    if (params.max_fall_speed !== undefined) return Math.max(params.max_fall_speed, MIN_FALL_SPEED);

    const keep = params.fall_factor ?? factor;
    if (keep >= 1) return undefined;
    return Math.max((keep * GRAVITY * DRAG) / (1 - DRAG * keep), MIN_FALL_SPEED);
}

// Read from the block every time: a destroyed plant stops acting right away
function getSettings(entity: Entity): Settings | undefined {
    try {
        let block = entity.dimension.getBlock(entity.location);
        // On farmland the feet are 1 pixel below the plant
        if (block && entity.location.y - Math.floor(entity.location.y) >= 0.9 && !block.getComponent(ID.slowdown)) {
            block = block.above();
        }
        if (!block) return undefined;

        const params = getParams<SlowdownParams>(block, ID.slowdown);
        if (!params || (params.immune_types ?? DEFAULT_IMMUNE).includes(entity.typeId)) return undefined;
        if ((getStage(block) ?? 0) < (params.min_stage ?? 0)) return undefined;

        const factor = params.factor ?? 0.5;
        return {
            factor,
            jump: params.jump_factor ?? 0,
            fallSpeed: getFallSpeed(params, factor),
            fallDamage: params.fall_damage_factor ?? 1,
            sprint: params.sprint_subtract_enabled ? (params.sprint_subtract ?? 0.02) : 0,
        };
    } catch {
        return undefined;
    }
}

// Jump, slowness and fall go in a single call so one doesn't cancel the other
function apply(contact: { entity: Entity; rising?: boolean }, s: Settings): void {
    const { entity } = contact;
    try {
        const v = entity.getVelocity();
        const rising = v.y > JUMP_SPEED;
        const started = rising && !contact.rising;
        contact.rising = rising;

        if ((entity as any).isFlying || (entity as any).isGliding) return;
        if (rising && !started && s.jump < 1) return;

        const cutJump = started && s.jump < 1;
        // Pushing the player while they step up a block makes the screen shake
        if (!cutJump && (stepUntil.get(entity.id) ?? 0) > system.currentTick) return;

        const subtract = (entity as any).isSprinting === true ? s.sprint : 0;
        const slow = (s.factor < 1 || subtract > 0) && isMovingHorizontally(v);

        // Falling faster than the cap. Entities standing on the ground still read a small
        // downward speed from gravity, so they are left alone.
        const cap = s.fallSpeed ?? Infinity;
        const falling = (entity as any).isOnGround !== true && v.y < -cap;
        if (!cutJump && !slow && !falling) return;

        let scale = 1;
        if (slow) {
            const speed = Math.hypot(v.x, v.z);
            scale = Math.max(speed * s.factor - subtract, 0) / speed;
        }
        entity.applyKnockback(
            { x: v.x * scale, z: v.z * scale },
            cutJump ? v.y * s.jump : falling ? -cap : v.y,
        );
    } catch (error) {
        console.warn(`[${ID.slowdown}] ${error}`);
    }
}

// Remembers when a player steps up a block (small rise while on the ground)
function noteStep(player: Player): void {
    const { y } = player.location;
    const last = lastHeights.get(player.id);
    lastHeights.set(player.id, y);
    if (last === undefined || !player.isOnGround) return;
    if (y - last > 0.02 && y - last <= 0.6) stepUntil.set(player.id, system.currentTick + STEP_GRACE);
}

function track(entity: Entity): void {
    if (!contacts.has(entity.id) && getSettings(entity)) contacts.set(entity.id, { entity });
}

system.runInterval(() => {
    for (const player of world.getAllPlayers()) {
        noteStep(player);
        track(player);
    }

    if (system.currentTick % MOB_SCAN_INTERVAL === 0) {
        for (const dimension of dimensions.values()) {
            dimension.getEntities({ excludeTypes: ["minecraft:player", ...DEFAULT_IMMUNE] }).forEach(track);
        }
    }

    for (const [id, contact] of contacts) {
        const settings = contact.entity.isValid ? getSettings(contact.entity) : undefined;
        if (!settings) {
            contacts.delete(id);
            continue;
        }
        apply(contact, settings);
    }
});

world.beforeEvents.playerLeave.subscribe(({ player }) => {
    contacts.delete(player.id);
    lastHeights.delete(player.id);
    stepUntil.delete(player.id);
});

// Undoes changes saved on the player by old versions of the script
world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
    if (!initialSpawn) return;
    player.getComponent("minecraft:movement")?.resetToDefaultValue();
    if (player.getDynamicProperty("bs:jump_locked") !== true) return;
    player.inputPermissions.setPermissionCategory(InputPermissionCategory.Jump, true);
    player.setDynamicProperty("bs:jump_locked", undefined);
});

// Cushions the fall (requires @minecraft/server 2.6.0 or newer)
(world.beforeEvents as any).entityHurt?.subscribe((event: any) => {
    if (event.damageSource.cause !== EntityDamageCause.fall) return;
    const settings = getSettings(event.hurtEntity);
    if (!settings || settings.fallDamage >= 1) return;
    if (settings.fallDamage <= 0) event.cancel = true;
    else event.damage *= settings.fallDamage;
});

register(ID.slowdown, {
    onTick({ dimension }) {
        dimensions.set(dimension.id, dimension);
    },
});
