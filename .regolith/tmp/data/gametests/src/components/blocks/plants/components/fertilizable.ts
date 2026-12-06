// bs:fertilizable — bone meal / rapid fertilizer from either hand or a dispenser.
// On a fully grown plant the fertilizer is not used up: the click harvests instead.
import type { Block } from '@minecraft/server';
import { ID } from '../shared/ids';
import { canGrow, getStage, type GrowthParams } from '../shared/plant';
import {
  acceptsEntity,
  getParams,
  matchesEvent,
  playFertilizeEffects,
  randomInt,
  register,
  setStates,
} from '../shared/utils';
import { addDispenserTarget, watchDispensers } from '../shared/dispenser';
import { onPlantInteract } from '../hands/router';

interface FertilizableParams {
  amount?: number | number[]; // stages added per use (a number or [min, max])
  instant_in_creative?: boolean; // creative players grow the plant to its last stage in one use (default true)
  events?: string[]; // entity events that fertilize (default ["bs:fertilize"])
  entity_types?: string[];
}

const RAPID = 'minecraft:rapid_fertilizer';

// Returns true if the plant grew (the caller decides whether to consume the item)
function fertilize(block: Block, instant: boolean): boolean {
  const params = getParams<FertilizableParams>(block, ID.fertilizable);
  const growth = getParams<GrowthParams>(block, ID.growth);
  const stage = getStage(block);
  if (!params || !growth || stage === undefined || !canGrow(block))
    return false;

  const amount = params.amount ?? 1;
  const added = Array.isArray(amount)
    ? randomInt(amount[0], amount[1])
    : amount;
  setStates(block, {
    [growth.state]: instant
      ? growth.max_stage
      : Math.min(stage + added, growth.max_stage),
  });

  playFertilizeEffects(block);
  return true;
}

// Use by a player. In creative a single use fills the plant, unless the block opts out with false
export function useFertilizer(
  block: Block,
  itemId: string,
  creative: boolean,
): boolean {
  const instantCreative =
    getParams<FertilizableParams>(block, ID.fertilizable)
      ?.instant_in_creative ?? true;
  return fertilize(block, itemId === RAPID || (creative && instantCreative));
}

addDispenserTarget(ID.fertilizable, (plant, itemId) =>
  fertilize(plant, itemId === RAPID),
);

register(ID.fertilizable, {
  onPlayerInteract: (event) => onPlantInteract(event),

  onEntity({ block, name, entitySource }) {
    const params = getParams<FertilizableParams>(block, ID.fertilizable);
    if (!params || !matchesEvent(params.events, name, 'bs:fertilize')) return;
    if (acceptsEntity(params.entity_types, entitySource))
      fertilize(block, false);
  },

  onPlace({ block }) {
    watchDispensers(block);
  },

  onTick({ block }) {
    if (block.getComponent(ID.fertilizable)) watchDispensers(block);
  },
});
