import { ItemStack, system, world } from "@minecraft/server";
import type { Dimension, Player } from "@minecraft/server";
import { Ambience, playerKey } from "../../class/dimensionBuild/Ambience";
import { dimensionCfg, entryCfg, fogCfg, mobsCfg, loadingCfg, musicCfg, portalCfg, seedCfg, terrainData, timeCfg } from "./config";
import { logError, setLogPrefix } from "../../class/dimensionBuild/log";
import { CustomDimensionGenerator } from "../../class/dimensionBuild/CustomDimensionGenerator";
import { TravelManager } from "../../class/dimensionBuild/TravelManager";
import { PortalManager } from "../../class/dimensionBuild/PortalManager";
import { forgetPortalPlayer, registerPortalComponent } from "../../class/dimensionBuild/PortalComponent";

// ===========================================================================
// main.ts — script that USES the CustomDimensionGenerator class.
// Coordinate scale is defined here, when instantiating the class.
// ===========================================================================

const COORDINATE_SCALE = 1.2;
/** Chat / log tag and /scriptevent prefix come from world/dimension.json (name, commandPrefix). */
const TAG = "[" + (dimensionCfg.name ?? dimensionCfg.id) + "]";
const CMD = dimensionCfg.commandPrefix ?? dimensionCfg.id.replace(/[^a-zA-Z0-9]/g, "_") + "_";
setLogPrefix(dimensionCfg.name ?? dimensionCfg.id);
const g = globalThis as unknown as { __paleForestCopies?: number };
g.__paleForestCopies = (g.__paleForestCopies ?? 0) + 1;
const SEED_OVERRIDE_KEY: string = typeof seedCfg.overrideKey === "string" ? seedCfg.overrideKey : "paleforest:seed_override";
const SEED_AUTO_KEY: string = typeof seedCfg.autoKey === "string" ? seedCfg.autoKey : "paleforest:seed_auto";

const terrain = new CustomDimensionGenerator({
  dimensionId: dimensionCfg.id,
  coordinateScale: COORDINATE_SCALE,
  data: terrainData,
});
// messages about the dimension only go to players who are already inside it
function tellInDimension(text: string): void {
  try { for (const pl of world.getAllPlayers()) { try { if (pl.dimension.id === dimensionCfg.id) pl.sendMessage(text); } catch {} } } catch {}
}
terrain.setWarnHook((msg) => tellInDimension(TAG + " " + msg));
const ambience = new Ambience(dimensionCfg.id, dimensionCfg, timeCfg, musicCfg, fogCfg);
// every chunk that finishes its terrain is painted with the biome from fog.json (sky / fog / water colours)
terrain.setChunkHook((dimension, kx, kz) => ambience.tintChunk(dimension, kx, kz));

const reported = new Set<string>();
// Each step has its own label: an API error is reported ONCE in chat as TAG + " error in <step>: <message>",
// so the failing call can be located (the engine's own line number points into the compiled bundle).
function reportError(label: string, err: unknown, player?: Player): void {
  logError(label, err);
  if (reported.has(label)) return;
  reported.add(label);
  let msg = "";
  try { msg = String((err as { message?: unknown })?.message ?? err); } catch { msg = "unknown"; }
  try { if (player && player.dimension.id === dimensionCfg.id) player.sendMessage(TAG + " error in " + label + ": " + msg); else if (!player) tellInDimension(TAG + " error in " + label + ": " + msg); } catch {}
}

function step(label: string, player: Player | undefined, fn: () => void): void {
  try { fn(); } catch (err) { reportError(label, err, player); }
}

// ---- seed -----------------------------------------------------------------

function seedToInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "bigint") {
    const u = BigInt.asUintN(64, value);
    return (Number(u & 0xffffffffn) ^ Number((u >> 32n) & 0xffffffffn)) | 0;
  }
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) | 0 : undefined;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return undefined;
    if (/^-?\d+$/.test(text)) {
      try { return Number(BigInt.asIntN(32, BigInt(text))); } catch {}
      return Math.trunc(Number(text)) | 0;
    }
    let h = 2166136261 >>> 0;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h | 0;
  }
  return undefined;
}

function storedSeed(key: string): number | undefined {
  try { const v = world.getDynamicProperty(key); if (typeof v === "number") return v | 0; } catch {}
  return undefined;
}

