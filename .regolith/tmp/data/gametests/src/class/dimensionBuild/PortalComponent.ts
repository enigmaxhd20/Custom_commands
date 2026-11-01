import { system, world } from "@minecraft/server";
import type { Block, Dimension, Entity, Player } from "@minecraft/server";
import { logError } from "./log";

// ===========================================================================
// PortalComponent — the portal block as a Block Custom Component.
//
// Everything that changes from one portal block to another is a PARAMETER written in the block's JSON, so a new
// portal is a new block JSON, not new code. Example (behaviour pack, format_version 1.21.90 or newer):
//
//   "minecraft:tick": { "interval_range": [4, 4], "looping": true },
//   "bs:portal": {
//     "stay_ticks": 80,
//     "sound": "portal.trigger",
//     "sound_volume": 0.6,
//     "particle": "minecraft:basic_portal_particle",
//     "particles_per_step": 4,
//     "cooldown_ticks": 40,
//     "activate_on_interact": false,
//     "shake": { "type": "rotational", "start_intensity": 0.03, "end_intensity": 0.3, "interval_ticks": 10 },
//     "destination": { "mode": "dimensions", "origin": "minecraft:overworld", "target": "paleforest:pale_forest" }
//     // or: "destination": { "mode": "auto" }   (the dimension script decides)
//     // or: "destination": { "mode": "coordinates", "dimension": "minecraft:overworld", "x": 0, "y": 80, "z": 0 }
//   }
//
// "dimensions" = a player in `target` is sent to `origin`; a player anywhere else is sent to `target`.
// "auto" = the dimension script decides (Overworld <-> custom dimension, shrine / portal lookup, loading screen).
// "coordinates" = a direct teleport to a fixed place (the handler makes sure the player lands safely).
//
// This file only DETECTS the player and reports the activation; what a trip does is the handler's job.
// ===========================================================================

export interface PortalDestination {
  /** "dimensions": go to `target`, or back to `origin` when the player is already in `target`. */
  mode?: "auto" | "dimensions" | "coordinates";
  origin?: string;
  target?: string;
  dimension?: string;
  x?: number; y?: number; z?: number;
}

export interface PortalComponentParams {
  /** ticks a SURVIVAL player must stay inside the block before it activates (default 80); creative players go at once */
  stay_ticks?: number;
  /** creative players are teleported instantly (default true) */
  creative_instant?: boolean;
  /** sound id played when the player enters the block (and again on activation when `activation_sound` is set) */
  sound?: string;
  sound_volume?: number;
  sound_pitch?: number;
  activation_sound?: string;
  particle?: string;
  particles_per_step?: number;
  /** custom particle (a big camera-facing billboard with the overlay texture) spawned in front of the player's eyes while inside the portal */
  overlay_particle?: string;
  /** ticks between overlay spawns; keep it below the particle's lifetime (default 4) */
  overlay_interval_ticks?: number;
  /** ticks during which the same player cannot activate a portal again (default 40) */
  cooldown_ticks?: number;
  /** activate immediately when the player interacts (right-click) with the block */
  activate_on_interact?: boolean;
  shake?: { type?: "positional" | "rotational"; start_intensity?: number; end_intensity?: number; interval_ticks?: number };
  destination?: PortalDestination;
  /** the same fields can also be written directly in the component (flat), without the `destination` object */
  mode?: PortalDestination["mode"]; origin?: string; target?: string; dimension?: string; x?: number; y?: number; z?: number;
  /** other entities (mobs, items, minecarts...) that touch the portal are teleported instantly, without waiting (default true) */
  teleport_entities?: boolean;
  /** ticks an entity ignores portals after being teleported (default 40) */
  entity_cooldown_ticks?: number;
}

export interface PortalComponentHandlers {
  /** The player stayed long enough in the block (or interacted with it). */
  onActivate(player: Player, block: Block, params: PortalComponentParams): void;
  /** True while the player is travelling: the portal ignores them. */
  busy(player: Player): boolean;
  /** A non-player entity touches the portal block: teleport it right away (optional). */
  onEntity?(entity: Entity, block: Block, params: PortalComponentParams): void;
}

/** True for a player in creative mode. */
export function isCreative(player: Player): boolean {
  try {
    const p = player as unknown as { getGameMode?: () => string; gameMode?: string };
    const m = typeof p.getGameMode === "function" ? p.getGameMode() : p.gameMode;
    return String(m).toLowerCase() === "creative";
  } catch { return false; }
}

interface Stay { ticks: number; lastTick: number; lastShake: number; announced: boolean }

const DEFAULT_STAY_TICKS = 80;
const DEFAULT_COOLDOWN_TICKS = 40;
/** A player that was not seen by any portal block for this long has left the portal. */
const FORGET_AFTER_TICKS = 12;
/** Largest time step credited at once (a block that ticks rarely must not skip the whole wait). */
const MAX_STEP_TICKS = 8;

/**
 * Arrival lock: whoever comes out of a portal (player or entity) stands INSIDE the portal block and is not sent again until
 * they have left it. `seen` = last tick the portal block saw them (-1 = not seen yet).
 */
