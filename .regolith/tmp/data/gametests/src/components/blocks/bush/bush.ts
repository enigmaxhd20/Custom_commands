import {
  system,
  GameMode,
  EntityDamageCause,
  EquipmentSlot,
  ItemStack,
  Player,
  type Block,
  type Entity,
  type BlockCustomComponent,
  type BlockComponentPlayerInteractEvent,
  type BlockComponentRandomTickEvent,
  type BlockComponentTickEvent,
  type CustomComponentParameters,
} from '@minecraft/server';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BushGrowthParams {
  growth_state: string;
  max_growth: number;
  growth_chance?: number;
  min_light_level?: number;
  fertilize_amount?: number;
}

// Arrays are flat and indexed by growth stage (Bedrock limits params depth)
interface BushParams {
  growth_state: string;
  max_growth: number;
  harvested_growth: number;
  harvest_item: string;
  harvest_min: number[];
  harvest_max: number[];
  pick_sound?: string;
  min_growth_for_contact?: number;
  slowness_factor?: number;
  slowness_release_delay?: number;
  contact_damage?: number;
  damage_sound?: string;
  immune_types?: string[];
}

interface ContactEntry {
  entity: Entity;
  blockTypeId: string;
  stateName: string;
  minStage: number;
  factor: number;
  releaseDelay: number;
  exitedAt?: number;
}

// ---------------------------------------------------------------------------
// Constants & helpers
// ---------------------------------------------------------------------------

const BONE_MEAL = 'minecraft:bone_meal';
const DEFAULT_IMMUNE = ['minecraft:item', 'minecraft:xp_orb'];
const MOVE_THRESHOLD = 0.003;

const randomInt = (min: number, max: number): number =>
  min + Math.floor(Math.random() * (max - min + 1));

// State names come from JSON params, so they can't be typed statically
const getStage = (block: Block, state: string): number =>
  block.permutation.getState(state as any) as number;

const setStage = (block: Block, state: string, value: number): void => {
  block.setPermutation(block.permutation.withState(state as any, value));
};

// Returns undefined when the light level can't be read
const getLight = (block: Block): number | undefined => {
  try {
    return block.getLightLevel();
  } catch {
    return undefined;
  }
};

const isHoldingBoneMeal = (
  event: BlockComponentPlayerInteractEvent,
): boolean => {
  const held = event.player
    ?.getComponent('minecraft:equippable')
    ?.getEquipment(EquipmentSlot.Mainhand);
  return held?.typeId === BONE_MEAL;
};

// Scales horizontal velocity, vertical is untouched
// factor 1 = no change, 0 = fully stopped
function slowHorizontal(entity: Entity, factor: number): void {
  const v = entity.getVelocity();
  const dx = -v.x * (1 - factor);
  const dz = -v.z * (1 - factor);

  try {
    if (entity instanceof Player) {
      entity.applyKnockback({ x: dx, z: dz }, 0);
    } else {
      entity.applyImpulse({ x: dx, y: 0, z: dz });
    }
  } catch {
    // Entity can't be moved
  }
}

// ---------------------------------------------------------------------------
// Contact slowdown — registered by the block tick, applied every tick
// ---------------------------------------------------------------------------

const contacts = new Map<string, ContactEntry>();

system.runInterval(() => {
  const now = system.currentTick;

  for (const [id, contact] of contacts) {
    const entity = contact.entity;
    if (!entity.isValid) {
      contacts.delete(id);
      continue;
    }

    let block: Block | undefined;
    try {
      block = entity.dimension.getBlock(entity.location);
    } catch {
      block = undefined;
    }

    const insideBush =
      !!block &&
      block.typeId === contact.blockTypeId &&
      getStage(block, contact.stateName) >= contact.minStage;

    if (insideBush) {
      // Back inside (or moved to another bush): cancel the release countdown
      contact.exitedAt = undefined;
    } else {
      contact.exitedAt ??= now;

      // Release delay finished: stop the slowdown
      if (now - contact.exitedAt >= contact.releaseDelay) {
        contacts.delete(id);
        continue;
      }
    }

    slowHorizontal(entity, contact.factor);
  }
});

// ---------------------------------------------------------------------------
// bs:bush_growth — random tick growth + Bone Meal
// ---------------------------------------------------------------------------

