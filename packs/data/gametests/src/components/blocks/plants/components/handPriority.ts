// All hand interactions of the plants. They are handled here instead of in the components'
// onPlayerInteract, so these components don't make the block capture the main hand click.
// Needs `handSlot` (@minecraft/server beta).
import { system, world, EquipmentSlot, type Block, type Player } from "@minecraft/server";
import { FERTILIZERS, ID } from "../shared/ids";
import { canGrow } from "../shared/plant";
import { getEventHand, getHeldItem, markUsed, usedThisTick, type Hand } from "../shared/utils";
import { interact } from "./fertilizable";
import { canHarvest, harvestByPlayer, requiredTool } from "./fruiting";
import { useBoneMeal } from "./stacking";

const offhandSeen = new Map<string, number>();

function harvest(block: Block, player: Player, hand: Hand): void {
    if (block.isValid && !usedThisTick(player) && harvestByPlayer(block, player, hand)) markUsed(player);
}

world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    if (event.cancel) return;
    const { block, player } = event;
    const fertilizable = !!block.getComponent(ID.fertilizable);
    const fruiting = !!block.getComponent(ID.fruiting);
    const stacking = !!block.getComponent("bs:stacking");
    if (!fertilizable && !fruiting && !stacking) return;

    const hand: Hand = getEventHand(event) ?? EquipmentSlot.Mainhand;
    const main = getHeldItem(player, EquipmentSlot.Mainhand)?.typeId;
    const off = getHeldItem(player, EquipmentSlot.Offhand)?.typeId;
    // Sneaking with an item in the main hand skips the plant, as with any block
    if (player.isSneaking && main) return;

    const accepted = fertilizable ? FERTILIZERS : stacking ? ["minecraft:bone_meal"] : [];
    const tool = fruiting ? requiredTool(block) : undefined;
    const usable = (item: string | undefined) => !!item && (accepted.includes(item) || item === tool);

    // Uses the item of one hand on the plant
    const use = (slot: Hand, item: string) => {
        if (!block.isValid || !player.isValid) return;
        if (accepted.includes(item)) {
            if (fertilizable) interact(block, player, slot);
            else useBoneMeal(block, player, slot);
        } else harvest(block, player, slot);
    };

    const tick = system.currentTick;
    if (hand === EquipmentSlot.Offhand) {
        offhandSeen.set(player.id, tick);
        if (usable(off)) system.run(() => use(EquipmentSlot.Offhand, off!));
        return;
    }
    if (!event.isFirstEvent) return; // holding the button must not keep acting

    if (usable(main)) {
        // On a fully grown plant this click harvests: don't also use or place the item
        if (fertilizable && canHarvest(block) && !canGrow(block)) event.cancel = true;
        system.run(() => use(EquipmentSlot.Mainhand, main!));
        return;
    }

    const offUsable = usable(off) && !(fertilizable && accepted.includes(off!) && !canGrow(block));
    // The main hand picks the fruit
    if (!offUsable && fruiting && !tool && canHarvest(block)) {
        event.cancel = true;
        system.run(() => harvest(block, player, EquipmentSlot.Mainhand));
        return;
    }

    // Only the off hand has something to do: leave the click to the game. If it doesn't send
    // an off hand event, the script uses the item.
    if (!offUsable) return;
    system.run(() => {
        if ((offhandSeen.get(player.id) ?? -1) >= tick) return;
        console.warn("[hand] off hand event did not arrive; used the off hand item by script");
        use(EquipmentSlot.Offhand, off!);
    });
});

world.beforeEvents.playerLeave.subscribe(({ player }) => {
    offhandSeen.delete(player.id);
});
