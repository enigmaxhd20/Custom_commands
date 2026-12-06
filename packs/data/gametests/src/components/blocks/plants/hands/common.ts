// Pieces shared by both hands. Uses the hand API of @minecraft/server 2.13.0.
import { GameMode, HandSlot, type Block, type Player } from '@minecraft/server';
import { FERTILIZERS, ID } from '../shared/ids';
import { canGrow } from '../shared/plant';
import { markUsed, takeOne } from '../shared/utils';
import { useFertilizer } from '../components/fertilizable';
import { harvestByPlayer } from '../components/fruiting';
import { boneMeal, STACKING } from '../components/stacking';

const BONE_MEAL = 'minecraft:bone_meal';

// Runs the action with the item of that hand and consumes it from the same hand
function consume(
  player: Player,
  hand: HandSlot,
  action: (creative: boolean) => boolean,
): void {
  const item = player.getItemInHandSlot(hand);
  const creative = player.getGameMode() === GameMode.Creative;
  if (!item || !action(creative)) return;
  markUsed(player);
  if (!creative) player.setItemInHandSlot(hand, takeOne(item));
}

export function harvestWith(
  block: Block,
  player: Player,
  hand: HandSlot,
): boolean {
  if (!harvestByPlayer(block, player, hand)) return false;
  markUsed(player);
  return true;
}

// What the item in this hand does on the plant. Returns false if it does nothing here.
export function useHandItem(
  block: Block,
  player: Player,
  hand: HandSlot,
): boolean {
  const itemId = player.getItemInHandSlot(hand)?.typeId;
  if (!itemId) return false;

  if (block.getComponent(ID.fertilizable) && FERTILIZERS.includes(itemId)) {
    // Fully grown: the fertilizer is not used up, the click harvests
    if (!canGrow(block)) harvestWith(block, player, hand);
    else
      consume(player, hand, (creative) =>
        useFertilizer(block, itemId, creative),
      );
    return true;
  }
  if (block.getComponent(STACKING) && itemId === BONE_MEAL) {
    consume(player, hand, () => boneMeal(block));
    return true;
  }
  const tool = (block.getComponent(ID.fruiting) as any)
    ?.customComponentParameters.params?.required_tool;
  if (itemId === tool) {
    harvestWith(block, player, hand);
    return true;
  }
  return false;
}