function apiSeed(): number | undefined {
  try {
    const w = world as unknown as { seed?: unknown; getSeed?: () => unknown };
    return seedToInt(w.seed ?? (typeof w.getSeed === "function" ? w.getSeed() : undefined));
  } catch { return undefined; }
}

function resolveSeed(): number {
  if (seedCfg.useWorldSeed) { const s = apiSeed(); if (s !== undefined) return s; }
  const manual = seedToInt(seedCfg.manualSeed);
  if (manual !== undefined) return manual;
  const override = storedSeed(SEED_OVERRIDE_KEY);
  if (override !== undefined) return override;
  if (!seedCfg.useWorldSeed) { const s = apiSeed(); if (s !== undefined) return s; }
  const auto = storedSeed(SEED_AUTO_KEY);
  if (auto !== undefined) return auto;
  const generated = Math.floor(Math.random() * 4294967296) | 0;
  try { world.setDynamicProperty(SEED_AUTO_KEY, generated); } catch {}
  return generated;
}

/** id of the block custom component (the block JSON uses this id as a component key) */
const PORTAL_COMPONENT_ID = "bs:portal";
const portals = new PortalManager(portalCfg, dimensionCfg.id);
let travel: TravelManager;
let shrinesLoaded = false;

function ensureReady(): void {
  if (!terrain.ready) terrain.setSeed(resolveSeed());
  if (!shrinesLoaded && terrain.ready) { shrinesLoaded = true; travel.loadShrines(); }
}

travel = new TravelManager({
  terrain, ambience,
  dimension: dimensionCfg, loading: loadingCfg, entry: entryCfg,
  portals,
  ensureReady,
});

// standing inside the portal block starts the trip; the block's position is the reference point
portals.watch({
  onUse: (player, at) => step("portal use", player, () => { travel.begin(player, "both", undefined, at); }),
  busy: (player) => !worldReady || travel.isTraveling(player),
});

// frame events: a broken frame breaks the portal; flint and steel lights a complete frame
portals.watchWorld();

// ---- startup / events ----------------------------------------------------

// Registration (custom dimension + dimension clock) runs once, in world.beforeEvents.worldInitialize.
// Newer API versions replaced that event with system.beforeEvents.startup, so it is used as a fallback.
let registered = false;

function onInitialize(event: unknown): void {
  if (registered) return;
  registered = true;
  try {
    (event as { dimensionRegistry: { registerCustomDimension(id: string): void } })
      .dimensionRegistry.registerCustomDimension(dimensionCfg.id);
  } catch (err) { logError("register dimension", err); }
  try { ambience.registerClock(event); } catch (err) { logError("register clock", err); }
  // the portal block is a custom component: sound, time, destination... are parameters of the block JSON
  registerPortalComponent(event, PORTAL_COMPONENT_ID, {
    busy: (player) => !worldReady || travel.isTraveling(player),
    onEntity: (entity, _block, params) => {
      const d = params.destination;
      const target = d?.target ?? dimensionCfg.id;
      if (target !== dimensionCfg.id) {
        const origin = d?.origin ?? "minecraft:overworld";
        const goingBack = entity.dimension.id === target;
        const l = entity.location;
        try { entity.teleport(l, { dimension: world.getDimension(goingBack ? origin : target), checkForBlocks: true, keepVelocity: false }); } catch {}
        return;
      }
      travel.teleportEntity(entity, entity.dimension.id !== dimensionCfg.id);
    },
    onActivate: (player, block, params) => step("portal use", player, () => {
      const d = params.destination;
      if (d && d.mode === "dimensions" && d.target) {
        const origin = d.origin ?? "minecraft:overworld";
        const here = player.dimension.id;
        const goingBack = here === d.target;
        if (d.target === dimensionCfg.id) {
          // the custom dimension: full trip (shrine, loading screen, exit portal)
          travel.begin(player, goingBack ? "exit" : "enter", undefined, { x: block.x, y: block.y, z: block.z });
        } else {
          // any other pair of dimensions: same x/z, safe landing
          const l = player.location;
          travel.teleportSafely(player, world.getDimension(goingBack ? origin : d.target), { x: l.x, y: l.y, z: l.z });
        }
        return;
      }
      if (d && d.mode === "coordinates" && d.x !== undefined && d.y !== undefined && d.z !== undefined) {
        const dim = world.getDimension(d.dimension ?? "minecraft:overworld");
        travel.teleportSafely(player, dim, { x: d.x, y: d.y, z: d.z });
        return;
      }
      travel.begin(player, "both", undefined, { x: block.x, y: block.y, z: block.z });
    }),
  });
}

