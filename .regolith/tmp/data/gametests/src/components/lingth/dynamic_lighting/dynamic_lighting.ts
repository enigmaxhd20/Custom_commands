import {
  BlockPermutation,
  EquipmentSlot,
  system,
  world,
  type Block,
  type Dimension,
  type Player,
  type Vector3,
} from '@minecraft/server';
import lightConfig from './data/light_source.json'

// ---------------------------------------------------------------------------
// Config (loaded from light_sources.json at build time)
// ---------------------------------------------------------------------------

interface LightConfig {
  /** Max distance (in blocks) from the player's head where a light may be placed. */
  radius: number;
  /** Light levels lost per block of distance from the head. */
  falloffPerBlock: number;
  /** Held item id -> light level (1-15). */
  sources: Record<string, number>;
}

const config: Partial<LightConfig> = lightConfig;

const MAX_RADIUS = 8; // hard cap: the candidate list grows with radius^3
const RADIUS = Math.min(Math.max(Math.floor(config.radius ?? 5), 0), MAX_RADIUS);
const FALLOFF_PER_BLOCK = Math.max(config.falloffPerBlock ?? 1, 0);

const LIGHT_ITEMS: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  for (const [itemId, level] of Object.entries(config.sources ?? {})) {
    if (Number.isInteger(level) && level >= 1 && level <= 15) {
      map.set(itemId, level);
    }
  }
  return map;
})();

/** Light blocks are named `minecraft:light_block_<level>`. */
const LIGHT_BLOCK_PREFIX = 'minecraft:light_block';

const UPDATE_INTERVAL_TICKS = 2;
const MAINTENANCE_INTERVAL_TICKS = 20; // persist + orphan sweep
const STORAGE_KEY = 'dynamic_light:active_lights';
const ENABLED_PROPERTY = 'lightEnabled';

// ---------------------------------------------------------------------------
// Types & state
// ---------------------------------------------------------------------------

type BlockStates = Record<string, boolean | number | string>;

/** Snapshot of the block a light block replaced (air, or water with its exact depth). */
interface SavedBlock {
  typeId: string;
  states: BlockStates;
}

interface LightEntry {
  dimensionId: string;
  x: number;
  y: number;
  z: number;
  /** Effective light level of the placed block (already reduced by distance). */
  level: number;
  original: SavedBlock;
}

interface Offset {
  dx: number;
  dy: number;
  dz: number;
  distance: number;
}

/** playerId -> light block currently placed for that player. */
const activeLights = new Map<string, LightEntry>();

/** Light blocks that could not be removed yet (unloaded chunk, crash, /reload...). */
let orphans: LightEntry[] = [];

/** True when the persisted copy is out of date. */
let dirty = false;

// ---------------------------------------------------------------------------
// Candidate offsets
// ---------------------------------------------------------------------------

/**
 * Search order, relative to the player's head block:
 *   1. the head block itself, then straight up the column (raise the height first);
 *   2. everything else inside the radius, nearest first (ties prefer higher blocks).
 */
function buildOffsets(radius: number): Offset[] {
  const column: Offset[] = [];
  const rest: Offset[] = [];

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const distance = Math.hypot(dx, dy, dz);
        if (distance > radius) continue;

        const offset: Offset = { dx, dy, dz, distance };
        if (dx === 0 && dz === 0 && dy >= 0) column.push(offset);
        else rest.push(offset);
      }
    }
  }

  column.sort((a, b) => a.dy - b.dy);
  rest.sort((a, b) => a.distance - b.distance || b.dy - a.dy);
  return [...column, ...rest];
}

const OFFSETS: readonly Offset[] = buildOffsets(RADIUS);

// ---------------------------------------------------------------------------
// Toggle (per-player boolean dynamic property, enabled by default)
// ---------------------------------------------------------------------------

export function isLightEnabled(player: Player): boolean {
  const value = player.getDynamicProperty(ENABLED_PROPERTY);
  return typeof value === 'boolean' ? value : true;
}

