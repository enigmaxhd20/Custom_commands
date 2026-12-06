
import { system } from "@minecraft/server";
import { ID } from "../shared/ids";
import { hasSupport } from "../shared/plant";
import { getParams, locationKey, onChunkUnload, register } from "../shared/utils";

interface SupportParams {
    block_above?: string;
    die_after_seconds?: number;
    dead_block?: string;
}

interface Missing {
    since: number;
    seen: number;
    dimensionId: string;
    location: { x: number; z: number };
}

const missing = new Map<string, Missing>();
const RESET_TICKS = 200; 


const hasUnloadEvent = onChunkUnload((isInside) => {
    for (const [key, entry] of missing) {
        if (isInside(entry.dimensionId, entry.location)) missing.delete(key);
    }
});

register(ID.support, {
    onPlace({ block }) {
        missing.delete(locationKey(block));
    },

    onTick({ block }) {
        const params = getParams<SupportParams>(block, ID.support);
        if (!params || params.die_after_seconds === undefined) return;

        const key = locationKey(block);
        if (hasSupport(block)) {
            missing.delete(key);
            return;
        }

        const now = system.currentTick;
        let entry = missing.get(key);
        if (!entry || (!hasUnloadEvent && now - entry.seen > RESET_TICKS)) {
            entry = { since: now, seen: now, dimensionId: block.dimension.id, location: block.location };
            missing.set(key, entry);
        }
        entry.seen = now;
        if (now - entry.since < params.die_after_seconds * 20) return;

        missing.delete(key);
        block.setType(params.dead_block ?? "minecraft:air");
    },
});
