import {
  system,
  world,
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
  Block,
  Player,
  Vector3,
  type BlockCustomComponent,
} from '@minecraft/server';

// ---------- types ----------

type BlockStateValue = boolean | number | string;
type Card = 'north' | 'south' | 'east' | 'west';

interface DoorToggleParams {
  block_state: string;
  enable_sound: string;
  disable_sound: string;
  hinge_state?: string;
  disable_hand?: boolean;
  parts?: number;
}

interface RedstoneStateParams {
  state: string;
  /** One state per part (index = minecraft:multi_block_part). Single blocks use [0]. */
  powered_states: string[];
  onValue: BlockStateValue;
  offValue: BlockStateValue;
  threshold?: number;
  invert?: boolean;
  multiblock?: boolean;
  parts?: number;
  enableSound?: string;
  disableSound?: string;
}

const PART = 'minecraft:multi_block_part';
const CARDINAL = 'minecraft:cardinal_direction';
const CARDS: readonly Card[] = ['north', 'south', 'east', 'west'];

const STEP: Record<Card, [number, number]> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};
const CW: Record<Card, Card> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};
const CCW: Record<Card, Card> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};

// ---------- door orientation ----------
//
// Must match the block JSON (single "door" bone, panel on the model's north
// edge, rotated by minecraft:transformation):
//   - closed: the panel lies on the edge named by minecraft:cardinal_direction
//   - opening swings the panel to the hinge side:
//       hinge left  (bs:hinge_right = false) → CCW side of the cardinal
//       hinge right (bs:hinge_right = true)  → CW side of the cardinal
//   - the hinge sits in the corner between the closed edge and that side.

interface DoorOrientation {
  /** Edge the panel lies on while closed. */
  closed: Card;
  /** Edge the panel lies on while open (= hinge side). */
  open: Card;
  /** Side where the hinge is. */
  hingeSide: Card;
  /** Side opposite to the hinge. */
  latchSide: Card;
}

function hingeSideOf(cardinal: Card, hingeRight: boolean): Card {
  return hingeRight ? CW[cardinal] : CCW[cardinal];
}

function doorOrientation(cardinal: Card, hingeRight: boolean): DoorOrientation {
  const hingeSide = hingeSideOf(cardinal, hingeRight);
  return {
    closed: cardinal,
    open: hingeSide,
    hingeSide,
    latchSide: hingeSideOf(cardinal, !hingeRight),
  };
}

/** Edge the panel currently occupies, for any open/hinge combination. */
function panelSide(cardinal: Card, open: boolean, hingeRight: boolean): Card {
  const o = doorOrientation(cardinal, hingeRight);
  return open ? o.open : o.closed;
}

function readCardinal(value: unknown): Card {
  check(
    CARDS.includes(value as Card),
    `invalid ${CARDINAL}: ${String(value)} (is minecraft:placement_direction enabled?)`,
  );
  return value as Card;
}

// ---------- error system ----------

/** Expected failure with a readable message (bad params, missing state, etc.). */
class ComponentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComponentError';
  }
}

/** Throws a ComponentError when the condition is false. */
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ComponentError(message);
}

const REPORT_COOLDOWN_TICKS = 100; // same error at most once every 5 s
const lastReport = new Map<string, number>();

function describeBlock(block: Block | undefined): string {
  if (!block) return 'unknown location';
  try {
    const { x, y, z } = block.location;
    return `${block.typeId} @ ${block.dimension.id} ${x} ${y} ${z}`;
  } catch {
    return 'invalid block';
  }
}