type Subscribable = { subscribe(cb: (event: unknown) => void): unknown };
const worldInit = (world.beforeEvents as unknown as { worldInitialize?: Subscribable }).worldInitialize;
const systemStartup = (system.beforeEvents as unknown as { startup?: Subscribable }).startup;
if (worldInit) worldInit.subscribe(onInitialize);
else systemStartup?.subscribe(onInitialize);

// world.afterEvents.worldLoad: resolve the seed and load the saved shrines.
let worldReady = false;
function onWorldLoad(): void {
  if (worldReady) return;
  try { ensureReady(); } catch (err) { logError("world load", err); }
  travel.releaseAllLoadedAreas();
  worldReady = true;
  ambience.setReady();
  // players that were already in the world when it finished loading
  for (const player of world.getAllPlayers()) step("playerSpawn (loaded)", player, () => travel.onPlayerSpawn(player));
}

const worldLoad = (world.afterEvents as unknown as { worldLoad?: { subscribe(cb: () => void): unknown } }).worldLoad;
if (worldLoad) worldLoad.subscribe(onWorldLoad);
else system.run(onWorldLoad);

world.afterEvents.playerSpawn.subscribe((event) => {
  if (!worldReady) return; // handled by onWorldLoad
  step("playerSpawn", event.player, () => travel.onPlayerSpawn(event.player));
});

world.afterEvents.playerLeave.subscribe((event) => {
  step("playerLeave", undefined, () => {
    travel.onPlayerLeaveGame(event.playerId);
    forgetPortalPlayer(event.playerId);
    ambience.clearNightIfEmpty(event.playerId);
  });
});

world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
  try {
    if (!worldReady) return;
    const trigger = travel.matchBlock(event.player, event.block.typeId);
    if (!trigger) return;
    event.cancel = true;
    if (!event.isFirstEvent) return;
    const player = event.player;
    const doorAt = { x: event.block.location.x, y: event.block.location.y, z: event.block.location.z };
    system.run(() => step("travel begin", player, () => { travel.begin(player, trigger.direction, trigger, doorAt); }));
  } catch (err) { reportError("interact block", err); }
});

world.beforeEvents.itemUse.subscribe((event) => {
  try {
    if (!worldReady) return;
    const item = event.itemStack;
    if (!item) return;
    const trigger = travel.matchItem(event.source, item.typeId);
    if (!trigger) return;
    event.cancel = true;
    const player = event.source;
    system.run(() => step("travel begin", player, () => { travel.begin(player, trigger.direction, trigger); }));
  } catch (err) { reportError("item use", err); }
});

// ---- trial key when hitting a creaking ---------------------------------

const keyCooldowns = new Map<string, number>();

world.afterEvents.entityHitEntity.subscribe((event) => {
  try {
    if (!worldReady) return;
    const hit = event.hitEntity;
    const attacker = event.damagingEntity;
    if (!hit || !attacker || attacker.typeId !== "minecraft:player") return;
    if (hit.typeId !== "minecraft:creaking") return;
    if (hit.dimension.id !== dimensionCfg.id) return;

    const cfg = mobsCfg.creakingTrialKey;
    const k = hit.id;
    if ((keyCooldowns.get(k) ?? 0) > system.currentTick) return;
    keyCooldowns.set(k, system.currentTick + cfg.entityCooldownTicks);
    if (Math.random() >= cfg.dropChance) return;

    const at = { x: hit.location.x, y: hit.location.y + 1, z: hit.location.z };
    hit.dimension.spawnItem(new ItemStack("minecraft:trial_key", 1), at);
    try { (attacker as Player).playSound("vault.activate", { location: at, volume: 0.9 }); } catch {}
  } catch (err) { reportError("creaking key", err); }
});

// ---- script commands ----------------------------------------------------