const bushGrowthComponent: BlockCustomComponent = {
  onRandomTick(
    event: BlockComponentRandomTickEvent,
    args: CustomComponentParameters,
  ) {
    const { block } = event;
    const params = args.params as BushGrowthParams;

    const stage = getStage(block, params.growth_state);
    if (stage >= params.max_growth) return;

    if (Math.random() >= (params.growth_chance ?? 0.2)) return;

    const light = getLight(block);
    if (light !== undefined && light < (params.min_light_level ?? 0)) return;

    setStage(block, params.growth_state, stage + 1);
  },

  onPlayerInteract(
    event: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ) {
    const { block, player, dimension } = event;
    if (!player) return;

    const params = args.params as BushGrowthParams;
    const stage = getStage(block, params.growth_state);
    if (stage >= params.max_growth) return;

    const equippable = player.getComponent('minecraft:equippable');
    const held = equippable?.getEquipment(EquipmentSlot.Mainhand);
    if (!equippable || held?.typeId !== BONE_MEAL) return;

    const next = Math.min(
      stage + (params.fertilize_amount ?? 1),
      params.max_growth,
    );
    setStage(block, params.growth_state, next);

    dimension.spawnParticle('minecraft:crop_growth_emitter', block.center());
    dimension.playSound('item.bone_meal.use', block.center());

    if (player.getGameMode() !== GameMode.Creative) {
      if (held.amount > 1) {
        held.amount -= 1;
        equippable.setEquipment(EquipmentSlot.Mainhand, held);
      } else {
        equippable.setEquipment(EquipmentSlot.Mainhand, undefined);
      }
    }
  },
};

// ---------------------------------------------------------------------------
// bs:bush — harvest on interact + contact registration/damage
// ---------------------------------------------------------------------------

const bushComponent: BlockCustomComponent = {
  onPlayerInteract(
    event: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ) {
    const { block, player, dimension } = event;
    if (!player) return;

    const params = args.params as BushParams;
    const stage = getStage(block, params.growth_state);

    // Bone Meal grows the bush instead of harvesting it
    if (isHoldingBoneMeal(event) && stage < params.max_growth) return;

    const max = params.harvest_max[stage] ?? 0;
    if (max <= 0) return;

    const amount = randomInt(params.harvest_min[stage] ?? 0, max);
    if (amount > 0) {
      dimension.spawnItem(
        new ItemStack(params.harvest_item, amount),
        block.center(),
      );
    }

    setStage(block, params.growth_state, params.harvested_growth);
    dimension.playSound(
      params.pick_sound ?? 'block.sweet_berry_bush.pick',
      block.center(),
    );
  },

  onTick(event: BlockComponentTickEvent, args: CustomComponentParameters) {
    const { block, dimension } = event;
    const params = args.params as BushParams;

    const minStage = params.min_growth_for_contact ?? 1;
    const stage = getStage(block, params.growth_state);
    if (stage < minStage) return;

    const immune = new Set(params.immune_types ?? DEFAULT_IMMUNE);
    const factor = params.slowness_factor ?? 0.6;
    const releaseDelay = params.slowness_release_delay ?? 6;
    const damage = params.contact_damage ?? 0;

    for (const entity of dimension.getEntitiesAtBlockLocation(block.location)) {
      if (!entity.isValid || immune.has(entity.typeId)) continue;

      // Slowdown itself is applied every tick by the global loop
      contacts.set(entity.id, {
        entity,
        blockTypeId: block.typeId,
        stateName: params.growth_state,
        minStage,
        factor,
        releaseDelay,
        exitedAt: undefined,
      });

      if (damage > 0) {
        const v = entity.getVelocity();
        if (
          Math.abs(v.x) >= MOVE_THRESHOLD ||
          Math.abs(v.z) >= MOVE_THRESHOLD
        ) {
          const hurt = entity.applyDamage(damage, {
            cause: EntityDamageCause.contact,
          });
          if (hurt && params.damage_sound) {
            dimension.playSound(params.damage_sound, entity.location);
          }
        }
      }
    }
  },
};

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent(
    'bs:bush_growth',
    bushGrowthComponent,
  );
  blockComponentRegistry.registerCustomComponent('bs:bush', bushComponent);
});