function reportError(
  component: string,
  hook: string,
  error: unknown,
  block?: Block,
): void {
  const message = error instanceof Error ? error.message : String(error);
  const key = `${component}|${hook}|${message}`;
  const now = system.currentTick;
  const last = lastReport.get(key);
  if (last !== undefined && now - last < REPORT_COOLDOWN_TICKS) return;
  lastReport.set(key, now);

  const where = describeBlock(block);
  if (debugMode === 'chat') {
    try {
      world.sendMessage(`§c[${component}] ${hook}: ${message}`);
    } catch {
      // ignore
    }
  }
  if (error instanceof ComponentError) {
    console.error(`[${component}] ${hook} failed (${where}): ${message}`);
  } else {
    const stack =
      error instanceof Error && error.stack ? `\n${error.stack}` : '';
    console.error(
      `[${component}] ${hook} crashed (${where}): ${message}${stack}`,
    );
  }
}

/** Wraps a component hook so any failure is reported instead of failing silently. */
function guard<A extends unknown[]>(
  component: string,
  hook: string,
  fn: (...args: A) => void,
): (...args: A) => void {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (error) {
      const event = args[0] as { block?: Block } | undefined;
      reportError(component, hook, error, event?.block);
    }
  };
}

// ---------- debug system ----------
//
// Toggle in game (persists in the world):
//   /bs:doordebug [off|log|chat|list] → custom command (runs the script event below)
//   /scriptevent bs:door_debug        → toggle off/log
//   /scriptevent bs:door_debug log    → Content Log only
//   /scriptevent bs:door_debug chat   → Content Log + chat
//   /scriptevent bs:door_debug off    → disable
//   /scriptevent bs:door_debug list   → tracked doors count

type DebugMode = 'off' | 'log' | 'chat';
const DEBUG_EVENT = 'bs:door_debug';
const DEBUG_COMMAND = 'bs:doordebug';
const DEBUG_ENUM = 'bs:door_debug_mode';
const DEBUG_PROPERTY = 'bs:door_debug_mode';
let debugMode: DebugMode = 'off';

function isDebugMode(v: unknown): v is DebugMode {
  return v === 'off' || v === 'log' || v === 'chat';
}

function debug(message: string): void {
  if (debugMode === 'off') return;
  const line = `[door-debug t${system.currentTick}] ${message}`;
  console.warn(line);
  if (debugMode === 'chat') {
    try {
      world.sendMessage(`§7${line}`);
    } catch {
      // chat not available in this context
    }
  }
}

/** Compact snapshot of the given states on every part. */
function dumpParts(parts: Block[], names: string[]): string {
  return parts
    .map((p) => {
      if (!p.isValid) return `p?{invalid}`;
      const vals = names.map(
        (n) => `${n.replace(/^bs:/, '')}=${String(getState(p, n))}`,
      );
      return `p${partIndex(p)}{${vals.join(',')}}`;
    })
    .join(' ');
}

// ---------- state helpers ----------

function getState(block: Block, name: string): BlockStateValue | undefined {
  return block.permutation.getState(name as never) as unknown as
    | BlockStateValue
    | undefined;
}

function requireState(block: Block, name: string): BlockStateValue {
  const value = getState(block, name);
  check(
    value !== undefined,
    `state "${name}" does not exist on ${block.typeId}`,
  );
  return value;
}

function partIndex(block: Block): number {
  const v = getState(block, PART);
  return typeof v === 'number' ? v : 0;
}

/** All parts of the multi-block in part-index order. */
function getParts(origin: Block, parts: number): Block[] {
  if (parts <= 1) return [origin]; // single block (trapdoor, gate...)
  const native = (origin as Block & { getParts?: () => Block[] }).getParts;
  if (typeof native === 'function') {
    try {
      const list = native.call(origin);
      if (list.length > 0) return list;
    } catch {
      // fall back to manual lookup
    }
  }

  const { x, y, z } = origin.location;
  const baseY = y - partIndex(origin);
  const out: Block[] = [];
  for (let i = 0; i < parts; i++) {
    const b = origin.dimension.getBlock({ x, y: baseY + i, z });
    if (b?.typeId === origin.typeId) out.push(b);
  }
  check(out.length > 0, 'no multi-block parts found');
  return out;
}

