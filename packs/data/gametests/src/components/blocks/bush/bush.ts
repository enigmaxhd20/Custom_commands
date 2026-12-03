import {
  system,
  world,
  GameMode,
  EntityDamageCause,
  EquipmentSlot,
  InputPermissionCategory,
  ItemStack,
  type Block,
  type Dimension,
  type Entity,
  type Player,
  type Vector3,
  type BlockCustomComponent,
  type BlockComponentEntityEvent,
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
  slowness_min_growth?: number;
  slowness_factor?: number;
  slowness_release_delay?: number;
  contact_damage?: number;
  damage_min_growth?: number;
  damage_sound?: string;
  immune_types?: string[];
  harvester_types?: string[]; // entities that harvest just by touching
  harvester_chance?: number;
  harvest_events?: string[]; // entity event names that harvest the bush
  disable_jump?: boolean; // false = jumping is not changed (default true)
  jump_factor?: number; // jump strength inside the bush: 0 = none, 1 = normal
}

// What the global loop needs to know about a block type that uses bs:bush
interface BushInfo {
  stateName: string;
  slowMinStage: number;
  factor: number;
  releaseDelay: number;
  jumpFactor: number;
}

interface ContactEntry {
  entity: Entity;
  factor: number;
  releaseDelay: number;
  jumpFactor: number;
  rising?: boolean;
  exitedAt?: number;
}

interface DispenserEntry {
  dimension: Dimension;
  location: Vector3;
  wasTriggered: boolean;
}

// ---------------------------------------------------------------------------
// Constants & helpers
// ---------------------------------------------------------------------------

const BONE_MEAL = 'minecraft:bone_meal';
const JUMP_LOCK = 'bs:jump_locked';
const DISPENSER = 'minecraft:dispenser';
const DEFAULT_IMMUNE = ['minecraft:item', 'minecraft:xp_orb'];
const DEFAULT_HARVEST_EVENTS = ['bs:harvest'];
const MOVE_THRESHOLD = 0.003;
const JUMP_SPEED = 0.2; // upward velocity that counts as a jump

// Indexed by the dispenser "facing_direction" block state
const FACING: Vector3[] = [
  { x: 0, y: -1, z: 0 }, // down
  { x: 0, y: 1, z: 0 }, // up
  { x: 0, y: 0, z: -1 }, // north
  { x: 0, y: 0, z: 1 }, // south
  { x: -1, y: 0, z: 0 }, // west
  { x: 1, y: 0, z: 0 }, // east
];

const randomInt = (min: number, max: number): number =>
  min + Math.floor(Math.random() * (max - min + 1));

// State names come from JSON params, so they can't be typed statically
const getStage = (block: Block, state: string): number =>
  block.permutation.getState(state as any) as number;

const setStage = (block: Block, state: string, value: number): void => {
  block.setPermutation(block.permutation.withState(state as any, value));
};

// Reads the JSON params of a custom component from any block
function getParams<T>(block: Block, componentId: string): T | undefined {
  const component = block.getComponent(componentId) as any;
  return component?.customComponentParameters.params as T | undefined;
}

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

// Scales horizontal velocity every tick and cuts the upward velocity on the tick
// a jump starts. Both go in one call so one doesn't overwrite the other.
function applyBushPhysics(contact: ContactEntry, inside: boolean): void {
  const { entity, factor, jumpFactor } = contact;
  try {
    const v = entity.getVelocity();
    const rising = v.y > JUMP_SPEED;
    const started = rising && !contact.rising;
    contact.rising = rising;

    if ((entity as any).isFlying) return;
    // After the cut, leave the rest of the ascent alone: reapplying a velocity
    // that wasn't updated yet could bring the jump back
    if (rising && !started && jumpFactor < 1) return;

    const cutJump = started && jumpFactor < 1;
    const slow =
      inside &&
      factor < 1 &&
      (Math.abs(v.x) >= MOVE_THRESHOLD || Math.abs(v.z) >= MOVE_THRESHOLD);
    if (!cutJump && !slow) return;

    const scale = slow ? factor : 1;
    entity.applyKnockback(
      { x: v.x * scale, z: v.z * scale },
      cutJump ? v.y * jumpFactor : v.y,
    );
  } catch (error) {
    console.warn(`[bs:bush] physics: ${error}`);
  }
}

// Undoes changes saved on players by older versions of this script
function restoreSpeed(entity: Entity): void {
  try {
    entity.getComponent('minecraft:movement')?.resetToDefaultValue();
  } catch {
    // Entity became unavailable
  }
}

function unlockOldJumpLock(player: Player): void {
  if (player.getDynamicProperty(JUMP_LOCK) !== true) return;

  player.inputPermissions.setPermissionCategory(
    InputPermissionCategory.Jump,
    true,
  );
  player.setDynamicProperty(JUMP_LOCK, undefined);
}

// ---------------------------------------------------------------------------
// Shared actions (player, entity, projectile and dispenser)
// ---------------------------------------------------------------------------

