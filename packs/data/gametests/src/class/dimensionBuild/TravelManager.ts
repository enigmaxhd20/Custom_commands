import * as mc from "@minecraft/server";
import { EntityComponentTypes, ItemStack, system, world } from "@minecraft/server";
import type { Dimension, Entity, Player } from "@minecraft/server";
import { Ambience, playerKey } from "./Ambience";
import { logError } from "./log";
import type {
  DimensionJson, EntryTrigger, EntryTriggersJson, LoadingJson, StarterLanding, Vec3,
} from "./types";
import type { CustomDimensionGenerator } from "./CustomDimensionGenerator";
import type { PortalManager } from "./PortalManager";

// ===========================================================================
// TravelManager — entering/leaving the dimension.
//
// Coordinates: dimension = Overworld * terrain.coordinateScale (e.g. 1.2).
//  • Enter : the player arrives at the shrine nearest to (x*scale, z*scale);
//            if none is nearby, a new one is built there.
//  • Leave : if the player is at the shrine they entered through, they return
//            EXACTLY to the saved point; otherwise they return to (x/scale, z/scale)
//            in the Overworld, on safe ground (never again the bed spawn thousands of blocks away).
//  • The return point is stored on the player itself (dynamic property), so it
//    survives relogging/restarting.
// ===========================================================================

const OVERWORLD_IDS = new Set(["overworld", "minecraft:overworld"]);
const SOUND_USE = ["respawn_anchor.charge", "respawn_anchor.set_spawn"] as const;
const SOUND_DELAY_TICKS = 2;
const TRIGGER_DELAY_TICKS = 5;
const ENTER_WAIT_CHUNK_TICKS = 200;
const LEAVE_WAIT_CHUNK_TICKS = 300;
/** Height the player waits at while the Overworld column loads (never near the world top: the real spot is found on the ground). */
/** Most entities that can wait for one destination at the same time. */
const FERRY_MAX_WAITERS = 4000;
const LOADING_HEIGHT_Y = 100;
const FREEZE_EXTRA_SAFETY_TICKS = 300;
const UNSAFE_GROUND = new Set([
  "minecraft:lava", "minecraft:flowing_lava", "minecraft:water", "minecraft:flowing_water",
  "minecraft:magma", "minecraft:fire", "minecraft:soul_fire", "minecraft:cactus",
  "minecraft:sweet_berry_bush", "minecraft:powder_snow", "minecraft:campfire", "minecraft:soul_campfire",
]);

interface FerryPrep { dim: Dimension; pin: Vec3; loaded: () => boolean; finish: () => Vec3 }
interface FerryDest {
  key: string; state: "preparing" | "ready" | "failed"; waiters: Entity[]; lastUse: number;
  pin: string | undefined; to: Vec3 | undefined; dim: Dimension | undefined;
}

interface ReturnRecord { x: number; y: number; z: number; shrineX: number; shrineZ: number }
interface Slot { hasItem(): boolean; typeId?: string; amount: number; setItem(item?: ItemStack): void }
interface Inventory { container?: { getSlot(i: number): Slot; addItem(item: ItemStack): ItemStack | undefined } }

export interface TravelDeps {
  terrain: CustomDimensionGenerator;
  ambience: Ambience;
  dimension: DimensionJson;
  loading: LoadingJson;
  entry: EntryTriggersJson;
  /** the portal block: portals of the shrines and the Overworld portal (created when missing) */
  portals: PortalManager;
  /** resolves the seed and loads the saved shrines (idempotent) */
  ensureReady: () => void;
}

export class TravelManager {
  private readonly cooldowns = new Map<string, number>();
  private readonly traveling = new Set<string>();

  private readonly d: TravelDeps;

  /**
   * Property keys fall back to defaults, so an older dimension.json without them can never make the API
   * receive `undefined` ("Invalid type passed to argument [0]. Expected type: string").
   */
  /** Display name of the dimension (JSON `name`, else derived from the id). */
  private get label(): string {
    const n = this.d.dimension.name;
    if (typeof n === "string" && n !== "") return n;
    const path = this.d.dimension.id.split(":").pop() ?? this.d.dimension.id;
    return path.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
  /** Ticking-area name prefix, unique per dimension so two dimensions never remove each other's areas. */
  private get areaPrefix(): string { return this.d.dimension.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10) + "_"; }
  private keyDefaults(id: string): Record<string, string> {
    return { returnPropertyKey: id + ":return", gameModePropertyKey: id + ":prev_gamemode", shrinesPropertyKey: id + ":shrines" };
  }

  constructor(deps: TravelDeps) {
    this.d = {
      ...deps,
      dimension: Object.assign(
        {},
        this.keyDefaults(deps.dimension.id),
        deps.dimension,
      ),
    };
    const defaults = this.keyDefaults(this.d.dimension.id);
    const dim = this.d.dimension as unknown as Record<string, unknown>;
    for (const k of Object.keys(defaults)) {
      if (typeof dim[k] !== "string") dim[k] = defaults[k];
    }
  }

  // =========================================================================
  // Queries
  // =========================================================================

  isOverworld(id: string): boolean { return OVERWORLD_IDS.has(id); }
  isCustom(id: string): boolean { return id === this.d.dimension.id; }