/**
 * Applies ALL given states to EVERY part in one setPermutation per part,
 * then verifies the parts ended up equal (multi-block requirement).
 */
function setStatesOnParts(
  parts: Block[],
  states: Record<string, BlockStateValue>,
): boolean {
  let changed = false;

  for (const part of parts) {
    let perm = part.permutation;
    let partChanged = false;

    for (const [name, value] of Object.entries(states)) {
      const cur = perm.getState(name as never) as unknown;
      check(
        cur !== undefined,
        `state "${name}" does not exist on ${part.typeId}`,
      );
      if (cur === value) continue;
      perm = perm.withState(name as never, value as never);
      partChanged = true;
    }

    if (partChanged) {
      debug(
        `set part ${partIndex(part)} y=${part.location.y} → ${JSON.stringify(states)}`,
      );
      part.setPermutation(perm);
      changed = true;
    }
  }

  // Verify every part really received the new values
  for (const part of parts) {
    check(
      part.isValid,
      `part at y=${part.location.y} became invalid (multi-block broke?)`,
    );
    for (const [name, value] of Object.entries(states)) {
      const cur = getState(part, name);
      check(
        cur === value,
        `state "${name}" is ${String(cur)} on part ${partIndex(part)}, expected ${String(value)}`,
      );
    }
  }

  return changed;
}

// ---------- vanilla hinge logic ----------

function isSolid(b: Block | undefined): boolean {
  if (!b || b.isAir || b.isLiquid) return false;
  return (b as Block & { isSolid?: boolean }).isSolid ?? true;
}

/** Lower part of a door of the same type with the same cardinal direction. */
function isMatchingLowerDoor(
  b: Block | undefined,
  typeId: string,
  cardinal: Card,
): boolean {
  return (
    b?.typeId === typeId &&
    partIndex(b) === 0 &&
    getState(b, CARDINAL) === cardinal
  );
}

/** Tie-breaker: true if the player clicked the half closer to `side`. */
function clickedTowards(
  player: Player | undefined,
  side: Card,
  pos: Vector3,
): boolean {
  const hit = player?.getBlockFromViewDirection({ maxDistance: 8 });
  if (!hit) return false;
  const fx = hit.block.location.x + hit.faceLocation.x - pos.x - 0.5;
  const fz = hit.block.location.z + hit.faceLocation.z - pos.z - 0.5;
  const [sx, sz] = STEP[side];
  return fx * sx + fz * sz > 0;
}

/**
 * Picks bs:hinge_right for a new door (vanilla rules):
 *  1. a door on one side with its hinge on the far side → mirror it (double door)
 *  2. more solid blocks on one side → hinge goes against that wall
 *  3. otherwise → hinge on the half the player clicked
 */
function pickHingeRight(
  dim: Block['dimension'],
  pos: Vector3,
  typeId: string,
  cardinal: Card,
  hingeStateName: string,
  player: Player | undefined,
): boolean {
  const rightSide = hingeSideOf(cardinal, true);
  const leftSide = hingeSideOf(cardinal, false);
  const at = (d: Card, dy: number) =>
    dim.getBlock({
      x: pos.x + STEP[d][0],
      y: pos.y + dy,
      z: pos.z + STEP[d][1],
    });

  // 1. double door: neighbor whose hinge points away from us
  const leftDoor = at(leftSide, 0);
  const rightDoor = at(rightSide, 0);
  const leftIsPartner =
    isMatchingLowerDoor(leftDoor, typeId, cardinal) &&
    getState(leftDoor!, hingeStateName) === false;
  const rightIsPartner =
    isMatchingLowerDoor(rightDoor, typeId, cardinal) &&
    getState(rightDoor!, hingeStateName) === true;

  let result: boolean;
  let why: string;
  if (leftIsPartner !== rightIsPartner) {
    // partner on the left (hinge left) → we take hinge right, and vice versa
    result = leftIsPartner;
    why = 'double door';
  } else {
    // 2. walls
    const walls =
      Number(isSolid(at(rightSide, 0))) +
      Number(isSolid(at(rightSide, 1))) -
      Number(isSolid(at(leftSide, 0))) -
      Number(isSolid(at(leftSide, 1)));
    if (walls !== 0) {
      result = walls > 0;
      why = `walls=${walls}`;
    } else {
      // 3. click position
      result = clickedTowards(player, rightSide, pos);
      why = 'click';
    }
  }

  debug(
    `hinge ${typeId} @ ${pos.x} ${pos.y} ${pos.z} cardinal=${cardinal} ` +
      `left=${leftSide} right=${rightSide} → hingeRight=${result} (${why}) ` +
      `open side=${panelSide(cardinal, true, result)}`,
  );
  return result;
}

