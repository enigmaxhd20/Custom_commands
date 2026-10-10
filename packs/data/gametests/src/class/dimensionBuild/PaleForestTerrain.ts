import { BlockPermutation, BlockVolume, system, world } from "@minecraft/server";
import { logError } from "./log";
import type { BlockFillOptions, Dimension, Player } from "@minecraft/server";
import type {
  BiomeJson, CellCoords, LavaPoolJson, OresJson, ShrineJson, StarterLanding, TerrainData, TreeJson, Vec2, Vec3,
} from "./types";

// ===========================================================================
// PaleForestTerrain
// Terrain generator using one-block-thin ROWS aligned to the chunk grid (1 x 16; axis set in grid.json), driven
// by data (JSON). It knows nothing about doors, items, music, etc. — that lives in main.
// Dimension = Overworld * coordinateScale.
// ===========================================================================

export interface TerrainOptions {
  dimensionId: string;
  /** dimension coordinates = Overworld coordinates * coordinateScale */
  coordinateScale: number;
  data: TerrainData;
}

interface CaveSphere { x: number; y: number; z: number; r: number }
interface CaveOpening { x: number; z: number; topY: number; yaw: number; seed: number; topRadius: number; bottomRadius: number; length: number }
interface CaveRavine { x: number; z: number; topY: number; yaw: number; seed: number; length: number; width: number }
interface LavaSpot { x: number; z: number; seed: number; structure: string }
interface TreeSpot { x: number; z: number; seed: number; structure: string }
interface TreeCandidate { x: number; z: number; roll: number; prio: number; spacing: number }

/** Chunk size: rows are 1 wide and 16 long so they never cross a chunk border. */
const CH = 16;
/** Part 1 of the build: terrain of every chunk within this many chunks of the player first (under the player, sides, diagonals), then part 2 (the rest). */
const NEAR_RING = 3;

const playerKeyOf = (p: Player): string => {
  try { return (p as unknown as { id?: string }).id ?? p.name; } catch { return "?"; }
};

interface CaveSystem { spheres: CaveSphere[]; openings: CaveOpening[]; ravines: CaveRavine[] }
interface OreHit { y: number; j: number; id: string }
interface ChunkOffset { dx: number; dz: number; d: number }
interface Wanted { kx: number; kz: number; detail: boolean; prio: number }
interface WantedList { tick: number; jobs: Wanted[]; next: number; dir: Vec2; pos: Vec2; sig: string; built: number }
/** Lava pool with everything that can be computed without reading the world. */
interface LavaInfo { spot: LavaSpot; P: LavaPoolJson; radius: number; stoneRadius: number; outerRadius: number; reach: number; poolY: number }
interface ChunkJob { key: number; gen: Generator<void, void, void> }
/** How a chunk is cut into rows: axis (rows along X = 1 thick in Z) and the order the rows are built. */
interface RowPlan { alongX: boolean; order: number[] }
/** Inclusive rectangle (world X/Z) a carve is clipped to: one row, or one chunk. */
interface Clip { x0: number; x1: number; z0: number; z1: number }
/** Columns of a chunk that have a cave, and where each cave ceiling is (for hanging moss). */
interface CaveMask { cols: Uint8Array; ceil: Map<number, number[]> }

export interface CellPlan {
  cx: number; cz: number;
  caveSpheres: CaveSphere[]; caveOpenings: CaveOpening[]; caveRavines: CaveRavine[];
  treeSpots: TreeSpot[];
}

export interface ShrineRecord { x: number; z: number; r: number }

export class PaleForestTerrain {
  readonly dimensionId: string;
  readonly coordinateScale: number;
  readonly cellX: number;
  readonly cellZ: number;
  readonly maxSurfaceY: number;

  private readonly d: TerrainData;
  private readonly b: Record<string, string>;
  private readonly floorY: number;
  private readonly carveFloorY: number;
  private readonly airId: string;
  private readonly carveFilter: BlockFillOptions;
  private readonly surfaceIds = new Set<string>();
  private readonly overlayIds = new Set<string>();
  private readonly attachIds = new Set<string>();
  private readonly plantsByBiome = new Map<string, Array<{ id: string; above: number }>>();
  private readonly permCache = new Map<string, BlockPermutation | undefined>();

  private seed = 0;
  private seedFx = 0;
  private seedReady = false;

  private readonly topYCache = new Map<number, number>();
  private readonly bedrockCache = new Map<number, number>();
  private readonly caveCache = new Map<number, CaveSystem>();
  /** Ore rules with the rarest noise first. */
  private readonly oreRules: OresJson["rules"];
  private readonly terrainOk = new Set<number>();
  private readonly detailOk = new Set<number>();
  private readonly cooldown = new Map<number, number>();
  private readonly offsetCache = new Map<number, ChunkOffset[]>();
  private readonly wanted = new Map<string, WantedList>();
  private readonly defaultRows: RowPlan;
  /** rowAxis = "view": rows are 1 thick in the direction the player looks/moves and 16 across. */
  private readonly viewRows: boolean;
  private readonly rowPlans = new Map<string, RowPlan>();
  private readonly lastLocations = new Map<string, Vec2>();
  private readonly plans = new Map<number, { plan: CellPlan; shrines: number }>();
  private readonly masks = new Map<number, CaveMask>();
  private job: ChunkJob | undefined;
  private readonly stats = { skippedUnloaded: 0, rows: 0, detailChunks: 0, notReady: 0 };
  private shrines: ShrineRecord[] = [];
  private loadingBoostUntil = 0;
  private idleUntil = 0;
  private chunkHook?: (dimension: Dimension, kx: number, kz: number) => void;
  /** Called once for every chunk whose terrain just finished (used for the biome colour). */
  setChunkHook(fn: (dimension: Dimension, kx: number, kz: number) => void): void { this.chunkHook = fn; }
  private readonly treeQueue = new Map<string, { spot: TreeSpot; surfaceY: number; tries: number; since: number; next: number }>();
  /** chunk -> last tick a row of it was built (a player can only get stuck in blocks that were just placed) */
  private readonly recentBuilt = new Map<number, number>();
  private readonly stuckCount = new Map<string, number>();
  /** tick when each player last moved (idle building starts after `idleDelayTicks` without moving) */
  private readonly movedAt = new Map<string, { x: number; z: number; tick: number }>();

  constructor(opts: TerrainOptions) {
    this.d = opts.data;
    this.dimensionId = opts.dimensionId;
    this.coordinateScale = opts.coordinateScale;
    this.cellX = CH;
    this.cellZ = CH;
    this.viewRows = this.d.grid.rowAxis === "view";
    this.defaultRows = this.makeRowPlan(this.d.grid.rowAxis !== "z", !this.d.grid.reverseRows);
    this.b = this.d.palette.blocks;
    this.floorY = this.d.shape.bedrockFloorY;
    this.carveFloorY = this.d.shape.bedrockFloorY + this.d.shape.bedrockLayers;
    this.airId = this.id(this.d.shape.blocks.air);
    this.maxSurfaceY = this.d.shape.plainsMaxY +
      (this.d.mountains.enabled ? this.d.mountains.height + this.d.mountains.extraHeadroom : 0);
    this.oreRules = this.d.ores.rules.map((r) => ({ ...r, noises: [...r.noises].sort((a, b) => b.threshold - a.threshold) }));
    this.carveFilter = { blockFilter: { includeTypes: this.d.caves.carvable.map((n) => this.id(n)) } };

    for (const biome of this.d.biomes) {
      this.surfaceIds.add(this.id(biome.surface.primary));
      this.surfaceIds.add(this.id(biome.surface.secondary));
      const plants = biome.decoration.plants
        .map((p) => ({ id: this.id(p.block), above: p.above }))
        .sort((a, c) => c.above - a.above);
      this.plantsByBiome.set(biome.id, plants);
      for (const p of plants) this.overlayIds.add(p.id);
      this.overlayIds.add(this.id(biome.decoration.ceilingMoss.block));
      for (const n of biome.decoration.ceilingMoss.attachBlocks) this.attachIds.add(this.id(n));
    }
  }

  // =========================================================================
  // Public: seed, coordinates, state
  // =========================================================================

  get ready(): boolean { return this.seedReady; }

  setSeed(seed: number): void {
    this.seed = seed | 0;
    this.seedFx = ((this.seed >>> 0) % 100003) * 0.7311;
    this.topYCache.clear();
    this.bedrockCache.clear();
    this.caveCache.clear();
    this.plans.clear();
    this.masks.clear();
    this.terrainOk.clear();
    this.detailOk.clear();
    this.cooldown.clear();
    this.wanted.clear();
    this.job = undefined;
    this.seedReady = true;
  }

  getSeed(): number { return this.seed; }

  /** Overworld -> dimension */
  overworldToDimension(x: number, z: number): Vec2 {
    return { x: Math.round(x * this.coordinateScale), z: Math.round(z * this.coordinateScale) };
  }

  /** dimension -> Overworld (inverse conversion) */
  dimensionToOverworld(x: number, z: number): Vec2 {
    return { x: Math.round(x / this.coordinateScale), z: Math.round(z / this.coordinateScale) };
  }

  blockId(name: string): string { return this.id(name); }

  /** Turns on "boost" mode (larger time budget) for N ticks — loading screen. */
  beginLoadingBoost(ticks: number): void { this.loadingBoostUntil = system.currentTick + ticks; }
  private get boost(): boolean { return system.currentTick < this.loadingBoostUntil; }

  // =========================================================================
  // Public: shrines (entry points)
  // =========================================================================

  registerShrine(x: number, z: number, r: number): void {
    if (this.shrines.some((s) => s.x === x && s.z === z)) return;
    this.shrines.push({ x, z, r });
    if (this.shrines.length > 400) this.shrines.shift();
  }

  getShrines(): ShrineRecord[] { return this.shrines.map((s) => ({ ...s })); }

  /** Existing shrine within `reuseDistance` blocks of (x,z), if any. */
  findShrineNear(x: number, z: number, shrineId?: string): Vec2 | undefined {
    const reuse = this.shrineDef(shrineId).reuseDistance;
    let best: ShrineRecord | undefined;
    let bestD = Infinity;
    for (const s of this.shrines) {
      const dist = Math.hypot(s.x - x, s.z - z);
      if (dist <= reuse && dist < bestD) { best = s; bestD = dist; }
    }
    return best ? { x: best.x, z: best.z } : undefined;
  }

  planLanding(x: number, z: number, shrineId?: string): StarterLanding {
    const top = this.topYAt(x, z);
    return { x: x + 0.5, y: top + 1 + this.shrineDef(shrineId).teleportBufferY, z: z + 0.5, groundY: top + 1 };
  }

  /** Builds the shrine (platform, fence and return door) centered on (x,z). */
  buildShrine(dimension: Dimension, x: number, z: number, shrineId?: string): StarterLanding {
    const sh = this.shrineDef(shrineId);
    const r = sh.radius;
    this.ensureTerrainBox(dimension, x - r - 1, z - r - 1, x + r + 1, z + r + 1);

    const floor = this.id(sh.blocks.floor);
    const fence = this.id(sh.blocks.fence);
    const air = this.id(sh.blocks.air);
    const platformY = this.topYAt(x, z) + 1;

    for (let px = x - r; px <= x + r; px++) {
      for (let pz = z - r; pz <= z + r; pz++) {
        const localTop = this.topYAt(px, pz);
        const supportTop = Math.min(localTop + 1, platformY);
        this.fillColumnRun(dimension, px, pz, supportTop, platformY, floor);
        this.fillColumnRun(dimension, px, pz, platformY + 1, platformY + sh.clearHeight, air);
      }
    }
    for (let pz = z - r; pz <= z + r; pz++) {
      this.setBlockType(dimension, { x: x - r, y: platformY + 1, z: pz }, fence);
      this.setBlockType(dimension, { x: x + r, y: platformY + 1, z: pz }, fence);
    }
    for (let px = x - r + 1; px <= x + r - 1; px++) {
      this.setBlockType(dimension, { x: px, y: platformY + 1, z: z - r }, fence);
      this.setBlockType(dimension, { x: px, y: platformY + 1, z: z + r }, fence);
    }

    this.buildDoor(dimension, this.id(sh.blocks.door), x + sh.door.dx, platformY + 1, z + sh.door.dz);
    this.registerShrine(x, z, sh.treeExclusionRadius);
    return this.planLanding(x, z, shrineId);
  }