  get commandsEnabled(): boolean { return this.d.entry.commandsEnabled; }

  isTraveling(player: Player): boolean { return this.traveling.has(playerKey(player)); }

  private cooling(key: string): boolean { return system.currentTick < (this.cooldowns.get(key) ?? 0); }
  private setCooldown(key: string, ticks: number): void { this.cooldowns.set(key, system.currentTick + ticks); }

  private valid(player: Player): boolean {
    try {
      const v = (player as unknown as { isValid?: boolean | (() => boolean) }).isValid;
      return typeof v === "function" ? v.call(player) : v !== false;
    } catch { return false; }
  }

  private dimOf(player: Player): string | undefined {
    try { return player.dimension.id; } catch { return undefined; }
  }

  // =========================================================================
  // Triggers (src/dimension/data/world/entry_triggers.json)
  // =========================================================================

  private applies(t: EntryTrigger, dimId: string): boolean {
    if (!t.enabled) return false;
    if (t.direction === "both") return this.isOverworld(dimId) || this.isCustom(dimId);
    return t.direction === "enter" ? this.isOverworld(dimId) : this.isCustom(dimId);
  }

  matchBlock(player: Player, blockId: string): EntryTrigger | undefined {
    if (!this.d.entry.enabled) return undefined;
    const dimId = this.dimOf(player);
    if (!dimId) return undefined;
    for (const t of this.d.entry.triggers) {
      if (t.kind !== "block" || !this.applies(t, dimId)) continue;
      if (!t.blocks?.includes(blockId)) continue;
      if (t.sneak && !(player as unknown as { isSneaking?: boolean }).isSneaking) continue;
      if (!this.holds(player, t.item)) continue;
      return t;
    }
    return undefined;
  }

  matchItem(player: Player, itemId: string): EntryTrigger | undefined {
    if (!this.d.entry.enabled) return undefined;
    const dimId = this.dimOf(player);
    if (!dimId) return undefined;
    for (const t of this.d.entry.triggers) {
      if (t.kind !== "item" || !this.applies(t, dimId)) continue;
      if (t.item !== itemId) continue;
      if (t.sneak && !(player as unknown as { isSneaking?: boolean }).isSneaking) continue;
      return t;
    }
    return undefined;
  }

  // =========================================================================
  // Inventory
  // =========================================================================

  private selectedSlot(player: Player): Slot | undefined {
    try {
      const inv = player.getComponent(EntityComponentTypes.Inventory) as unknown as Inventory | undefined;
      return inv?.container?.getSlot(player.selectedSlotIndex);
    } catch { return undefined; }
  }

  private holds(player: Player, itemId?: string): boolean {
    if (!itemId) return true;
    const slot = this.selectedSlot(player);
    return !!slot?.hasItem() && slot.typeId === itemId;
  }

  private consume(player: Player, itemId: string): boolean {
    const slot = this.selectedSlot(player);
    if (!slot?.hasItem() || slot.typeId !== itemId) return false;
    try {
      if (slot.amount > 1) slot.amount = slot.amount - 1; else slot.setItem();
      return true;
    } catch { return false; }
  }

  private giveBack(player: Player, itemId: string): void {
    try {
      const inv = player.getComponent(EntityComponentTypes.Inventory) as unknown as Inventory | undefined;
      const left = inv?.container?.addItem(new ItemStack(itemId, 1));
      if (left) player.dimension.spawnItem(left, player.location);
    } catch {}
  }

  // =========================================================================
  // Freeze movement (movement only; the camera stays free)
  // =========================================================================

  freeze(player: Player, on: boolean): void {
    try {
      const perms = (player as unknown as {
        inputPermissions?: { setPermissionCategory(c: unknown, enabled: boolean): void };
      }).inputPermissions;
      const category = (mc as unknown as { InputPermissionCategory?: { Movement?: unknown } }).InputPermissionCategory?.Movement;
      if (perms && category !== undefined) perms.setPermissionCategory(category, !on);
    } catch {}
  }

  // =========================================================================
  // Return point / persisted shrines
  // =========================================================================

  private saveReturn(player: Player, rec: ReturnRecord): void {
    try { player.setDynamicProperty(this.d.dimension.returnPropertyKey, JSON.stringify(rec)); } catch {}
  }

  private loadReturn(player: Player): ReturnRecord | undefined {
    try {
      const raw = player.getDynamicProperty(this.d.dimension.returnPropertyKey);
      if (typeof raw !== "string") return undefined;
      const r = JSON.parse(raw) as Partial<ReturnRecord>;
      if ([r.x, r.y, r.z, r.shrineX, r.shrineZ].every((n) => typeof n === "number" && Number.isFinite(n))) return r as ReturnRecord;
    } catch {}
    return undefined;
  }

  /** Reads the shrines saved in the world (call once, after the world has loaded). */
  loadShrines(): void {
    try {
      const raw = world.getDynamicProperty(this.d.dimension.shrinesPropertyKey);
      if (typeof raw !== "string") return;
      const list = JSON.parse(raw) as Array<{ x: number; z: number; r: number }>;
      for (const s of list) {
        if (Number.isFinite(s.x) && Number.isFinite(s.z)) this.d.terrain.registerShrine(s.x, s.z, Number.isFinite(s.r) ? s.r : 8);
      }
    } catch {}
  }

