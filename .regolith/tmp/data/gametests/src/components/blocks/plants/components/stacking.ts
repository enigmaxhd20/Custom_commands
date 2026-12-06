// bs:stacking — plants that grow upwards (sugar cane, bamboo), with dispenser support
import type { Block } from '@minecraft/server';
import { addDispenserTarget, watchDispensers } from '../shared/dispenser';
import {
  getParams,
  getState,
  isWater,
  playFertilizeEffects,
  randomInt,
  register,
  setStates,
} from '../shared/utils';
import { onPlantInteract } from '../hands/router';

export const STACKING = 'bs:stacking';

interface StackingParams {
  max_height: number; // total height, counting the base
  chance?: number; // per random tick (default 0.1)
  requires_water?: boolean; // water next to the soil
  bone_meal?: number[]; // [min, max] blocks; without this, bone meal and dispensers do nothing

  group?: string; // parts with the same group form the same plant (default: block id)
  grow_block?: string; // block placed in free space (default: the block itself)
  allowed?: string[]; // where grow_block can be placed (default ["minecraft:air"])
  replace_from?: string[]; // blocks that get swapped...
  replace_to?: string[]; // ...for the block at the same index in this list
  state_blocks?: string[]; // blocks that only change state
  state_name?: string; // boolean state that becomes true on them
  active_state?: string; // this block is only part of the plant while this state is true
}

// Parameters if the block is an active part of a plant
function partOf(
  block: Block | undefined,
): (StackingParams & { group: string }) | undefined {
  if (!block) return undefined;
  const params = getParams<StackingParams>(block, STACKING);
  if (
    !params ||
    (params.active_state && getState(block, params.active_state) !== true)
  )
    return undefined;
  return { ...params, group: params.group ?? block.typeId };
}

// Last part of the column going down (-1) or up (1)
function columnEnd(block: Block, group: string, direction: 1 | -1): Block {
  let current = block;
  for (let i = 0; i < 256; i++) {
    const next = current.offset({ x: 0, y: direction, z: 0 });
    if (partOf(next)?.group !== group) break;
    current = next!;
  }
  return current;
}

function hasWater(base: Block): boolean {
  const soil = base.below();
  return [soil?.north(), soil?.south(), soil?.east(), soil?.west()].some(
    isWater,
  );
}

// Never passes through or replaces blocks outside the lists
function occupy(
  target: Block,
  params: StackingParams,
  defaultBlock: string,
): boolean {
  const replaceIndex = params.replace_from?.indexOf(target.typeId) ?? -1;
  if (replaceIndex >= 0) {
    const to = params.replace_to?.[replaceIndex];
    if (!to) return false;
    target.setType(to);
    return true;
  }

  if (params.state_blocks?.includes(target.typeId)) {
    const state = params.state_name;
    if (!state || getState(target, state) !== false) return false; // not declared or already occupied
    setStates(target, { [state]: true });
    return true;
  }

  if (!(params.allowed ?? ['minecraft:air']).includes(target.typeId))
    return false;
  target.setType(params.grow_block ?? defaultBlock);
  return true;
}

// Grows one block on top. Returns false if it can't
export function growOne(block: Block): boolean {
  const part = partOf(block);
  if (!part) return false;

  const base = columnEnd(block, part.group, -1);
  const top = columnEnd(block, part.group, 1);
  const topParams = partOf(top)!;
  if (top.y - base.y + 1 >= topParams.max_height) return false;
  if (topParams.requires_water && !hasWater(base)) return false;

  const above = top.above();
  return !!above && occupy(above, topParams, top.typeId);
}

export function boneMeal(block: Block): boolean {
  const range = partOf(block)?.bone_meal;
  if (!range) return false;

  const amount = randomInt(range[0], range[1]);
  let grown = 0;
  while (grown < amount && growOne(block)) grown++;
  if (grown === 0) return false;

  playFertilizeEffects(block);
  return true;
}

addDispenserTarget(STACKING, (block) => boneMeal(block));

register(STACKING, {
  onRandomTick({ block }) {
    const part = partOf(block);
    if (!part || partOf(block.above())?.group === part.group) return; // only the top grows
    if (Math.random() < (part.chance ?? 0.1)) growOne(block);
  },

  onPlayerInteract: (event) => onPlantInteract(event),

  onPlace({ block }) {
    watchDispensers(block);
  },

  onTick({ block }) {
    if (block.getComponent(STACKING)) watchDispensers(block);
  },
});