  /** Ensures a 3x3 pad under the arrival point (safety net). */
  ensureLandingPad(dimension: Dimension, landing: StarterLanding, shrineId?: string): void {
    const sh = this.shrineDef(shrineId);
    const floor = this.id(sh.blocks.floor);
    const cx = Math.floor(landing.x), cz = Math.floor(landing.z);
    const center = this.blockTypeId(dimension, { x: cx, y: landing.groundY, z: cz });
    if (center && center !== this.airId) return;
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let z = cz - 1; z <= cz + 1; z++) {
        this.setBlockType(dimension, { x, y: landing.groundY, z }, floor);
        this.fillColumnRun(dimension, x, z, landing.groundY + 1, landing.groundY + 4, this.airId);
      }
    }
  }

  // =========================================================================
  // Public: generation
  // The world is built in CHUNK-ALIGNED rows: 1 block wide (X) x 16 long (Z), one row at a
  // time. Pass A (terrain) writes the base of every row and ends with the floor bedrock,
  // which is the row's completion marker. Pass B (detail: ores, caves, lava, plants, trees)
  // runs only when the chunk and its 8 neighbours have terrain, and ends with a marker block
  // under the floor. Nothing is ever considered "done" without its marker, so no holes.
  // =========================================================================

  /**
   * Arrival: builds SYNCHRONOUSLY only the chunk under (x,z) so the player can stand, after calculating the caves,
   * trees and lava of the closest chunks. Everything else is streamed row by row, closest first (see streamAroundPlayer).
   */
  generateAround(dimension: Dimension, x: number, z: number): void {
    const tp = this.d.throughput;
    const kx = Math.floor(x / CH), kz = Math.floor(z / CH);
    const deadline = Date.now() + tp.syncBudgetMs;
    for (const o of this.offsets(2)) {
      if (Date.now() > deadline) break;
      this.getPlan(kx + o.dx, kz + o.dz);
    }
    this.ensureTerrain(dimension, kx, kz);
  }

  /** Called every tick: runs the current chunk job (one row per step) inside a time budget. */
  tick(): void {
    this.pruneSets();
    let dimension: Dimension;
    try { dimension = world.getDimension(this.dimensionId); } catch { return; }
    this.processTreeQueue(dimension);
    const tp = this.d.throughput;
    // a player standing still lets the generator work harder (idle building)
    const idle = !this.boost && system.currentTick < this.idleUntil;
    const budget = this.boost ? tp.loadingBudgetMs : idle ? (tp.idleBudgetMs ?? tp.tickBudgetMs) : tp.tickBudgetMs;
    // ONE row per step; only `rowsPerTick` rows are built per tick, so the world appears row by row.
    const maxSteps = this.boost ? tp.loadingRowsPerTick : idle ? (tp.idleRowsPerTick ?? tp.rowsPerTick) : tp.rowsPerTick;
    const start = Date.now();
    let steps = 0;
    while (steps < maxSteps && Date.now() - start < budget) {
      if (!this.job) {
        this.job = this.nextJob(dimension);
        if (!this.job) return;
      }
      let done = false;
      try { done = !!this.job.gen.next().done; } catch (err) {
        logError("terrain job", err);
        this.cooldown.set(this.job.key, system.currentTick + tp.retryTicks * 5);
        done = true;
      }
      this.recentBuilt.set(this.job.key, system.currentTick);
      steps++;
      this.stats.rows++;
      if (done) this.job = undefined;
    }
    if (Date.now() - start < budget) this.precomputePlans();
  }

  /** Short status text for /scriptevent paleforest:terrain. */
  describe(): string {
    const st = this.stats;
    return "terrain chunks: " + this.terrainOk.size + " | detail chunks: " + this.detailOk.size +
      " | steps: " + st.rows + " | skipped (chunk not loaded): " + st.skippedUnloaded +
      " | waiting for neighbours: " + st.notReady + " | job: " + (this.job ? "yes" : "no") + " | pending near: " + this.pendingWork;
  }

  /**
   * Plans what a player needs: a ROUND area whose radius follows the player's render distance.
   * Chunks right next to the player are built immediately (so the player never sees a hole);
   * the rest is queued nearest-first.
   */
  streamAroundPlayer(player: Player): void {
    let dimension: Dimension;
    let loc: Vec3;
    try { dimension = player.dimension; loc = player.location; } catch { return; }
    if (dimension.id !== this.dimensionId) return;

    this.protectPlayer(player, dimension, loc);

    const tp = this.d.throughput;
    const kx = Math.floor(loc.x / CH), kz = Math.floor(loc.z / CH);
    const rd = this.renderChunks(player);
    const now = system.currentTick;
    const pkey = playerKeyOf(player);

    // idle detection: standing still for a while -> finish the whole render distance around the player
    const mv = this.movedAt.get(pkey);
    if (!mv || Math.hypot(loc.x - mv.x, loc.z - mv.z) > 0.6) this.movedAt.set(pkey, { x: loc.x, z: loc.z, tick: now });
    const idle = now - (this.movedAt.get(pkey)?.tick ?? now) >= (tp.idleDelayTicks ?? 20);
    if (idle) this.idleUntil = now + 12;

    // moving: only the preload perimeter (100 blocks) is kept ahead; idle: up to the render distance
    const pre = Math.ceil(tp.preloadRadiusBlocks / CH);
    const rFull = Math.max(Math.min(rd + tp.terrainMarginChunks, tp.maxTerrainChunks), pre + 2);
    const rTerrain = idle ? rFull : pre + 1;
    const rDetail = idle ? Math.max(pre, Math.min(rd, rFull - 2)) : pre;
    const offs = this.offsets(rTerrain);

    let sync = 0;
    for (const o of offs) {
      if (o.d > tp.safetyChunks || sync >= tp.safetyMaxChunks) break;
      if (this.terrainOk.has(this.ckey(kx + o.dx, kz + o.dz))) continue;
      if (!this.ensureTerrain(dimension, kx + o.dx, kz + o.dz)) this.stats.skippedUnloaded++;
      sync++;
    }

    // the queue is only rebuilt when the player changed chunk / idle state, or when it has run dry or is stale
    const dir = this.playerDirection(player, loc);
    const sig = kx + "," + kz + "," + (idle ? 1 : 0) + "," + rTerrain;
    const cur = this.wanted.get(pkey);
    if (cur && cur.sig === sig && now - cur.built < 40 && cur.next < cur.jobs.length) {
      cur.tick = now; cur.dir = dir; cur.pos = { x: loc.x, z: loc.z };
      return;
    }

    const jobs: Wanted[] = [];
    for (const o of offs) {
      const ckx = kx + o.dx, ckz = kz + o.dz;
      const k = this.ckey(ckx, ckz);
      if (!this.terrainOk.has(k)) jobs.push({ kx: ckx, kz: ckz, detail: false, prio: o.d <= NEAR_RING ? o.d - 100 : o.d });
      if (o.d <= rDetail && !this.detailOk.has(k)) jobs.push({ kx: ckx, kz: ckz, detail: true, prio: o.d <= 1.5 ? o.d - 50 : o.d + tp.detailDelayChunks });
    }
    jobs.sort((a, b) => a.prio - b.prio);
    this.wanted.set(pkey, { tick: now, jobs, next: 0, dir, pos: { x: loc.x, z: loc.z }, sig, built: now });
  }

  forgetPlayer(playerKey: string): void { this.wanted.delete(playerKey); this.lastLocations.delete(playerKey); this.movedAt.delete(playerKey); }

  // =========================================================================
  // Suffocation guard: trees (or anything built) can appear around a player
  // =========================================================================

  private isSolidAt(dimension: Dimension, x: number, y: number, z: number): boolean {
    try {
      const b = dimension.getBlock({ x, y, z });
      if (!b) return false;
      const solid = (b as unknown as { isSolid?: boolean }).isSolid;
      if (typeof solid === "boolean") return solid;
      return b.typeId !== this.airId;
    } catch { return false; }
  }

  /**
   * If the player's head or feet are inside a solid block, teleports the player to the nearest free spot
   * (standing on solid ground, 2 blocks of air). Skipped in spectator mode (the loading screen).
   */
  /**
   * Damage immunity for a short time (teleports, trees growing around the player, falling):
   * Resistance V blocks all damage except void/kill, Slow Falling cancels fall damage.
   */
  shieldPlayer(player: Player, ticks = 100): void {
    try { player.addEffect("resistance", ticks, { amplifier: 4, showParticles: false }); } catch {}
    try { player.addEffect("slow_falling", ticks, { amplifier: 0, showParticles: false }); } catch {}
  }

  protectPlayer(player: Player, dimension: Dimension, loc: Vec3): boolean {
    const pk = playerKeyOf(player);
    try {
      const mode = (player as unknown as { getGameMode?: () => string }).getGameMode?.();
      if (mode === "spectator") { this.stuckCount.delete(pk); return false; }
    } catch {}
    const bx = Math.floor(loc.x), bz = Math.floor(loc.z);
    const kx = Math.floor(bx / CH), kz = Math.floor(bz / CH);

    // only blocks that were JUST generated can trap a player: skip when nothing was built around here lately
    const now = system.currentTick;
    let recent = false;
    for (let dz = -1; dz <= 1 && !recent; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (now - (this.recentBuilt.get(this.ckey(kx + dx, kz + dz)) ?? -1000) <= 60) { recent = true; break; }
      }
    }
    if (!recent) { this.stuckCount.delete(pk); return false; }
    if (!this.chunkLoaded(dimension, kx, kz)) return false;

    // trapped = the block of the feet AND the block of the eyes are both solid (a ceiling or a step alone is not)
    let headY = Math.floor(loc.y + 1.5);
    try {
      const h = (player as unknown as { getHeadLocation?: () => Vec3 }).getHeadLocation?.();
      if (h) headY = Math.floor(h.y);
    } catch {}
    const feetY = Math.floor(loc.y + 0.1);
    if (!this.isSolidAt(dimension, bx, headY, bz) || !this.isSolidAt(dimension, bx, feetY, bz)) { this.stuckCount.delete(pk); return false; }
    // it must be seen twice in a row (about 8 ticks) so a momentary reading never moves anybody
    const seen = (this.stuckCount.get(pk) ?? 0) + 1;
    this.stuckCount.set(pk, seen);
    if (seen < 2) return false;
    this.stuckCount.delete(pk);

    const base = this.topYAt(bx, bz);
    for (let r = 0; r <= 5; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const x = bx + dx, z = bz + dz;
          for (let y = this.topYAt(x, z) + 1; y <= Math.max(base, this.topYAt(x, z)) + 30; y++) {
            if (!this.isSolidAt(dimension, x, y - 1, z) || this.isSolidAt(dimension, x, y, z) || this.isSolidAt(dimension, x, y + 1, z)) continue;
            try {
              this.shieldPlayer(player, 100);
              player.teleport({ x: x + 0.5, y, z: z + 0.5 }, { dimension, keepVelocity: false, checkForBlocks: false });
              try { player.onScreenDisplay.setActionBar("§7You were moved out of a block."); } catch {}
              return true;
            } catch { return false; }
          }
        }
      }
    }
    return false;
  }

  // =========================================================================
  // Public: queries
  // =========================================================================

  topYAt(x: number, z: number): number {
    const key = (x + 4194304) * 8388608 + (z + 4194304);
    const hit = this.topYCache.get(key);
    if (hit !== undefined) return hit;

    const s = this.d.shape;
    let sum = 0;
    for (const o of s.octaves) sum += (this.valueNoise(x * o.scale, z * o.scale, o.seed) * 2 - 1) * o.amplitude;
    const plains = this.clamp(s.baseY + Math.round(sum), s.plainsMinY, s.plainsMaxY);
    const result = Math.min(this.maxSurfaceY, plains + Math.round(this.mountainHeightAt(x, z)));

    if (this.topYCache.size >= 262144) this.topYCache.clear();
    this.topYCache.set(key, result);
    return result;
  }

  columnLooksEstablished(dimension: Dimension, x: number, z: number): boolean {
    const topY = this.topYAt(x, z);
    const bed = this.blockTypeId(dimension, { x, y: this.floorY, z });
    if (!bed || bed === this.airId) return false;
    for (let y = topY; y >= topY - 6; y--) {
      const id = this.blockTypeId(dimension, { x, y, z });
      if (!id || id === this.airId || this.overlayIds.has(id)) continue;
      return true;
    }
    const extra = this.blockTypeId(dimension, { x, y: topY + 1, z });
    return !!extra && extra !== this.airId && !this.overlayIds.has(extra);
  }

  /** Ensures the base terrain rows in a box (used by the shrine). Only loaded chunks. */
  ensureTerrainBox(dimension: Dimension, x0: number, z0: number, x1: number, z1: number): boolean {
    const rp = this.defaultRows;
    let ok = true;
    for (let kz = Math.floor(z0 / CH); kz <= Math.floor(z1 / CH); kz++) {
      for (let kx = Math.floor(x0 / CH); kx <= Math.floor(x1 / CH); kx++) {
        if (!this.chunkLoaded(dimension, kx, kz)) { ok = false; continue; }
        const ox = kx * CH, oz = kz * CH;
        const lo = rp.alongX ? Math.max(z0, oz) - oz : Math.max(x0, ox) - ox;
        const hi = rp.alongX ? Math.min(z1, oz + CH - 1) - oz : Math.min(x1, ox + CH - 1) - ox;
        for (let row = lo; row <= hi; row++) {
          if (!this.rowComplete(dimension, rp, ox, oz, row)) ok = this.buildRowBase(dimension, rp, ox, oz, row) && ok;
        }
      }
    }
    return ok;
  }

  /** True while the chunks near a player (hold radius) still have work to do. */
  get pendingWork(): boolean {
    if (this.job) return true;
    const now = system.currentTick;
    const near = Math.ceil(this.d.throughput.preloadRadiusBlocks / CH);
    for (const list of this.wanted.values()) {
      if (now - list.tick > 40) continue;
      for (let i = list.next; i < list.jobs.length; i++) {
        const w = list.jobs[i];
        if (w.prio - (w.detail ? this.d.throughput.detailDelayChunks : 0) > near) continue;
        if (this.isDone(w)) continue;
        if ((this.cooldown.get(this.ckey(w.kx, w.kz)) ?? 0) > now) continue;
        return true;
      }
    }
    return false;
  }

  // =========================================================================
  // Data / internal helpers
  // =========================================================================

  private id(name: string): string { return this.b[name] ?? name; }
  private cellOrigin(cx: number, cz: number): Vec2 { return { x: cx * CH, z: cz * CH }; }
  private clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }
  private lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }

  private shrineDef(id?: string): ShrineJson {
    const list = Object.values(this.d.shrines);
    if (id && this.d.shrines[id]) return this.d.shrines[id];
    return list[0];
  }

  private biomeAt(x: number, z: number): BiomeJson {
    const list = this.d.biomes;
    if (list.length === 1) return list[0];
    for (const biome of list) {
      const s = biome.selection;
      if (!s) continue;
      const n = this.valueNoise(x * s.scale, z * s.scale, s.seed);
      if (n >= s.min && n <= s.max) return biome;
    }
    return list.find((b) => !b.selection) ?? list[0];
  }

  // ---- seed-dependent ----
  private frac(v: number): number { return v - Math.floor(v); }
  hash2(x: number, z: number, seed = 0): number {
    return this.frac(Math.sin(x * 127.1 + z * 311.7 + seed * 74.7 + this.seedFx) * 43758.5453123);
  }
  private hash3(x: number, y: number, z: number, seed = 0): number {
    return this.frac(Math.sin(x * 157.3 + y * 269.5 + z * 331.9 + seed * 71.1 + this.seedFx) * 43758.5453123);
  }
  private fade(t: number): number { return t * t * (3 - 2 * t); }
  private smoothstep(e0: number, e1: number, v: number): number {
    const t = this.clamp((v - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  private valueNoise(x: number, z: number, seed = 0): number {
    const x0 = Math.floor(x), z0 = Math.floor(z);
    const tx = this.fade(x - x0), tz = this.fade(z - z0);
    const a = this.hash2(x0, z0, seed), b = this.hash2(x0 + 1, z0, seed);
    const c = this.hash2(x0, z0 + 1, seed), d = this.hash2(x0 + 1, z0 + 1, seed);
    return this.lerp(this.lerp(a, b, tx), this.lerp(c, d, tx), tz);
  }

  private valueNoise3D(x: number, y: number, z: number, seed = 0): number {
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    const tx = this.fade(x - x0), ty = this.fade(y - y0), tz = this.fade(z - z0);
    const h = (dx: number, dy: number, dz: number): number => this.hash3(x0 + dx, y0 + dy, z0 + dz, seed);
    const x00 = this.lerp(h(0, 0, 0), h(1, 0, 0), tx), x10 = this.lerp(h(0, 1, 0), h(1, 1, 0), tx);
    const x01 = this.lerp(h(0, 0, 1), h(1, 0, 1), tx), x11 = this.lerp(h(0, 1, 1), h(1, 1, 1), tx);
    return this.lerp(this.lerp(x00, x10, ty), this.lerp(x01, x11, ty), tz);
  }

  private makeRng(seed: number): () => number {
    let state = (seed >>> 0) || 1;
    return (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  private seedFromNumbers(...values: number[]): number {
    let s = 2166136261 >>> 0;
    for (const v of values) { s ^= Math.trunc(v) >>> 0; s = Math.imul(s, 16777619) >>> 0; }
    return s >>> 0;
  }

  private highestBedrockY(x: number, z: number): number {
    const key = (x + 4194304) * 8388608 + (z + 4194304);
    const hit = this.bedrockCache.get(key);
    if (hit !== undefined) return hit;
    const chances = this.d.shape.bedrockChances;
    let highest = this.floorY;
    for (let layer = 1; layer < this.d.shape.bedrockLayers; layer++) {
      const y = this.floorY + layer;
      if (this.hash3(x, y, z, 901 + layer) < (chances[layer - 1] ?? 0.5)) highest = y;
    }
    if (this.bedrockCache.size >= 65536) this.bedrockCache.clear();
    this.bedrockCache.set(key, highest);
    return highest;
  }

  private mountainHeightAt(x: number, z: number): number {
    const m = this.d.mountains;
    if (!m.enabled) return 0;
    const dist = Math.hypot(x - m.clearCenter.x, z - m.clearCenter.z);
    const clear = this.smoothstep(m.clearInner, m.clearOuter, dist);
    if (clear <= 0) return 0;

    const f = m.frequency;
    const region = this.valueNoise(x * f + m.regionOffset[0], z * f + m.regionOffset[1], m.regionSeed);
    const mask = this.smoothstep(m.coverage, m.coverage + m.blendWidth, region);
    if (mask <= 0) return 0;

    const ridge = 1 - Math.abs(this.valueNoise(x * f * m.ridgeFrequencyMul, z * f * m.ridgeFrequencyMul, m.ridgeSeed) * 2 - 1);
    const peaks = Math.pow(ridge, m.ridgePower);
    let h = (m.baseBody + peaks * (1 - m.baseBody)) * m.height;
    for (const r of m.rough) h += (this.valueNoise(x * r.scale, z * r.scale, r.seed) * 2 - 1) * r.amplitude;
    return Math.max(0, h) * mask * clear;
  }

  private surfaceBlockFor(biome: BiomeJson, x: number, z: number, topY: number): string {
    const s = biome.surface;
    const rock = s.rockLineY;
    if (topY >= rock) return this.id(s.rockBlock);
    if (topY >= rock - s.rockBlendBlocks && this.hash2(x, z, 97) < (topY - (rock - s.rockBlendBlocks)) / s.rockBlendBlocks) {
      return this.id(s.rockBlock);
    }
    return this.hash2(x, z, 91) > 1 - s.primaryChance ? this.id(s.primary) : this.id(s.secondary);
  }

  // ---- blocks ----
  private setBlockType(dimension: Dimension, loc: Vec3, typeId: string): boolean {
    try { dimension.setBlockType(loc, typeId); return true; } catch { return false; }
  }
  private setBlockPerm(dimension: Dimension, loc: Vec3, perm: BlockPermutation): boolean {
    try { dimension.setBlockPermutation(loc, perm); return true; } catch { return false; }
  }
  private blockTypeId(dimension: Dimension, loc: Vec3): string | undefined {
    try { return dimension.getBlock(loc)?.typeId; } catch { return undefined; }
  }

  private perm(typeId: string, states: Record<string, string | number | boolean>): BlockPermutation | undefined {
    const key = typeId + JSON.stringify(states);
    if (this.permCache.has(key)) return this.permCache.get(key);
    let perm: BlockPermutation | undefined;
    try { perm = BlockPermutation.resolve(typeId, states); } catch { perm = undefined; }
    this.permCache.set(key, perm);
    return perm;
  }

  private fillColumnRun(dimension: Dimension, x: number, z: number, y1: number, y2: number, typeId: string): boolean {
    if (y2 < y1) return true;
    if (y1 === y2) return this.setBlockType(dimension, { x, y: y1, z }, typeId);
    try {
      dimension.fillBlocks(new BlockVolume({ x, y: y1, z }, { x, y: y2, z }), typeId);
      return true;
    } catch {
      let ok = true;
      for (let y = y1; y <= y2; y++) ok = this.setBlockType(dimension, { x, y, z }, typeId) && ok;
      return ok;
    }
  }

  /** World X of cell `j` of row `row` in the chunk at origin (ox, oz). */
  private rx(rp: RowPlan, ox: number, row: number, j: number): number { return rp.alongX ? ox + j : ox + row; }
  /** World Z of cell `j` of row `row`. */
  private rz(rp: RowPlan, oz: number, row: number, j: number): number { return rp.alongX ? oz + row : oz + j; }

  /** Cells a..b of a row, y1..y2, with ONE fillBlocks call. */
  private fillSeg(
    dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, a: number, b: number, y1: number, y2: number,
    typeId: string, options?: BlockFillOptions,
  ): boolean {
    if (y2 < y1) return true;
    try {
      dimension.fillBlocks(new BlockVolume(
        { x: this.rx(rp, ox, row, a), y: y1, z: this.rz(rp, oz, row, a) },
        { x: this.rx(rp, ox, row, b), y: y2, z: this.rz(rp, oz, row, b) },
      ), typeId, options);
      return true;
    } catch { return false; }
  }

  private buildDoor(dimension: Dimension, doorId: string, x: number, y: number, z: number): void {
    const variants = (upper: boolean): Array<Record<string, boolean | number | string>> => {
      const base = { door_hinge_bit: false, open_bit: false, upper_block_bit: upper };
      return [{ ...base, "minecraft:cardinal_direction": "north" }, { ...base, direction: 0 }, { ...base }];
    };
    const resolve = (upper: boolean): BlockPermutation | undefined => {
      for (const states of variants(upper)) {
        const p = this.perm(doorId, states);
        if (p) return p;
      }
      return undefined;
    };
    const lower = resolve(false), upper = resolve(true);
    if (lower && upper) {
      const a = this.setBlockPerm(dimension, { x, y, z }, lower);
      const b = this.setBlockPerm(dimension, { x, y: y + 1, z }, upper);
      if (a && b) return;
    }
    try {
      const short = doorId.replace("minecraft:", "");
      dimension.runCommand(`setblock ${x} ${y} ${z} ${short} ["direction"=0,"door_hinge_bit"=false,"open_bit"=false,"upper_block_bit"=false]`);
      dimension.runCommand(`setblock ${x} ${y + 1} ${z} ${short} ["direction"=0,"door_hinge_bit"=false,"open_bit"=false,"upper_block_bit"=true]`);
    } catch {}
  }

  // =========================================================================
  // Caves (systems are cached per cave-grid cell and shared by all chunks that touch them)
  // =========================================================================

  private sphereTouchesCell(s: CaveSphere, cx: number, cz: number): boolean {
    const o = this.cellOrigin(cx, cz);
    return s.x + s.r >= o.x && s.x - s.r <= o.x + CH - 1 &&
           s.z + s.r >= o.z && s.z - s.r <= o.z + CH - 1;
  }

  private walkCave(
    out: CaveSphere[],
    sx: number, sy: number, sz: number, yaw: number, pitch: number,
    length: number, baseRadius: number, seed: number, depth = 0,
  ): void {
    const c = this.d.caves;
    const rng = this.makeRng(seed);
    let x = sx, y = sy, z = sz, yawVel = 0, pitchVel = 0;

    for (let i = 0; i < length; i++) {
      const progress = i / Math.max(1, length - 1);
      const radius = baseRadius * (0.78 + Math.sin(progress * Math.PI) * 0.55 + rng() * 0.18);
      const sphere: CaveSphere = { x, y, z, r: radius };
      if (sphere.y - sphere.r > this.carveFloorY) out.push(sphere);

      const topY = this.topYAt(Math.floor(x), Math.floor(z));
      const minY = this.carveFloorY + 4;
      const maxY = topY - 1;

      if (depth < 1 && i > 4 && i < length - 5 && rng() < c.branchChance) {
        const bYaw = yaw + (rng() > 0.5 ? 1 : -1) * (0.7 + rng() * 0.65);
        const bPitch = pitch * 0.6 + (rng() - 0.5) * 0.18;
        const bLen = Math.max(6, Math.floor(length * (0.38 + rng() * 0.28)));
        const bRad = Math.max(1.7, baseRadius * (0.72 + rng() * 0.18));
        this.walkCave(out, x, y, z, bYaw, bPitch, bLen, bRad, this.seedFromNumbers(seed, i, depth, 977), depth + 1);
      }

      x += Math.cos(yaw) * Math.cos(pitch) * 1.8;
      z += Math.sin(yaw) * Math.cos(pitch) * 1.8;
      y += Math.sin(pitch) * 1.28;
      yawVel = yawVel * 0.72 + (rng() - 0.5) * 0.14;
      pitchVel = pitchVel * 0.62 + (rng() - 0.5) * 0.07;
      yaw += yawVel;
      pitch = this.clamp(pitch + pitchVel, -0.74, 0.74);

      if (y < minY + 1) { y = minY + 1; pitch = Math.abs(pitch) * 0.65 + 0.08; }
      else if (y > maxY + 1) { y = maxY + 1; pitch = -Math.abs(pitch) * 0.7 - 0.06; }
    }
  }

  private caveSystemAt(gx: number, gz: number): CaveSystem {
    const cacheKey = (gx + 65536) * 131072 + (gz + 65536);
    const hit = this.caveCache.get(cacheKey);
    if (hit) return hit;

    const c = this.d.caves;
    const sys: CaveSystem = { spheres: [], openings: [], ravines: [] };
    const cellSeed = this.seedFromNumbers(this.seed, gx, gz, 1409);
    const rng = this.makeRng(cellSeed);
    if (rng() <= c.systemChance) {
      const count = 1 + (rng() < c.extraSystemChance ? 1 : 0);
      const wx = gx * c.cellSize + c.cellSize * 0.5;
      const wz = gz * c.cellSize + c.cellSize * 0.5;

      for (let si = 0; si < count; si++) {
        const sSeed = this.seedFromNumbers(cellSeed, si, 1433);
        const r = this.makeRng(sSeed);
        const startX = wx + (r() - 0.5) * (c.cellSize * 0.8);
        const startZ = wz + (r() - 0.5) * (c.cellSize * 0.8);
        const localTop = this.topYAt(Math.floor(startX), Math.floor(startZ));
        const surfaceMode = r() < c.surfaceSystemChance;
        const startY = surfaceMode
          ? localTop - (1 + Math.floor(r() * 3))
          : this.carveFloorY + 8 + Math.floor(r() * Math.max(8, localTop - this.carveFloorY - 18));
        const yaw = r() * Math.PI * 2;
        const pitch = surfaceMode ? (r() - 0.4) * 0.34 : (r() - 0.5) * 0.22;
        const length = c.minStepLength + Math.floor(r() * (c.maxStepLength - c.minStepLength + 1));
        const baseRadius = surfaceMode ? 2.6 + r() * 1.25 : 1.9 + r() * 0.95;

        this.walkCave(sys.spheres, startX, startY, startZ, yaw, pitch, length, baseRadius, sSeed, 0);

        if (surfaceMode && r() < c.surfaceOpeningChance) {
          const len = c.openingLengthMin + Math.floor(r() * (c.openingLengthMax - c.openingLengthMin + 1));
          sys.openings.push({ x: startX, z: startZ, topY: localTop, yaw, seed: sSeed,
            topRadius: 2.3 + r() * 1.4, bottomRadius: 1.4 + r() * 0.9, length: len });
        }
        if (surfaceMode && r() < c.ravineChance) {
          sys.ravines.push({ x: startX + (r() - 0.5) * 5, z: startZ + (r() - 0.5) * 5, topY: localTop,
            yaw: yaw + (r() - 0.5) * 0.7, seed: this.seedFromNumbers(sSeed, 4001),
            length: 8 + Math.floor(r() * 8), width: 2.2 + r() * 1.5 });
        }
      }
    }
    if (this.caveCache.size >= 384) this.caveCache.clear();
    this.caveCache.set(cacheKey, sys);
    return sys;
  }

  private collectCaves(cx: number, cz: number): Pick<CellPlan, "caveSpheres" | "caveOpenings" | "caveRavines"> {
    const c = this.d.caves;
    const spheres: CaveSphere[] = [], openings: CaveOpening[] = [], ravines: CaveRavine[] = [];
    const o = this.cellOrigin(cx, cz);
    const minX = Math.floor((o.x - c.margin) / c.cellSize), maxX = Math.floor((o.x + CH - 1 + c.margin) / c.cellSize);
    const minZ = Math.floor((o.z - c.margin) / c.cellSize), maxZ = Math.floor((o.z + CH - 1 + c.margin) / c.cellSize);

    for (let gx = minX; gx <= maxX; gx++) {
      for (let gz = minZ; gz <= maxZ; gz++) {
        const sys = this.caveSystemAt(gx, gz);
        for (const s of sys.spheres) if (this.sphereTouchesCell(s, cx, cz)) spheres.push(s);
        openings.push(...sys.openings);
        ravines.push(...sys.ravines);
      }
    }
    return { caveSpheres: spheres, caveOpenings: openings, caveRavines: ravines };
  }

  /** Carves one column span and remembers (in `mask`) that this column has a cave and where its ceiling is. */
  private carveSpan(dimension: Dimension, x: number, z: number, yLo: number, yHi: number, mask: CaveMask): boolean {
    if (yHi < yLo) return true;
    try {
      dimension.fillBlocks(new BlockVolume({ x, y: yLo, z }, { x, y: yHi, z }), this.airId, this.carveFilter);
      const idx = ((x & 15) << 4) | (z & 15);
      mask.cols[idx] = 1;
      const list = mask.ceil.get(idx);
      if (!list) mask.ceil.set(idx, [yHi]); else if (!list.includes(yHi)) list.push(yHi);
      return true;
    } catch { return false; }
  }

  private carveEllipsoid(
    dimension: Dimension, clip: Clip, mask: CaveMask,
    ex: number, ey: number, ez: number, radiusXZ: number, radiusY: number,
  ): boolean {
    let ok = true;
    const minX = Math.max(clip.x0, Math.floor(ex - radiusXZ)), maxX = Math.min(clip.x1, Math.ceil(ex + radiusXZ));
    const minZ = Math.max(clip.z0, Math.floor(ez - radiusXZ)), maxZ = Math.min(clip.z1, Math.ceil(ez + radiusXZ));
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const nx = (x + 0.5 - ex) / radiusXZ, nz = (z + 0.5 - ez) / radiusXZ;
        const h2 = nx * nx + nz * nz;
        if (h2 > 1) continue;
        const half = radiusY * Math.sqrt(1 - h2);
        const yLo = Math.max(this.carveFloorY, this.highestBedrockY(x, z) + 1, Math.ceil(ey - half - 0.5));
        const yHi = Math.min(this.maxSurfaceY + 2, Math.floor(ey + half - 0.5));
        ok = this.carveSpan(dimension, x, z, yLo, yHi, mask) && ok;
      }
    }
    return ok;
  }

  private carveOpening(dimension: Dimension, op: CaveOpening, clip: Clip, mask: CaveMask): boolean {
    let ok = true;
    for (let i = 0; i < op.length; i++) {
      const p = i / Math.max(1, op.length - 1);
      const x = op.x + Math.cos(op.yaw) * i * 1.4, z = op.z + Math.sin(op.yaw) * i * 1.4;
      const y = op.topY - p * (3.0 + op.bottomRadius * 1.8);
      const rXZ = this.lerp(op.topRadius, op.bottomRadius, p) * (1.0 + Math.sin(p * Math.PI) * 0.16);
      if (x + rXZ < clip.x0 || x - rXZ > clip.x1 || z + rXZ < clip.z0 || z - rXZ > clip.z1) continue;
      ok = this.carveEllipsoid(dimension, clip, mask, x, y, z, rXZ, rXZ * (1.08 - p * 0.2)) && ok;
    }
    return ok;
  }

  private carveRavine(dimension: Dimension, rv: CaveRavine, clip: Clip, mask: CaveMask): boolean {
    let ok = true;
    const lateral = this.hash2(rv.x, rv.z, rv.seed) * Math.PI;
    for (let i = 0; i < rv.length; i++) {
      const p = i / Math.max(1, rv.length - 1);
      const wave = Math.sin(p * Math.PI * 1.2 + lateral);
      const x = rv.x + Math.cos(rv.yaw) * i * 1.75 + Math.cos(rv.yaw + Math.PI / 2) * wave * 1.3;
      const z = rv.z + Math.sin(rv.yaw) * i * 1.75 + Math.sin(rv.yaw + Math.PI / 2) * wave * 1.3;
      const y = rv.topY - 1.2 - p * (5.5 + rv.width * 1.6);
      const r = rv.width * (1.16 - p * 0.26);
      if (x + r < clip.x0 || x - r > clip.x1 || z + r < clip.z0 || z - r > clip.z1) continue;
      ok = this.carveEllipsoid(dimension, clip, mask, x, y, z, r, rv.width * (1.38 - p * 0.48)) && ok;
    }
    return ok;
  }

  private carveSphere(dimension: Dimension, s: CaveSphere, clip: Clip, mask: CaveMask): boolean {
    let ok = true;
    const minX = Math.max(clip.x0, Math.floor(s.x - s.r)), maxX = Math.min(clip.x1, Math.ceil(s.x + s.r));
    const minZ = Math.max(clip.z0, Math.floor(s.z - s.r)), maxZ = Math.min(clip.z1, Math.ceil(s.z + s.r));
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const nx = (x + 0.5 - s.x) / s.r, nz = (z + 0.5 - s.z) / s.r;
        const h2 = nx * nx + nz * nz;
        if (h2 > 1) continue;
        const half = s.r * Math.sqrt(1 - h2);
        const yLo = Math.max(this.carveFloorY, this.highestBedrockY(x, z) + 1, Math.ceil(s.y - half - 0.5));
        const yHi = Math.min(this.maxSurfaceY + 1, this.topYAt(x, z) + 1, Math.floor(s.y + half - 0.5));
        ok = this.carveSpan(dimension, x, z, yLo, yHi, mask) && ok;
      }
    }
    return ok;
  }

  /** Carves the caves of ONE row (together with the terrain of that row). */
  private carveRowCaves(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, plan: CellPlan, mask: CaveMask): boolean {
    const clip: Clip = rp.alongX
      ? { x0: ox, x1: ox + CH - 1, z0: oz + row, z1: oz + row }
      : { x0: ox + row, x1: ox + row, z0: oz, z1: oz + CH - 1 };
    let ok = true;
    for (const s of plan.caveSpheres) {
      if (s.x + s.r < clip.x0 || s.x - s.r > clip.x1 || s.z + s.r < clip.z0 || s.z - s.r > clip.z1) continue;
      ok = this.carveSphere(dimension, s, clip, mask) && ok;
    }
    for (const op of plan.caveOpenings) ok = this.carveOpening(dimension, op, clip, mask) && ok;
    for (const rv of plan.caveRavines) ok = this.carveRavine(dimension, rv, clip, mask) && ok;
    return ok;
  }

  // =========================================================================
  // Terrain: one row = 1 block wide (X) x 16 long (Z), aligned to the chunk
  // =========================================================================

  /**
   * Ores of a whole chunk in one go. Only the rarest noise of each rule is scanned on its coarse
   * lattice (a lattice cell whose 8 corner hashes are all below the threshold cannot contain ore),
   * so almost every block is skipped without evaluating any noise.
   */
  private *collectOres(kx: number, kz: number, rp: RowPlan): Generator<void, Map<number, OreHit[]>, void> {
    const out = new Map<number, OreHit[]>();
    const ox = kx * CH, oz = kz * CH;
    const dirt = this.d.shape.dirtThickness;
    const yTop = Math.min(this.d.ores.scanMaxY, this.maxSurfaceY);
    const claimed = new Set<number>();

    for (const rule of this.oreRules) {
      const n0 = rule.noises[0];
      const yLo = Math.max(rule.minY, this.floorY + 1);
      if (!n0 || yLo > yTop) continue;
      const s = n0.scale, [offX, offY, offZ] = n0.offset;
      const blockId = this.id(rule.block);

      const i0 = Math.floor(ox * s + offX), i1 = Math.floor((ox + CH - 1) * s + offX);
      const j0 = Math.floor(yLo * s + offY), j1 = Math.floor(yTop * s + offY);
      const k0 = Math.floor(oz * s + offZ), k1 = Math.floor((oz + CH - 1) * s + offZ);

      // every lattice node is hashed ONCE (a cell has 8 corners, each shared by up to 8 cells)
      const ni = i1 - i0 + 2, nj = j1 - j0 + 2, nk = k1 - k0 + 2;
      const over = new Uint8Array(ni * nj * nk);
      for (let a = 0; a < ni; a++) for (let b = 0; b < nj; b++) for (let c = 0; c < nk; c++) {
        if (this.hash3(i0 + a, j0 + b, k0 + c, n0.seed) > n0.threshold) over[(a * nj + b) * nk + c] = 1;
      }
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          for (let k = k0; k <= k1; k++) {
            const a = i - i0, b = j - j0, c = k - k0;
            const base = (a * nj + b) * nk + c;
            const hot = over[base] | over[base + 1] | over[base + nk] | over[base + nk + 1] |
              over[base + nj * nk] | over[base + nj * nk + 1] | over[base + nj * nk + nk] | over[base + nj * nk + nk + 1];
            if (!hot) continue;

            const xa = Math.max(ox, Math.floor((i - offX) / s) - 1), xb = Math.min(ox + CH - 1, Math.ceil((i + 1 - offX) / s) + 1);
            const ya = Math.max(yLo, Math.floor((j - offY) / s) - 1), yb = Math.min(yTop, Math.ceil((j + 1 - offY) / s) + 1);
            const za = Math.max(oz, Math.floor((k - offZ) / s) - 1), zb = Math.min(oz + CH - 1, Math.ceil((k + 1 - offZ) / s) + 1);
            for (let x = xa; x <= xb; x++) {
              for (let z = za; z <= zb; z++) {
                const topY = this.topYAt(x, z);
                const hb = this.highestBedrockY(x, z);
                const maxY = Math.min(yb, topY - dirt - 1, topY - rule.maxBelowTop);
                for (let y = Math.max(ya, hb + 1); y <= maxY; y++) {
                  const vk = (((x - ox) * CH + (z - oz)) << 9) | y;
                  if (claimed.has(vk)) continue;
                  let pass = true;
                  for (const n of rule.noises) {
                    if (this.valueNoise3D(x * n.scale + n.offset[0], y * n.scale + n.offset[1], z * n.scale + n.offset[2], n.seed) <= n.threshold) { pass = false; break; }
                  }
                  if (!pass) continue;
                  claimed.add(vk);
                  const row = rp.alongX ? z - oz : x - ox;
                  let list = out.get(row);
                  if (!list) { list = []; out.set(row, list); }
                  list.push({ y, j: rp.alongX ? x - ox : z - oz, id: blockId });
                }
              }
            }
          }
        }
      }
      yield; // one rule per step keeps every step short
    }
    return out;
  }

  private applyOres(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, hits: OreHit[] | undefined): boolean {
    if (!hits) return true;
    let ok = true;
    const stone = this.id(this.d.shape.blocks.stone);
    for (const h of hits) {
      const loc = { x: this.rx(rp, ox, row, h.j), y: h.y, z: this.rz(rp, oz, row, h.j) };
      if (this.blockTypeId(dimension, loc) !== stone) continue; // a cave may have been carved here
      ok = this.setBlockType(dimension, loc, h.id) && ok;
    }
    return ok;
  }

  /** A row is complete only when ALL its floor cells are bedrock (the floor is written LAST, so this is exact). */
  private rowComplete(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number): boolean {
    const bedrock = this.id(this.d.shape.blocks.bedrock);
    for (let j = 0; j < CH; j++) {
      if (this.blockTypeId(dimension, { x: this.rx(rp, ox, row, j), y: this.floorY, z: this.rz(rp, oz, row, j) }) !== bedrock) return false;
    }
    return true;
  }

  /** Base of one row (stone, dirt, surface, random bedrock layers) and, last, the floor bedrock marker. */
  private buildRowBase(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number): boolean {
    const s = this.d.shape;
    const stoneId = this.id(s.blocks.stone), bedrockId = this.id(s.blocks.bedrock), fillerId = this.id(s.blocks.filler);
    const dirt = s.dirtThickness;
    let ok = true;

    const tops: number[] = [];
    const topIds: string[] = [];
    let minTop = Infinity;
    for (let j = 0; j < CH; j++) {
      const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j);
      const t = this.topYAt(x, z);
      tops.push(t);
      topIds.push(this.surfaceBlockFor(this.biomeAt(x, z), x, z, t));
      if (t < minTop) minTop = t;
    }

    const defaultTop = this.id(this.d.biomes[0].surface.primary);
    const stoneTop = minTop - dirt - 1;

    ok = this.fillSeg(dimension, rp, ox, oz, row, 0, CH - 1, this.floorY + 1, stoneTop, stoneId) && ok;

    // Two ways to cut the surface into fills; the one with fewer calls is used:
    //  - layered: neighbouring columns that hold the same block at a height are ONE fill (smooth ground);
    //  - by column runs: columns of equal height share stone/dirt/top fills (steep ground).
    const rockIds = new Set<string>(this.d.biomes.map((bm) => this.id(bm.surface.rockBlock)));
    const rockAt = (j: number): boolean => rockIds.has(topIds[j]);
    type Seg = [number, number, number, number, string]; // from cell, to cell, y1, y2, block
    const layered: Seg[] = [];
    let maxTop = -Infinity;
    for (const t of tops) if (t > maxTop) maxTop = t;
    for (let y = stoneTop + 1; y <= maxTop; y++) {
      let runStart = -1;
      let runId = "";
      for (let j = 0; j <= CH; j++) {
        let id = "";
        if (j < CH) {
          const t = tops[j];
          if (y > t) id = "";
          else if (y === t) id = rockAt(j) ? topIds[j] : defaultTop;
          else if (y >= t - dirt) id = rockAt(j) ? topIds[j] : fillerId;
          else id = stoneId;
        }
        if (runStart >= 0 && id !== runId) { layered.push([runStart, j - 1, y, y, runId]); runStart = -1; }
        if (runStart < 0 && id !== "") { runStart = j; runId = id; }
      }
    }
    let segs = layered;
    if (layered.length > 12) {
      const columns: Seg[] = [];
      let st = 0;
      while (st < CH) {
        let e = st;
        const same = (a: number, b: number): boolean => tops[a] === tops[b] && rockAt(a) === rockAt(b) && (!rockAt(a) || topIds[a] === topIds[b]);
        while (e + 1 < CH && same(e + 1, st)) e++;
        const t = tops[st];
        const rock = rockAt(st) ? topIds[st] : undefined;
        columns.push([st, e, stoneTop + 1, t - dirt - 1, stoneId]);
        columns.push([st, e, t - dirt, t - 1, rock ?? fillerId]);
        columns.push([st, e, t, t, rock ?? defaultTop]);
        st = e + 1;
      }
      const real = columns.filter((c) => c[3] >= c[2]);
      if (real.length < layered.length) segs = real;
    }
    for (const [from, to, y1, y2, id] of segs) ok = this.fillSeg(dimension, rp, ox, oz, row, from, to, y1, y2, id) && ok;

    // surface blocks that are not the default top (secondary block): one write each
    const hbs: number[] = [];
    for (let j = 0; j < CH; j++) {
      const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j), topY = tops[j], id = topIds[j];
      if (!rockAt(j) && id !== defaultTop) ok = this.setBlockType(dimension, { x, y: topY, z }, id) && ok;
      hbs.push(this.highestBedrockY(x, z));
    }

    // random bedrock layers: one fill per run of neighbouring columns that share a layer
    const chances = s.bedrockChances;
    for (let layer = 1; layer < s.bedrockLayers; layer++) {
      const y = this.floorY + layer;
      let runStart = -1;
      for (let j = 0; j <= CH; j++) {
        const has = j < CH && y <= hbs[j] &&
          this.hash3(this.rx(rp, ox, row, j), y, this.rz(rp, oz, row, j), 901 + layer) < (chances[layer - 1] ?? 0.5);
        if (has && runStart < 0) runStart = j;
        else if (!has && runStart >= 0) {
          ok = this.fillSeg(dimension, rp, ox, oz, row, runStart, j - 1, y, y, bedrockId) && ok;
          runStart = -1;
        }
      }
    }

    // completion marker: only written when everything above succeeded
    if (ok) ok = this.fillSeg(dimension, rp, ox, oz, row, 0, CH - 1, this.floorY, this.floorY, bedrockId);
    return ok;
  }

  // =========================================================================
  // Decoration
  // =========================================================================

  private decorateColumn(dimension: Dimension, biome: BiomeJson, x: number, topY: number, z: number): boolean {
    const surface = this.blockTypeId(dimension, { x, y: topY, z });
    if (!surface || !this.surfaceIds.has(surface)) return true;
    const above = { x, y: topY + 1, z };
    if (this.blockTypeId(dimension, above) !== this.airId) return true;

    const r = this.hash2(x, z, 181);
    for (const p of this.plantsByBiome.get(biome.id) ?? []) {
      if (r > p.above) return this.setBlockType(dimension, above, p.id);
    }
    return true;
  }

  /** Hanging moss under the recorded cave ceilings of a column (highest first); no column scan needed. */
  private decorateCeilingColumn(dimension: Dimension, biome: BiomeJson, x: number, topY: number, z: number, ceilings: number[]): boolean {
    const cm = biome.decoration.ceilingMoss;
    if (topY - 6 <= this.carveFloorY + 3) return true;
    if (this.hash2(x, z, 611) < cm.columnSkipChance) return true;

    const mossId = this.id(cm.block);
    const minY = this.carveFloorY + 4;
    const sorted = [...ceilings].sort((a, b) => b - a);
    for (const top of sorted) {
      const y = top + 1; // first block above the carved span
      if (y > Math.min(topY - 1, cm.maxY) || y < minY) continue;
      const ceiling = this.blockTypeId(dimension, { x, y, z });
      if (!ceiling || !this.attachIds.has(ceiling)) continue;
      if (this.blockTypeId(dimension, { x, y: y - 1, z }) !== this.airId) continue;
      if (this.blockTypeId(dimension, { x, y: y - 2, z }) !== this.airId) continue;
      if (this.hash2(x + y * 3, z - y * 5, 619) < cm.attachSkipChance) continue;
      return this.placeHangingMoss(dimension, x, y - 1, z, 631 + y, mossId, cm.maxLength);
    }
    return true;
  }

  private decorateRow(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, mask: CaveMask): boolean {
    const biome = this.biomeAt(this.rx(rp, ox, row, CH >> 1), this.rz(rp, oz, row, CH >> 1));
    let ok = true;
    for (let j = 0; j < CH; j++) {
      const x = this.rx(rp, ox, row, j), z = this.rz(rp, oz, row, j), topY = this.topYAt(x, z);
      const surf = this.hash2(x, z, 107) > 1 - biome.decoration.surfaceChance ? this.decorateColumn(dimension, biome, x, topY, z) : true;
      // ceiling moss only where a cave was carved (avoids scanning every column)
      const ceilings = mask.ceil.get(((x & 15) << 4) | (z & 15));
      const cave = ceilings ? this.decorateCeilingColumn(dimension, biome, x, topY, z, ceilings) : true;
      ok = ok && surf && cave;
    }
    return ok;
  }

  /** Hanging moss as ONE fill that only replaces air. */
  private placeHangingMoss(dimension: Dimension, x: number, startY: number, z: number, seed: number, mossId: string, maxLen: number): boolean {
    const length = 1 + Math.floor(this.hash2(x, z, seed) * maxLen);
    return this.fillColumnWith(dimension, x, z, startY - length + 1, startY, mossId, { blockFilter: { includeTypes: [this.airId] } });
  }

  /** Column fill with a block id or permutation and optional filter (only replaces what the filter allows). */
  private fillColumnWith(
    dimension: Dimension, x: number, z: number, y1: number, y2: number,
    block: string | BlockPermutation, options?: BlockFillOptions,
  ): boolean {
    if (y2 < y1) return true;
    try { dimension.fillBlocks(new BlockVolume({ x, y: y1, z }, { x, y: y2, z }), block, options); return true; } catch { return false; }
  }

  // =========================================================================
  // Trees (JSON: structures/*.json)
  // =========================================================================

  private trunkCells(x: number, z: number, sx: number, sz: number, level: number, shiftStart: number): Vec2[] {
    const use = level >= shiftStart;
    const bx = x + (use ? sx : 0), bz = z + (use ? sz : 0);
    return [{ x: bx, z: bz }, { x: bx + 1, z: bz }, { x: bx, z: bz + 1 }, { x: bx + 1, z: bz + 1 }];
  }

  private placeTree(dimension: Dimension, x: number, groundY: number, z: number, seed: number, T: TreeJson): boolean {
    const logId = this.id(T.blocks.log), leavesId = this.id(T.blocks.leaves), mossId = this.id(T.blocks.hangingMoss);
    const logPerm = this.perm(logId, T.states.log);
    const leavesPerm = this.perm(leavesId, T.states.leaves);
    const clearIds = new Set(T.blocks.clearOnTrunkBase.map((n) => this.id(n)));
    let ok = true;

    const placeLog = (px: number, py: number, pz: number): boolean =>
      logPerm ? this.setBlockPerm(dimension, { x: px, y: py, z: pz }, logPerm) : this.setBlockType(dimension, { x: px, y: py, z: pz }, logId);
    const canReplace = (id: string | undefined): boolean => !id || id === this.airId || id === leavesId || id === mossId;

    const trunkHeight = T.trunk.baseHeight + Math.floor(this.hash2(x, z, seed) * T.trunk.heightVariance);
    const shifts = T.trunk.shifts;
    const shift = shifts[Math.floor(this.hash2(x + 9, z - 4, seed + 91) * shifts.length)] ?? [0, 0];
    const [shiftX, shiftZ] = shift;
    const shiftStartY = trunkHeight - (T.trunk.shiftStartFromTop.min + Math.floor(this.hash2(x, z, seed + 37) * T.trunk.shiftStartFromTop.variance));

    // base
    for (const c of this.trunkCells(x, z, 0, 0, 0, trunkHeight + 99)) {
      ok = placeLog(c.x, groundY, c.z) && ok;
      const above = this.blockTypeId(dimension, { x: c.x, y: groundY + 1, z: c.z });
      if (above && clearIds.has(above)) ok = this.setBlockType(dimension, { x: c.x, y: groundY + 1, z: c.z }, this.airId) && ok;
    }

    // trunk: whole column segments (2x2), only replacing air / leaves / moss
    const replaceOpts: BlockFillOptions = { blockFilter: { includeTypes: [this.airId, leavesId, mossId] } };
    const fillTrunk = (cells: Vec2[], lo: number, hi: number): void => {
      if (hi < lo) return;
      for (const c of cells) ok = this.fillColumnWith(dimension, c.x, c.z, groundY + lo, groundY + hi, logPerm ?? logId, replaceOpts) && ok;
    };
    const baseCells = this.trunkCells(x, z, 0, 0, 0, trunkHeight + 99);
    const shiftedCells = this.trunkCells(x, z, shiftX, shiftZ, shiftStartY, shiftStartY);
    const hasShift = shiftX !== 0 || shiftZ !== 0;
    fillTrunk(baseCells, 1, Math.min(trunkHeight, hasShift ? shiftStartY : shiftStartY - 1));
    fillTrunk(shiftedCells, Math.max(1, shiftStartY), trunkHeight);

    // spire on top
    if (this.hash2(x - 3, z + 7, seed + 111) > 1 - T.spire.chance) {
      const topCells = this.trunkCells(x, z, shiftX, shiftZ, trunkHeight, shiftStartY);
      const corner = topCells[Math.floor(this.hash2(x + 5, z + 11, seed + 144) * 4) % topCells.length];
      const spireH = T.spire.minHeight + Math.floor(this.hash2(x - 2, z - 8, seed + 173) * T.spire.heightVariance);
      for (let i = 0; i < spireH; i++) {
        const yy = groundY + trunkHeight - 1 + i;
        if (canReplace(this.blockTypeId(dimension, { x: corner.x, y: yy, z: corner.z }))) ok = placeLog(corner.x, yy, corner.z) && ok;
      }
    }

    // creaking heart
    if (this.hash2(x, z, seed + 801) >= 1 - T.creakingHeart.chance) {
      const level = Math.max(groundY + T.creakingHeart.minLevelAboveGround, groundY + trunkHeight - T.creakingHeart.offsetFromTop);
      const cells = this.trunkCells(x, z, shiftX, shiftZ, level - groundY, shiftStartY);
      const cell = cells[Math.floor(this.hash2(x + level, z - level, seed + 807) * cells.length)] ?? cells[0];
      ok = this.setBlockType(dimension, { x: cell.x, y: level, z: cell.z }, this.id(T.blocks.heart)) && ok;
      for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const loc = { x: cell.x + ox, y: level, z: cell.z + oz };
        if (canReplace(this.blockTypeId(dimension, loc))) ok = placeLog(loc.x, loc.y, loc.z) && ok;
      }
    }

    // canopy (the lowest leaf of every column is remembered for the hanging moss)
    const cbx = x + shiftX + 1, cbz = z + shiftZ + 1, cby = groundY + trunkHeight;
    const lows = new Map<number, number>();
    T.canopy.layers.forEach((layer, idx) => {
      ok = this.placeCanopyLayer(dimension, T, leavesId, leavesPerm, mossId, cbx, cby, cbz, layer.radius, layer.yOffset, seed + idx + 1, layer.corners, lows) && ok;
    });

    // hanging moss
    const hm = T.hangingMoss;
    for (let dx = -hm.radius; dx <= hm.radius; dx++) {
      for (let dz = -hm.radius; dz <= hm.radius; dz++) {
        const edge = Math.max(Math.abs(dx), Math.abs(dz));
        if (edge < hm.minEdge || edge > hm.radius) continue;
        const skip = edge <= hm.innerMaxEdge ? hm.innerSkip : hm.outerSkip;
        if (this.hash2(cbx + dx, cbz + dz, seed + 240) <= skip) continue;
        const hx = cbx + dx, hz = cbz + dz;
        const lowest = lows.get((hx + 4194304) * 8388608 + (hz + 4194304));
        if (lowest === undefined || lowest < cby - hm.scanBelow || lowest > cby + hm.scanAbove) continue;
        ok = this.placeHangingMoss(dimension, hx, lowest - 1, hz, seed + 260, mossId, hm.maxLength) && ok;
      }
    }
    return ok;
  }

  private placeCanopyLayer(
    dimension: Dimension, T: TreeJson, leavesId: string, leavesPerm: BlockPermutation | undefined, mossId: string,
    cx: number, cy: number, cz: number, radius: number, yOffset: number, seed: number, corners: boolean,
    lows: Map<number, number>,
  ): boolean {
    let fail = false;
    const y = cy + yOffset;
    const lowKey = (x: number, z: number): number => (x + 4194304) * 8388608 + (z + 4194304);
    const note = (x: number, z: number): void => {
      const k = lowKey(x, z), cur = lows.get(k);
      if (cur === undefined || y < cur) lows.set(k, y);
    };

    // interior (every cell closer than the edge is always leaves): ONE fill that only replaces air / leaves / moss
    const inner = radius - 1;
    if (inner >= 0) {
      try {
        dimension.fillBlocks(
          new BlockVolume({ x: cx - inner, y, z: cz - inner }, { x: cx + inner, y, z: cz + inner }),
          leavesPerm ?? leavesId,
          { blockFilter: { includeTypes: [this.airId, mossId, leavesId] } },
        );
        for (let x = cx - inner; x <= cx + inner; x++) for (let z = cz - inner; z <= cz + inner; z++) note(x, z);
      } catch { fail = true; }
    }

    // edge ring with random gaps: each side is cut into straight runs and every run is ONE fill
    // (replacing only air / moss / leaves), instead of one read + one write per block
    if (radius > 0) {
      const keep = (x: number, z: number): boolean => {
        const dx = Math.abs(x - cx), dz = Math.abs(z - cz);
        if (!corners && dx === radius && dz === radius && this.hash2(x, z, seed) < T.canopy.cornerSkipChance) return false;
        return this.hash2(x + yOffset, z - yOffset, seed + 13) >= T.canopy.edgeSkipChance;
      };
      const filter = { blockFilter: { includeTypes: [this.airId, mossId, leavesId] } };
      const block = leavesPerm ?? leavesId;
      const run = (x1: number, z1: number, x2: number, z2: number): void => {
        try {
          dimension.fillBlocks(new BlockVolume({ x: x1, y, z: z1 }, { x: x2, y, z: z2 }), block, filter);
          for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) note(x, z);
        } catch { fail = true; }
      };
      // sides along X (z = cz -/+ radius, full width) and along Z (x = cx -/+ radius, without the corners)
      const sides: Array<[boolean, number, number, number]> = [
        [true, cz - radius, cx - radius, cx + radius], [true, cz + radius, cx - radius, cx + radius],
        [false, cx - radius, cz - radius + 1, cz + radius - 1], [false, cx + radius, cz - radius + 1, cz + radius - 1],
      ];
      for (const [alongX, fixed, from, to] of sides) {
        let start = Number.NaN;
        for (let v = from; v <= to + 1; v++) {
          const on = v <= to && (alongX ? keep(v, fixed) : keep(fixed, v));
          if (on && Number.isNaN(start)) start = v;
          else if (!on && !Number.isNaN(start)) {
            if (alongX) run(start, fixed, v - 1, fixed); else run(fixed, start, fixed, v - 1);
            start = Number.NaN;
          }
        }
      }
    }
    return !fail;
  }

  private isMountainGround(groundY: number): boolean {
    return this.d.mountains.enabled && groundY > this.d.shape.plainsMaxY;
  }

  /**
   * Base check WITHOUT reading blocks (the neighbouring rows may not exist yet): the ground block of every cell is known
   * from the terrain formulas, and a cave opening that removed the surface is known from the cave mask.
   */
  private canPlaceTreeBase(T: TreeJson, x: number, groundY: number, z: number, mask: CaveMask): boolean {
    const mountain = this.isMountainGround(groundY);
    const m = mountain ? T.placement.mountain : undefined;
    if (mountain && !m) return false;
    if (m && groundY > m.maxY) return false;
    const maxSlope = m ? m.maxSlope : T.placement.maxSlope;
    const cells = [[0, 0], [1, 0], [0, 1], [1, 1]];
    const hs = cells.map(([ox, oz]) => this.topYAt(x + ox, z + oz));
    if (Math.max(...hs) - Math.min(...hs) > maxSlope) return false;
    const ground = new Set((m ? m.groundBlocks : T.placement.groundBlocks).map((n) => this.id(n)));
    return cells.every(([ox, oz], i) => {
      const cx = x + ox, cz = z + oz, top = hs[i];
      if (!m && top !== groundY) return false;
      if (!ground.has(this.surfaceBlockFor(this.biomeAt(cx, cz), cx, cz, top))) return false;
      const carved = mask.ceil.get(((cx & 15) << 4) | (cz & 15));
      return !carved || !carved.some((yHi) => yHi >= top - 1);
    });
  }

  /** A tree reaches ~8 blocks around its trunk: every chunk it touches must be loaded or it would be cut in half. */
  private treeBoxLoaded(dimension: Dimension, x: number, z: number): boolean {
    const r = 8;
    for (let cx = Math.floor((x - r) / CH); cx <= Math.floor((x + r) / CH); cx++) {
      for (let cz = Math.floor((z - r) / CH); cz <= Math.floor((z + r) / CH); cz++) {
        if (!this.chunkLoaded(dimension, cx, cz)) return false;
      }
    }
    return true;
  }

  /**
   * Places a tree completely or not at all (yet): when part of it would fall in an unloaded chunk, or any of its
   * fills fails, it is queued and finished later (placing is repeatable). The row never fails because of a tree.
   */
  private tryPlaceTree(dimension: Dimension, spot: TreeSpot, mask: CaveMask): boolean {
    const T = this.d.trees[spot.structure];
    if (!T) return true;
    const surfaceY = this.topYAt(spot.x, spot.z);
    if (!this.canPlaceTreeBase(T, spot.x, surfaceY, spot.z, mask)) return true;
    if (this.treeBoxLoaded(dimension, spot.x, spot.z) && this.placeTree(dimension, spot.x, surfaceY, spot.z, spot.seed, T)) return true;
    const k = spot.x + "," + spot.z;
    if (!this.treeQueue.has(k)) {
      if (this.treeQueue.size >= 2000) { const oldest = this.treeQueue.keys().next().value; if (oldest !== undefined) this.treeQueue.delete(oldest); }
      this.treeQueue.set(k, { spot, surfaceY, tries: 0, since: system.currentTick, next: system.currentTick + 10 });
    }
    return true;
  }

  /** Finishes queued trees (two per call at most) once all the chunks they touch are loaded. */
  private processTreeQueue(dimension: Dimension): void {
    if (this.treeQueue.size === 0) return;
    const now = system.currentTick;
    let done = 0;
    for (const [k, q] of this.treeQueue) {
      if (now - q.since > 12000 || q.tries > 60) { this.treeQueue.delete(k); continue; }
      if (q.next > now) continue;
      if (done >= 2) break;
      q.next = now + 20;
      q.tries++;
      if (!this.treeBoxLoaded(dimension, q.spot.x, q.spot.z)) continue;
      done++;
      const T = this.d.trees[q.spot.structure];
      if (!T || this.placeTree(dimension, q.spot.x, q.surfaceY, q.spot.z, q.spot.seed, T)) this.treeQueue.delete(k);
    }
  }

  // =========================================================================
  // Lava pool (JSON: structures/lava_pool.json)
  // =========================================================================

  private lavaJitter(x: number, z: number, seed: number): number {
    return (this.valueNoise(x * 0.38, z * 0.38, seed + 17) - 0.5) * 1.15 + (this.hash2(x, z, seed + 9) - 0.5) * 0.52;
  }

  private readonly lavaSpotCache = new Map<number, { spots: LavaSpot[]; shrines: number }>();
  private readonly lavaInfoCache = new Map<string, LavaInfo | null>();

  /** Lava spots whose CENTRE is in chunk (cx, cz): pure function of the seed (cached). */
  private lavaSpotsFor(cx: number, cz: number): LavaSpot[] {
    const k = this.ckey(cx, cz);
    const hit = this.lavaSpotCache.get(k);
    if (hit && hit.shrines === this.shrines.length) return hit.spots;
    const o = this.cellOrigin(cx, cz);
    const biome = this.biomeAt(o.x + (CH >> 1), o.z + (CH >> 1));
    const spots: LavaSpot[] = [];
    biome.features.forEach((f, i) => {
      if (f.type !== "lava_pool") return;
      if (this.hash2(cx, cz, 821 + i * 7) <= 1 - f.chance) return;
      const x = o.x + 1 + Math.floor(this.hash2(cx, cz, 829 + i * 7) * Math.max(1, CH - 2));
      const z = o.z + 4 + Math.floor(this.hash2(cx, cz, 839 + i * 7) * Math.max(1, CH - 8));
      if (this.isNearShrine(x, z, f.minDistanceFromShrine)) return;
      spots.push({ x, z, seed: Math.floor(this.hash2(cx, cz, 853 + i * 7) * 100000), structure: f.structure });
    });
    if (this.lavaSpotCache.size >= 1024) { const oldest = this.lavaSpotCache.keys().next().value; if (oldest !== undefined) this.lavaSpotCache.delete(oldest); }
    this.lavaSpotCache.set(k, { spots, shrines: this.shrines.length });
    return spots;
  }

  /** Radius, pool level and validity of a lava spot, from the terrain shape only (no block reads). */
  private lavaInfo(spot: LavaSpot): LavaInfo | undefined {
    const key = spot.x + "," + spot.z + "," + spot.seed + "," + this.shrines.length;
    const hit = this.lavaInfoCache.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const info = this.computeLavaInfo(spot);
    if (this.lavaInfoCache.size >= 1024) { const oldest = this.lavaInfoCache.keys().next().value; if (oldest !== undefined) this.lavaInfoCache.delete(oldest); }
    this.lavaInfoCache.set(key, info ?? null);
    return info;
  }

  private computeLavaInfo(spot: LavaSpot): LavaInfo | undefined {
    const P = this.d.lavaPools[spot.structure];
    if (!P) return undefined;
    const { x: cx, z: cz, seed } = spot;
    const radius = P.radius.min + Math.floor(this.hash2(cx, cz, seed + 1) * P.radius.variance);
    const stoneRadius = radius + P.stonePad, outerRadius = radius + P.outerPad;
    const reach = Math.ceil(outerRadius);
    let minY = Infinity, maxY = -Infinity;
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dz = -reach; dz <= reach; dz++) {
        const y = this.topYAt(cx + dx, cz + dz);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxY - minY > P.maxSlope) return undefined;
    const poolY = minY - 1;
    if (poolY - 4 <= this.carveFloorY) return undefined;
    // the ground under the pool must be the usual surface (grass / moss), not mountain rock
    const allowed = new Set(P.surfaceBlocks.map((n) => this.id(n)));
    const biome = this.biomeAt(cx, cz);
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dz = -reach; dz <= reach; dz++) {
        const x = cx + dx, z = cz + dz;
        if (Math.sqrt(dx * dx + dz * dz) + this.lavaJitter(x, z, seed) > stoneRadius) continue;
        if (!allowed.has(this.surfaceBlockFor(biome, x, z, this.topYAt(x, z)))) return undefined;
      }
    }
    return { spot, P, radius, stoneRadius, outerRadius, reach, poolY };
  }

  /** Lava pools (valid ones) whose area can touch chunk (kx, kz): centres in the 3x3 chunks around it. */
  private lavaNear(kx: number, kz: number): LavaInfo[] {
    const out: LavaInfo[] = [];
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const spot of this.lavaSpotsFor(kx + dx, kz + dz)) {
          const info = this.lavaInfo(spot);
          if (info) out.push(info);
        }
      }
    }
    return out;
  }

  /**
   * Lava of ONE row, built in the same step as the row (right after its caves): a player can never
   * reach a pool that is not finished. Each column ends with the same blocks no matter the build order.
   */
  private applyLavaRow(dimension: Dimension, rp: RowPlan, ox: number, oz: number, row: number, pools: LavaInfo[]): boolean {
    let ok = true;
    const fixed = rp.alongX ? oz + row : ox + row;
    for (const L of pools) {
      const c = rp.alongX ? L.spot.z : L.spot.x;
      if (Math.abs(fixed - c) > L.reach) continue;
      const along = rp.alongX ? L.spot.x : L.spot.z;
      const base = rp.alongX ? ox : oz;
      for (let j = 0; j < CH; j++) {
        if (Math.abs(base + j - along) > L.reach) continue;
        ok = this.lavaColumn(dimension, L, this.rx(rp, ox, row, j), this.rz(rp, oz, row, j)) && ok;
      }
    }
    return ok;
  }

  private lavaColumn(dimension: Dimension, L: LavaInfo, x: number, z: number): boolean {
    const { P, poolY, radius, stoneRadius, spot } = L;
    const dx = x - spot.x, dz = z - spot.z;
    const d = Math.sqrt(dx * dx + dz * dz) + this.lavaJitter(x, z, spot.seed);
    if (d > stoneRadius) return true;
    const liquid = this.id(P.blocks.liquid), rim = this.id(P.blocks.rim), air = this.id(P.blocks.air);
    const localTop = this.topYAt(x, z);
    const bedrockTop = this.highestBedrockY(x, z);
    let ok = true;
    if (d <= radius - 0.12) {
      ok = this.fillColumnRun(dimension, x, z, poolY + 1, localTop + 2, air) && ok;
      if (poolY - 1 > bedrockTop) ok = this.setBlockType(dimension, { x, y: poolY - 1, z }, rim) && ok;
      ok = this.setBlockType(dimension, { x, y: poolY, z }, liquid) && ok;
    } else {
      ok = this.fillColumnRun(dimension, x, z, Math.max(poolY, bedrockTop + 1), localTop, rim) && ok;
      ok = this.fillColumnRun(dimension, x, z, localTop + 1, localTop + 2, air) && ok;
    }
    return ok;
  }

  // =========================================================================
  // Plans (per chunk) and chunk jobs
  // =========================================================================

  private isNearShrine(x: number, z: number, extra: number): boolean {
    return this.shrines.some((s) => Math.hypot(s.x - x, s.z - z) <= s.r + extra);
  }

  private createPlan(cx: number, cz: number): CellPlan {
    const o = this.cellOrigin(cx, cz);
    const biome = this.biomeAt(o.x + (CH >> 1), o.z + (CH >> 1));
    const caves = this.collectCaves(cx, cz);
    const treeSpots: TreeSpot[] = [];

    for (const rule of biome.trees) treeSpots.push(...this.planTrees(rule, o.x, o.z));
    // keep trees off the lava pools around this chunk (pools of the 8 neighbours reach into it)
    const keepClear = this.lavaNear(cx, cz).map((l) => ({ x: l.spot.x, z: l.spot.z, r: l.outerRadius + 3 }));
    for (let i = treeSpots.length - 1; i >= 0; i--) {
      const t = treeSpots[i];
      if (keepClear.some((c) => Math.hypot(c.x - t.x, c.z - t.z) < c.r)) treeSpots.splice(i, 1);
    }

    return { cx, cz, ...caves, treeSpots };
  }

  /** Tree chance multiplier: low-frequency noise makes groves and clearings (1 when disabled). */
  private treeDensity(rule: BiomeJson["trees"][number], x: number, z: number): number {
    const v = rule.densityVariation ?? 0;
    if (v <= 0) return 1;
    const n = this.valueNoise(x * (rule.densityNoiseScale ?? 0.025) + 311, z * (rule.densityNoiseScale ?? 0.025) - 97, 977);
    return this.clamp(1 - v + v * 1.7 * n, 0, 1.3);
  }

  /** One deterministic candidate per jittered cell; it depends only on world coordinates, never on the chunk. */
  private treeCandidate(rule: BiomeJson["trees"][number], gx: number, gz: number, cell: number): TreeCandidate | undefined {
    const x = gx * cell + Math.floor(this.hash2(gx, gz, 221) * cell);
    const z = gz * cell + Math.floor(this.hash2(gx, gz, 331) * cell);
    const mountain = this.isMountainGround(this.topYAt(x, z));
    const spawn = (mountain ? (rule.mountainSpawnChance ?? 0) : rule.spawnChance) * this.treeDensity(rule, x, z);
    if (spawn <= 0) return undefined;
    const roll = this.hash2(x, z, 431);
    if (roll <= 1 - Math.min(1, spawn)) return undefined;
    if (this.isNearShrine(x, z, this.shrineDef().treeExclusionRadius)) return undefined;
    return { x, z, roll, prio: this.hash2(gx, gz, 557), spacing: mountain ? (rule.mountainMinSpacingSq ?? rule.minSpacingSq) : rule.minSpacingSq };
  }

  /**
   * Trees of one chunk. Candidates come from a global jittered grid and a candidate is dropped when a
   * higher-priority one is closer than the spacing, so the result is the same whichever chunk is
   * generated first: no overlaps on chunk borders and no empty margins.
   */
  private planTrees(rule: BiomeJson["trees"][number], ox: number, oz: number): TreeSpot[] {
    const cell = Math.max(2, rule.slotStep);
    const reach = Math.ceil(Math.sqrt(Math.max(rule.minSpacingSq, rule.mountainMinSpacingSq ?? 0)));
    const gx0 = Math.floor((ox - reach) / cell), gx1 = Math.floor((ox + CH - 1 + reach) / cell);
    const gz0 = Math.floor((oz - reach) / cell), gz1 = Math.floor((oz + CH - 1 + reach) / cell);

    const alive = new Map<number, TreeCandidate>();
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const c = this.treeCandidate(rule, gx, gz, cell);
        if (c) alive.set(gx * 65536 + gz, c);
      }
    }

    const out: Array<TreeCandidate & { structure: string }> = [];
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const c = alive.get(gx * 65536 + gz);
        if (!c || c.x < ox || c.x > ox + CH - 1 || c.z < oz || c.z > oz + CH - 1) continue;
        let blocked = false;
        for (let nx = gx - 2; nx <= gx + 2 && !blocked; nx++) {
          for (let nz = gz - 2; nz <= gz + 2; nz++) {
            if (nx === gx && nz === gz) continue;
            const n = alive.get(nx * 65536 + nz);
            if (!n || n.prio < c.prio || (n.prio === c.prio && (nx < gx || (nx === gx && nz < gz)))) continue;
            const dx = n.x - c.x, dz = n.z - c.z;
            if (dx * dx + dz * dz < Math.max(c.spacing, n.spacing)) { blocked = true; break; }
          }
        }
        if (!blocked) out.push({ ...c, structure: rule.structure });
      }
    }
    out.sort((a, b) => b.prio - a.prio);
    return out.map((c) => ({ x: c.x, z: c.z, seed: Math.floor(c.roll * 100000), structure: c.structure }));
  }

  private ckey(kx: number, kz: number): number { return (kx + 1048576) * 2097152 + (kz + 1048576); }

  private chunkLoaded(dimension: Dimension, kx: number, kz: number): boolean {
    const loc = { x: kx * CH, y: this.floorY, z: kz * CH };
    const d = dimension as unknown as { isChunkLoaded?: (l: Vec3) => boolean };
    if (typeof d.isChunkLoaded === "function") {
      try { return !!d.isChunkLoaded(loc); } catch {}
    }
    return this.blockTypeId(dimension, loc) !== undefined;
  }

  private isDone(w: Wanted): boolean {
    const k = this.ckey(w.kx, w.kz);
    return w.detail ? this.detailOk.has(k) : this.terrainOk.has(k);
  }

  /** Chunk offsets inside a round area, nearest first (cached per radius). */
  private offsets(radius: number): ChunkOffset[] {
    const key = Math.round(radius * 4);
    const hit = this.offsetCache.get(key);
    if (hit) return hit;
    const list: ChunkOffset[] = [];
    const r = Math.ceil(radius);
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        const d = Math.hypot(dx, dz);
        if (d <= radius) list.push({ dx, dz, d });
      }
    }
    list.sort((a, b) => a.d - b.d);
    this.offsetCache.set(key, list);
    return list;
  }

  /** The player's render distance in chunks (clamped by throughput.json). */
  private renderChunks(player: Player): number {
    const tp = this.d.throughput;
    let rd = tp.defaultRenderChunks;
    try {
      const v = (player as unknown as { clientSystemInfo?: { maxRenderDistance?: number } }).clientSystemInfo?.maxRenderDistance;
      if (typeof v === "number" && v > 0) rd = v;
    } catch {}
    return this.clamp(Math.ceil(rd), tp.minRenderChunks, tp.maxRenderChunks);
  }

  private runToEnd(gen: Generator<void, void, void>): void {
    let r = gen.next();
    while (!r.done) r = gen.next();
  }

  /** Pass A for a loaded chunk, synchronously. */
  private ensureTerrain(dimension: Dimension, kx: number, kz: number): boolean {
    const k = this.ckey(kx, kz);
    if (this.terrainOk.has(k)) return true;
    if (!this.chunkLoaded(dimension, kx, kz)) return false;
    this.runToEnd(this.terrainGen(dimension, kx, kz));
    return this.terrainOk.has(k);
  }

  /** Pass B for a loaded chunk, synchronously. */
  private ensureDetail(dimension: Dimension, kx: number, kz: number): boolean {
    const k = this.ckey(kx, kz);
    if (this.detailOk.has(k)) return true;
    if (!this.chunkLoaded(dimension, kx, kz) || !this.prepareDetail(dimension, kx, kz)) return false;
    this.runToEnd(this.detailGen(dimension, kx, kz));
    return this.detailOk.has(k);
  }

  /** Pass B needs the chunk and its 8 neighbours to have terrain (canopies, lava and caves cross chunk borders). */
  private prepareDetail(dimension: Dimension, kx: number, kz: number): boolean {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!this.ensureTerrain(dimension, kx + dx, kz + dz)) return false;
      }
    }
    return true;
  }

  private makeRowPlan(alongX: boolean, ascending: boolean): RowPlan {
    const order = Array.from({ length: CH }, (_, i) => i);
    return { alongX, order: ascending ? order : order.reverse() };
  }

  /** Rows are 1 block thick toward where the player looks/moves and 16 across; built nearest-first along that direction. */
  private rowPlanForDir(dir: Vec2): RowPlan {
    if (!this.viewRows) return this.defaultRows;
    const forwardZ = Math.abs(dir.z) >= Math.abs(dir.x);
    const ascending = forwardZ ? dir.z >= 0 : dir.x >= 0;
    const key = (forwardZ ? "z" : "x") + (ascending ? "+" : "-");
    let rp = this.rowPlans.get(key);
    if (!rp) { rp = this.makeRowPlan(forwardZ, ascending); this.rowPlans.set(key, rp); }
    return rp;
  }

  /**
   * Row plan of one chunk: axis from the player's direction; rows are built nearest-first, starting at the row
   * under the player (or the row closest to the player when the chunk is beside / ahead).
   */
  private rowPlanNear(dir: Vec2, pos: Vec2, kx: number, kz: number): RowPlan {
    const rp = this.rowPlanForDir(dir);
    if (!this.viewRows) return rp;
    const coord = rp.alongX ? pos.z - kz * CH : pos.x - kx * CH;
    const order = Array.from({ length: CH }, (_, i) => i).sort((a, b) => Math.abs(a + 0.5 - coord) - Math.abs(b + 0.5 - coord));
    return { alongX: rp.alongX, order };
  }

  /** Direction of movement (or of the view when standing still), normalised. */
  private playerDirection(player: Player, loc: Vec3): Vec2 {
    const key = playerKeyOf(player);
    const prev = this.lastLocations.get(key);
    this.lastLocations.set(key, { x: loc.x, z: loc.z });
    if (prev) {
      const dx = loc.x - prev.x, dz = loc.z - prev.z;
      const len = Math.hypot(dx, dz);
      if (len > 0.35) return { x: dx / len, z: dz / len };
    }
    try {
      const v = (player as unknown as { getViewDirection?: () => Vec3 }).getViewDirection?.();
      if (v) {
        const len = Math.hypot(v.x, v.z);
        if (len > 0.1) return { x: v.x / len, z: v.z / len };
      }
    } catch {}
    return this.wantedDirFallback(key);
  }

  private wantedDirFallback(key: string): Vec2 { return this.wanted.get(key)?.dir ?? { x: 0, z: 1 }; }

  // ---- plans (caves, trees, lava) are computed BEFORE the chunk is built ----

  private getPlan(kx: number, kz: number): CellPlan {
    const k = this.ckey(kx, kz);
    const hit = this.plans.get(k);
    if (hit && hit.shrines === this.shrines.length) return hit.plan;
    const plan = this.createPlan(kx, kz);
    if (this.plans.size >= 256) { const oldest = this.plans.keys().next().value; if (oldest !== undefined) this.plans.delete(oldest); }
    this.plans.set(k, { plan, shrines: this.shrines.length });
    return plan;
  }

  private takePlan(kx: number, kz: number): CellPlan {
    const plan = this.getPlan(kx, kz);
    this.plans.delete(this.ckey(kx, kz));
    return plan;
  }

  /** Spends a small time budget computing plans of the next chunks that will need detail. */
  private precomputePlans(): void {
    const tp = this.d.throughput;
    const planBudget = this.boost ? tp.planBudgetMs * 3 : tp.planBudgetMs;
    const start = Date.now();
    let looked = 0;
    for (const list of this.wanted.values()) {
      for (let i = list.next; i < list.jobs.length && looked < tp.planLookahead; i++) {
        const w = list.jobs[i];
        if (this.isDone(w)) continue;
        looked++;
        this.getPlan(w.kx, w.kz);
        if (Date.now() - start > planBudget) return;
      }
    }
  }

  /** Async path: detail waits until the 8 neighbours already have terrain (built row by row). */
  private neighboursReady(kx: number, kz: number): boolean {
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (!this.terrainOk.has(this.ckey(kx + dx, kz + dz))) return false;
    return true;
  }

  private nextJob(dimension: Dimension): ChunkJob | undefined {
    const now = system.currentTick;
    const retry = this.d.throughput.retryTicks;
    for (let attempt = 0; attempt < 48; attempt++) {
      let best: WantedList | undefined;
      let bestPrio = Infinity;
      for (const [pk, list] of this.wanted) {
        if (now - list.tick > 40) { this.wanted.delete(pk); continue; }
        while (list.next < list.jobs.length) {
          const w = list.jobs[list.next];
          if (this.isDone(w) || (this.cooldown.get(this.ckey(w.kx, w.kz)) ?? 0) > now) { list.next++; continue; }
          break;
        }
        if (list.next < list.jobs.length && list.jobs[list.next].prio < bestPrio) { best = list; bestPrio = list.jobs[list.next].prio; }
      }
      if (!best) return undefined;

      const w = best.jobs[best.next++];
      const key = this.ckey(w.kx, w.kz);
      if (!this.chunkLoaded(dimension, w.kx, w.kz)) { this.stats.skippedUnloaded++; this.cooldown.set(key, now + retry); continue; }
      const rp = this.rowPlanNear(best.dir, best.pos, w.kx, w.kz);
      if (w.detail) {
        if (!this.neighboursReady(w.kx, w.kz)) { this.stats.notReady++; this.cooldown.set(key, now + 10); continue; }
        return { key, gen: this.detailGen(dimension, w.kx, w.kz, rp) };
      }
      return { key, gen: this.terrainGen(dimension, w.kx, w.kz, rp) };
    }
    return undefined;
  }

  /**
   * Pass A: ONE row per step (terrain + the caves of that row, built together), in the order of the row plan.
   * A brand-new chunk is detected from 4 floor cells so its rows are not checked one by one.
   */
  private *terrainGen(dimension: Dimension, kx: number, kz: number, rp: RowPlan = this.defaultRows): Generator<void, void, void> {
    const ox = kx * CH, oz = kz * CH;
    const bedrock = this.id(this.d.shape.blocks.bedrock);
    const fresh = [[0, 0], [CH - 1, 0], [0, CH - 1], [CH - 1, CH - 1], [CH >> 1, CH >> 1]]
      .every(([dx, dz]) => this.blockTypeId(dimension, { x: ox + dx, y: this.floorY, z: oz + dz }) !== bedrock);
    const plan = this.getPlan(kx, kz);
    const key = this.ckey(kx, kz);
    let mask = this.masks.get(key);
    if (!mask) {
      mask = { cols: new Uint8Array(CH * CH), ceil: new Map() };
      if (this.masks.size >= 512) { const oldest = this.masks.keys().next().value; if (oldest !== undefined) this.masks.delete(oldest); }
      this.masks.set(key, mask);
    }
    // trees are calculated with the terrain: each one is placed in the step of the row that holds its trunk
    const treesByRow = new Map<number, TreeSpot[]>();
    for (const t of plan.treeSpots) {
      const r = rp.alongX ? t.z - oz : t.x - ox;
      const list = treesByRow.get(r);
      if (list) list.push(t); else treesByRow.set(r, [t]);
    }
    const lava = this.lavaNear(kx, kz);
    let ok = true;
    for (const i of rp.order) {
      if (fresh || !this.rowComplete(dimension, rp, ox, oz, i)) {
        const built = this.buildRowBase(dimension, rp, ox, oz, i);
        // caves are carved right after the base, before the next step: the row appears complete
        if (built) {
          ok = this.carveRowCaves(dimension, rp, ox, oz, i, plan, mask) && ok;
          if (lava.length > 0) ok = this.applyLavaRow(dimension, rp, ox, oz, i, lava) && ok;
          for (const tree of treesByRow.get(i) ?? []) ok = this.tryPlaceTree(dimension, tree, mask) && ok;
        } else ok = false;
      }
      yield;
    }
    if (ok) {
      this.terrainOk.add(key);
      try { this.chunkHook?.(dimension, kx, kz); } catch {}
    } else this.cooldown.set(key, system.currentTick + this.d.throughput.retryTicks);
  }

  private hasDetailMarker(dimension: Dimension, kx: number, kz: number): boolean {
    const id = this.blockTypeId(dimension, { x: kx * CH, y: this.floorY - 1, z: kz * CH });
    return !!id && id !== this.airId;
  }

  /** Pass B: ONE row (or one feature) per step; the marker block under the floor is written last. */
  private *detailGen(dimension: Dimension, kx: number, kz: number, rp: RowPlan = this.defaultRows): Generator<void, void, void> {
    const k = this.ckey(kx, kz);
    if (this.hasDetailMarker(dimension, kx, kz)) { this.detailOk.add(k); return; }
    this.stats.detailChunks++;

    const ox = kx * CH, oz = kz * CH;
    const mask = this.masks.get(k) ?? { cols: new Uint8Array(CH * CH), ceil: new Map<number, number[]>() };
    this.masks.delete(k);
    const plan = this.takePlan(kx, kz);
    yield;
    const ores = yield* this.collectOres(kx, kz, rp);
    let ok = true;
    yield;

    for (const i of rp.order) { ok = this.applyOres(dimension, rp, ox, oz, i, ores.get(i)) && ok; yield; }

    for (const i of rp.order) { ok = this.decorateRow(dimension, rp, ox, oz, i, mask) && ok; yield; }

    if (this.setBlockType(dimension, { x: ox, y: this.floorY - 1, z: oz }, this.id(this.d.shape.blocks.bedrock))) {
      this.detailOk.add(k);
    } else {
      this.cooldown.set(k, system.currentTick + this.d.throughput.retryTicks * 5);
    }
  }

  private pruneSets(): void {
    if (this.terrainOk.size > 40000 || this.detailOk.size > 40000) { this.terrainOk.clear(); this.detailOk.clear(); }
    if (this.recentBuilt.size > 3000) { const now = system.currentTick; for (const [k, t] of this.recentBuilt) if (now - t > 200) this.recentBuilt.delete(k); }
    if (this.cooldown.size > 4000) {
      const now = system.currentTick;
      for (const [k, t] of this.cooldown) if (t <= now) this.cooldown.delete(k);
    }
  }

}