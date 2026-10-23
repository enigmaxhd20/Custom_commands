import { BlockPermutation, BlockVolume, system, world } from "@minecraft/server";
import type { Dimension, Player } from "@minecraft/server";
import { logError } from "./log";
import { portalComponentActive } from "./PortalComponent";
import type { PortalJson, Vec3 } from "./types";

// ===========================================================================
// PortalManager — everything about the portal block, in one place.
//
//  • Standing inside the portal block for `stayTicks` activates it (particles, sound and a camera shake that grows
//    while waiting). The same block works in the Overworld and in the custom dimension.
//  • The POSITION OF THE PORTAL BLOCK is the reference of every trip (not the shrine or any other structure).
//  • build(): a nether-portal shaped frame with portal blocks inside. Used for the portal of the shrine and for the
//    portal that is created in the Overworld when there is none to connect to.
//  • Nothing here knows the generator or the travel code: the owner passes callbacks to watch().
//  • Data comes from world/portal.json (block ids, size, timings, shake, search / creation rules).
// ===========================================================================

const OVERWORLD_IDS = new Set(["overworld", "minecraft:overworld"]);
/** Blocks that are replaced by the floor of a created portal (a hole or water under it). */
const FLOOR_FILL = ["minecraft:air", "minecraft:water", "minecraft:flowing_water", "minecraft:lava", "minecraft:flowing_lava"];

const WORLD_MIN_Y = -64, WORLD_MAX_Y = 318;

export interface PortalHandlers {
  /** The player stayed long enough inside the portal block at `at`. */
  onUse(player: Player, at: Vec3): void;
  /** True while the player is travelling (the portal ignores them). */
  busy(player: Player): boolean;
}

export type PortalSearch = { kind: "found"; at: Vec3 } | { kind: "none" } | { kind: "unloaded" };

export class PortalManager {
  private readonly stay = new Map<string, number>();
  private readonly lock = new Set<string>();
  private lastShake = new Map<string, number>();
  private timer: number | undefined;
  private handlers: PortalHandlers | undefined;
  private static readonly STEP = 4;

  constructor(private readonly cfg: PortalJson, private readonly customDimensionId: string) {}

  get enabled(): boolean { return this.cfg.enabled !== false; }
  /** Is this block one of the portal? */
  isPortalBlock(typeId: string): boolean { return typeId === this.cfg.block; }

  private inScope(dimId: string): boolean { return OVERWORLD_IDS.has(dimId) || dimId === this.customDimensionId; }
  private key(player: Player): string { return String(player.id ?? player.name); }

  // =========================================================================
  // Using the portal
  // =========================================================================

  /** Starts the watcher (once). */
  watch(handlers: PortalHandlers): void {
    this.handlers = handlers;
    if (this.timer !== undefined || !this.enabled) return;
    this.timer = system.runInterval(() => {
      try { this.step(); } catch (err) { logError("portal watcher", err); }
    }, PortalManager.STEP);
  }

  // =========================================================================
  // Breaking the frame breaks the portal
  // =========================================================================

  /** Subscribes to the events that remove blocks (a player breaking one, an explosion). Call once. */
  watchBreaks(): void {
    if (this.breaksWatched || !this.enabled) return;
    this.breaksWatched = true;
    type Ev = { block?: { dimension: Dimension; location: Vec3 }; dimension?: Dimension };
    const hook = (source: unknown, name: string): void => {
      const e = (source as Record<string, { subscribe?: (cb: (ev: Ev) => void) => unknown } | undefined>)[name];
      if (!e || typeof e.subscribe !== "function") return;
      e.subscribe((ev) => {
        try {
          const block = ev.block;
          if (!block) return;
          const dim = block.dimension ?? ev.dimension;
          if (!dim || !this.inScope(dim.id)) return;
          const l = block.location;
          system.run(() => { try { this.collapseNear(dim, l.x, l.y, l.z); } catch (err) { logError("portal collapse", err); } });
        } catch (err) { logError("portal break event", err); }
      });
    };
    hook(world.afterEvents, "playerBreakBlock");
    hook(world.afterEvents, "blockExplode");
  }
  private breaksWatched = false;

  private typeAt(dim: Dimension, x: number, y: number, z: number): string | undefined | null {
    if (y < WORLD_MIN_Y || y > WORLD_MAX_Y) return undefined;
    try { const b = dim.getBlock({ x, y, z }); return b ? b.typeId : null; } catch { return null; } // null = not loaded
  }