  private saveShrines(): void {
    try { world.setDynamicProperty(this.d.dimension.shrinesPropertyKey, JSON.stringify(this.d.terrain.getShrines())); } catch {}
  }

  // =========================================================================
  // Travel
  // =========================================================================

  // ---- keeping the destination loaded ------------------------------------------
  // A teleport into a chunk that is not loaded can silently do nothing (worst for a frozen spectator),
  // so the destination gets a small ticking area for the duration of the trip, and the teleport is repeated until confirmed.

  private readonly pins = new Map<string, { dim: Dimension; name: string }>();

  private pin(key: string, dim: Dimension, x: number, y: number, z: number): void {
    try {
      this.unpin(key);
      const name = this.areaPrefix + String(key).replace(/[^a-zA-Z0-9]/g, "").slice(-12);
      dim.runCommand(`tickingarea add circle ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)} 2 ${name} true`);
      this.pins.set(key, { dim, name });
    } catch {}
  }

  /** Removes a ticking area left behind by an interrupted trip (a crash, a quit during the loading screen). */
  purgePins(key: string): void {
    this.unpin(key);
    const name = this.areaPrefix + String(key).replace(/[^a-zA-Z0-9]/g, "").slice(-12);
    for (const id of ["minecraft:overworld", this.d.dimension.id]) {
      try { world.getDimension(id).runCommand(`tickingarea remove ${name}`); } catch {}
    }
  }

  /** At world load: nothing of the custom dimension may stay loaded without a player. */
  releaseAllLoadedAreas(): void {
    try { world.getDimension(this.d.dimension.id).runCommand("tickingarea remove_all"); } catch {}
  }

  private unpin(key: string): void {
    const p = this.pins.get(key);
    if (!p) return;
    this.pins.delete(key);
    try { p.dim.runCommand(`tickingarea remove ${p.name}`); } catch {}
  }

  /**
   * Instant trip of a NON-player entity through the portal (Overworld <-> custom dimension, linked by shrine / coordinates).
   * Nothing is loaded or generated for it: when the other side is not loaded the entity simply stays where it is.
   */
  teleportEntity(entity: Entity, toCustom: boolean): boolean {
    try {
      const id = String(entity.id);
      if (this.ferried.has(id)) return false; // already waiting for its trip
      const { terrain } = this.d;
      const l = entity.location;
      let dest: FerryDest;
      if (toCustom) {
        const m = terrain.overworldToDimension(l.x, l.z);
        const existing = terrain.findShrineNear(m.x, m.z);
        const shrine = existing ?? terrain.dryPoint(m.x, m.z);
        dest = this.ferryDest("c:" + shrine.x + "," + shrine.z, () => this.prepareCustomDest(shrine, !!existing));
      } else {
        const m = terrain.dimensionToOverworld(l.x, l.z);
        dest = this.ferryDest("o:" + Math.floor(m.x / 8) + "," + Math.floor(m.z / 8), () => this.prepareOverworldDest(m));
      }
      if (dest.state === "failed") return false;
      if (dest.waiters.length >= FERRY_MAX_WAITERS) return false;
      this.ferried.add(id);
      dest.waiters.push(entity);
      dest.lastUse = system.currentTick;
      this.startFerry();
      return true;
    } catch (err) { logError("entity portal", err); return false; }
  }

  // ---- entity ferry: many entities share ONE prepared destination and are sent a few per tick ----
  private readonly ferried = new Set<string>();
  private readonly ferryDests = new Map<string, FerryDest>();
  private ferryTimer: number | undefined;
  private ferryPins = 0;

  private ferryDest(key: string, prepare: () => FerryPrep): FerryDest {
    let d = this.ferryDests.get(key);
    if (d && d.state === "failed" && system.currentTick - d.lastUse > 100) { this.ferryDests.delete(key); d = undefined; }
    if (d) return d;
    d = { key, state: "preparing", waiters: [], lastUse: system.currentTick, pin: undefined, to: undefined, dim: undefined };
    this.ferryDests.set(key, d);
    const dd = d, lim = this.d.portals.entityLimits;
    let prep: FerryPrep;
    try { prep = prepare(); } catch (err) { logError("entity destination", err); dd.state = "failed"; return dd; }
    dd.dim = prep.dim;
    dd.pin = this.pinForEntity(prep.dim, prep.pin.x, prep.pin.y, prep.pin.z);
    this.waitFor(
      () => prep.loaded(),
      (ok) => {
        try {
          if (!ok) { dd.state = "failed"; return; }
          dd.to = prep.finish();
          dd.state = "ready";
        } catch (err) { logError("entity destination", err); dd.state = "failed"; }
      },
      lim.waitTicks, 2,
    );
    return dd;
  }