// ---------- bs:door_toggle ----------

const TOGGLE = 'bs:door_toggle';

function readToggleParams(params: unknown): DoorToggleParams {
  const p = params as Partial<DoorToggleParams> | undefined;
  check(p, 'missing component parameters');
  check(
    typeof p.block_state === 'string' && p.block_state,
    'param "block_state" is required',
  );
  check(typeof p.enable_sound === 'string', 'param "enable_sound" is required');
  check(
    typeof p.disable_sound === 'string',
    'param "disable_sound" is required',
  );
  return p as DoorToggleParams;
}

const DoorToggleComponent: BlockCustomComponent = {
  // Called once for the first part; permutationToPlace applies to ALL parts
  beforeOnPlayerPlace: guard(TOGGLE, 'beforeOnPlayerPlace', (e, { params }) => {
    const config = readToggleParams(params);
    const perm = e.permutationToPlace;
    const typeId = perm.type.id;
    const pos = e.block.location;
    const dim = e.dimension;

    check(
      perm.getState(config.block_state as never) !== undefined,
      `state "${config.block_state}" does not exist on ${typeId}`,
    );

    // Hinge selection only for blocks that declare "hinge_state" (doors).
    // Trapdoors / gates simply omit the parameter.
    const hingeState = config.hinge_state;
    if (hingeState) {
      check(
        perm.getState(hingeState as never) !== undefined,
        `state "${hingeState}" does not exist on ${typeId}`,
      );

      const cardinal = readCardinal(perm.getState(CARDINAL as never));
      const hingeRight = pickHingeRight(
        dim,
        pos,
        typeId,
        cardinal,
        hingeState,
        e.player,
      );

      e.permutationToPlace = perm.withState(
        hingeState as never,
        hingeRight as never,
      );
    }

    e.permutationToPlace = e.permutationToPlace.withState(
      config.block_state as never,
      false as never,
    );

    // Track the new block once it exists
    const dimId = dim.id;
    system.run(() => {
      try {
        const placed = world.getDimension(dimId).getBlock(pos);
        if (placed?.typeId === typeId) trackDoor(placed);
      } catch (error) {
        reportError(TOGGLE, 'trackDoor', error);
      }
    });
  }),

  onPlayerInteract: guard(
    TOGGLE,
    'onPlayerInteract',
    ({ block, dimension }, { params }) => {
      const config = readToggleParams(params);
      if (config.disable_hand === true) return;

      trackDoor(block);
      const parts = getParts(block, Math.max(1, config.parts ?? 1));
      const next = !Boolean(requireState(block, config.block_state));

      debug(
        `interact ${describeBlock(block)} part=${partIndex(block)} ${config.block_state} → ${next} | ` +
          `before: ${dumpParts(parts, [config.block_state])}`,
      );

      if (setStatesOnParts(parts, { [config.block_state]: next })) {
        dimension.playSound(
          next ? config.enable_sound : config.disable_sound,
          block.center(),
        );
      }

      debug(`interact done | after: ${dumpParts(parts, [config.block_state])}`);
    },
  ),
};

// ---------- bs:redstone_state ----------