  /** Portal blocks next to a removed block: every portal that lost a frame block disappears. */
  collapseNear(dim: Dimension, x: number, y: number, z: number): void {
    const seen = new Set<string>();
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const cx = Math.floor(x) + dx, cy = Math.floor(y) + dy, cz = Math.floor(z) + dz;
      if (seen.has(cx + "," + cy + "," + cz) || this.typeAt(dim, cx, cy, cz) !== this.cfg.block) continue;
      const cells = this.portalCluster(dim, cx, cy, cz);
      for (const c of cells) seen.add(c.x + "," + c.y + "," + c.z);
      if (!this.frameIntact(dim, cells)) this.breakPortal(dim, cells);
    }
  }

  /** Connected portal blocks (6 neighbours), at most 256. */
  private portalCluster(dim: Dimension, x: number, y: number, z: number): Vec3[] {
    const out: Vec3[] = [], seen = new Set<string>([x + "," + y + "," + z]), queue: Vec3[] = [{ x, y, z }];
    while (queue.length > 0 && out.length < 256) {
      const c = queue.pop() as Vec3;
      out.push(c);
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }, k = n.x + "," + n.y + "," + n.z;
        if (seen.has(k) || this.typeAt(dim, n.x, n.y, n.z) !== this.cfg.block) continue;
        seen.add(k); queue.push(n);
      }
    }
    return out;
  }

  /** The frame of the portal made of `cells`: left / right columns, bottom / top rows (corners are not needed). Unloaded cells count as intact. */
  private frameIntact(dim: Dimension, cells: Vec3[]): boolean {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const c of cells) {
      x0 = Math.min(x0, c.x); x1 = Math.max(x1, c.x); y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y); z0 = Math.min(z0, c.z); z1 = Math.max(z1, c.z);
    }
    const alongX = z0 === z1; // the portal plane is a row of constant z (as build() makes it); otherwise constant x
    const need: Vec3[] = [];
    for (let y = y0; y <= y1; y++) {
      if (alongX) { need.push({ x: x0 - 1, y, z: z0 }, { x: x1 + 1, y, z: z0 }); }
      else { need.push({ x: x0, y, z: z0 - 1 }, { x: x0, y, z: z1 + 1 }); }
    }
    if (alongX) for (let x = x0; x <= x1; x++) need.push({ x, y: y0 - 1, z: z0 }, { x, y: y1 + 1, z: z0 });
    else for (let z = z0; z <= z1; z++) need.push({ x: x0, y: y0 - 1, z }, { x: x0, y: y1 + 1, z });
    for (const n of need) {
      const t = this.typeAt(dim, n.x, n.y, n.z);
      if (t === null || t === undefined) continue;
      if (t !== this.cfg.frame) return false;
    }
    return true;
  }

  private breakPortal(dim: Dimension, cells: Vec3[]): void {
    for (const c of cells) {
      try { dim.setBlockType({ x: c.x, y: c.y, z: c.z }, "minecraft:air"); } catch (err) { logError("portal break", err); }
    }
    try { dim.playSound("random.glass", { x: cells[0].x + 0.5, y: cells[0].y + 0.5, z: cells[0].z + 0.5 }); } catch {}
  }

  /** Forgets a player that left the game. */
  forget(playerId: string): void {
    this.stay.delete(playerId); this.lock.delete(playerId); this.lastShake.delete(playerId);
  }

  private portalCellAt(player: Player): Vec3 | undefined {
    const loc = player.location;
    for (const dy of [0, 1]) {
      const bx = Math.floor(loc.x), by = Math.floor(loc.y) + dy, bz = Math.floor(loc.z);
      if (by < -64 || by > 318) continue; // outside the world
      let b; try { b = player.dimension.getBlock({ x: bx, y: by, z: bz }); } catch { continue; }
      if (b && b.typeId === this.cfg.block) return { x: bx, y: by, z: bz };
    }
    return undefined;
  }

  private step(): void {
    const h = this.handlers;
    if (!h) return;
    if (portalComponentActive()) return; // the block's custom component does the detection
    const seen = new Set<string>();
    for (const player of world.getAllPlayers()) {
      let key = "";
      try {
        key = this.key(player);
        seen.add(key);
        const dimId = player.dimension.id;
        if (!this.inScope(dimId)) { this.leaveState(player, key, true); continue; }
        if (h.busy(player)) continue; // lock and stay time stay as they are while travelling
        const at = this.portalCellAt(player);
        if (!at) { this.leaveState(player, key, true); continue; }
        if (this.lock.has(key)) continue;

        const before = this.stay.get(key) ?? 0;
        const stay = before + PortalManager.STEP;
        this.stay.set(key, stay);
        const need = Math.max(PortalManager.STEP, this.cfg.stayTicks);
        if (before === 0) this.playSound(player);
        this.particles(player);
        this.shake(player, key, Math.min(1, stay / need));
        if (stay >= need) {
          this.stay.delete(key);
          this.lock.add(key); // no new use until the player stepped out of the portal block
          this.stopShake(player);
          h.onUse(player, at);
        }
      } catch (err) { logError("portal player", err); if (key) this.stay.delete(key); }
    }
    for (const k of [...this.stay.keys()]) if (!seen.has(k)) this.forget(k);
  }

  private leaveState(player: Player, key: string, unlock: boolean): void {
    if (this.stay.delete(key)) this.stopShake(player);
    if (unlock) this.lock.delete(key);
  }

  private playSound(player: Player): void {
    if (!this.cfg.sound) return;
    try { player.playSound(this.cfg.sound, { volume: 0.6 }); } catch {}
  }

  private particles(player: Player): void {
    const p = this.cfg.particle;
    if (!p) return;
    try {
      const loc = player.location;
      const n = Math.max(1, this.cfg.particlesPerStep ?? 4);
      for (let i = 0; i < n; i++) {
        player.dimension.spawnParticle(p, { x: loc.x + (Math.random() - 0.5), y: loc.y + Math.random() * 1.8, z: loc.z + (Math.random() - 0.5) });
      }
    } catch {}
  }

  // ---- camera shake -----------------------------------------------------------

  private shake(player: Player, key: string, progress: number): void {
    const s = this.cfg.shake;
    if (!s || !s.enabled) return;
    const now = system.currentTick;
    if (now - (this.lastShake.get(key) ?? -1000) < Math.max(1, s.intervalTicks)) return;
    this.lastShake.set(key, now);
    const intensity = s.startIntensity + (s.endIntensity - s.startIntensity) * progress;
    const seconds = Math.max(0.1, (s.intervalTicks * 2) / 20);
    try { player.runCommand(`camerashake add @s ${intensity.toFixed(3)} ${seconds.toFixed(2)} ${s.type}`); } catch {}
  }

  /** Stops the shake (the player stepped out, or the trip started). */
  stopShake(player: Player): void {
    try { this.lastShake.delete(this.key(player)); } catch {}
    if (!this.cfg.shake?.enabled) return;
    try { player.runCommand("camerashake stop @s"); } catch {}
  }

  // =========================================================================
  // Building
  // =========================================================================

  private portalPerm(): BlockPermutation | undefined {
    for (const states of [{ "minecraft:cardinal_direction": "north" }, {}] as Array<Record<string, string>>) {
      try { return BlockPermutation.resolve(this.cfg.block, states); } catch {}
    }
    return undefined;
  }

  private fill(dim: Dimension, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, block: string | BlockPermutation, only?: string[]): boolean {
    if (y2 < y1 || x2 < x1 || z2 < z1) return true;
    try {
      dim.fillBlocks(new BlockVolume({ x: x1, y: y1, z: z1 }, { x: x2, y: y2, z: z2 }), block, only ? { blockFilter: { includeTypes: only } } : undefined);
      return true;
    } catch (err) { logError("portal fill", err); return false; }
  }

  /**
   * Nether-portal shaped frame (corners left out) along the X axis. The first interior column is `x`, the portal
   * plane is the cell row `z` and `baseY` is the row of the frame's bottom (the floor level).
   * `strip`: also clears a 3-deep area around the plane and gives it a floor (for a portal created in the open).
   */
  build(dim: Dimension, x: number, baseY: number, z: number, strip: boolean): boolean {
    const w = Math.max(1, this.cfg.width), hgt = Math.max(2, this.cfg.height);
    const x0 = x - 1, x1 = x + w; // frame columns
    const top = baseY + hgt + 1;
    let ok = true;
    if (strip) {
      ok = this.fill(dim, x0, baseY + 1, z - 1, x1, top + 1, z + 1, "minecraft:air") && ok;
      ok = this.fill(dim, x0, baseY, z - 1, x1, baseY, z + 1, this.cfg.frame, FLOOR_FILL) && ok;
    }
    ok = this.fill(dim, x0, baseY + 1, z, x0, top - 1, z, this.cfg.frame) && ok;
    ok = this.fill(dim, x1, baseY + 1, z, x1, top - 1, z, this.cfg.frame) && ok;
    ok = this.fill(dim, x0 + 1, baseY, z, x1 - 1, baseY, z, this.cfg.frame) && ok;
    ok = this.fill(dim, x0 + 1, top, z, x1 - 1, top, z, this.cfg.frame) && ok;
    ok = this.fill(dim, x, baseY + 1, z, x + w - 1, baseY + hgt, z, this.portalPerm() ?? this.cfg.block) && ok;
    return ok;
  }

  /** The portal of a shrine: placed (or restored when somebody broke it) next to the landing point. */
  ensureShrinePortal(dim: Dimension, shrineX: number, groundY: number, shrineZ: number): void {
    try {
      const x = shrineX + this.cfg.shrine.dx, z = shrineZ + this.cfg.shrine.dz;
      const here = dim.getBlock({ x, y: groundY + 1, z })?.typeId;
      if (here === this.cfg.block) return;
      this.build(dim, x, groundY, z, false);
    } catch (err) { logError("shrine portal", err); }
  }

  // =========================================================================
  // Finding / creating the portal of the Overworld
  // =========================================================================

  /** Looks for a portal block around (x, y, z). `unloaded` while the area is not loaded yet. */
  findNear(dim: Dimension, x: number, y: number, z: number): PortalSearch {
    const r = Math.max(1, this.cfg.overworld.searchRadius), hgt = Math.max(1, this.cfg.overworld.searchHeight);
    const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z);
    let best: Vec3 | undefined;
    let bestD = Infinity;
    let unloaded = false;
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dy = -hgt; dy <= hgt; dy++) {
          const yy = by + dy;
          if (yy < WORLD_MIN_Y || yy > WORLD_MAX_Y) continue;
          let b;
          try { b = dim.getBlock({ x: bx + dx, y: yy, z: bz + dz }); } catch { continue; }
          if (!b) { unloaded = true; break; }
          if (b.typeId !== this.cfg.block) continue;
          const d = dx * dx + dz * dz + dy * dy;
          if (d < bestD) { bestD = d; best = { x: bx + dx, y: by + dy, z: bz + dz }; }
        }
      }
    }
    if (best) return { kind: "found", at: best };
    return unloaded ? { kind: "unloaded" } : { kind: "none" };
  }

  /** A free cell in front of (or behind) the portal block, along the normal of its plane. */
  private standingSpot(dim: Dimension, at: Vec3): Vec3 | undefined {
    let state: unknown;
    try { state = dim.getBlock(at)?.permutation.getState("minecraft:cardinal_direction"); } catch {}
    const alongX = state === "east" || state === "west" ? false : true; // plane runs along X for north/south
    const candidates: Array<[number, number]> = alongX ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
    for (const [ox, oz] of candidates) {
      const px = at.x + ox, pz = at.z + oz;
      // feet = the row of the portal's bottom: go down to the floor
      for (let y = at.y; y >= at.y - 4; y--) {
        const feet = dim.getBlock({ x: px, y, z: pz });
        const head = dim.getBlock({ x: px, y: y + 1, z: pz });
        const floor = dim.getBlock({ x: px, y: y - 1, z: pz });
        if (!feet || !head || !floor) break;
        if (feet.isAir && head.isAir && !floor.isAir && !floor.isLiquid) return { x: px + 0.5, y: y + 0.05, z: pz + 0.5 };
      }
    }
    return undefined;
  }

  /**
   * The Overworld end of a trip. `spot` is a safe standing point near where the player should come out.
   * An existing portal within the search radius is used (the player is put in front of it); otherwise one is created
   * on `spot` when `overworld.createIfMissing` is on. Returns the point where the player must be placed.
   */
  ensureOverworld(dim: Dimension, spot: Vec3): { spot: Vec3; created: boolean } {
    try {
      if (!this.enabled) return { spot, created: false };
      const res = this.findNear(dim, spot.x, spot.y, spot.z);
      if (res.kind === "found") return { spot: this.standingSpot(dim, res.at) ?? spot, created: false };
      // "unloaded" (part of the search area is not loaded) still builds: the player is standing here, so this spot is loaded
      if (!this.cfg.overworld.createIfMissing) return { spot, created: false };

      const w = Math.max(1, this.cfg.width);
      const bx = Math.floor(spot.x), bz = Math.floor(spot.z), groundY = Math.floor(spot.y) - 1;
      if (groundY < WORLD_MIN_Y || groundY + this.cfg.height + 3 > WORLD_MAX_Y) return { spot, created: false };
      if (!this.build(dim, bx, groundY, bz, true)) return { spot, created: false };
      return { spot: { x: bx + w / 2, y: groundY + 1.05, z: bz + 1.5 }, created: true };
    } catch (err) {
      logError("overworld portal", err);
      return { spot, created: false };
    }
  }
}