  private prepareCustomDest(shrine: { x: number; z: number }, existing: boolean): FerryPrep {
    const { terrain, portals } = this.d;
    this.d.ensureReady();
    const dest = world.getDimension(this.d.dimension.id);
    const planned = terrain.planLanding(shrine.x, shrine.z);
    return {
      dim: dest, pin: { x: planned.x, y: planned.y, z: planned.z },
      loaded: () => dest.getBlock({ x: Math.floor(planned.x), y: planned.groundY, z: Math.floor(planned.z) }) !== undefined,
      finish: () => {
        if (!existing) terrain.reserveShrine(shrine.x, shrine.z);
        terrain.generateAround(dest, shrine.x, shrine.z);
        const landing = existing ? terrain.planLanding(shrine.x, shrine.z) : terrain.buildShrine(dest, shrine.x, shrine.z);
        terrain.ensureLandingPad(dest, landing);
        portals.ensureShrinePortal(dest, shrine.x, landing.groundY, shrine.z);
        this.saveShrines();
        return portals.standInside(dest, { x: landing.x, y: landing.groundY, z: landing.z }) ?? { x: landing.x, y: landing.y, z: landing.z };
      },
    };
  }

  private prepareOverworldDest(m: { x: number; z: number }): FerryPrep {
    const ow = world.getDimension("minecraft:overworld");
    let found: Vec3 | undefined;
    return {
      dim: ow, pin: { x: m.x, y: LOADING_HEIGHT_Y, z: m.z },
      loaded: () => { found = this.overworldSpot(ow, m.x, m.z); return found !== undefined; },
      finish: () => this.d.portals.ensureOverworld(ow, found as Vec3).spot, // the Overworld portal (created when there is none)
    };
  }

  private startFerry(): void {
    if (this.ferryTimer !== undefined) return;
    this.ferryTimer = system.runInterval(() => {
      try { this.ferryStep(); } catch (err) { logError("entity ferry", err); }
    }, 1);
  }

  private ferryStep(): void {
    const now = system.currentTick, lim = this.d.portals.entityLimits;
    let budget = lim.maxPerTick;
    for (const [key, d] of this.ferryDests) {
      if (d.state === "ready" && d.to && d.dim) {
        while (budget > 0 && d.waiters.length > 0) {
          const e = d.waiters.shift() as Entity;
          budget--;
          const id = String(e.id);
          this.ferried.delete(id);
          try {
            if (!e.isValid) continue;
            const to = { x: d.to.x + (Math.random() - 0.5) * 0.6, y: d.to.y, z: d.to.z + (Math.random() - 0.5) * 0.6 }; // spread: no stacking
            e.teleport(to, { dimension: d.dim, checkForBlocks: false, keepVelocity: false });
            this.d.portals.lockArrival(e);
            d.lastUse = now;
          } catch {}
        }
      } else if (d.state === "failed") {
        for (const e of d.waiters) this.ferried.delete(String(e.id));
        d.waiters.length = 0;
      }
      // a destination nobody has used for a while is released (its loaded area is removed)
      if (d.waiters.length === 0 && d.state !== "preparing" && now - d.lastUse > lim.keepTicks) {
        if (d.pin && d.dim) { try { d.dim.runCommand(`tickingarea remove ${d.pin}`); } catch {} }
        this.ferryDests.delete(key);
      }
    }
    if (this.ferryDests.size === 0 && this.ferryTimer !== undefined) { system.clearRun(this.ferryTimer); this.ferryTimer = undefined; }
  }

  /** A loaded area for an entity destination (removed with the destination). Returns its name. */
  private pinForEntity(dim: Dimension, x: number, y: number, z: number): string | undefined {
    const name = "pf_entity_" + (this.ferryPins++ % 6);
    try {
      try { dim.runCommand(`tickingarea remove ${name}`); } catch {}
      dim.runCommand(`tickingarea add circle ${Math.floor(x)} ${Math.floor(Math.max(-60, Math.min(300, y)))} ${Math.floor(z)} 2 ${name} true`);
      return name;
    } catch (err) { logError("entity pin", err); return undefined; }
  }

  /** Direct teleport (portal with fixed coordinates): the player is put on the ground when it can be found. */
  teleportSafely(player: Player, dim: Dimension, at: Vec3): void {
    let y = Math.max(-63, Math.min(318, at.y));
    try {
      const top = dim.getTopmostBlock({ x: Math.floor(at.x), z: Math.floor(at.z) });
      if (top && !top.isAir && top.y + 1 <= y) y = top.y + 1.01;
    } catch {}
    try { player.teleport({ x: at.x, y, z: at.z }, { dimension: dim, checkForBlocks: true, keepVelocity: false }); } catch (err) { logError("teleport", err); }
  }

  /** Teleports again (at most every `gap` ticks) while the player is not where the trip needs them. */
  private ensureAt(player: Player, dim: Dimension, at: Vec3, state: { last: number }, gap = 10): boolean {
    try {
      const loc = player.location;
      const arrived = this.dimOf(player) === dim.id && Math.hypot(loc.x - at.x, loc.z - at.z) < 8;
      if (!arrived && system.currentTick - state.last >= gap) {
        state.last = system.currentTick;
        player.teleport(at, { dimension: dim, checkForBlocks: false, keepVelocity: false });
      }
      return arrived;
    } catch { return false; }
  }

  private playSound(player: Player): void {
    try { player.playSound(SOUND_USE[0], { volume: 0.95, pitch: 1.0 }); } catch {}
    system.runTimeout(() => { try { player.playSound(SOUND_USE[1], { volume: 0.85, pitch: 1.0 }); } catch {} }, SOUND_DELAY_TICKS);
  }

