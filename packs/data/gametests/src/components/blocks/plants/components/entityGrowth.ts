// bs:entity_growth — an entity event sent to the block makes the plant grow
// Works with bs:growth (stages) and bs:stacking (height)
import { system } from '@minecraft/server';
import { ID } from '../shared/ids';
import { canGrow, getStage, type GrowthParams } from '../shared/plant';
import {
  acceptsEntity,
  getParams,
  locationKey,
  matchesEvent,
  playFertilizeEffects,
  randomInt,
  register,
  setStates,
} from '../shared/utils';
import { growOne, STACKING } from './stacking';

const ENTITY_GROWTH = 'bs:entity_growth';

interface EntityGrowthParams {
  events?: string[]; // events sent by the entity (default ["bs:grow"])
  entity_types?: string[]; // who can make it grow (default ["*"])
  amount?: number | number[]; // stages or blocks per event (a number or [min, max])
  chance?: number; // 0 to 1 (default 1)
  cooldown_seconds?: number; // per plant (default 0)
}

const readyAt = new Map<string, number>(); // plant -> tick when it can grow again

register(ENTITY_GROWTH, {
  onEntity({ block, name, entitySource }) {
    const params = getParams<EntityGrowthParams>(block, ENTITY_GROWTH);
    if (!params || !matchesEvent(params.events, name, 'bs:grow')) return;
    if (!acceptsEntity(params.entity_types, entitySource)) return;

    const key = locationKey(block);
    if ((readyAt.get(key) ?? 0) > system.currentTick) return;
    if (Math.random() >= (params.chance ?? 1)) return;

    const amount = params.amount ?? 1;
    const added = Array.isArray(amount)
      ? randomInt(amount[0], amount[1])
      : amount;

    const growth = getParams<GrowthParams>(block, ID.growth);
    const stage = getStage(block);
    if (growth && stage !== undefined) {
      if (!canGrow(block) || added <= 0) return;
      setStates(block, {
        [growth.state]: Math.min(stage + added, growth.max_stage),
      });
    } else if (block.getComponent(STACKING)) {
      let grown = 0;
      while (grown < added && growOne(block)) grown++;
      if (grown === 0) return;
    } else return;

    if (params.cooldown_seconds)
      readyAt.set(key, system.currentTick + params.cooldown_seconds * 20);
    playFertilizeEffects(block);
  },
});