const arrivalLocks = new Map<string, { since: number; seen: number }>();
const LOCK_UNSEEN_TIMEOUT = 1200;

/** Locks a player / entity (by id) that has just arrived through a portal. */
export function lockPortalArrival(id: string): void {
  arrivalLocks.set(String(id), { since: system.currentTick, seen: -1 });
}

const entityCooldown = new Map<string, number>();
const stays = new Map<string, Stay>();
const cooldownUntil = new Map<string, number>();
let seenAt = -1;

/** True once a portal block of this component has ticked: the old position-based watcher then stays off. */
export function portalComponentActive(): boolean {
  return seenAt >= 0 && system.currentTick - seenAt < 200;
}

function playerKey(player: Player): string { return String(player.id ?? player.name); }

function stopShake(player: Player, st: Stay | undefined): void {
  if (!st || st.lastShake < 0) return;
  try { player.runCommand("camerashake stop @s"); } catch {}
}

let lastDrop = -1;
function dropStale(now: number): void {
  if (lastDrop === now) return; // once per tick, however many portal blocks tick
  lastDrop = now;
  for (const [id, l] of arrivalLocks) {
    if ((l.seen >= 0 && now - l.seen > FORGET_AFTER_TICKS) || (l.seen < 0 && now - l.since > LOCK_UNSEEN_TIMEOUT)) arrivalLocks.delete(id);
  }
  for (const [key, st] of stays) {
    if (now - st.lastTick <= FORGET_AFTER_TICKS) continue;
    stays.delete(key);
    try {
      for (const pl of world.getAllPlayers()) if (playerKey(pl) === key) stopShake(pl, st);
    } catch {}
  }
}

/** Is the player standing in this block (feet or head inside the cell)? */
function playerInBlock(player: Player, block: Block): boolean {
  const l = player.location;
  const inX = l.x >= block.x - 0.3 && l.x <= block.x + 1.3;
  const inZ = l.z >= block.z - 0.3 && l.z <= block.z + 1.3;
  return inX && inZ && l.y >= block.y - 0.1 && l.y <= block.y + 1.9;
}

function playersIn(block: Block): Player[] {
  const dim: Dimension = block.dimension;
  const centre = { x: block.x + 0.5, y: block.y + 0.5, z: block.z + 0.5 };
  let near: Player[] = [];
  try { near = dim.getPlayers({ location: centre, maxDistance: 2.5 }); } catch { return []; }
  return near.filter((p) => playerInBlock(p, block));
}

function particles(player: Player, params: PortalComponentParams): void {
  if (!params.particle) return;
  try {
    const l = player.location;
    const n = Math.max(1, params.particles_per_step ?? 4);
    for (let i = 0; i < n; i++) {
      player.dimension.spawnParticle(params.particle, { x: l.x + (Math.random() - 0.5), y: l.y + Math.random() * 1.8, z: l.z + (Math.random() - 0.5) });
    }
  } catch {}
}

/** Screen overlay without any UI file: a camera-facing particle 0.35 blocks in front of the eyes. */
function overlay(player: Player, params: PortalComponentParams, now: number): void {
  if (!params.overlay_particle) return;
  try {
    const eye = player.getHeadLocation(), v = player.getViewDirection();
    player.dimension.spawnParticle(params.overlay_particle, { x: eye.x + v.x * 0.35, y: eye.y + v.y * 0.35, z: eye.z + v.z * 0.35 });
  } catch { /* the particle id is missing or the player is not valid any more */ }
  void now;
}

function shake(player: Player, st: Stay, params: PortalComponentParams, now: number, progress: number): void {
  const s = params.shake;
  if (!s) return;
  const every = Math.max(1, s.interval_ticks ?? 10);
  if (st.lastShake >= 0 && now - st.lastShake < every) return;
  st.lastShake = now;
  const a = s.start_intensity ?? 0.03, b = s.end_intensity ?? 0.3;
  const intensity = a + (b - a) * progress;
  const seconds = Math.max(0.1, (every * 2) / 20);
  try { player.runCommand(`camerashake add @s ${intensity.toFixed(3)} ${seconds.toFixed(2)} ${s.type ?? "rotational"}`); } catch {}
}

function playSound(player: Player, id: string | undefined, params: PortalComponentParams): void {
  if (!id) return;
  try { player.playSound(id, { volume: params.sound_volume ?? 0.6, pitch: params.sound_pitch ?? 1 }); } catch {}
}

/** Parameters of the block JSON; a flat destination (mode / origin / target...) becomes `destination`. */
function normalizeParams(raw: unknown): PortalComponentParams {
  const p = (raw ?? {}) as PortalComponentParams;
  if (p.destination || (p.mode === undefined && p.target === undefined && p.dimension === undefined)) return p;
  return { ...p, destination: { mode: p.mode, origin: p.origin, target: p.target, dimension: p.dimension, x: p.x, y: p.y, z: p.z } };
}

interface TickEvent { block: Block; dimension?: Dimension; params?: unknown }
interface InteractEvent { block: Block; player?: Player; params?: unknown }