  /** `trigger` may be omitted (admin command): no sound, no item consumed. */
  begin(player: Player, dir: "enter" | "exit" | "both", trigger?: EntryTrigger, doorAt?: Vec3): boolean {
    const key = playerKey(player);
    if (this.traveling.has(key) || this.cooling(key)) return false;

    const dimId = this.dimOf(player);
    if (!dimId) return false;
    const direction: "enter" | "exit" = dir === "both" ? (this.isOverworld(dimId) ? "enter" : "exit") : dir;
    if (direction === "enter" && !this.isOverworld(dimId)) return false;
    if (direction === "exit" && !this.isCustom(dimId)) return false;

    const spend = !!trigger?.item && !!trigger.consumeItem;
    if (spend && !this.consume(player, trigger!.item!)) return false;

    this.traveling.add(key);
    this.setCooldown(key, 40);
    // safety net: never leaves the player "traveling" forever
    system.runTimeout(() => {
      try {
        this.hideLoadingScreen(player, key, true);
        this.traveling.delete(key);
        if (this.valid(player)) this.freeze(player, false);
      } catch (err) { logError("travel safety net", err); }
    }, this.d.loading.maxHoldTicks + FREEZE_EXTRA_SAFETY_TICKS + LEAVE_WAIT_CHUNK_TICKS);

    if (trigger && trigger.sound !== false) this.playSound(player);
    const refund = spend ? (): void => this.giveBack(player, trigger!.item!) : undefined;

    system.runTimeout(() => {
      try {
        if (direction === "enter") this.enter(player, refund, doorAt);
        else this.leave(player, doorAt);
      } catch (err) {
        this.fail(player, direction, refund, err);
      }
    }, trigger ? TRIGGER_DELAY_TICKS : 1);
    return true;
  }

  private fail(player: Player, direction: "enter" | "exit", refund: (() => void) | undefined, err?: unknown): void {
    const key = playerKey(player);
    this.hideLoadingScreen(player, key, true);
    this.traveling.delete(key);
    if (!this.valid(player)) return;
    this.freeze(player, false);
    this.d.ambience.setHolding(player, false);
    if (direction === "enter") { try { refund?.(); } catch {} }
    try { if (this.isCustom(this.dimOf(player) ?? "")) player.sendMessage("§cThe journey failed. Please try again."); } catch {}
    this.d.terrain.endLoadingBoost();
    logError(`travel ${direction} failed`, err);
  }

  private waitFor(check: () => boolean, done: (ok: boolean) => void, maxTicks: number, every = 2): void {
    const probe = (): boolean => { try { return check(); } catch { return false; } };
    const finish = (ok: boolean): void => { try { done(ok); } catch (err) { logError("travel wait", err); } };
    if (probe()) { finish(true); return; }
    let waited = 0;
    const id = system.runInterval(() => {
      waited += every;
      const ok = probe();
      if (ok || waited >= maxTicks) { system.clearRun(id); finish(ok); }
    }, every);
  }

  // =========================================================================
  // ENTER
  // =========================================================================

  private enter(player: Player, refund?: () => void, doorAt?: Vec3): void {
    const { terrain, ambience } = this.d;
    this.d.ensureReady();

    const key = playerKey(player);
    const dest = world.getDimension(this.d.dimension.id);
    const from = player.location;
    // the portal block (when one was used) is the reference point, not the player
    const ref = doorAt ? { x: doorAt.x + 0.5, z: doorAt.z + 0.5 } : { x: from.x, z: from.z };

    // Overworld -> dimension (scale) and nearest shrine (or a new one)
    const target = terrain.overworldToDimension(ref.x, ref.z);
    const existing = terrain.findShrineNear(target.x, target.z);
    const shrine = existing ?? terrain.dryPoint(target.x, target.z); // never inside a river
    const planned = terrain.planLanding(shrine.x, shrine.z);

    this.saveReturn(player, { x: from.x, y: from.y, z: from.z, shrineX: shrine.x, shrineZ: shrine.z });
    ambience.prepareEntry(); // the dimension's start time is the Overworld's time right now (first entry only)
    terrain.beginLoadingBoost(this.d.loading.maxHoldTicks);
    ambience.setHolding(player, true);

    // Frozen, protected and under a black screen from the very first tick, so
    // the native loading screen of the teleport and our own screen are one.
    this.freeze(player, true);
    this.holdMode(player, true);
    this.showLoadingScreen(player);

    // the player goes straight to the shrine position; the destination is kept loaded and the teleport repeated until it happened
    this.pin(key, dest, planned.x, planned.y, planned.z);
    const at: Vec3 = { x: planned.x, y: planned.y, z: planned.z };
    const tp = { last: -1000 };
    this.ensureAt(player, dest, at, tp);

    this.waitFor(
      () => {
        const here = this.ensureAt(player, dest, at, tp);
        return here && dest.getBlock({ x: Math.floor(planned.x), y: planned.groundY, z: Math.floor(planned.z) }) !== undefined;
      },
      () => {
        try {
          if (!this.valid(player)) { this.cleanup(key); return; }
          this.arrive(player, dest, shrine, !!existing, refund);
        } catch (err) {
          this.fail(player, "enter", refund, err);
        }
      },
      ENTER_WAIT_CHUNK_TICKS,
      1,
    );
  }