function harvest(block: Block, params: BushParams): boolean {
  const stage = getStage(block, params.growth_state);
  const max = params.harvest_max[stage] ?? 0;
  if (max <= 0) return false;

  const { dimension } = block;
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
  return true;
}

// Applies one Bone Meal. Returns false if the bush is already fully grown.
function fertilize(block: Block, params: BushGrowthParams): boolean {
  const stage = getStage(block, params.growth_state);
  if (stage >= params.max_growth) return false;

  const next = Math.min(
    stage + (params.fertilize_amount ?? 1),
    params.max_growth,
  );
  setStage(block, params.growth_state, next);

  const { dimension } = block;
  dimension.spawnParticle('minecraft:crop_growth_emitter', block.center());
  dimension.playSound('item.bone_meal.use', block.center());
  return true;
}

// ---------------------------------------------------------------------------
// Dispenser support
// ---------------------------------------------------------------------------

// Dispensers facing a bush. Filled by the block tick, checked every tick so
// that short redstone pulses are not missed.
const dispensers = new Map<string, DispenserEntry>();

function watchDispensers(bush: Block): void {
  FACING.forEach((dir, facing) => {
    // A dispenser on this side must face the opposite way to hit the bush
    const neighbor = bush.offset({ x: -dir.x, y: -dir.y, z: -dir.z });
    if (neighbor?.typeId !== DISPENSER) return;
    if (neighbor.permutation.getState('facing_direction') !== facing) return;

    const { x, y, z } = neighbor.location;
    const key = `${neighbor.dimension.id}:${x},${y},${z}`;
    if (dispensers.has(key)) return;

    dispensers.set(key, {
      dimension: neighbor.dimension,
      location: neighbor.location,
      wasTriggered: neighbor.permutation.getState('triggered_bit') === true,
    });
  });
}

// Uses one Bone Meal from the dispenser on the bush it is facing
function dispenseBoneMeal(dispenser: Block, bush: Block): void {
  const params = getParams<BushGrowthParams>(bush, 'bs:bush_growth');
  if (!params) return;

  const container = dispenser.getComponent('minecraft:inventory')?.container;
  if (!container) return;

  // Only act when the dispenser holds nothing but Bone Meal, otherwise the
  // game may have already fired another item on this same pulse
  let boneMealSlot: number | undefined;
  for (let slot = 0; slot < container.size; slot++) {
    const item = container.getItem(slot);
    if (!item) continue;
    if (item.typeId !== BONE_MEAL) return;
    boneMealSlot ??= slot;
  }
  if (boneMealSlot === undefined) return;

  if (!fertilize(bush, params)) return;

  const item = container.getItem(boneMealSlot)!;
  if (item.amount > 1) {
    item.amount -= 1;
    container.setItem(boneMealSlot, item);
  } else {
    container.setItem(boneMealSlot, undefined);
  }
}

system.runInterval(() => {
  for (const [key, entry] of dispensers) {
    try {
      const block = entry.dimension.getBlock(entry.location);
      if (block?.typeId !== DISPENSER) {
        dispensers.delete(key);
        continue;
      }

      const facing = block.permutation.getState('facing_direction') as number;
      const target = block.offset(FACING[facing]);
      if (!target?.getComponent('bs:bush_growth')) {
        dispensers.delete(key);
        continue;
      }

      const triggered = block.permutation.getState('triggered_bit') === true;
      if (triggered && !entry.wasTriggered) dispenseBoneMeal(block, target);
      entry.wasTriggered = triggered;
    } catch {
      // Chunk unloaded: the block tick registers it again later
      dispensers.delete(key);
    }
  }
});

// ---------------------------------------------------------------------------
// Projectile support
// ---------------------------------------------------------------------------

world.afterEvents.projectileHitBlock.subscribe((event) => {
  const { block } = event.getBlockHit();
  const params = getParams<BushParams>(block, 'bs:bush');
  if (params) harvest(block, params);
});

// ---------------------------------------------------------------------------
// Bush registry + contact slowdown
// ---------------------------------------------------------------------------

// Block type id -> bush settings. Filled by the block tick, so every bush type
// that has been loaded is known to the loop below.
const bushRegistry = new Map<string, BushInfo>();

// Entities currently slowed. Registered by the block tick, applied every tick.
const contacts = new Map<string, ContactEntry>();

function getBushAt(entity: Entity): BushInfo | undefined {
  try {
    const block = entity.dimension.getBlock(entity.location);
    if (!block) return undefined;

    const info = bushRegistry.get(block.typeId);
    if (!info) return undefined;

    // Bush block, but too young to slow anything down
    if (getStage(block, info.stateName) < info.slowMinStage) return undefined;

    return info;
  } catch {
    return undefined;
  }
}