const REDSTONE = 'bs:redstone_state';

function readRedstoneParams(params: unknown): RedstoneStateParams {
  const p = params as Partial<RedstoneStateParams> | undefined;
  check(p, 'missing component parameters');
  check(typeof p.state === 'string' && p.state, 'param "state" is required');
  check(
    Array.isArray(p.powered_states) && p.powered_states.length > 0,
    'param "powered_states" must be a non-empty array',
  );
  check(p.onValue !== undefined, 'param "onValue" is required');
  check(p.offValue !== undefined, 'param "offValue" is required');
  return p as RedstoneStateParams;
}

/*
 * Findings from the debug logs:
 *  - Every setPermutation re-creates the block's redstone consumer.
 *  - After that, the event's powerLevel (and previousPowerLevel) can be STALE:
 *    the door kept receiving power=15 after the lever was turned off.
 * So the event is only used as a trigger. The real power is measured from the
 * neighbors with getRedstonePower(), and the whole door is re-synced at once.
 * A watchdog + chunk load/unload tracker re-syncs doors even if events are lost.
 */

const NEIGHBORS: readonly Vector3[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

/** Highest redstone power around a part, ignoring blocks of the same door type. */
function measurePower(part: Block, doorTypeId: string): number {
  let max = 0;
  for (const d of NEIGHBORS) {
    let n: Block | undefined;
    try {
      n = part.offset(d);
    } catch {
      continue; // unloaded / out of world
    }
    if (!n || n.typeId === doorTypeId) continue;
    const power = n.getRedstonePower();
    if (typeof power === 'number' && power > max) max = power;
  }
  return max;
}

// Params cache per block type (filled by events, used by watchdog/chunk sync)
const optionsCache = new Map<string, RedstoneStateParams>();

function getRedstoneOptions(block: Block): RedstoneStateParams | undefined {
  try {
    const comp = block.getComponent(REDSTONE as never) as unknown as
      | { customComponentParameters?: { params: unknown } }
      | undefined;
    if (comp?.customComponentParameters) {
      const opts = readRedstoneParams(comp.customComponentParameters.params);
      optionsCache.set(block.typeId, opts);
      return opts;
    }
  } catch {
    // API not available in this version → use cache
  }
  return optionsCache.get(block.typeId);
}

/**
 * Reads the real power of every part and fixes the stored flags / open state.
 * Returns true if anything changed.
 */
function syncDoor(
  block: Block,
  options: RedstoneStateParams,
  reason: string,
): boolean {
  const threshold = options.threshold ?? 1;
  const parts = options.multiblock
    ? getParts(block, Math.max(1, options.parts ?? 2))
    : [block];
  const base = parts[0];
  requireState(base, options.state);

  const updates: Record<string, BlockStateValue> = {};
  const powers: number[] = [];
  let anyBefore = false;
  let anyNow = false;

  parts.forEach((part, i) => {
    const flag = options.powered_states[i];
    check(flag, `no entry in "powered_states" for part ${i}`);
    const stored = requireState(base, flag) === true;
    const power = measurePower(part, block.typeId);
    const on = power >= threshold;
    powers.push(power);
    anyBefore ||= stored;
    anyNow ||= on;
    if (stored !== on) updates[flag] = on;
  });

  const flagsChanged = Object.keys(updates).length > 0;
  const watched = [options.state, ...options.powered_states];

  if (!flagsChanged) {
    if (reason === 'redstone') {
      debug(
        `sync[${reason}] ${describeBlock(base)} power=${powers.join('/')} no change | ${dumpParts(parts, watched)}`,
      );
    }
    return false;
  }

  // Door is powered while ANY part is powered → open state follows only when that flips
  let active = false;
  if (anyBefore !== anyNow) {
    active = options.invert ? !anyNow : anyNow;
    updates[options.state] = active ? options.onValue : options.offValue;
  }

  const wasValue = getState(base, options.state);
  debug(
    `sync[${reason}] ${describeBlock(base)} power=${powers.join('/')} ` +
      `any ${anyBefore}→${anyNow} → ${JSON.stringify(updates)}`,
  );
  setStatesOnParts(parts, updates);

  // Any real change keeps the door "hot" (checked every tick). During a long
  // fast clock the door stays hot by itself, even if the engine stops sending
  // redstone events, so it never falls back to the slow 10-tick watchdog.
  trackDoor(base);
  markHot(doorKey(base.dimension.id, base.location));

  debug(`sync[${reason}] done | ${dumpParts(parts, watched)}`);

  if (options.state in updates && wasValue !== updates[options.state]) {
    const sound = active ? options.enableSound : options.disableSound;
    if (sound) base.dimension.playSound(sound, base.center());
  }
  return true;
}

// ---------- door registry + chunk load/unload ----------
//
// The Script API has no chunk load/unload events, so they are emulated:
// every tracked door is checked with dimension.isChunkLoaded() and
// onChunkLoad / onChunkUnload fire on transitions. Loaded doors are also
// re-synced periodically (watchdog), which un-sticks doors that lost events.

interface TrackedDoor {
  dimensionId: string;
  location: Vector3; // bottom part
  typeId: string;
  loaded: boolean | undefined;
}

const REGISTRY_PROPERTY = 'bs:door_registry';
const SCAN_INTERVAL_TICKS = 10;
const SAVE_INTERVAL_TICKS = 100;

const doors = new Map<string, TrackedDoor>();
let registryDirty = false;

function doorKey(dimensionId: string, l: Vector3): string {
  return `${dimensionId}|${l.x}|${l.y}|${l.z}`;
}

function trackDoor(block: Block): void {
  const base = { ...block.location, y: block.location.y - partIndex(block) };
  const key = doorKey(block.dimension.id, base);
  if (doors.has(key)) return;
  doors.set(key, {
    dimensionId: block.dimension.id,
    location: base,
    typeId: block.typeId,
    loaded: true,
  });
  registryDirty = true;
  debug(`track ${key} (${doors.size} doors)`);
}

function untrackDoor(key: string, why: string): void {
  hotDoors.delete(key);
  if (doors.delete(key)) {
    registryDirty = true;
    debug(`untrack ${key}: ${why}`);
  }
}

function saveRegistry(): void {
  if (!registryDirty) return;
  registryDirty = false;
  const data = [...doors.values()].map(
    (d) =>
      `${d.dimensionId}|${d.location.x}|${d.location.y}|${d.location.z}|${d.typeId}`,
  );
  try {
    world.setDynamicProperty(REGISTRY_PROPERTY, JSON.stringify(data));
  } catch (error) {
    registryDirty = true;
    reportError('door-registry', 'save', error);
  }
}

function loadRegistry(): void {
  const raw = world.getDynamicProperty(REGISTRY_PROPERTY);
  if (typeof raw !== 'string') return;
  const list = JSON.parse(raw) as string[];
  for (const entry of list) {
    const [dimensionId, x, y, z, typeId] = entry.split('|');
    const location = { x: Number(x), y: Number(y), z: Number(z) };
    doors.set(doorKey(dimensionId, location), {
      dimensionId,
      location,
      typeId,
      loaded: undefined,
    });
  }
  debug(`registry loaded: ${doors.size} doors`);
}

function onChunkLoad(door: TrackedDoor, block: Block): void {
  debug(`chunk load → ${doorKey(door.dimensionId, door.location)}`);
  const options = getRedstoneOptions(block);
  if (options) syncDoor(block, options, 'chunkLoad');
}

function onChunkUnload(door: TrackedDoor): void {
  debug(`chunk unload → ${doorKey(door.dimensionId, door.location)}`);
}

function scanDoors(): void {
  for (const [key, door] of doors) {
    try {
      const dim = world.getDimension(door.dimensionId);
      const loaded = dim.isChunkLoaded(door.location);
      const was = door.loaded;
      door.loaded = loaded;

      if (!loaded) {
        if (was) onChunkUnload(door);
        continue;
      }

      const block = dim.getBlock(door.location);
      if (!block) continue;
      if (block.typeId !== door.typeId) {
        untrackDoor(key, `block is now ${block.typeId}`);
        continue;
      }

      if (was !== true) {
        onChunkLoad(door, block);
        continue;
      }

      // Watchdog: fix doors whose stored power no longer matches reality
      const options = getRedstoneOptions(block);
      if (options) syncDoor(block, options, 'watchdog');
    } catch (error) {
      reportError('door-registry', 'scan', error);
    }
  }
}

// ---------- hot doors (fast response) ----------
//
// The 10-tick watchdog is the slow safety net. Doors with recent redstone
// activity become "hot" and are re-synced EVERY tick, so a lost or stale event
// is corrected in 1 tick instead of up to 10. A door stays hot as long as its
// state keeps changing (refreshed in syncDoor), not only while events arrive.

const HOT_DURATION_TICKS = 100; // 5 s after the last change/event
const hotDoors = new Map<string, number>(); // key → expire tick

function markHot(key: string): void {
  hotDoors.set(key, system.currentTick + HOT_DURATION_TICKS);
}

function scanHotDoors(): void {
  if (hotDoors.size === 0) return;
  const now = system.currentTick;
  for (const [key, expires] of hotDoors) {
    if (now > expires) {
      hotDoors.delete(key);
      continue;
    }
    const door = doors.get(key);
    if (!door) {
      hotDoors.delete(key);
      continue;
    }
    try {
      const dim = world.getDimension(door.dimensionId);
      if (!dim.isChunkLoaded(door.location)) continue;
      const block = dim.getBlock(door.location);
      if (!block || block.typeId !== door.typeId) continue;
      const options = getRedstoneOptions(block);
      if (options) syncDoor(block, options, 'hot');
    } catch (error) {
      reportError('door-registry', 'hotScan', error);
    }
  }
}

// ---------- redstone event → queued sync ----------

const pendingSync = new Map<
  string,
  { dimensionId: string; location: Vector3; options: RedstoneStateParams }
>();
let flushScheduled = false;

function scheduleSyncFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  system.run(() => {
    flushScheduled = false;
    const items = [...pendingSync.values()];
    pendingSync.clear();
    for (const item of items) {
      let block: Block | undefined;
      try {
        block = world.getDimension(item.dimensionId).getBlock(item.location);
        if (
          !block ||
          !block.isValid ||
          getState(block, item.options.state) === undefined
        ) {
          debug(`sync skip: door gone at ${JSON.stringify(item.location)}`);
          continue;
        }
        syncDoor(block, item.options, 'redstone');
      } catch (error) {
        reportError(REDSTONE, 'syncDoor', error, block);
      }
    }
  });
}