  /**
   * The shrine cell is generated first and the shrine and landing pad are built
   * on it, so the player stands on solid ground while the rest of the core area
   * is generated behind the black screen.
   */
  private arrive(
    player: Player, dest: Dimension, shrine: { x: number; z: number }, shrineExists: boolean, refund?: () => void,
  ): void {
    const { terrain, ambience } = this.d;
    const key = playerKey(player);

    if (!shrineExists) terrain.reserveShrine(shrine.x, shrine.z); // registered BEFORE the chunk is generated: no tree/lava on the shrine
    terrain.generateAround(dest, shrine.x, shrine.z);
    const landing: StarterLanding = shrineExists
      ? terrain.planLanding(shrine.x, shrine.z)
      : terrain.buildShrine(dest, shrine.x, shrine.z);
    terrain.ensureLandingPad(dest, landing);
    this.d.portals.ensureShrinePortal(dest, shrine.x, landing.groundY, shrine.z); // the portal block is the way back
    this.saveShrines();

    // Only reposition if the player really is misplaced (avoids a second camera jump)
    try {
      const loc = player.location;
      // the player comes out INSIDE the portal block (and stays there without being sent back)
      const inside = this.d.portals.standInside(dest, { x: landing.x, y: landing.groundY, z: landing.z });
      const to = inside ?? { x: landing.x, y: landing.y, z: landing.z };
      const misplaced = this.dimOf(player) !== this.d.dimension.id ||
        Math.hypot(loc.x - to.x, loc.z - to.z) > 1.2 || Math.abs(loc.y - to.y) > 1.5;
      if (misplaced) player.teleport(to, { dimension: dest, checkForBlocks: false, keepVelocity: false });
      this.d.portals.lockArrival(player);
    } catch {}

    ambience.onEnter(player);

    // Keep the black screen until the terrain queue around the arrival is empty.
    this.hold(player, key, refund);
  }

  /** Holds the black screen (at least minHoldTicks, at most maxHoldTicks) while the terrain around the arrival is generated. */
  private hold(player: Player, key: string, refund?: () => void): void {
    const every = Math.max(1, this.d.loading.progressIntervalTicks);
    const minHold = this.d.loading.minHoldTicks;
    const maxHold = this.d.loading.maxHoldTicks;
    const { terrain } = this.d;
    let waited = 0;
    const id = system.runInterval(() => {
      waited += every;
      try {
        if (!this.valid(player) || this.dimOf(player) !== this.d.dimension.id) {
          system.clearRun(id);
          this.cleanup(key);
          return;
        }
        terrain.streamAroundPlayer(player);
        try { player.onScreenDisplay.setActionBar(`§7Generating ${this.label}...`); } catch {}

        if ((waited >= minHold && !terrain.pendingWork) || waited >= maxHold) {
          system.clearRun(id);
          this.release(player, key, `§7You step through the portal and arrive in ${this.label}.`);
        }
      } catch (err) {
        system.clearRun(id);
        this.fail(player, "enter", refund, err);
      }
    }, every);
  }

  // =========================================================================
  // Loading screen (black camera fade held until the arrival is ready)
  // =========================================================================

  private fade(player: Player, fadeIn: number, hold: number, fadeOut: number): void {
    try {
      const cam = (player as unknown as { camera?: { fade(o: unknown): void } }).camera;
      cam?.fade({
        fadeColor: this.d.loading.loadingScreen.color,
        fadeTime: { fadeInTime: fadeIn, holdTime: hold, fadeOutTime: fadeOut },
      });
    } catch {}
  }

  private readonly screenTimers = new Map<string, number>();

  /**
   * Black screen with a practically infinite hold. The fade is also re-sent every
   * `refreshTicks`, because the client may drop it when the dimension changes.
   */
  private showLoadingScreen(player: Player): void {
    const cfg = this.d.loading.loadingScreen;
    if (!cfg.fade) return;
    const key = playerKey(player);
    this.clearScreenTimer(key);
    this.fade(player, 0, cfg.holdSeconds, 0);
    const id = system.runInterval(() => {
      try {
        if (!this.valid(player) || !this.traveling.has(key)) { this.clearScreenTimer(key); return; }
        this.fade(player, 0, cfg.holdSeconds, 0);
      } catch (err) { logError("loading screen", err); }
    }, Math.max(1, cfg.refreshTicks));
    this.screenTimers.set(key, id);
  }

  private clearScreenTimer(key: string): void {
    const id = this.screenTimers.get(key);
    if (id !== undefined) { try { system.clearRun(id); } catch {} this.screenTimers.delete(key); }
  }

  /** Ends the held state: restores the game mode and fades the black screen out. */
  private hideLoadingScreen(player: Player | undefined, key: string, fadeOut: boolean): void {
    this.clearScreenTimer(key);
    this.unpin(key);
    if (!player || !this.valid(player)) return;
    this.holdMode(player, false);
    if (fadeOut && this.d.loading.loadingScreen.fade) this.fade(player, 0, 0, this.d.loading.loadingScreen.fadeOutSeconds);
  }

  // =========================================================================
  // Held state: spectator mode (nothing can hurt the player, no effects needed)
  // + movement locked. The previous game mode is remembered, also in a dynamic
  // property so it is restored even after a crash or re-login.
  // =========================================================================