system.afterEvents.scriptEventReceive.subscribe((event) => {
  try {
    const player = event.sourceEntity as Player | undefined;
    const isPlayer = player?.typeId === "minecraft:player";
    switch (event.id) {
      case CMD + "enter":
      case CMD + "exit": {
        if (!travel.commandsEnabled || !isPlayer || !player) return;
        travel.begin(player, event.id.endsWith("enter") ? "enter" : "exit");
        break;
      }
      case CMD + "seed": {
        const msg = event.message.trim();
        if (msg === "") {
          ensureReady();
          const text = `${TAG} current seed: ${terrain.getSeed()} | scale: ${COORDINATE_SCALE}`;
          if (isPlayer && player) player.sendMessage(text); else world.sendMessage(text);
          return;
        }
        const s = seedToInt(msg);
        if (s === undefined) return;
        world.setDynamicProperty(SEED_OVERRIDE_KEY, s);
        terrain.setSeed(s);
        const text = `${TAG} seed set: ${s}. Already generated areas do not change.`;
        if (isPlayer && player) player.sendMessage(text); else world.sendMessage(text);
        break;
      }
      case CMD + "timeinfo": {
        const clock = ambience.getClock();
        const text = clock
          ? `${TAG} clock ${timeCfg.clockId}: time=${clock.time} paused=${clock.isPaused}`
          : `${TAG} custom clock unavailable (enable Beta APIs + Creator World Clocks Features)`;
        if (isPlayer && player) player.sendMessage(text); else world.sendMessage(text);
        break;
      }
      case CMD + "terrain": {
        const text = TAG + " " + terrain.describe();
        if (isPlayer && player) player.sendMessage(text); else world.sendMessage(text);
        break;
      }
      case CMD + "unfreeze": {
        if (isPlayer && player) travel.freeze(player, false);
        break;
      }
    }
  } catch (err) { reportError("script event", err); }
});

// ---- loops -------------------------------------------------------------------

function anyoneInDimension(): boolean { return ambience.anyoneHere() || terrain.pendingWork; }

system.runInterval(() => {
  try {
    for (const [k, t] of keyCooldowns) if (t <= system.currentTick) keyCooldowns.delete(k);
    if (!worldReady || !terrain.ready || !anyoneInDimension()) return;
    terrain.tick();
  } catch (err) {
    logError("tick loop", err);
    try { if (!reported.has("terrain.tick")) { reported.add("terrain.tick"); tellInDimension(TAG + " error in terrain.tick: " + String((err as { message?: unknown })?.message ?? err)); } } catch {}
  }
}, 1);

system.runInterval(() => {
  try {
    if (!worldReady || !terrain.ready) return;
    for (const player of world.getPlayers()) {
      if (travel.isTraveling(player)) continue;
      step("ambience.sweep", player, () => ambience.sweep(player));
      step("terrain.stream", player, () => { if (ambience.isHere(player)) terrain.streamAroundPlayer(player); });
    }
    step("ambience.keepNight", undefined, () => {
      if (ambience.anyoneHere()) ambience.keepNight();
      else ambience.clearNightIfEmpty();
    });
  } catch (err) { logError("player scan loop", err); }
}, Math.max(1, terrainData.throughput.scanIntervalTicks));

function groundOk(dim: Dimension, x: number, z: number): number | undefined {
  if (!terrain.columnLooksEstablished(dim, x, z)) return undefined;
  const y = terrain.topYAt(x, z);
  try {
    const below = dim.getBlock({ x, y, z })?.typeId;
    const feet = dim.getBlock({ x, y: y + 1, z })?.typeId;
    const head = dim.getBlock({ x, y: y + 2, z })?.typeId;
    if (!below || below === "minecraft:air") return undefined;
    if (feet !== "minecraft:air" || head !== "minecraft:air") return undefined;
  } catch { return undefined; }
  return y;
}

system.runInterval(() => {
  try {
    if (!worldReady) return;
    const w = mobsCfg.warden;
    for (const player of world.getPlayers()) {
      if (!ambience.isHere(player) || travel.isTraveling(player)) continue;
      if (Math.random() >= w.spawnChance) continue;
      const dim = player.dimension, loc = player.location;
      if ([...dim.getEntities({ type: "minecraft:warden", location: loc, maxDistance: w.existingRadius })].length > 0) continue;
      for (let i = 0; i < w.spawnAttempts; i++) {
        const ang = Math.random() * Math.PI * 2;
        const d = w.minSpawnDistance + Math.floor(Math.random() * (w.maxSpawnDistance - w.minSpawnDistance + 1));
        const x = Math.floor(loc.x + Math.cos(ang) * d), z = Math.floor(loc.z + Math.sin(ang) * d);
        const y = groundOk(dim, x, z);
        if (y === undefined) continue;
        try { dim.runCommand(`summon minecraft:warden ${x + 0.5} ${y + 1} ${z + 0.5}`); break; } catch {}
      }
    }
  } catch (err) { logError("warden loop", err); }
}, mobsCfg.warden.checkIntervalTicks);

export { playerKey };