system.runInterval(() => {
  const now = system.currentTick;

  for (const [id, contact] of contacts) {
    const entity = contact.entity;
    if (!entity.isValid) {
      contacts.delete(id);
      continue;
    }

    const bush = getBushAt(entity);

    if (bush) {
      // Still inside a bush (possibly another type): cancel the release countdown
      contact.exitedAt = undefined;
      contact.factor = bush.factor;
      contact.releaseDelay = bush.releaseDelay;
      contact.jumpFactor = bush.jumpFactor;
    } else {
      contact.exitedAt ??= now;

      // Only release once the delay has passed and it's still outside every bush
      if (now - contact.exitedAt >= contact.releaseDelay) {
        contacts.delete(id);
        continue;
      }
    }

    // Slows only while really inside; the jump rule lasts through the delay
    applyBushPhysics(contact, bush !== undefined);
  }
});

world.beforeEvents.playerLeave.subscribe(({ player }) => {
  contacts.delete(player.id);
  lastPositions.delete(player.id);
});

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  restoreSpeed(player);
  unlockOldJumpLock(player);
});

// Last position seen by the damage check, per entity
const lastPositions = new Map<string, { x: number; z: number }>();

// Walking, running or being pushed. Velocity alone isn't reliable for a
// sprinting player, so the sprint state and the position are checked too.
function isMovingInBush(entity: Entity): boolean {
  const { x, z } = entity.location;
  const last = lastPositions.get(entity.id);
  lastPositions.set(entity.id, { x, z });

  const v = entity.getVelocity();
  return (
    (entity as any).isSprinting === true ||
    Math.abs(v.x) >= MOVE_THRESHOLD ||
    Math.abs(v.z) >= MOVE_THRESHOLD ||
    (last !== undefined &&
      (Math.abs(x - last.x) >= MOVE_THRESHOLD ||
        Math.abs(z - last.z) >= MOVE_THRESHOLD))
  );
}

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
    const { block, player } = event;
    if (!player) return;

    const equippable = player.getComponent('minecraft:equippable');
    const held = equippable?.getEquipment(EquipmentSlot.Mainhand);
    if (!equippable || held?.typeId !== BONE_MEAL) return;

    if (!fertilize(block, args.params as BushGrowthParams)) return;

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
// bs:bush — harvest + contact slowdown/damage
// ---------------------------------------------------------------------------

const bushComponent: BlockCustomComponent = {
  onPlayerInteract(
    event: BlockComponentPlayerInteractEvent,
    args: CustomComponentParameters,
  ) {
    const { block, player } = event;
    if (!player) return;

    const params = args.params as BushParams;
    const stage = getStage(block, params.growth_state);

    // Bone Meal grows the bush instead of harvesting it
    if (isHoldingBoneMeal(event) && stage < params.max_growth) return;

    harvest(block, params);
  },

  // An entity fired an event on this block
  onEntity(
    event: BlockComponentEntityEvent,
    args: CustomComponentParameters,
  ) {
    const params = args.params as BushParams;
    const accepted = params.harvest_events ?? DEFAULT_HARVEST_EVENTS;
    if (!accepted.includes(event.name)) return;

    harvest(event.block, params);
  },

  onTick(event: BlockComponentTickEvent, args: CustomComponentParameters) {
    const { block, dimension } = event;
    const params = args.params as BushParams;

    watchDispensers(block);

    const slowMinStage = params.slowness_min_growth ?? 0;
    const damageMinStage = params.damage_min_growth ?? 0;
    const factor = params.slowness_factor ?? 0.5;
    const releaseDelay = params.slowness_release_delay ?? 6;
    const damage = params.contact_damage ?? 0;
    const jumpFactor =
      params.disable_jump === false ? 1 : (params.jump_factor ?? 0);

    // Make this block type known to the release check
    if (!bushRegistry.has(block.typeId)) {
      bushRegistry.set(block.typeId, {
        stateName: params.growth_state,
        slowMinStage,
        factor,
        releaseDelay,
        jumpFactor,
      });
    }

    const stage = getStage(block, params.growth_state);

    const harvesters = params.harvester_types;
    if (harvesters && Math.random() < (params.harvester_chance ?? 0.1)) {
      const found = dimension
        .getEntitiesAtBlockLocation(block.location)
        .some((e) => e.isValid && harvesters.includes(e.typeId));
      if (found) harvest(block, params);
    }

    const slows = stage >= slowMinStage;
    const hurts = damage > 0 && stage >= damageMinStage;
    if (!slows && !hurts) return;

    const immune = new Set(params.immune_types ?? DEFAULT_IMMUNE);

    for (const entity of dimension.getEntitiesAtBlockLocation(block.location)) {
      if (!entity.isValid || immune.has(entity.typeId)) continue;

      // Speed limit itself is applied every tick by the global loop
      if (slows) {
        const existing = contacts.get(entity.id);
        if (existing) {
          existing.exitedAt = undefined;
          existing.factor = factor;
          existing.releaseDelay = releaseDelay;
          existing.jumpFactor = jumpFactor;
        } else {
          contacts.set(entity.id, {
            entity,
            factor,
            releaseDelay,
            jumpFactor,
          });
        }
      }

      if (hurts && isMovingInBush(entity)) {
        const hurt = entity.applyDamage(damage, {
          cause: EntityDamageCause.contact,
        });
        if (hurt && params.damage_sound) {
          dimension.playSound(params.damage_sound, entity.location);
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