  private readonly previousModes = new Map<string, string>();

  private holdMode(player: Player, on: boolean): void {
    const key = playerKey(player);
    const prop = this.d.dimension.gameModePropertyKey;
    const p = player as unknown as {
      getGameMode?: () => unknown; setGameMode?: (m: unknown) => void;
      getDynamicProperty(k: string): unknown; setDynamicProperty(k: string, v?: string): void;
    };
    const modes = (mc as unknown as { GameMode?: Record<string, unknown> }).GameMode;
    const lookup = (name: string): unknown =>
      modes?.[name] ?? modes?.[name.charAt(0).toUpperCase() + name.slice(1).toLowerCase()] ?? name.toLowerCase();
    try {
      if (on) {
        if (!this.previousModes.has(key)) {
          const current = String(p.getGameMode?.() ?? "survival");
          const saved = p.getDynamicProperty(prop);
          // spectator here means "left over from an unfinished trip": keep the saved mode
          const keep = current.toLowerCase() === "spectator" && typeof saved === "string" ? saved : current;
          this.previousModes.set(key, keep);
          try { p.setDynamicProperty(prop, keep); } catch {}
        }
        try { p.setGameMode?.(lookup("spectator")); } catch { try { player.runCommand("gamemode spectator @s"); } catch {} }
        return;
      }
      const stored = this.previousModes.get(key) ?? p.getDynamicProperty(prop);
      this.previousModes.delete(key);
      if (typeof stored !== "string") return;
      try { p.setGameMode?.(lookup(stored)); } catch { try { player.runCommand(`gamemode ${stored.toLowerCase()} @s`); } catch {} }
      try { p.setDynamicProperty(prop, undefined); } catch {}
    } catch {}
  }

  private cleanup(key: string): void {
    this.d.terrain.endLoadingBoost();
    this.hideLoadingScreen(undefined, key, false);
    this.traveling.delete(key);
  }

  private release(player: Player, key: string, message: string): void {
    this.d.terrain.endLoadingBoost();
    this.hideLoadingScreen(player, key, true);
    this.freeze(player, false);
    this.d.ambience.setHolding(player, false);
    this.d.ambience.refreshLighting(player);
    this.d.ambience.scheduleMusic(player);
    this.traveling.delete(key);
    this.setCooldown(key, 60);
    try { player.onScreenDisplay.setActionBar(""); } catch {}
    try { player.sendMessage(message); } catch {}
  }

  // =========================================================================
  // LEAVE
  // =========================================================================

  private leave(player: Player, doorAt?: Vec3): void {
    const { terrain, ambience } = this.d;
    const key = playerKey(player);
    // Reference point: the exit door that was used (second door); without one (item / command) the player's position
    const here = doorAt ? { x: doorAt.x + 0.5, y: doorAt.y, z: doorAt.z + 0.5 } : player.location;
    const rec = this.loadReturn(player);

    // Decide where to return
    let tx: number, tz: number;
    let exactY: number | undefined;
    const near = terrain.findShrineNear(here.x, here.z);
    if (rec && near && near.x === rec.shrineX && near.z === rec.shrineZ) {
      tx = rec.x; tz = rec.z; exactY = rec.y;                 // same shrine: exact point of origin
    } else {
      const m = terrain.dimensionToOverworld(here.x, here.z); // other door: its own coordinates (x / scale)
      tx = m.x + 0.5; tz = m.z + 0.5;
    }

    terrain.forgetPlayer(key);
    ambience.onLeave(player, true);
    this.freeze(player, true);
    this.holdMode(player, true);
    this.showLoadingScreen(player);

    const ow = world.getDimension("minecraft:overworld");
    const startY = exactY !== undefined ? exactY + 0.1 : LOADING_HEIGHT_Y;
    this.pin(key, ow, tx, startY, tz);
    const at: Vec3 = { x: tx, y: startY, z: tz };
    const tp = { last: -1000 };
    this.ensureAt(player, ow, at, tp);

    let found: Vec3 | undefined;
    this.waitFor(
      () => {
        if (!this.ensureAt(player, ow, at, tp)) return false;
        found = this.overworldSpot(ow, tx, tz, exactY);
        return found !== undefined;
      },
      (ok) => {
        try {
          if (!this.valid(player)) { this.traveling.delete(key); return; }
          let spot = ok && found ? found : this.fallbackSpot(ow, rec, tx, tz);
          // the Overworld end: use the portal near the arrival point, or create one there
          spot = this.d.portals.ensureOverworld(ow, spot).spot;
          const loc = player.location;
          if (Math.abs(loc.y - spot.y) > 0.6 || Math.hypot(loc.x - spot.x, loc.z - spot.z) > 1.5) {
            player.teleport(spot, { dimension: ow, checkForBlocks: false, keepVelocity: false });
          }
          this.d.portals.lockArrival(player); // the player stands inside the Overworld portal: no new trip until they step out
          ambience.onLeave(player, true); // fog / music are removed again now that the player is really in the Overworld
          this.hideLoadingScreen(player, key, true);
          this.freeze(player, false);
          ambience.clearNightIfEmpty(key);
          this.traveling.delete(key);
          this.setCooldown(key, 30);
          player.sendMessage(ok ? "§7The portal leads you back to the Overworld." : "§eReturned via a safe fallback point (the terrain took too long to load).");
        } catch (err) {
          this.fail(player, "exit", undefined, err);
        }
      },
      LEAVE_WAIT_CHUNK_TICKS,
      5,
    );
  }

