import { BlockPermutation, BlockVolume, system, world } from "@minecraft/server";
import type { Dimension, Player } from "@minecraft/server";
import { logError } from "./log";
import { isCreative, lockPortalArrival, portalComponentActive } from "./PortalComponent";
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
  // Frame events: breaking the frame breaks the portal, flint and steel lights it
  //   Event driven and cheap: nothing runs unless a block of the FRAME type is removed / moved / clicked.
  // =========================================================================

  // ---- portal blocks placed by a player are never removed by the structure checks ----
  private placed: Set<string> | undefined;
  private saveTimer: number | undefined;
  private static readonly PLACED_KEY = "paleforest:player_portal_blocks";
  private static readonly PLACED_MAX = 1000;

  private placedSet(): Set<string> {
    if (this.placed) return this.placed;
    this.placed = new Set<string>();
    try {
      const raw = world.getDynamicProperty(PortalManager.PLACED_KEY);
      if (typeof raw === "string") for (const k of JSON.parse(raw) as string[]) this.placed.add(k);
    } catch {}
    return this.placed;
  }
  private pkey(dim: Dimension, x: number, y: number, z: number): string { return dim.id + "|" + Math.floor(x) + "," + Math.floor(y) + "," + Math.floor(z); }
  private isPlayerPlaced(dim: Dimension, x: number, y: number, z: number): boolean { return this.placedSet().has(this.pkey(dim, x, y, z)); }
  private markPlaced(dim: Dimension, x: number, y: number, z: number, on: boolean): void {
    const set = this.placedSet(), k = this.pkey(dim, x, y, z);
    if (on) { set.delete(k); set.add(k); while (set.size > PortalManager.PLACED_MAX) set.delete(set.values().next().value as string); }
    else if (!set.delete(k)) return;
    if (this.saveTimer !== undefined) return;
    this.saveTimer = system.runTimeout(() => {
      this.saveTimer = undefined;
      try { world.setDynamicProperty(PortalManager.PLACED_KEY, JSON.stringify([...this.placedSet()])); } catch {}
    }, 40);
  }

  /** Subscribes to the world events (once): frame removed by a player / explosion / piston, flint and steel on a frame. */
  watchWorld(): void {
    if (this.eventsWatched || !this.enabled) return;
    this.eventsWatched = true;
    const frame = this.cfg.frame;
    const sub = (source: unknown, name: string, cb: (ev: Record<string, unknown>) => void): void => {
      const e = (source as Record<string, { subscribe?: (f: (ev: Record<string, unknown>) => void) => unknown } | undefined>)[name];
      if (e && typeof e.subscribe === "function") e.subscribe((ev) => { try { cb(ev); } catch (err) { logError("portal " + name, err); } });
    };
    type B = { dimension: Dimension; location: Vec3 };
    const check = (block: B | undefined, permKey: string, ev: Record<string, unknown>): void => {
      if (!block) return;
      const perm = ev[permKey] as { type?: { id?: string } } | undefined;
      if (perm?.type?.id !== frame) return; // only a removed FRAME block can break a portal
      const dim = block.dimension;
      if (!dim || !this.inScope(dim.id)) return;
      const l = block.location;
      system.run(() => this.collapseNear(dim, l.x, l.y, l.z));
    };
    // a portal block put down by a player stays: it is never removed by the checks
    sub(world.afterEvents, "playerPlaceBlock", (ev) => {
      const block = ev.block as (B & { typeId: string }) | undefined;
      if (block && block.typeId === this.cfg.block) this.markPlaced(block.dimension, block.location.x, block.location.y, block.location.z, true);
    });
    // a portal block that is removed takes the rest of its portal with it (like the Nether)
    const portalGone = (block: B | undefined, permKey: string, ev: Record<string, unknown>): void => {
      if (!block) return;
      const perm = ev[permKey] as { type?: { id?: string } } | undefined;
      if (perm?.type?.id !== this.cfg.block) return;
      const dim = block.dimension;
      if (!dim || !this.inScope(dim.id)) return;
      const l = block.location;
      this.markPlaced(dim, l.x, l.y, l.z, false);
      system.run(() => this.breakNeighbourPortals(dim, l.x, l.y, l.z));
    };
    sub(world.afterEvents, "playerBreakBlock", (ev) => portalGone(ev.block as B | undefined, "brokenBlockPermutation", ev));
    sub(world.afterEvents, "blockExplode", (ev) => portalGone(ev.block as B | undefined, "explodedBlockPermutation", ev));
    sub(world.afterEvents, "playerBreakBlock", (ev) => check(ev.block as B | undefined, "brokenBlockPermutation", ev));
    sub(world.afterEvents, "blockExplode", (ev) => check(ev.block as B | undefined, "explodedBlockPermutation", ev));
    sub(world.afterEvents, "pistonActivate", (ev) => {
      const piston = ev.piston as { getAttachedBlocks?: () => B[]; block?: B } | undefined;
      let list: B[] = [];
      try { list = piston?.getAttachedBlocks?.() ?? []; } catch {}
      const moved = list.filter((b) => { try { return (b as unknown as { typeId: string }).typeId === frame; } catch { return false; } });
      if (moved.length === 0) return; // no frame block moves: nothing to do
      const dim = piston?.block?.dimension;
      if (!dim || !this.inScope(dim.id)) return;
      // a moved frame block left the cell next to it (one step away): check around the old and the new cell
      system.runTimeout(() => {
        for (const b of moved) {
          for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            try { this.collapseNear(dim, b.location.x + dx, b.location.y + dy, b.location.z + dz); } catch {}
          }
        }
      }, 2);
    });
    // flint and steel on a frame block lights a complete frame
    const item = this.cfg.ignite?.item ?? "minecraft:flint_and_steel";
    if (this.cfg.ignite?.enabled !== false) {
      sub(world.beforeEvents, "playerInteractWithBlock", (ev) => {
        const block = ev.block as (B & { typeId: string }) | undefined;
        const stack = ev.itemStack as { typeId?: string } | undefined;
        if (!block || stack?.typeId !== item || block.typeId !== frame || ev.isFirstEvent === false) return;
        if (!this.inScope(block.dimension.id)) return;
        const found = this.findFrameFor(block.dimension, block.location);
        if (!found) return; // not a complete frame: the flint and steel behaves as usual
        ev.cancel = true;
        const dim = block.dimension, player = ev.player as Player;
        system.run(() => this.light(dim, found, player));
      });
    }
  }
  private eventsWatched = false;

  /** Old name, kept so existing callers still work. */
  watchBreaks(): void { this.watchWorld(); }

  private typeAt(dim: Dimension, x: number, y: number, z: number): string | undefined | null {
    if (y < WORLD_MIN_Y || y > WORLD_MAX_Y) return undefined;
    try { const b = dim.getBlock({ x, y, z }); return b ? b.typeId : null; } catch { return null; } // null = not loaded
  }

  /** The cells a portal frame of the given interior needs: columns left / right, bottom / top row (corners are not needed). */
  private frameCells(i: { alongX: boolean; a: number; y: number; p: number; w: number; h: number }): Vec3[] {
    const out: Vec3[] = [];
    const at = (a: number, y: number): Vec3 => (i.alongX ? { x: a, y, z: i.p } : { x: i.p, y, z: a });
    for (let y = i.y; y < i.y + i.h; y++) out.push(at(i.a - 1, y), at(i.a + i.w, y));
    for (let a = i.a; a < i.a + i.w; a++) out.push(at(a, i.y - 1), at(a, i.y + i.h));
    return out;
  }

  /** Portal sizes: only a minimum (like the Nether, which also has a large maximum). */
  private get sizeLimits(): { minW: number; minH: number; maxW: number; maxH: number } {
    const c = this.cfg;
    return { minW: Math.max(1, c.minWidth ?? c.width), minH: Math.max(2, c.minHeight ?? c.height), maxW: Math.max(1, c.maxWidth ?? 32), maxH: Math.max(2, c.maxHeight ?? 32) };
  }

  /**
   * A complete frame of any size >= the minimum around free space, with `at` as one of its frame blocks. The inside is found by filling
   * the free cells next to `at` inside the plane; it must be a full rectangle surrounded by frame blocks (corners are not needed).
   */
  private findFrameFor(dim: Dimension, at: Vec3): { alongX: boolean; a: number; y: number; p: number; w: number; h: number } | undefined {
    const L = this.sizeLimits;
    const maxCells = L.maxW * L.maxH;
    for (const alongX of [true, false]) {
      const p = alongX ? at.z : at.x, a = alongX ? at.x : at.z;
      const starts: Array<[number, number]> = [[a + 1, at.y], [a - 1, at.y], [a, at.y + 1], [a, at.y - 1]];
      for (const [sa, sy] of starts) {
        if (this.typeAt(dim, alongX ? sa : p, sy, alongX ? p : sa) !== "minecraft:air") continue;
        const seen = new Set<string>([sa + "," + sy]), queue: Array<[number, number]> = [[sa, sy]];
        let a0 = sa, a1 = sa, y0 = sy, y1 = sy, ok = true;
        while (queue.length > 0 && ok) {
          const [ca, cy] = queue.pop() as [number, number];
          for (const [da, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const na = ca + da, ny = cy + dy, k = na + "," + ny;
            if (seen.has(k)) continue;
            if (this.typeAt(dim, alongX ? na : p, ny, alongX ? p : na) !== "minecraft:air") continue;
            seen.add(k);
            if (seen.size > maxCells) { ok = false; break; }
            a0 = Math.min(a0, na); a1 = Math.max(a1, na); y0 = Math.min(y0, ny); y1 = Math.max(y1, ny);
            if (a1 - a0 + 1 > L.maxW || y1 - y0 + 1 > L.maxH) { ok = false; break; }
            queue.push([na, ny]);
          }
        }
        const w = a1 - a0 + 1, h = y1 - y0 + 1;
        if (!ok || seen.size !== w * h || w < L.minW || h < L.minH) continue;
        const cand = { alongX, a: a0, y: y0, p, w, h };
        const cells = this.frameCells(cand);
        if (!cells.some((c) => c.x === at.x && c.y === at.y && c.z === at.z)) continue;
        if (cells.every((c) => this.typeAt(dim, c.x, c.y, c.z) === this.cfg.frame)) return cand;
      }
    }
    return undefined;
  }

  private light(dim: Dimension, f: { alongX: boolean; a: number; y: number; p: number; w: number; h: number }, player: Player): void {
    let perm: BlockPermutation | undefined;
    for (const states of [{ "minecraft:cardinal_direction": f.alongX ? "north" : "east" }, {}] as Array<Record<string, string>>) {
      try { perm = BlockPermutation.resolve(this.cfg.block, states); break; } catch {}
    }
    for (let k = 0; k < f.w; k++) {
      const a = f.a + k;
      this.fill(dim, f.alongX ? a : f.p, f.y, f.alongX ? f.p : a, f.alongX ? a : f.p, f.y + f.h - 1, f.alongX ? f.p : a, perm ?? this.cfg.block);
    }
    try { dim.playSound(this.cfg.ignite?.sound ?? "fire.ignite", { x: f.alongX ? f.a + f.w / 2 : f.p + 0.5, y: f.y + 1, z: f.alongX ? f.p + 0.5 : f.a + f.w / 2 }); } catch {}
    // the flint and steel loses one use
    try {
      const inv = (player as unknown as { getComponent(id: string): { container?: { getItem(i: number): { getComponent(id: string): { damage: number; maxDurability?: number } | undefined } | undefined; setItem(i: number, it: unknown): void } } | undefined }).getComponent("minecraft:inventory");
      const slot = (player as unknown as { selectedSlotIndex: number }).selectedSlotIndex;
      const it = inv?.container?.getItem(slot);
      const dur = it?.getComponent("minecraft:durability");
      if (it && dur) {
        dur.damage += 1;
        inv?.container?.setItem(slot, dur.maxDurability !== undefined && dur.damage >= dur.maxDurability ? undefined : it);
      }
    } catch {}
  }

  /** Portal blocks that touch the cell (x, y, z): their whole portals are removed. */
  breakNeighbourPortals(dim: Dimension, x: number, y: number, z: number): void {
    const seen = new Set<string>();
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const cx = Math.floor(x) + dx, cy = Math.floor(y) + dy, cz = Math.floor(z) + dz;
      if (seen.has(cx + "," + cy + "," + cz) || this.typeAt(dim, cx, cy, cz) !== this.cfg.block) continue;
      const cells = this.portalCluster(dim, cx, cy, cz, this.portalPlane(dim, cx, cy, cz));
      for (const c of cells) seen.add(c.x + "," + c.y + "," + c.z);
      this.breakPortal(dim, cells);
    }
  }

  /** Portals next to a removed frame block: each one whose frame is now incomplete disappears (only that portal). */
  collapseNear(dim: Dimension, x: number, y: number, z: number): void {
    const seen = new Set<string>();
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const cx = Math.floor(x) + dx, cy = Math.floor(y) + dy, cz = Math.floor(z) + dz;
      if (seen.has(cx + "," + cy + "," + cz) || this.typeAt(dim, cx, cy, cz) !== this.cfg.block) continue;
      const plane = this.portalPlane(dim, cx, cy, cz);
      const cells = this.portalCluster(dim, cx, cy, cz, plane);
      for (const c of cells) seen.add(c.x + "," + c.y + "," + c.z);
      if (!this.frameIntact(dim, cells, plane)) this.breakPortal(dim, cells);
    }
  }

  /** "x" = the portal plane runs along X (constant z), "z" = along Z (constant x). */
  private portalPlane(dim: Dimension, x: number, y: number, z: number): "x" | "z" {
    const is = (px: number, pz: number, t: string): boolean => this.typeAt(dim, px, y, pz) === t;
    if (is(x + 1, z, this.cfg.block) || is(x - 1, z, this.cfg.block)) return "x";
    if (is(x, z + 1, this.cfg.block) || is(x, z - 1, this.cfg.block)) return "z";
    if (is(x + 1, z, this.cfg.frame) || is(x - 1, z, this.cfg.frame)) return "x";
    if (is(x, z + 1, this.cfg.frame) || is(x, z - 1, this.cfg.frame)) return "z";
    return "x";
  }

  /** Portal blocks connected IN THE PORTAL'S OWN PLANE (sides, up, down): a portal standing in front of or behind it is never part of it. */
  private portalCluster(dim: Dimension, x: number, y: number, z: number, plane: "x" | "z"): Vec3[] {
    const out: Vec3[] = [], seen = new Set<string>([x + "," + y + "," + z]), queue: Vec3[] = [{ x, y, z }];
    const dirs = plane === "x" ? [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]] : [[0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];
    while (queue.length > 0 && out.length < 256) {
      const c = queue.pop() as Vec3;
      out.push(c);
      for (const [dx, dy, dz] of dirs) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }, k = n.x + "," + n.y + "," + n.z;
        if (seen.has(k) || this.typeAt(dim, n.x, n.y, n.z) !== this.cfg.block) continue;
        seen.add(k); queue.push(n);
      }
    }
    return out;
  }

  /** The frame of the portal made of `cells`. Unloaded cells count as intact. */
  private frameIntact(dim: Dimension, cells: Vec3[], plane: "x" | "z"): boolean {
    let a0 = Infinity, a1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const alongX = plane === "x";
    for (const c of cells) { const a = alongX ? c.x : c.z; a0 = Math.min(a0, a); a1 = Math.max(a1, a); y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y); }
    const p = alongX ? cells[0].z : cells[0].x;
    for (const c of this.frameCells({ alongX, a: a0, y: y0, p, w: a1 - a0 + 1, h: y1 - y0 + 1 })) {
      const t = this.typeAt(dim, c.x, c.y, c.z);
      if (t === null || t === undefined) continue;
      if (t !== this.cfg.frame) return false;
    }
    return true;
  }

  private breakPortal(dim: Dimension, cells: Vec3[]): void {
    cells = cells.filter((c) => !this.isPlayerPlaced(dim, c.x, c.y, c.z)); // blocks placed by a player stay
    if (cells.length === 0) return;
    for (const c of cells) {
      try { dim.setBlockType({ x: c.x, y: c.y, z: c.z }, "minecraft:air"); } catch (err) { logError("portal break", err); }
    }
    try { dim.playSound(this.cfg.ignite?.breakSound ?? "random.glass", { x: cells[0].x + 0.5, y: cells[0].y + 0.5, z: cells[0].z + 0.5 }); } catch {}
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
        const need = isCreative(player) ? PortalManager.STEP : Math.max(PortalManager.STEP, this.cfg.stayTicks); // creative: at once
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

  /** Limits of the entity ferry (portal.json -> entities). */
  get entityLimits(): { maxPerTick: number; waitTicks: number; keepTicks: number } {
    const e = this.cfg.entities ?? {};
    return { maxPerTick: Math.max(1, e.maxPerTick ?? 12), waitTicks: Math.max(20, e.waitTicks ?? 200), keepTicks: Math.max(20, e.keepTicks ?? 200) };
  }

  /** Marks a player / entity that just came out of a portal: it is not sent again until it has left the portal block. */
  lockArrival(target: { id: string | number }): void {
    const id = String(target.id);
    this.lock.add(id); // the position watcher
    lockPortalArrival(id); // the block component
  }

  /** The middle of the bottom row of the portal that is near `near` (the place to stand INSIDE it), or undefined. */
  standInside(dim: Dimension, near: Vec3): Vec3 | undefined {
    const bx = Math.floor(near.x), by = Math.floor(near.y), bz = Math.floor(near.z);
    for (let dy = -1; dy <= 4; dy++) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      const x = bx + dx, y = by + dy, z = bz + dz;
      if (this.typeAt(dim, x, y, z) !== this.cfg.block) continue;
      const cells = this.portalCluster(dim, x, y, z, this.portalPlane(dim, x, y, z));
      const y0 = Math.min(...cells.map((c) => c.y));
      const row = cells.filter((c) => c.y === y0);
      const cx = row.reduce((n, c) => n + c.x, 0) / row.length + 0.5, cz = row.reduce((n, c) => n + c.z, 0) / row.length + 0.5;
      return { x: cx, y: y0 + 0.05, z: cz };
    }
    return undefined;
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
      if (res.kind === "found") return { spot: this.standInside(dim, res.at) ?? this.standingSpot(dim, res.at) ?? spot, created: false };
      // "unloaded" (part of the search area is not loaded) still builds: the player is standing here, so this spot is loaded
      if (!this.cfg.overworld.createIfMissing) return { spot, created: false };

      const w = Math.max(1, this.cfg.width);
      const bx = Math.floor(spot.x), bz = Math.floor(spot.z), groundY = Math.floor(spot.y) - 1;
      if (groundY < WORLD_MIN_Y || groundY + this.cfg.height + 3 > WORLD_MAX_Y) return { spot, created: false };
      if (!this.build(dim, bx, groundY, bz, true)) return { spot, created: false };
      return { spot: this.standInside(dim, { x: bx, y: groundY + 1, z: bz }) ?? { x: bx + w / 2, y: groundY + 1.05, z: bz + 1.5 }, created: true };
    } catch (err) {
      logError("overworld portal", err);
      return { spot, created: false };
    }
  }
}
