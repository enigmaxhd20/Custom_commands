// bs:contact_damage — damage when moving inside the plant (requires minecraft:tick)
import { world, EntityDamageCause, EquipmentSlot, type Entity } from "@minecraft/server";
import { DEFAULT_IMMUNE, ID } from "../shared/ids";
import { getStage } from "../shared/plant";
import { getParams, isMovingHorizontally, register } from "../shared/utils";

interface DamageParams {
    damage?: number;
    min_stage?: number;
    sound?: string;
    immune_types?: string[];
    sneak_safe?: boolean;
    protective_items?: string[];
}

const lastPositions = new Map<string, { x: number; z: number }>();

function isMoving(entity: Entity): boolean {
    const { x, z } = entity.location;
    const last = lastPositions.get(entity.id);
    lastPositions.set(entity.id, { x, z });
    const v = entity.getVelocity();
    return (
        (entity as any).isSprinting === true ||
        isMovingHorizontally(v) ||
        (!!last && isMovingHorizontally({ x: x - last.x, y: 0, z: z - last.z }))
    );
}

function isProtected(entity: Entity, params: DamageParams): boolean {
    if (params.sneak_safe && entity.isSneaking) return true;
    const items = params.protective_items;
    if (!items) return false;
    const equippable = entity.getComponent("minecraft:equippable");
    return [EquipmentSlot.Legs, EquipmentSlot.Feet].some((slot) => {
        const item = equippable?.getEquipment(slot);
        return !!item && items.includes(item.typeId);
    });
}

world.beforeEvents.playerLeave.subscribe(({ player }) => {
    lastPositions.delete(player.id);
});

register(ID.contactDamage, {
    onTick({ block, dimension }) {
        const params = getParams<DamageParams>(block, ID.contactDamage);
        if (!params || (getStage(block) ?? 0) < (params.min_stage ?? 0)) return;
        const immune = params.immune_types ?? DEFAULT_IMMUNE;

        for (const entity of dimension.getEntitiesAtBlockLocation(block.location)) {
            if (!entity.isValid || immune.includes(entity.typeId)) continue;
            if (!isMoving(entity) || isProtected(entity, params)) continue;

            const hurt = entity.applyDamage(params.damage ?? 1, { cause: EntityDamageCause.contact });
            if (hurt && params.sound) dimension.playSound(params.sound, entity.location);
        }
    },
});