export function setLightEnabled(player: Player, enabled: boolean): void {
  player.setDynamicProperty(ENABLED_PROPERTY, enabled);
  if (!enabled) release(player.id); // remove the light right away
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function samePos(a: Vector3, b: Vector3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function isLightBlock(block: Block): boolean {
  return block.typeId.startsWith(LIGHT_BLOCK_PREFIX);
}

function getBlockSafe(dimension: Dimension, pos: Vector3): Block | undefined {
  try {
    return dimension.getBlock(pos);
  } catch {
    return undefined; // unloaded chunk / out of bounds
  }
}

function capture(block: Block): SavedBlock {
  return { typeId: block.typeId, states: block.permutation.getAllStates() };
}

function isLightEntry(value: unknown): value is LightEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Partial<LightEntry>;
  const original = e.original;
  return (
    typeof e.dimensionId === 'string' &&
    typeof e.x === 'number' &&
    typeof e.y === 'number' &&
    typeof e.z === 'number' &&
    typeof e.level === 'number' &&
    original !== undefined &&
    typeof original.typeId === 'string' &&
    typeof original.states === 'object'
  );
}

/** Restores the original block. Returns false only if the position is not reachable right now. */
function restore(entry: LightEntry): boolean {
  try {
    const block = getBlockSafe(world.getDimension(entry.dimensionId), entry);
    if (!block) return false;

    // Only touch the block if it is still a light block (never erase player builds).
    if (isLightBlock(block)) {
      block.setPermutation(
        BlockPermutation.resolve(entry.original.typeId, entry.original.states),
      );
    }
    return true;
  } catch {
    return false;
  }
}

function release(playerId: string): void {
  const entry = activeLights.get(playerId);
  if (!entry) return;

  activeLights.delete(playerId);
  if (!restore(entry)) orphans.push(entry);
  dirty = true;
}

/** Highest light level between main hand and off hand (0 = none). */
function getHeldLightLevel(player: Player): number {
  const equippable = player.getComponent('minecraft:equippable');
  if (!equippable) return 0;

  let level = 0;
  for (const slot of [EquipmentSlot.Mainhand, EquipmentSlot.Offhand]) {
    const item = equippable.getEquipment(slot);
    if (item) level = Math.max(level, LIGHT_ITEMS.get(item.typeId) ?? 0);
  }
  return level;
}

/**
 * Walks OFFSETS from the player's head and returns the first usable block
 * (air, liquid, or the light block we already own) together with the
 * distance-reduced light level for that spot.
 */
function findPlacement(
  player: Player,
  baseLevel: number,
  prev: LightEntry | undefined,
): { block: Block; same: boolean; level: number } | undefined {
  const dimension = player.dimension;
  const head = player.getHeadLocation();
  const origin: Vector3 = {
    x: Math.floor(head.x),
    y: Math.floor(head.y),
    z: Math.floor(head.z),
  };

  for (const offset of OFFSETS) {
    const pos: Vector3 = {
      x: origin.x + offset.dx,
      y: origin.y + offset.dy,
      z: origin.z + offset.dz,
    };

    const block = getBlockSafe(dimension, pos);
    if (!block) continue;

    const same =
      prev !== undefined &&
      prev.dimensionId === dimension.id &&
      samePos(prev, pos);

    if (block.isAir || block.isLiquid || (same && isLightBlock(block))) {
      const level = Math.max(
        1,
        baseLevel - Math.floor(offset.distance * FALLOFF_PER_BLOCK),
      );
      return { block, same, level };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

function updatePlayerLight(player: Player): void {
  if (!player.isValid) return;

  if (!isLightEnabled(player)) {
    release(player.id);
    return;
  }

  const baseLevel = getHeldLightLevel(player);
  if (baseLevel === 0) {
    release(player.id);
    return;
  }

  const prev = activeLights.get(player.id);
  const placement = findPlacement(player, baseLevel, prev);
  if (!placement) {
    release(player.id);
    return;
  }

  const { block, same, level } = placement;
  const lightId = `${LIGHT_BLOCK_PREFIX}_${level}`;

  // Already correct: nothing to do.
  if (same && prev && prev.level === level && block.typeId === lightId) return;

  // If our light block is still there keep the original snapshot,
  // otherwise (e.g. water flowed back in) capture what is there now.
  const original =
    same && prev && isLightBlock(block) ? prev.original : capture(block);

  try {
    block.setType(lightId);
  } catch {
    return;
  }

  // Remove the old light only after the new one exists (avoids flicker).
  if (prev && !same && !restore(prev)) orphans.push(prev);

  activeLights.set(player.id, {
    dimensionId: player.dimension.id,
    x: block.x,
    y: block.y,
    z: block.z,
    level,
    original,
  });
  dirty = true;
}

// ---------------------------------------------------------------------------
// Persistence (cleans up light blocks left behind by /reload, crashes, etc.)
// ---------------------------------------------------------------------------

function loadPersisted(): void {
  const raw = world.getDynamicProperty(STORAGE_KEY);
  if (typeof raw !== 'string') return;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) orphans.push(...parsed.filter(isLightEntry));
  } catch {
    // corrupted data: ignore
  }
  dirty = true;
}

function persist(): void {
  if (!dirty) return;
  dirty = false;

  const all = [...activeLights.values(), ...orphans];
  world.setDynamicProperty(
    STORAGE_KEY,
    all.length > 0 ? JSON.stringify(all) : undefined,
  );
}

function sweepOrphans(): void {
  if (orphans.length === 0) return;

  const remaining = orphans.filter((entry) => !restore(entry));
  if (remaining.length !== orphans.length) dirty = true;
  orphans = remaining;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

world.afterEvents.worldLoad.subscribe(() => {
  loadPersisted();

  // Main loop: the light follows the player.
  system.runInterval(() => {
    for (const player of world.getAllPlayers()) updatePlayerLight(player);
  }, UPDATE_INTERVAL_TICKS);

  system.runInterval(() => {
    sweepOrphans();
    persist();
  }, MAINTENANCE_INTERVAL_TICKS);

  // Instant reaction when switching slots.
  world.afterEvents.playerHotbarSelectedSlotChange.subscribe(({ player }) => {
    updatePlayerLight(player);
  });

  // Joining the world and respawning.
  world.afterEvents.playerSpawn.subscribe(({ player }) => {
    updatePlayerLight(player);
  });

  // Leaving the world.
  world.afterEvents.playerLeave.subscribe(({ playerId }) => {
    release(playerId);
    persist();
  });
});