/** Non-player entities inside the block are teleported at once (no waiting time). */
function entitiesTouching(block: Block, params: PortalComponentParams, handlers: PortalComponentHandlers, now: number): void {
  let list: Entity[] = [];
  try {
    list = block.dimension.getEntities({ location: { x: block.x + 0.5, y: block.y + 0.5, z: block.z + 0.5 }, maxDistance: 2.5, excludeTypes: ["minecraft:player"] });
  } catch { return; }
  for (const entity of list) {
    try {
      const l = entity.location;
      const inside = l.x >= block.x - 0.3 && l.x <= block.x + 1.3 && l.z >= block.z - 0.3 && l.z <= block.z + 1.3 && l.y >= block.y - 0.5 && l.y <= block.y + 2;
      if (!inside) continue;
      const id = String(entity.id);
      const lock = arrivalLocks.get(id);
      if (lock) { lock.seen = now; continue; } // just arrived: it must leave the portal before it can be sent again
      if ((entityCooldown.get(id) ?? 0) > now) continue;
      entityCooldown.set(id, now + Math.max(0, params.entity_cooldown_ticks ?? 40));
      if (entityCooldown.size > 4096) for (const [k, t] of entityCooldown) if (t <= now) entityCooldown.delete(k);
      handlers.onEntity?.(entity, block, params);
    } catch (err) { logError("portal entity", err); }
  }
}

function tickBlock(e: TickEvent, handlers: PortalComponentHandlers): void {
  const now = system.currentTick;
  seenAt = now;
  const params = normalizeParams(e.params);
  dropStale(now);
  if (handlers.onEntity && params.teleport_entities !== false) entitiesTouching(e.block, params, handlers, now);

  for (const player of playersIn(e.block)) {
    const key = playerKey(player);
    if (handlers.busy(player)) continue;
    const lock = arrivalLocks.get(key);
    if (lock) { lock.seen = now; continue; } // arrived through a portal: no new trip until the player steps out of it
    if ((cooldownUntil.get(key) ?? 0) > now) continue;

    let st = stays.get(key);
    if (!st) { st = { ticks: 0, lastTick: now, lastShake: -1, announced: false }; stays.set(key, st); }
    if (st.lastTick === now && st.announced) continue; // another block of the same portal already counted this tick
    const step = st.announced ? Math.min(MAX_STEP_TICKS, Math.max(1, now - st.lastTick)) : 0;
    st.lastTick = now;
    st.ticks += step;

    if (!st.announced) { st.announced = true; playSound(player, params.sound, params); }
    const creative = params.creative_instant !== false && isCreative(player);
    const need = creative ? 1 : Math.max(1, params.stay_ticks ?? DEFAULT_STAY_TICKS);
    if (creative) st.ticks = need; // creative: no waiting
    particles(player, params);
    overlay(player, params, now);
    shake(player, st, params, now, Math.min(1, st.ticks / need));

    if (st.ticks >= need) {
      stays.delete(key);
      stopShake(player, st);
      cooldownUntil.set(key, now + Math.max(0, params.cooldown_ticks ?? DEFAULT_COOLDOWN_TICKS));
      playSound(player, params.activation_sound, params);
      try { handlers.onActivate(player, e.block, params); } catch (err) { logError("portal activate", err); }
    }
  }
}

function interactBlock(e: InteractEvent, handlers: PortalComponentHandlers): void {
  const params = normalizeParams(e.params);
  const player = e.player;
  if (!params.activate_on_interact || !player || handlers.busy(player)) return;
  const key = playerKey(player), now = system.currentTick;
  if ((cooldownUntil.get(key) ?? 0) > now) return;
  cooldownUntil.set(key, now + Math.max(0, params.cooldown_ticks ?? DEFAULT_COOLDOWN_TICKS));
  playSound(player, params.activation_sound ?? params.sound, params);
  try { handlers.onActivate(player, e.block, params); } catch (err) { logError("portal interact", err); }
}

/** Forget a player that left the game. */
export function forgetPortalPlayer(playerId: string): void {
  arrivalLocks.delete(playerId);
  stays.delete(playerId);
  cooldownUntil.delete(playerId);
}

/**
 * Registers the custom component. Call it from the startup event with its `blockComponentRegistry`
 * (or with the whole startup event). Returns false when the registry is not available.
 */
export function registerPortalComponent(startupEvent: unknown, componentId: string, handlers: PortalComponentHandlers): boolean {
  try {
    const ev = startupEvent as { blockComponentRegistry?: { registerCustomComponent(id: string, c: unknown): void } };
    const registry = ev.blockComponentRegistry;
    if (!registry) return false;
    registry.registerCustomComponent(componentId, {
      onTick: (e: TickEvent) => { try { tickBlock(e, handlers); } catch (err) { logError("portal tick", err); } },
      onPlayerInteract: (e: InteractEvent) => { try { interactBlock(e, handlers); } catch (err) { logError("portal interact", err); } },
    });
    return true;
  } catch (err) {
    logError("register portal component", err);
    return false;
  }
}