const RedstoneStateComponent: BlockCustomComponent = {
  onRedstoneUpdate: guard(
    REDSTONE,
    'onRedstoneUpdate',
    ({ block, powerLevel }, { params }) => {
      const options = readRedstoneParams(params);
      optionsCache.set(block.typeId, options);
      trackDoor(block);

      // Event is only a trigger (its powerLevel can be stale) → one sync per door per tick
      const base = {
        ...block.location,
        y: block.location.y - partIndex(block),
      };
      debug(
        `redstone event ${describeBlock(block)} part=${partIndex(block)} eventPower=${powerLevel}`,
      );
      const key = doorKey(block.dimension.id, base);
      markHot(key);
      pendingSync.set(key, {
        dimensionId: block.dimension.id,
        location: base,
        options,
      });
      scheduleSyncFlush();
    },
  ),
};

// ---------- register ----------

system.beforeEvents.startup.subscribe(
  ({ blockComponentRegistry, customCommandRegistry }) => {
    const register = (id: string, component: BlockCustomComponent) => {
      try {
        blockComponentRegistry.registerCustomComponent(id, component);
      } catch (error) {
        reportError(id, 'register', error);
      }
    };

    register(TOGGLE, DoorToggleComponent);
    register(REDSTONE, RedstoneStateComponent);

    // /bs:doordebug [mode] → runs /scriptevent bs:door_debug [mode]
    try {
      customCommandRegistry.registerEnum('bs:door_debug_mode', [
        'off',
        'log',
        'chat',
        'list',
      ]);
      customCommandRegistry.registerCommand(
        {
          name: 'bs:doordebug',
          description:
            'Door debug: off, log, chat, list (no argument = toggle)',
          permissionLevel: CommandPermissionLevel.GameDirectors,
          cheatsRequired: false,
          optionalParameters: [
            {
              name: 'mode',
              type: CustomCommandParamType.Enum,
              enumName: 'bs:door_debug_mode',
            },
          ],
        },
        (origin, mode?: string) => {
          const command = `scriptevent ${DEBUG_EVENT} ${mode ?? ''}`.trim();
          const source = origin.sourceEntity;

          // Command callbacks run in read-only mode → execute on the next tick
          system.run(() => {
            try {
              if (source?.isValid) source.runCommand(command);
              else world.getDimension('overworld').runCommand(command);
            } catch (error) {
              reportError('door-debug', 'customCommand', error);
            }
          });

          return { status: CustomCommandStatus.Success };
        },
      );
    } catch (error) {
      reportError('door-debug', 'registerCommand', error);
    }
  },
);