  /**
   * Looks for a safe spot in the Overworld. Returns `undefined` while the chunk
   * has not loaded (so waitFor keeps waiting).
   */
  private overworldSpot(ow: Dimension, x: number, z: number, exactY?: number): Vec3 | undefined {
    const bx = Math.floor(x), bz = Math.floor(z);

    if (exactY !== undefined) {
      const y = Math.floor(exactY);
      const feet = ow.getBlock({ x: bx, y, z: bz });
      if (!feet) return undefined;                                    // not loaded yet
      const head = ow.getBlock({ x: bx, y: y + 1, z: bz });
      const floor = ow.getBlock({ x: bx, y: y - 1, z: bz });
      if (feet.isAir && head?.isAir && floor && !floor.isAir && !floor.isLiquid && !UNSAFE_GROUND.has(floor.typeId)) {
        return { x: bx + 0.5, y: y + 0.05, z: bz + 0.5 };
      }
    }

    // ground by column: if the chunk is not loaded, getTopmostBlock throws
    let center;
    try { center = ow.getTopmostBlock({ x: bx, z: bz }); } catch { return undefined; }

    const offsets: Array<[number, number]> = [[0, 0]];
    for (const r of [2, 4, 6, 8, 10, 12]) {
      offsets.push([r, 0], [-r, 0], [0, r], [0, -r], [r, r], [r, -r], [-r, r], [-r, -r]);
    }
    for (const [dx, dz] of offsets) {
      try {
        const top = dx === 0 && dz === 0 ? center : ow.getTopmostBlock({ x: bx + dx, z: bz + dz });
        if (!top || top.isAir || top.y < -63 || top.y > 300 || UNSAFE_GROUND.has(top.typeId) || top.isLiquid) continue;
        const a1 = ow.getBlock({ x: top.x, y: top.y + 1, z: top.z });
        const a2 = ow.getBlock({ x: top.x, y: top.y + 2, z: top.z });
        if (!a1?.isAir || !a2?.isAir) continue;
        return { x: top.x + 0.5, y: top.y + 1.01, z: top.z + 0.5 };
      } catch {}
    }
    return center && !center.isAir && center.y >= -63 && center.y <= 300 ? { x: bx + 0.5, y: center.y + 1.01, z: bz + 0.5 } : undefined;
  }

  /** Last resort: a point on the ground (return point, world spawn or the waiting column); never a point in the air. */
  private fallbackSpot(ow: Dimension, rec: ReturnRecord | undefined, x: number, z: number): Vec3 {
    const candidates: Array<{ x: number; z: number; y?: number }> = [];
    if (rec) candidates.push({ x: rec.x, z: rec.z, y: rec.y });
    try { const sp = world.getDefaultSpawnLocation(); candidates.push({ x: sp.x + 0.5, z: sp.z + 0.5, y: sp.y + 1 }); } catch {}
    candidates.push({ x, z });
    for (const c of candidates) {
      try {
        const top = ow.getTopmostBlock({ x: Math.floor(c.x), z: Math.floor(c.z) });
        if (top && !top.isAir && !top.isLiquid && top.y >= -63 && top.y <= 300) return { x: c.x, y: top.y + 1.01, z: c.z };
      } catch {}
    }
    const c = candidates[0];
    return { x: c.x, y: Math.max(-60, Math.min(300, c.y ?? LOADING_HEIGHT_Y)), z: c.z };
  }

  // =========================================================================
  // Spawn / relogging inside the dimension
  // =========================================================================

  onPlayerSpawn(player: Player): void {
    this.d.ensureReady();
    const key = playerKey(player);
    this.freeze(player, false);
    if (!this.traveling.has(key)) this.holdMode(player, false);

    const dimId = this.dimOf(player);
    if (!dimId) return;

    if (this.isOverworld(dimId)) {
      this.d.ambience.onLeave(player, true);
      this.d.ambience.clearNightIfEmpty(key);
      this.purgePins(key);
      return;
    }
    if (!this.isCustom(dimId)) return;

    const { terrain, ambience } = this.d;
    const dim = player.dimension;
    const loc = player.location;
    try {
      terrain.generateAround(dim, loc.x, loc.z);
      const top = terrain.topYAt(Math.floor(loc.x), Math.floor(loc.z));
      if (loc.y < top - 2) {
        player.teleport(
          { x: loc.x, y: top + 1.01, z: loc.z },
          { dimension: dim, checkForBlocks: false, keepVelocity: false },
        );
      }
    } catch {}
    ambience.onEnter(player);
  }

  /** Removes state for a player who left the game. */
  onPlayerLeaveGame(playerId: string): void {
    this.hideLoadingScreen(undefined, playerId, false);
    this.traveling.delete(playerId);
    this.cooldowns.delete(playerId);
    this.d.portals.forget(playerId);
    this.d.terrain.forgetPlayer(playerId);
  }
}