world.afterEvents.worldLoad.subscribe(() => {
  try {
    const saved = world.getDynamicProperty(DEBUG_PROPERTY);
    if (isDebugMode(saved)) debugMode = saved;
    if (debugMode !== 'off')
      console.warn(`[door-debug] mode restored: ${debugMode}`);
  } catch (error) {
    reportError('door-debug', 'worldLoad', error);
  }

  try {
    loadRegistry();
  } catch (error) {
    reportError('door-registry', 'load', error);
  }

  system.runInterval(scanDoors, SCAN_INTERVAL_TICKS);
  system.runInterval(scanHotDoors, 1);
  system.runInterval(saveRegistry, SAVE_INTERVAL_TICKS);
});

/** Shared by /bs:doordebug and /scriptevent bs:door_debug. */
function handleDebugCommand(rawArg: string, player?: Player): void {
  const reply = (msg: string, color = '§e') => {
    console.warn(msg);
    if (player?.isValid) player.sendMessage(`${color}${msg}`);
  };

  try {
    const arg = rawArg.trim().toLowerCase();

    if (arg === 'list') {
      const loaded = [...doors.values()].filter((d) => d.loaded).length;
      reply(`[door-debug] tracked doors: ${doors.size} (loaded: ${loaded})`);
      return;
    }

    let next: DebugMode;
    if (arg === '') next = debugMode === 'off' ? 'log' : 'off';
    else if (arg === 'on') next = 'log';
    else if (isDebugMode(arg)) next = arg;
    else
      throw new ComponentError(
        `invalid mode "${arg}" (use: on, log, chat, off, list)`,
      );

    debugMode = next;
    world.setDynamicProperty(DEBUG_PROPERTY, next);
    reply(`[door-debug] mode: ${next}`);
  } catch (error) {
    reportError('door-debug', 'command', error);
    reply(
      `[door-debug] ${error instanceof Error ? error.message : String(error)}`,
      '§c',
    );
  }
}

// Legacy: /scriptevent bs:door_debug <mode>
system.afterEvents.scriptEventReceive.subscribe(
  (e) => {
    if (e.id !== DEBUG_EVENT) return;
    handleDebugCommand(
      e.message,
      e.sourceEntity instanceof Player ? e.sourceEntity : undefined,
    );
  },
  { namespaces: ['bs'] },
);
